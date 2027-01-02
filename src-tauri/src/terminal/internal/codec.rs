use std::borrow::Cow;

use chardetng::{EncodingDetector, Iso2022JpDetection, Utf8Detection};
use encoding_rs::{Encoding, BIG5, EUC_KR, GB18030, GBK, SHIFT_JIS, UTF_8};
use memchr::memchr;

use crate::terminal::internal::core::{
    CodecState, ConnectionReadResult, CODEC_RAW_BUFFER_CAPACITY, DETECTION_ERROR_UNLOCK_THRESHOLD,
    DETECTION_HISTORY_MAX_BYTES, DETECTION_SAMPLE_MAX_BYTES, SERIAL_BARE_PROMPT_SAMPLE_SCORE,
    SERIAL_MIN_DETECT_BYTES,
};

/// 缓冲区除末尾一个被截断的字符外均为合法 UTF-8 时上报的置信度
/// （属于流分块造成的截断，而非真实内容错误）。
const UTF8_PREFIX_CONFIDENCE: f32 = 0.86;

/// 候选评分分差小于该值视为近平局：GBK/Big5 互解都落在合法 CJK 区块，
/// 启发式评分无法区分，需要统计检测器仲裁。
const DETECTION_TIE_MARGIN: f32 = 0.08;
/// 样本短于该长度时统计检测器自身也不可靠，不做仲裁，维持评分结果。
const DETECTION_ARBITRATION_MIN_BYTES: usize = 8;

const TRZSZ_TRIGGER_BYTES: &[u8] = b"::TRZSZ:TRANSFER:";

/// 单次解码应如何填充 `ConnectionReadResult.raw_bytes`。调用方根据投递状态
/// 推导模式，只在回放缓存确实会保留原始字节时才复制；否则这里复制后也会在
/// 同一轮被 `push_cached_output` 丢弃。
#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum RawBytesMode {
    /// 传输不支持原始字节投递：从不复制。
    Disabled,
    /// raw 通道已武装：保留所有投递字节。
    Armed,
    /// raw 通道空闲：仅当块携带 trzsz 触发序列时保留，使传输协议仍能自动武装。
    Detect,
}

impl RawBytesMode {
    fn select(self, bytes: &[u8]) -> Vec<u8> {
        match self {
            RawBytesMode::Disabled => Vec::new(),
            RawBytesMode::Armed => bytes.to_vec(),
            RawBytesMode::Detect => {
                if contains_trzsz_trigger(bytes) {
                    bytes.to_vec()
                } else {
                    Vec::new()
                }
            }
        }
    }
}

pub(super) fn contains_trzsz_trigger(raw_bytes: &[u8]) -> bool {
    if raw_bytes.len() < TRZSZ_TRIGGER_BYTES.len() {
        return false;
    }
    let mut offset = 0_usize;
    while let Some(index) = memchr(b':', &raw_bytes[offset..]) {
        let start = offset + index;
        if raw_bytes.len() - start < TRZSZ_TRIGGER_BYTES.len() {
            return false;
        }
        if raw_bytes[start..].starts_with(TRZSZ_TRIGGER_BYTES) {
            return true;
        }
        offset = start + 1;
    }
    false
}

impl CodecState {
    pub(super) fn new(backend_encoding: Option<String>, realtime_detection_enabled: bool) -> Self {
        let backend_encoding_handle = backend_encoding
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .and_then(|value| Encoding::for_label(value.as_bytes()));
        let backend_encoding = backend_encoding_handle.map(encoding_label);
        Self {
            backend_encoding,
            backend_encoding_handle,
            detected_encoding: None,
            detected_encoding_handle: None,
            detected_confidence: 0.0,
            consecutive_errors: 0,
            raw_buffer: Vec::with_capacity(CODEC_RAW_BUFFER_CAPACITY),
            pending_tail: Vec::with_capacity(8),
            detection_history: Vec::new(),
            realtime_detection_enabled,
        }
    }

    pub(super) fn set_realtime_detection(&mut self, enabled: bool) {
        self.realtime_detection_enabled = enabled;
        self.consecutive_errors = 0;
        clear_detected_encoding(self);
    }

    /// 串口波特率重检改变字节流的物理含义：旧波特率下（往往是乱码）提交的
    /// 检测锁定、历史证据与错误计数对新波特率的字节流全部无效。若不清零，
    /// 重检后的干净数据仍按旧锁定编码解码，而错误的 legacy 锁定常常解码"无
    /// 错误"，"连续 3 块错误解锁"可能长期不触发，表现为重检后输出依旧乱码。
    pub(super) fn reset_detection_for_baud_redetect(&mut self) {
        self.consecutive_errors = 0;
        clear_detected_encoding(self);
    }

    pub(super) fn set_backend_encoding(&mut self, encoding: impl Into<String>) {
        let encoding = encoding.into();
        let Some(encoding_handle) = Encoding::for_label(encoding.as_bytes()) else {
            log::debug!(target: "terminal.codec", "codec.backend_encoding.ignored invalid_label={encoding}");
            return;
        };
        self.backend_encoding = Some(encoding_label(encoding_handle));
        self.backend_encoding_handle = Some(encoding_handle);
        self.consecutive_errors = 0;
        clear_detected_encoding(self);
    }

    pub(super) fn clear_backend_encoding(&mut self) {
        self.backend_encoding = None;
        self.backend_encoding_handle = None;
        self.consecutive_errors = 0;
        clear_detected_encoding(self);
    }
}

pub(super) fn decode_backend_bytes_with_raw(
    bytes: &[u8],
    codec: &mut CodecState,
    raw_mode: RawBytesMode,
) -> ConnectionReadResult {
    if bytes.is_empty() {
        return empty_decode_result(codec);
    }

    if codec.raw_buffer.is_empty() && codec.pending_tail.is_empty() {
        // 缓冲为空时直接借用新块解码，只有未消费的尾部才会进入缓冲；
        // UTF-8 预检、ASCII 直发与置信度簿记全部在 decode_chunk 内完成。
        return decode_chunk(codec, bytes, false, raw_mode);
    }

    // 直接把新块接到未完成的字符后面，避免先复制到 raw_buffer 再合并。
    let mut combined = take_undecoded_bytes(codec);
    combined.extend_from_slice(bytes);
    let result = decode_chunk(codec, &combined, false, raw_mode);
    if codec.raw_buffer.is_empty() && combined.capacity() <= CODEC_RAW_BUFFER_CAPACITY {
        combined.clear();
        codec.raw_buffer = combined;
    }
    result
}

pub(super) fn flush_decoded_backend_bytes_with_raw(
    codec: &mut CodecState,
    raw_mode: RawBytesMode,
) -> ConnectionReadResult {
    if codec.raw_buffer.is_empty() && codec.pending_tail.is_empty() {
        return empty_decode_result(codec);
    }

    let combined = take_undecoded_bytes(codec);
    decode_chunk(codec, &combined, true, raw_mode)
}

fn decode_chunk(
    codec: &mut CodecState,
    chunk: &[u8],
    force: bool,
    raw_mode: RawBytesMode,
) -> ConnectionReadResult {
    debug_assert!(!chunk.is_empty());

    // UTF-8 预检每块只跑一次，结果同时驱动直发与"撕裂尾部等待"判定。
    match precheck_utf8(codec, chunk, force, raw_mode) {
        PrecheckUtf8::Delivered(result) => return result,
        PrecheckUtf8::Held => {
            stash_undecoded_bytes(codec, chunk);
            return empty_utf8_hold_result();
        }
        PrecheckUtf8::Skipped => {}
        PrecheckUtf8::Invalid => {
            // 检测未定型时，非法 UTF-8 且带撕裂 legacy 尾部的样本等齐再判，
            // 避免撕裂尾巴污染检测评分。
            if !force
                && codec.backend_encoding.is_none()
                && codec.detected_encoding.is_none()
                && codec.realtime_detection_enabled
                && chunk.len() < DETECTION_SAMPLE_MAX_BYTES
                && has_incomplete_legacy_tail(chunk)
            {
                stash_undecoded_bytes(codec, chunk);
                return ConnectionReadResult {
                    data: String::new(),
                    raw_bytes: Vec::new(),
                    encoding: encoding_label(UTF_8),
                    confidence: default_confidence(codec, UTF_8),
                };
            }
        }
    }

    if let Some(result) =
        decode_utf8_candidate_for_auto_detected_legacy(codec, chunk, force, raw_mode)
    {
        return result;
    }

    let ((mut encoding, mut confidence), mut predecoded) =
        select_encoding_for_decode(chunk, codec, force);
    let mut decoded = decode_complete_chunk(chunk, encoding, force, predecoded.take());

    if matches!(decoded, Some((_, _, _, true))) && should_recover_from_decode_errors(codec) {
        clear_detected_encoding(codec);
        ((encoding, confidence), predecoded) = select_encoding_for_decode(chunk, codec, true);
        decoded = decode_complete_chunk(chunk, encoding, force, predecoded.take());
    }

    let Some((data, complete_len, had_non_ascii, had_errors)) = decoded else {
        stash_undecoded_bytes(codec, chunk);
        return ConnectionReadResult {
            data: String::new(),
            raw_bytes: Vec::new(),
            encoding: encoding_label(encoding),
            confidence,
        };
    };

    codec.pending_tail.clear();
    codec.pending_tail.extend_from_slice(&chunk[complete_len..]);
    apply_decode_feedback(
        codec,
        encoding,
        confidence,
        had_non_ascii,
        had_errors,
        complete_len,
    );
    record_detection_evidence(codec, &chunk[..complete_len], had_non_ascii, had_errors);

    ConnectionReadResult {
        data,
        raw_bytes: raw_mode.select(&chunk[..complete_len]),
        encoding: encoding_label(encoding),
        confidence: if had_errors {
            confidence * 0.65
        } else {
            confidence
        },
    }
}

/// 胜选检测候选的解码结果，保留下来供投递阶段复用，避免对同一批字节二次转码。
struct ScoredDecode {
    text: String,
    had_errors: bool,
    /// 该文本解码所依据的字节样本长度。
    sample_len: usize,
}

/// 解码 `undecoded` 中最长的完整字符前缀。返回
/// `(text, consumed_len, had_non_ascii, had_errors)`；当缓冲区末尾（或开头）
/// 落在字符中间、暂无可输出内容时返回 `None`。
///
/// 仅当 `predecoded` 恰好覆盖整个 `undecoded`（样本长度相同且未裁掉撕裂尾部）
/// 时才复用；`encoding.decode` 是确定性的，复用文本与对该切片重新解码逐字节一致。
fn decode_complete_chunk(
    undecoded: &[u8],
    encoding: &'static Encoding,
    force: bool,
    predecoded: Option<ScoredDecode>,
) -> Option<(String, usize, bool, bool)> {
    let complete_len = if force {
        undecoded.len()
    } else {
        complete_prefix_len(undecoded, encoding)
    };
    if complete_len == 0 {
        return None;
    }
    let chunk = &undecoded[..complete_len];
    let had_non_ascii = !chunk.is_ascii();
    if let Some(pre) = predecoded {
        if complete_len == undecoded.len() && pre.sample_len == undecoded.len() {
            return Some((pre.text, complete_len, had_non_ascii, pre.had_errors));
        }
    }
    let (text, _, had_errors) = encoding.decode(chunk);
    Some((text.into_owned(), complete_len, had_non_ascii, had_errors))
}

fn empty_decode_result(codec: &CodecState) -> ConnectionReadResult {
    let (encoding, confidence) =
        active_encoding(codec).unwrap_or((UTF_8, default_confidence(codec, UTF_8)));
    ConnectionReadResult {
        data: String::new(),
        raw_bytes: Vec::new(),
        encoding: encoding_label(encoding),
        confidence,
    }
}

fn apply_decode_feedback(
    codec: &mut CodecState,
    encoding: &'static Encoding,
    confidence: f32,
    had_non_ascii: bool,
    had_errors: bool,
    decoded_len: usize,
) {
    // 纯 ASCII 块在所有候选编码下解码结果一致，对编码判定零贡献：既不重置
    // 也不累计错误计数，更不触发提交。交换机输出中大量 ASCII 行夹在中文行
    // 之间，若重置计数，"连续 3 块错误即解锁重检"在 ASCII 主导的流量下永不
    // 达成（且纯 ASCII 块必然无解码错误，两个分支互斥）。
    if codec.backend_encoding.is_some() || !had_non_ascii {
        return;
    }

    if had_errors {
        codec.consecutive_errors = codec.consecutive_errors.saturating_add(1);
        if should_recover_from_decode_errors(codec) {
            clear_detected_encoding(codec);
        }
        return;
    }

    codec.consecutive_errors = 0;
    if codec.realtime_detection_enabled && should_commit_detected_encoding(decoded_len, confidence)
    {
        if codec.detected_encoding_handle != Some(encoding) {
            codec.detected_encoding = Some(encoding_label(encoding));
        }
        codec.detected_encoding_handle = Some(encoding);
        codec.detected_confidence = confidence.max(codec.detected_confidence);
        codec.detection_history.clear();
    }
}

fn should_recover_from_decode_errors(codec: &CodecState) -> bool {
    codec.backend_encoding.is_none()
        && codec.realtime_detection_enabled
        && codec.consecutive_errors >= DETECTION_ERROR_UNLOCK_THRESHOLD
}

fn clear_detected_encoding(codec: &mut CodecState) {
    codec.detected_encoding = None;
    codec.detected_encoding_handle = None;
    codec.detected_confidence = 0.0;
    codec.detection_history.clear();
}

/// 缓冲区只含一个被截断的尾部字符：暂不输出，继续等待该字符的其余字节。
fn empty_utf8_hold_result() -> ConnectionReadResult {
    ConnectionReadResult {
        data: String::new(),
        raw_bytes: Vec::new(),
        encoding: encoding_label(UTF_8),
        confidence: 0.35,
    }
}

/// 当唯一的 UTF-8 错误是尾部截断时，返回合法前缀。
/// 内部含非法字节的情况仍留给 legacy 编码检测处理。
fn split_truncated_utf8_prefix(bytes: &[u8], error: std::str::Utf8Error) -> Option<(&str, usize)> {
    if error.error_len().is_some() {
        return None;
    }
    let complete_len = error.valid_up_to();
    let prefix = std::str::from_utf8(&bytes[..complete_len]).ok()?;
    Some((prefix, complete_len))
}

/// UTF-8 预检结果。每块只跑一次 `from_utf8`，调用方按枚举分流，不再重复扫描。
enum PrecheckUtf8 {
    /// 未做校验（force/固定编码/已锁定/检测关闭）：直接走通用解码路径。
    Skipped,
    /// 合法 UTF-8（或撕裂前缀 + 有效前缀）已交付。
    Delivered(ConnectionReadResult),
    /// 整块只有一个撕裂的 UTF-8 尾部字符：交调用方落缓冲等待。
    Held,
    /// 当前块或历史样本存在非法字节，进入 legacy 检测路径。
    Invalid,
}

fn precheck_utf8(
    codec: &mut CodecState,
    bytes: &[u8],
    force: bool,
    raw_mode: RawBytesMode,
) -> PrecheckUtf8 {
    if force
        || codec.backend_encoding.is_some()
        || codec.detected_encoding.is_some()
        || !codec.realtime_detection_enabled
    {
        return PrecheckUtf8::Skipped;
    }

    // 尚未锁定时也要尊重已经积累的非 UTF-8 证据。
    if !codec.detection_history.is_empty() && !bytes.is_ascii() {
        return PrecheckUtf8::Invalid;
    }

    match std::str::from_utf8(bytes) {
        Ok(text) => {
            // 保留现有 ASCII 快路径及其固定置信度。
            if text.is_ascii() {
                return PrecheckUtf8::Delivered(ConnectionReadResult {
                    data: text.to_owned(),
                    raw_bytes: raw_mode.select(bytes),
                    encoding: encoding_label(UTF_8),
                    confidence: 0.98,
                });
            }
            // 采样窗口可能从续字节开始，向前推进到下一个字符边界。
            let start =
                text.ceil_char_boundary(text.len().saturating_sub(DETECTION_SAMPLE_MAX_BYTES));
            let sample = &text[start..];
            let confidence = utf8_sample_confidence(sample.as_bytes(), sample);
            apply_decode_feedback(codec, UTF_8, confidence, true, false, bytes.len());
            PrecheckUtf8::Delivered(ConnectionReadResult {
                data: text.to_owned(),
                raw_bytes: raw_mode.select(bytes),
                encoding: encoding_label(UTF_8),
                confidence,
            })
        }
        Err(error) => match split_truncated_utf8_prefix(bytes, error) {
            None => PrecheckUtf8::Invalid,
            Some((_, 0)) => PrecheckUtf8::Held,
            Some((prefix, complete_len)) => {
                codec.raw_buffer.clear();
                codec.pending_tail = bytes[complete_len..].to_vec();
                apply_decode_feedback(
                    codec,
                    UTF_8,
                    UTF8_PREFIX_CONFIDENCE,
                    !prefix.is_ascii(),
                    false,
                    complete_len,
                );

                PrecheckUtf8::Delivered(ConnectionReadResult {
                    data: prefix.to_string(),
                    raw_bytes: raw_mode.select(&bytes[..complete_len]),
                    encoding: encoding_label(UTF_8),
                    confidence: UTF8_PREFIX_CONFIDENCE,
                })
            }
        },
    }
}

fn decode_utf8_candidate_for_auto_detected_legacy(
    codec: &mut CodecState,
    bytes: &[u8],
    force: bool,
    raw_mode: RawBytesMode,
) -> Option<ConnectionReadResult> {
    if force
        || codec.backend_encoding.is_some()
        || !codec.realtime_detection_enabled
        || codec
            .detected_encoding_handle
            .is_none_or(|encoding| encoding == UTF_8)
    {
        return None;
    }

    if bytes.is_ascii() {
        return None;
    }
    let candidate = std::str::from_utf8(bytes);
    if let Ok(text) = candidate {
        if !has_utf8_switch_evidence(text) {
            return None;
        }
        let confidence = utf8_sample_confidence(bytes, text);
        if confidence < 0.90 {
            return None;
        }
        codec.raw_buffer.clear();
        codec.pending_tail.clear();
        codec.detected_encoding = Some(encoding_label(UTF_8));
        codec.detected_encoding_handle = Some(UTF_8);
        codec.detected_confidence = confidence;
        codec.consecutive_errors = 0;
        codec.detection_history.clear();
        return Some(ConnectionReadResult {
            data: text.to_string(),
            raw_bytes: raw_mode.select(bytes),
            encoding: encoding_label(UTF_8),
            confidence,
        });
    }

    let (prefix, complete_len) = split_truncated_utf8_prefix(bytes, candidate.unwrap_err())?;
    // 不能按 UTF-8 拆出歧义前缀，否则会在传统编码字符内部切断字节流。
    if !prefix.is_ascii() && !has_utf8_switch_evidence(prefix) {
        return None;
    }
    codec.raw_buffer.clear();
    codec.pending_tail = bytes[complete_len..].to_vec();
    if complete_len == 0 {
        return Some(empty_utf8_hold_result());
    }

    Some(ConnectionReadResult {
        data: prefix.to_string(),
        raw_bytes: raw_mode.select(&bytes[..complete_len]),
        encoding: encoding_label(UTF_8),
        confidence: UTF8_PREFIX_CONFIDENCE,
    })
}

// GBK 的“通知”也是合法 UTF-8，命令名和空格会抬高可打印率。
// 只计算多字节字符的证据，两个三字节字符或四个双字节字符即可进入评分。
fn has_utf8_switch_evidence(text: &str) -> bool {
    let mut evidence = 0;
    for ch in text.chars() {
        evidence += ch.len_utf8() - 1;
        if evidence >= 4 {
            return true;
        }
    }
    false
}

fn should_commit_detected_encoding(sample_len: usize, confidence: f32) -> bool {
    let threshold = match sample_len {
        0..=15 => 1.0,
        16..=31 => 0.96,
        32..=63 => 0.91,
        // 置信度上限 0.82，阈值须低于上限该分段才可达成；仅高分样本能锁定。
        64..=127 => 0.80,
        128..=255 => 0.76,
        256..=511 => 0.68,
        _ => 0.35,
    };
    confidence >= threshold
}

fn take_undecoded_bytes(codec: &mut CodecState) -> Vec<u8> {
    if codec.pending_tail.is_empty() {
        return std::mem::take(&mut codec.raw_buffer);
    }

    let mut combined = std::mem::take(&mut codec.raw_buffer);
    combined.splice(..0, codec.pending_tail.drain(..));
    combined
}

fn stash_undecoded_bytes(codec: &mut CodecState, bytes: &[u8]) {
    // 此刻 raw_buffer 必为空（要么前置条件为空，要么刚被 take_undecoded_bytes
    // 排空），直接存入即可。
    codec.raw_buffer.extend_from_slice(bytes);
}

fn active_encoding(codec: &CodecState) -> Option<(&'static Encoding, f32)> {
    if let Some(encoding) = codec.backend_encoding_handle {
        return Some((encoding, 1.0));
    }

    if codec.realtime_detection_enabled {
        // 提交置信度下限即 0.35（finalize_detection_confidence 的钳制下界），
        // 此处无需再设地板。
        if let Some(encoding) = codec.detected_encoding_handle {
            return Some((encoding, codec.detected_confidence));
        }
    }

    None
}

fn encoding_label(encoding: &'static Encoding) -> String {
    encoding.name().to_ascii_lowercase()
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum CodecEncodingKind {
    Utf8,
    Chinese,
    Big5,
    ShiftJis,
    EucKr,
    Other,
}

fn codec_encoding_kind(encoding: &'static Encoding) -> CodecEncodingKind {
    // `Encoding` 的相等比较是与 encoding_rs 静态实例的指针比较，不涉及名称字符串。
    if encoding == UTF_8 {
        CodecEncodingKind::Utf8
    } else if encoding == GBK || encoding == GB18030 {
        CodecEncodingKind::Chinese
    } else if encoding == BIG5 {
        CodecEncodingKind::Big5
    } else if encoding == SHIFT_JIS {
        CodecEncodingKind::ShiftJis
    } else if encoding == EUC_KR {
        CodecEncodingKind::EucKr
    } else {
        CodecEncodingKind::Other
    }
}

fn default_confidence(codec: &CodecState, encoding: &'static Encoding) -> f32 {
    if encoding == UTF_8 {
        if codec.raw_buffer.is_ascii() && codec.pending_tail.is_ascii() {
            0.98
        } else {
            0.35
        }
    } else {
        0.35
    }
}

fn select_encoding_for_decode(
    bytes: &[u8],
    codec: &mut CodecState,
    force: bool,
) -> ((&'static Encoding, f32), Option<ScoredDecode>) {
    if let Some((encoding, confidence)) = active_encoding(codec) {
        return ((encoding, confidence), None);
    }

    if bytes.is_ascii() {
        return ((UTF_8, 0.98), None);
    }

    if !codec.realtime_detection_enabled {
        return ((UTF_8, default_confidence(codec, UTF_8)), None);
    }

    // 不变式：到达此处时检测必然未定型（无固定编码、无已提交检测结果，
    // detected_confidence 恒为 0），每个 legacy 块都重新评分；样本含跨块
    // 积累的历史证据。
    let (encoding, confidence, decode, sample_len) = {
        let sample = detection_sample(codec, bytes);
        let (encoding, confidence, decode) = select_detected_encoding_with_decode(&sample);
        // 带历史或截短的样本即使解码后长度相同，也不能替代当前块。
        let reusable = sample.len() == bytes.len();
        (
            encoding,
            confidence,
            decode.filter(|_| reusable),
            sample.len(),
        )
    };
    maybe_commit_detected_encoding(codec, sample_len, encoding, confidence, force);
    ((encoding, confidence), decode)
}

/// 当前块起点已包含上次暂存的半个字符。优先保留这个边界，避免从多字节
/// 字符中间截取尾窗；过长的纯 ASCII 前缀不参与候选打分。
fn detection_sample<'a>(codec: &CodecState, chunk: &'a [u8]) -> Cow<'a, [u8]> {
    if chunk.len() > DETECTION_SAMPLE_MAX_BYTES {
        let limit = chunk.len() - DETECTION_SAMPLE_MAX_BYTES;
        let start = chunk[..limit]
            .iter()
            .position(|b| !b.is_ascii())
            .unwrap_or(limit);
        return Cow::Borrowed(&chunk[start..start + DETECTION_SAMPLE_MAX_BYTES]);
    }
    let history = &codec.detection_history;
    if history.is_empty() || history.len() + chunk.len() > DETECTION_SAMPLE_MAX_BYTES {
        return Cow::Borrowed(chunk);
    }
    let mut sample = Vec::with_capacity(history.len() + chunk.len());
    sample.extend_from_slice(history);
    sample.extend_from_slice(chunk);
    Cow::Owned(sample)
}

/// 检测未定型期间，把成功交付的 legacy 字节积累进历史窗口。仅积累"无错误
/// 且含非 ASCII"的解码块：纯 ASCII 行对编码判定无贡献，带替换符的块说明
/// 当前判定可能错误，都不应污染证据。
fn record_detection_evidence(
    codec: &mut CodecState,
    decoded_bytes: &[u8],
    had_non_ascii: bool,
    had_errors: bool,
) {
    if decoded_bytes.is_empty()
        || codec.backend_encoding.is_some()
        || codec.detected_encoding_handle.is_some()
        || !codec.realtime_detection_enabled
        || !had_non_ascii
        || had_errors
    {
        return;
    }

    // 只保留完整块。截断历史可能让首字节变成上一字符的尾字节。
    if codec.detection_history.len() + decoded_bytes.len() > DETECTION_HISTORY_MAX_BYTES {
        codec.detection_history.clear();
    }
    if decoded_bytes.len() > DETECTION_HISTORY_MAX_BYTES {
        return;
    }
    codec.detection_history.extend_from_slice(decoded_bytes);
}

/// 调用点已保证检测未定型（detected_encoding_handle 为空、confidence 为 0），
/// 达阈值即提交。提交后清空历史证据，避免占用内存或在解锁重检时混入旧证据。
fn maybe_commit_detected_encoding(
    codec: &mut CodecState,
    sample_len: usize,
    encoding: &'static Encoding,
    confidence: f32,
    force: bool,
) {
    if !force && !should_commit_detected_encoding(sample_len, confidence) {
        return;
    }
    codec.detected_encoding = Some(encoding_label(encoding));
    codec.detected_encoding_handle = Some(encoding);
    codec.detected_confidence = confidence;
    codec.detection_history.clear();
}

/// 保留前两名的解码结果，统计仲裁改选第二名时无需再次转码。
fn select_detected_encoding_with_decode(
    bytes: &[u8],
) -> (&'static Encoding, f32, Option<ScoredDecode>) {
    let start = bytes.len().saturating_sub(DETECTION_SAMPLE_MAX_BYTES);
    let sample = &bytes[start..];
    if let Ok(text) = std::str::from_utf8(sample) {
        let confidence = utf8_sample_confidence(sample, text);
        return (UTF_8, confidence, None);
    }

    let mut best = decode_and_score(sample, GB18030);
    let mut second = decode_and_score(sample, BIG5);
    if second.score > best.score {
        std::mem::swap(&mut best, &mut second);
    }
    for encoding in [SHIFT_JIS, EUC_KR] {
        let candidate = decode_and_score(sample, encoding);
        if candidate.score > best.score {
            second = best;
            best = candidate;
        } else if candidate.score > second.score {
            second = candidate;
        }
    }

    let statistical = should_consult_statistical_detector(sample.len(), best.score, second.score);
    // 短样本只在简繁近平局时仲裁，不引入其它编码。
    let cjk_tie = sample.len() >= DETECTION_ARBITRATION_MIN_BYTES
        && best.score - second.score < DETECTION_TIE_MARGIN
        && is_cjk_confusable_pair(best.encoding, second.encoding);
    if statistical || cjk_tie {
        let mut detector = EncodingDetector::new(Iso2022JpDetection::Allow);
        detector.feed(sample, true);
        let guessed = detector.guess(None, Utf8Detection::Allow);
        if statistical {
            if guessed == best.encoding {
                best.score += 0.03;
            } else {
                if guessed == second.encoding {
                    second.score += 0.03;
                } else {
                    let mut candidate = decode_and_score(sample, guessed);
                    candidate.score += 0.03;
                    if candidate.score > second.score {
                        second = candidate;
                    }
                }
                if second.score > best.score {
                    std::mem::swap(&mut best, &mut second);
                }
            }
        } else if guessed == second.encoding {
            std::mem::swap(&mut best, &mut second);
        }
    }
    let confidence = finalize_detection_confidence(sample.len(), best.score, second.score);
    (best.encoding, confidence, Some(best.decoded))
}

/// 简（GBK/GB18030）繁（Big5）是设备控制台上唯一一对互解后仍全部落在
/// 合法 CJK 区块的候选：其它组合都会被 kana/hangul 惩罚或替换符拉开分差。
fn is_cjk_confusable_pair(a: &'static Encoding, b: &'static Encoding) -> bool {
    matches!(
        (codec_encoding_kind(a), codec_encoding_kind(b)),
        (CodecEncodingKind::Chinese, CodecEncodingKind::Big5)
            | (CodecEncodingKind::Big5, CodecEncodingKind::Chinese)
    )
}

fn should_consult_statistical_detector(sample_len: usize, best_score: f32, runner_up: f32) -> bool {
    sample_len >= 64 && (best_score < 0.55 || best_score - runner_up < 0.08)
}

fn utf8_sample_confidence(bytes: &[u8], text: &str) -> f32 {
    let mut chars = 0_usize;
    let mut printable = 0_usize;
    let mut cjk = 0_usize;
    for ch in text.chars() {
        chars += 1;
        if is_terminal_char(ch) {
            printable += 1;
        }
        if is_cjk(ch) {
            cjk += 1;
        }
    }

    let chars = chars.max(1) as f32;
    let printable_ratio = printable as f32 / chars;
    let cjk_bonus = (cjk as f32 / chars).min(0.45) * 0.10;
    let utf8_bonus = if bytes.len() >= 32 {
        0.08
    } else if bytes.len() >= 16 {
        0.04
    } else {
        0.0
    };
    (printable_ratio * 0.88 + cjk_bonus + utf8_bonus).clamp(0.55, 0.99)
}

fn finalize_detection_confidence(sample_len: usize, best_score: f32, runner_up: f32) -> f32 {
    let margin_bonus = ((best_score - runner_up).max(0.0) * 0.35).min(0.12);
    let length_cap = match sample_len {
        0..=7 => 0.42,
        8..=15 => 0.50,
        16..=31 => 0.62,
        32..=63 => 0.74,
        64..=127 => 0.82,
        128..=255 => 0.88,
        256..=511 => 0.93,
        _ => 0.99,
    };
    (best_score + margin_bonus).clamp(0.35, length_cap)
}

struct EncodingCandidate {
    encoding: &'static Encoding,
    score: f32,
    decoded: ScoredDecode,
}

fn decode_and_score(bytes: &[u8], encoding: &'static Encoding) -> EncodingCandidate {
    let bytes = if bytes.len() == DETECTION_SAMPLE_MAX_BYTES {
        &bytes[..complete_prefix_len(bytes, encoding)]
    } else {
        bytes
    };
    let (text, _, had_errors) = encoding.decode(bytes);
    EncodingCandidate {
        encoding,
        score: score_decoded_text(bytes, &text, encoding, had_errors),
        decoded: ScoredDecode {
            text: text.into_owned(),
            had_errors,
            sample_len: bytes.len(),
        },
    }
}

fn score_decoded_text(
    bytes: &[u8],
    text: &str,
    encoding: &'static Encoding,
    had_errors: bool,
) -> f32 {
    let mut chars = 0_usize;
    let mut printable = 0_usize;
    let mut cjk = 0_usize;
    let mut hangul = 0_usize;
    let mut kana = 0_usize;
    let mut replacement = 0_usize;
    let mut terminal = 0_usize;

    for ch in text.chars() {
        chars += 1;
        if ch == '\u{fffd}' {
            replacement += 1;
            continue;
        }
        if is_terminal_char(ch) {
            printable += 1;
        }
        if is_cjk(ch) {
            cjk += 1;
        }
        if is_hangul(ch) {
            hangul += 1;
        }
        if is_kana(ch) {
            kana += 1;
        }
        if is_terminal_marker_char(ch) {
            terminal += 1;
        }
    }

    let chars = chars.max(1) as f32;
    let encoding_kind = codec_encoding_kind(encoding);
    let chinese_bonus_weight = if matches!(
        encoding_kind,
        CodecEncodingKind::Chinese | CodecEncodingKind::Big5
    ) {
        0.82
    } else {
        0.18
    };
    let chinese_bonus = (cjk as f32 / chars).min(0.45) * chinese_bonus_weight;
    let hangul_bonus = if encoding_kind == CodecEncodingKind::EucKr {
        (hangul as f32 / chars).min(0.45) * 0.46
    } else {
        0.0
    };
    let kana_bonus = if encoding_kind == CodecEncodingKind::ShiftJis {
        (kana as f32 / chars).min(0.45) * 0.42
    } else {
        0.0
    };
    let nul_penalty = if memchr(0, bytes).is_some() {
        0.18
    } else {
        0.0
    };
    let hangul_penalty = if encoding_kind == CodecEncodingKind::EucKr {
        0.0
    } else {
        (hangul as f32 / chars).min(0.50) * 0.65
    };
    let kana_penalty = if encoding_kind == CodecEncodingKind::ShiftJis {
        0.0
    } else {
        (kana as f32 / chars).min(0.50) * 0.55
    };
    let error_penalty = if had_errors { 0.22 } else { 0.0 };
    ((printable as f32 / chars) * 0.46
        + chinese_bonus
        + hangul_bonus
        + kana_bonus
        + (terminal as f32 / chars).min(0.25) * 0.16
        - (replacement as f32 / chars) * 0.8
        - hangul_penalty
        - kana_penalty
        - nul_penalty
        - error_penalty)
        .clamp(0.0, 1.0)
}

pub(super) fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x20000..=0x2A6DF
            | 0x2A700..=0x2B73F
            | 0x2B740..=0x2B81F
            | 0x2B820..=0x2CEAF
    )
}

fn is_hangul(ch: char) -> bool {
    matches!(ch as u32, 0xAC00..=0xD7AF | 0x1100..=0x11FF | 0x3130..=0x318F)
}

fn is_kana(ch: char) -> bool {
    matches!(ch as u32, 0x3040..=0x30FF | 0x31F0..=0x31FF)
}

pub(super) fn complete_prefix_len(bytes: &[u8], encoding: &'static Encoding) -> usize {
    if encoding == UTF_8 {
        return complete_utf8_prefix_len(bytes);
    }

    match codec_encoding_kind(encoding) {
        // GBK 双字节序列都是合法的 GB18030 序列，因此两种中文编码共用一个宽度函数。
        CodecEncodingKind::Chinese => complete_legacy_prefix_len(bytes, gb18030_char_width),
        CodecEncodingKind::Big5 => complete_legacy_prefix_len(bytes, big5_char_width),
        CodecEncodingKind::ShiftJis => complete_legacy_prefix_len(bytes, shift_jis_char_width),
        CodecEncodingKind::EucKr => complete_legacy_prefix_len(bytes, euc_kr_char_width),
        _ => bytes.len(),
    }
}

pub(super) fn complete_utf8_prefix_len(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(error) => {
            if error.error_len().is_none() {
                error.valid_up_to()
            } else {
                bytes.len()
            }
        }
    }
}

/// legacy 多字节编码下结束于字符边界的最长前缀长度。遇到截断的尾部字符
/// （宽度为 0）即停止扫描，使尾部留在缓冲中等待其余字节到达。
fn complete_legacy_prefix_len(bytes: &[u8], char_width: fn(&[u8], usize) -> usize) -> usize {
    let mut index = 0;
    while index < bytes.len() {
        let width = char_width(bytes, index);
        if width == 0 {
            return index;
        }
        index += width;
    }

    bytes.len()
}

pub(super) fn has_incomplete_legacy_tail(bytes: &[u8]) -> bool {
    [
        gb18030_char_width,
        big5_char_width,
        shift_jis_char_width,
        euc_kr_char_width,
    ]
    .into_iter()
    .any(|char_width| complete_legacy_prefix_len(bytes, char_width) < bytes.len())
}

pub(super) fn gb18030_char_width(bytes: &[u8], index: usize) -> usize {
    let byte = bytes[index];
    if byte <= 0x7f {
        return 1;
    }
    if !matches!(byte, 0x81..=0xfe) {
        return 1;
    }

    let Some(second) = bytes.get(index + 1).copied() else {
        return 0;
    };
    if matches!(second, 0x40..=0x7e | 0x80..=0xfe) {
        return 2;
    }
    if !matches!(second, 0x30..=0x39) {
        return 1;
    }

    let Some(third) = bytes.get(index + 2).copied() else {
        return 0;
    };
    if !matches!(third, 0x81..=0xfe) {
        return 1;
    }

    let Some(fourth) = bytes.get(index + 3).copied() else {
        return 0;
    };
    if matches!(fourth, 0x30..=0x39) {
        4
    } else {
        1
    }
}

pub(super) fn big5_char_width(bytes: &[u8], index: usize) -> usize {
    let byte = bytes[index];
    if byte <= 0x7f {
        return 1;
    }
    if matches!(byte, 0x81..=0xfe) {
        return trail_width(
            bytes,
            index,
            |trail| matches!(trail, 0x40..=0x7e | 0xa1..=0xfe),
        );
    }
    1
}

pub(super) fn shift_jis_char_width(bytes: &[u8], index: usize) -> usize {
    let byte = bytes[index];
    if byte <= 0x7f || matches!(byte, 0xa1..=0xdf) {
        return 1;
    }
    if matches!(byte, 0x81..=0x9f | 0xe0..=0xfc) {
        return trail_width(
            bytes,
            index,
            |trail| matches!(trail, 0x40..=0x7e | 0x80..=0xfc),
        );
    }
    1
}

pub(super) fn euc_kr_char_width(bytes: &[u8], index: usize) -> usize {
    let byte = bytes[index];
    if byte <= 0x7f {
        return 1;
    }
    if matches!(byte, 0xa1..=0xfe) {
        return trail_width(bytes, index, |trail| matches!(trail, 0xa1..=0xfe));
    }
    1
}

pub(super) fn trail_width<F>(bytes: &[u8], index: usize, valid_trail: F) -> usize
where
    F: Fn(u8) -> bool,
{
    match bytes.get(index + 1).copied() {
        Some(trail) if valid_trail(trail) => 2,
        Some(_) => 1,
        None => 0,
    }
}

pub(super) fn encode_for_backend(text: String, codec: &CodecState) -> Vec<u8> {
    let encoding = active_encoding(codec)
        .map(|(encoding, _)| encoding)
        .unwrap_or(UTF_8);
    if encoding == UTF_8 {
        return text.into_bytes();
    }
    match encoding.encode(&text).0 {
        Cow::Borrowed(_) => text.into_bytes(),
        Cow::Owned(bytes) => bytes,
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(super) enum SerialPromptKind {
    None,
    /// 提示符行只含标记字符（`>`、`#`、`$`、`%`、`=>`、`>>>`、`<>`）。
    /// 错误波特率的 UART 偶尔会吐出单个可打印字节，因此单次出现只是弱证据；
    /// 由探测层通过多轮唤醒确认。
    Bare,
    /// 提示符行带有主机名或登录标签（`P>`、`router#`、`login:`）。
    /// 周围文本使其具有足够辨识度，可独立成立。
    Named,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct SerialSampleQuality {
    pub(super) confidence: f32,
    pub(super) strong_evidence: bool,
    /// 提示符证据与 `strong_evidence` 分开记录：两字节主机名提示符（`P>`）
    /// 虽低于所有按长度设定的文本启发阈值，但本身已有意义；裸标记则只是
    /// 需要反复确认的弱证据。
    pub(super) prompt: SerialPromptKind,
}

pub(super) fn analyze_serial_sample(sample: &[u8], encoding: Option<&str>) -> SerialSampleQuality {
    if sample.is_empty() {
        return SerialSampleQuality {
            confidence: 0.0,
            strong_evidence: false,
            prompt: SerialPromptKind::None,
        };
    }

    let mut codec = CodecState::new(encoding.map(ToOwned::to_owned), true);
    codec.raw_buffer.extend_from_slice(sample);
    let decoded = flush_decoded_backend_bytes_with_raw(&mut codec, RawBytesMode::Disabled);

    let mut chars = 0_usize;
    let mut printable = 0_usize;
    let mut replacement = 0_usize;
    let mut bad_control = 0_usize;
    for ch in decoded.data.chars() {
        chars += 1;
        if ch == '\u{fffd}' {
            replacement += 1;
        } else if is_terminal_char(ch) {
            printable += 1;
        } else {
            bad_control += 1;
        }
    }
    let chars = chars.max(1);

    let mut ascii_terminal = 0_usize;
    let mut bad_bytes = 0_usize;
    let mut terminal_markers = 0_usize;
    for byte in sample {
        if is_terminal_byte(*byte) {
            ascii_terminal += 1;
        }
        if matches!(*byte, 0x00 | 0xff) || *byte < 0x08 {
            bad_bytes += 1;
        }
        if matches!(
            *byte,
            b'\r' | b'\n' | b'\t' | 0x1b | b'<' | b'>' | b':' | b'$' | b'#'
        ) {
            terminal_markers += 1;
        }
    }

    let text = decoded.data.trim_end();
    let lower = text.to_ascii_lowercase();
    let mut human_chars = 0_usize;
    let mut structural_chars = 0_usize;
    for ch in text.chars() {
        if ch.is_alphanumeric()
            || matches!(
                ch,
                ' ' | '_' | '-' | '.' | '/' | '@' | '(' | ')' | '[' | ']'
            )
        {
            human_chars += 1;
        }
        if ch.is_whitespace() || ch.is_ascii_punctuation() {
            structural_chars += 1;
        }
    }

    let mut prompt = classify_serial_prompt(text);
    if prompt == SerialPromptKind::None && looks_like_login_prompt(&lower) {
        prompt = SerialPromptKind::Named;
    }
    let prompt_evidence = prompt != SerialPromptKind::None;
    let device_evidence = looks_like_network_device_console(&lower);
    let ansi_evidence = sample.len() >= SERIAL_MIN_DETECT_BYTES && decoded.data.contains("\x1b[");
    let newline_evidence = decoded.data.contains('\n') || decoded.data.contains('\r');
    let meaningful_chars = chars.saturating_sub(replacement + bad_control);
    let printable_ratio = printable as f32 / chars as f32;
    // 裸标记刻意不算强证据：单独出现时与错误波特率下的零散可打印字节无法区分，
    // 只有经过多轮有因果关联的唤醒后才具结论性。
    let strong_evidence = prompt == SerialPromptKind::Named
        || device_evidence
        || ansi_evidence
        || (newline_evidence
            && meaningful_chars >= SERIAL_MIN_DETECT_BYTES * 2
            && printable_ratio >= 0.72
            && human_chars >= 4);
    let has_text_structure = strong_evidence || (structural_chars >= 2 && human_chars >= 4);
    let prompt_bonus = if prompt_evidence { 0.20 } else { 0.0 };
    let device_hint_bonus = if device_evidence { 0.16 } else { 0.0 };
    let ansi_bonus = if ansi_evidence { 0.10 } else { 0.0 };
    let newline_bonus = if newline_evidence { 0.07 } else { 0.0 };
    let marker_bonus = ((terminal_markers as f32 / sample.len() as f32).min(0.20)) * 0.25;
    let length_bonus = ((sample.len() as f32 / 48.0).min(1.0)) * 0.07;
    let human_bonus = ((human_chars as f32 / chars as f32).min(0.70)) * 0.14;
    let mut score = (printable as f32 / chars as f32) * 0.34
        + (ascii_terminal as f32 / sample.len() as f32) * 0.22
        + decoded.confidence * 0.10
        + prompt_bonus
        + device_hint_bonus
        + ansi_bonus
        + newline_bonus
        + marker_bonus
        + length_bonus
        + human_bonus
        - (replacement as f32 / chars as f32) * 0.60
        - (bad_control as f32 / chars as f32) * 0.55
        - (bad_bytes as f32 / sample.len() as f32) * 0.55;

    // 只含标记的样本（可能被换行符或一对尖括号包住）属于弱证据：
    // 分数封顶在独立可靠阈值之下，交由探测层用多轮唤醒确认。
    let bare_prompt_only = prompt == SerialPromptKind::Bare
        && decoded.data.chars().all(|ch| {
            ch.is_whitespace() || is_bare_prompt_char(ch) || matches!(ch, '\u{0}' | '\u{7}' | '<')
        });
    if bare_prompt_only {
        score = score.min(SERIAL_BARE_PROMPT_SAMPLE_SCORE);
    } else if sample.len() < SERIAL_MIN_DETECT_BYTES && !prompt_evidence {
        score = score.min(0.35);
    } else if !has_text_structure && sample.len() < 32 {
        // 错误波特率下常出现一小段可打印字节，因此要求具备提示符/换行/ANSI 结构
        // 或更长的独立文本样本。
        score = score.min(0.48);
    }

    SerialSampleQuality {
        confidence: score.clamp(0.0, 1.0),
        strong_evidence,
        prompt,
    }
}

fn is_terminal_char(ch: char) -> bool {
    !ch.is_control() || is_allowed_terminal_control(ch)
}

/// 真实控制台输出中的结构字符（提示符、换行、ANSI 转义）。
/// 两条评分路径共用，保证对同一证据的权重一致。
fn is_terminal_marker_char(ch: char) -> bool {
    matches!(
        ch,
        '\r' | '\n' | '\t' | '\x1b' | '<' | '>' | ':' | '$' | '#'
    )
}

fn is_allowed_terminal_control(ch: char) -> bool {
    matches!(ch, '\r' | '\n' | '\t' | '\x1b' | '\x08' | '\x07')
}

fn is_terminal_byte(byte: u8) -> bool {
    matches!(
        byte,
        b'\r' | b'\n' | b'\t' | 0x1b | 0x08 | 0x07 | 0x20..=0x7e
    )
}

fn classify_serial_prompt(text: &str) -> SerialPromptKind {
    let line = text
        .lines()
        .next_back()
        .unwrap_or(text)
        .trim_matches(['\u{0}', '\u{7}'])
        .trim();
    if line.is_empty() {
        return SerialPromptKind::None;
    }
    if is_bare_prompt_line(line) {
        return SerialPromptKind::Bare;
    }
    if line.len() < 2 {
        return SerialPromptKind::None;
    }
    let body = line.trim_end_matches(['>', '#', '$', '%', ':', ']', ')']);
    let body_chars = body.chars().filter(|ch| ch.is_alphanumeric()).count();
    let body_ascii_chars = body.chars().filter(|ch| ch.is_ascii_alphanumeric()).count();
    let named = if line.starts_with('<') && line.ends_with('>') {
        body_ascii_chars >= 1
    } else {
        match line.chars().next_back() {
            // 单字符主机名（"P>"、"p#"）是合法控制台提示符。主体必须含 ASCII：
            // 单个 CJK 字符后接 `>` 更可能是错误波特率下的字节噪声而非主机名。
            Some('>' | '#' | '$' | '%') => {
                if body.chars().count() == 1 {
                    body_ascii_chars == 1
                } else {
                    body_chars >= 2 && body_ascii_chars >= 1
                }
            }
            Some(']' | ')') => body_chars >= 2 && (line.contains('[') || line.contains('(')),
            Some(':') => body_chars >= 3,
            _ => false,
        }
    };
    if named {
        SerialPromptKind::Named
    } else {
        SerialPromptKind::None
    }
}

fn is_bare_prompt_line(line: &str) -> bool {
    // 尖括号包裹的行属于 `<host>` 提示符家族；裸 `<>` 是空主机名。
    // 先剥掉一层包裹再检查标记内容。
    if let Some(inner) = line
        .strip_prefix('<')
        .and_then(|rest| rest.strip_suffix('>'))
    {
        return inner.is_empty() || inner.chars().all(is_bare_prompt_char);
    }
    !line.is_empty() && line.chars().all(is_bare_prompt_char)
}

fn is_bare_prompt_char(ch: char) -> bool {
    matches!(ch, '>' | '#' | '$' | '%' | '=')
}

fn looks_like_login_prompt(lower: &str) -> bool {
    lower.contains("login:")
        || lower.contains("username:")
        || lower.contains("password:")
        || lower.contains("press return")
        || lower.contains("press enter")
}

fn looks_like_network_device_console(lower: &str) -> bool {
    // "login:" 类提示符已由 looks_like_login_prompt 覆盖；此处再保留裸 "login"
    // 会重复计算同一证据。
    [
        "console",
        "user access verification",
        "escape character",
        "router",
        "switch",
        "firewall",
        "ap>",
        "ap#",
        "junos",
        "cisco",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

#[cfg(test)]
mod tests {
    use super::{
        analyze_serial_sample, decode_backend_bytes_with_raw, RawBytesMode, SerialPromptKind,
    };
    use encoding_rs::Encoding;

    use super::ConnectionReadResult;
    use crate::terminal::internal::core::{CodecState, DETECTION_SAMPLE_MAX_BYTES};

    fn decode_backend_bytes(bytes: &[u8], codec: &mut CodecState) -> ConnectionReadResult {
        super::decode_backend_bytes_with_raw(bytes, codec, RawBytesMode::Armed)
    }

    fn locked_gbk_codec() -> (CodecState, Vec<u8>) {
        let mut codec = CodecState::new(None, true);
        let seed = "中文命令提示> 中文命令提示# ".repeat(12);
        let (bytes, _, _) = encoding_rs::GBK.encode(&seed);
        let result = decode_backend_bytes(&bytes, &mut codec);
        assert!(codec.detected_encoding.is_some());
        (codec, result.raw_bytes)
    }

    #[test]
    fn incomplete_multibyte_tails_survive_chunk_splits() {
        let mut gbk = CodecState::new(None, true);
        let (bytes, _, _) = Encoding::for_label(b"gb18030").unwrap().encode("你好");
        let bytes = bytes.as_ref();
        assert!(decode_backend_bytes(&bytes[..3], &mut gbk).data.is_empty());
        let second = decode_backend_bytes(&bytes[3..], &mut gbk);
        assert_eq!(
            (second.data.as_str(), second.raw_bytes.as_slice()),
            ("你好", bytes)
        );

        let mut utf8 = CodecState::new(None, true);
        let sample = "inspection 检测\r\n";
        let split = sample.find("检").unwrap() + 2;
        let first = decode_backend_bytes(&sample.as_bytes()[..split], &mut utf8);
        let rest = decode_backend_bytes(&sample.as_bytes()[split..], &mut utf8);
        assert_eq!(format!("{}{}", first.data, rest.data), sample);
        assert!(utf8.pending_tail.is_empty() && utf8.raw_buffer.is_empty());
    }

    #[test]
    fn small_gbk_chunk_decodes_immediately_and_medium_sample_locks() {
        let mut small = CodecState::new(None, true);
        let (short, _, _) = encoding_rs::GBK.encode("中文");
        let decoded = decode_backend_bytes(short.as_ref(), &mut small);
        assert_eq!(
            (decoded.data.as_str(), small.detected_encoding.is_none()),
            ("中文", true)
        );

        let mut medium = CodecState::new(None, true);
        let sample = "中文命令提示> 中文命令提示# 中文命令提示$ ".repeat(3);
        let (bytes, _, _) = encoding_rs::GBK.encode(&sample);
        assert_eq!(decode_backend_bytes(&bytes, &mut medium).data, sample);
        assert!(matches!(
            medium.detected_encoding.as_deref(),
            Some("gbk" | "gb18030")
        ));
    }

    #[test]
    fn oversized_sample_falls_back_to_fresh_decode() {
        // 超过检测窗口的块只对前缀评分，因此投递阶段必须自行解码整块。
        let mut codec = CodecState::new(None, true);
        let sample = "状态正常接口已连接".repeat(600);
        let (encoded, _, _) = Encoding::for_label(b"gb18030")
            .expect("gb18030")
            .encode(&sample);
        assert!(encoded.len() > DETECTION_SAMPLE_MAX_BYTES);

        let decoded = decode_backend_bytes(encoded.as_ref(), &mut codec);

        let (expected, _, _) = encoding_rs::GB18030.decode(encoded.as_ref());
        assert_eq!(decoded.data, expected.as_ref());
    }

    #[test]
    fn manual_multibyte_streams_round_trip_at_every_boundary() {
        for (label, text) in [
            ("gb18030", "设备𠀀正常"),
            ("big5", "網路設備"),
            ("shift_jis", "接続テスト"),
            ("euc-kr", "연결 상태"),
            ("utf-8", "终端🌐"),
        ] {
            let encoding = Encoding::for_label(label.as_bytes()).unwrap();
            let (bytes, _, errors) = encoding.encode(text);
            assert!(!errors);
            for width in 1..=bytes.len() {
                let mut codec = CodecState::new(Some(label.into()), true);
                let mut output = String::new();
                let mut raw = Vec::new();
                for part in bytes.chunks(width) {
                    let result = decode_backend_bytes(part, &mut codec);
                    output.push_str(&result.data);
                    raw.extend(result.raw_bytes);
                }
                assert_eq!(output, text, "{label} width {width}");
                assert_eq!(raw.as_slice(), bytes.as_ref());
            }
        }
    }

    #[test]
    fn codec_backend_and_realtime_setters_clear_stale_detection() {
        let mut codec = CodecState::new(None, true);
        codec.detected_encoding = Some("gb18030".into());
        codec.set_realtime_detection(false);
        assert!(codec.detected_encoding.is_none() && !codec.realtime_detection_enabled);
        codec.set_backend_encoding("gbk");
        assert_eq!(codec.backend_encoding.as_deref(), Some("gbk"));
        codec.clear_backend_encoding();
        assert!(codec.backend_encoding.is_none());
    }

    #[test]
    fn serial_prompt_scoring_separates_named_bare_and_noise() {
        use SerialPromptKind as K;
        let cases: &[(&[u8], K, bool, bool)] = &[
            (b"router#\r\n", K::Named, true, true),
            (b"P>", K::Named, true, true),
            (b">", K::Bare, false, false),
            (b"=>", K::Bare, false, false),
            (b"\x00P\x00>", K::None, false, false),
            (b"\x01\x03\n", K::None, false, false),
            (b"abcd", K::None, false, false),
        ];
        for &(bytes, kind, strong, reliable) in cases {
            let q = analyze_serial_sample(bytes, None);
            assert_eq!(
                (q.prompt, q.strong_evidence, q.confidence >= 0.52),
                (kind, strong, reliable)
            );
        }
        assert_eq!(
            analyze_serial_sample(&[0xc4, 0xe3, b'>'], Some("gbk")).prompt,
            K::None
        );
        assert!(analyze_serial_sample(b"\x00\x00P>", None).confidence < 0.52);
        let ansi = analyze_serial_sample(b"\x1b[32mready\x1b[0m\r\n", None);
        assert!(ansi.strong_evidence && ansi.confidence >= 0.52);
    }

    #[test]
    fn raw_bytes_modes_select_only_requested_payloads() {
        let plain = b"plain output\r\n";
        let trigger = b"::TRZSZ:TRANSFER:xyz";
        for (mode, input, keep) in [
            (RawBytesMode::Disabled, plain.as_slice(), false),
            (RawBytesMode::Detect, plain.as_slice(), false),
            (RawBytesMode::Detect, trigger.as_slice(), true),
            (RawBytesMode::Armed, plain.as_slice(), true),
        ] {
            let got = decode_backend_bytes_with_raw(input, &mut CodecState::new(None, true), mode);
            assert_eq!(got.raw_bytes.len(), if keep { input.len() } else { 0 });
        }
    }

    #[test]
    fn accumulated_evidence_locks_without_redelivery_and_clears_history() {
        let mut codec = CodecState::new(None, true);
        let line = "接口状态正常\r\n";
        let (encoded, _, _) = encoding_rs::GBK.encode(line);
        let mut locked = false;
        for _ in 0..12 {
            let decoded = decode_backend_bytes(encoded.as_ref(), &mut codec);
            assert_eq!(decoded.data, line);
            assert_eq!(decode_backend_bytes(b"up\r\n", &mut codec).data, "up\r\n");
            if codec.detected_encoding.is_some() {
                locked = true;
                assert!(codec.detection_history.is_empty());
            }
        }
        assert!(locked);
        assert!(matches!(
            codec.detected_encoding.as_deref(),
            Some("gbk" | "gb18030")
        ));
    }

    #[test]
    fn short_big5_traditional_sample_is_arbitrated_to_big5() {
        // 繁体 Big5 短样本按 GB18030 解码同样落在合法 CJK 区块，评分近平局；
        // 统计仲裁应把胜者判给 Big5。
        let sample = "繁體中文資訊網路".repeat(2);
        let (encoded, _, _) = Encoding::for_label(b"big5").expect("big5").encode(&sample);

        let encoding = super::select_detected_encoding_with_decode(encoded.as_ref()).0;

        assert_eq!(encoding, encoding_rs::BIG5);
    }

    #[test]
    fn ascii_chunks_do_not_reset_consecutive_decode_errors() {
        let (mut codec, _) = locked_gbk_codec();
        for (expected_errors, should_unlock) in [(1, false), (2, false), (3, true)] {
            decode_backend_bytes(&[0xff, 0xff], &mut codec);
            decode_backend_bytes(b"display interface brief\r\n", &mut codec);
            assert_eq!(codec.consecutive_errors, expected_errors);
            assert_eq!(codec.detected_encoding.is_none(), should_unlock);
        }
    }

    #[test]
    fn baud_redetect_reset_drops_stale_detection_state() {
        let (mut codec, sample) = locked_gbk_codec();
        decode_backend_bytes(&[0xff, 0xff], &mut codec);
        assert_eq!(codec.consecutive_errors, 1);
        codec.reset_detection_for_baud_redetect();
        assert!(codec.detected_encoding.is_none() && codec.detected_encoding_handle.is_none());
        assert_eq!(
            (codec.detected_confidence, codec.consecutive_errors),
            (0.0, 0)
        );
        assert!(codec.detection_history.is_empty());
        assert_eq!(decode_backend_bytes(&sample, &mut codec).encoding, "gbk");
    }

    #[test]
    fn strong_utf8_sample_replaces_legacy_even_when_split() {
        let mut codec = CodecState::new(None, true);
        let seed = "中文命令提示> ".repeat(16);
        let (legacy, _, _) = encoding_rs::GBK.encode(&seed);
        decode_backend_bytes(&legacy, &mut codec);
        assert!(codec.detected_encoding.is_some());
        let utf8 = "检测\r\n";
        assert!(decode_backend_bytes(&utf8.as_bytes()[..2], &mut codec)
            .data
            .is_empty());
        let second = decode_backend_bytes(&utf8.as_bytes()[2..], &mut codec);
        assert_eq!(
            (second.data.as_str(), second.encoding.as_str()),
            (utf8, "utf-8")
        );
        assert_eq!(codec.detected_encoding.as_deref(), Some("utf-8"));
        assert!(codec.pending_tail.is_empty());
    }
}
