use std::collections::VecDeque;
use std::io::Write as _;

use base64::{engine::general_purpose::STANDARD_NO_PAD, write::EncoderStringWriter};
use tauri::{AppHandle, Manager};

use crate::{
    state::AppState,
    terminal::{
        api::dto::TerminalSessionChannelPayload,
        internal::{
            codec::{contains_trzsz_trigger, flush_decoded_backend_bytes_with_raw, RawBytesMode},
            core::{
                CodecState, TerminalWorkingDirectoryEvent, OUTPUT_FLUSH_MAX_BYTES,
                REPLAY_CACHE_MAX_BYTES,
            },
            osc::extract_working_directories,
        },
    },
};

/// 尾块合并的尺寸上限：低波特率下输出以每秒数百个几字节小块到达，逐块入缓存
/// 会把分配/记账开销放大数十倍；同编码的纯文本小块直接追加进尾块。超过上限
/// 另起新块，保持裁剪与回放批次的粒度有界。
const CACHE_CHUNK_MERGE_MAX_BYTES: usize = 32 * 1024;

#[derive(Clone)]
struct CachedOutputChunk {
    start_offset: usize,
    end_offset: usize,
    encoding: String,
    data: String,
    raw_bytes: Vec<u8>,
}

impl CachedOutputChunk {
    fn cached_bytes(&self) -> usize {
        self.data.len() + self.raw_bytes.len()
    }

    /// 就地裁掉块首 `trim_index` 字节的文本，返回被移除的 raw bytes 数（用于
    /// cache_bytes 记账）。raw bytes 与文本等长时按比例同步裁剪；不等长说明
    /// 文本经过重编码、字节坐标已无法对应，整体丢弃 raw，避免把错位字节当作
    /// 原始输出交付。
    fn trim_prefix(&mut self, trim_index: usize) -> usize {
        let raw_aligned = !self.raw_bytes.is_empty() && self.raw_bytes.len() == self.data.len();
        let removed_raw_bytes = if self.raw_bytes.is_empty() {
            0
        } else if raw_aligned {
            trim_index
        } else {
            self.raw_bytes.len()
        };
        self.data.drain(..trim_index);
        if raw_aligned {
            self.raw_bytes.drain(..trim_index);
        } else {
            self.raw_bytes.clear();
        }
        self.start_offset += trim_index;
        removed_raw_bytes
    }
}

pub(super) struct SessionDeliveryState {
    pub(super) connection_id: String,
    pub(super) raw_bytes_supported: bool,
    pub(super) active_channel_id: Option<u64>,
    // 原始字节模式属于会话，后台暂时脱离通道时仍需保留后续传输块。
    pub(super) raw_output_enabled: bool,
    pub(super) last_input_sequence: Option<u64>,
    base_offset: usize,
    pub(super) delivered_offset: usize,
    pub(super) next_offset: usize,
    cache: VecDeque<CachedOutputChunk>,
    cache_bytes: usize,
    /// 首个可能仍含未投递字节的缓存块下标；之前的块均已完整投递，发送扫描时跳过。
    delivery_cursor: usize,
}

impl SessionDeliveryState {
    pub(super) fn new(connection_id: String, raw_bytes_supported: bool) -> Self {
        Self {
            connection_id,
            raw_bytes_supported,
            active_channel_id: None,
            raw_output_enabled: false,
            last_input_sequence: None,
            base_offset: 0,
            delivered_offset: 0,
            next_offset: 0,
            cache: VecDeque::new(),
            cache_bytes: 0,
            delivery_cursor: 0,
        }
    }

    // 状态事件与输出 Channel 独立到达。保留未投递文本及最近一批在途文本，
    // 前端按 UTF-8 字节游标去重。总量受回放缓存上限约束。
    pub(super) fn final_output(&self) -> Option<crate::terminal::api::dto::FinalTerminalOutput> {
        if self.next_offset == 0 || self.raw_output_enabled {
            return None;
        }
        // SSH 原始传输块不能绕过 trzsz 作为文本补发，也不能泄漏到状态事件。
        let text_start = self
            .cache
            .iter()
            .rev()
            .find(|chunk| !chunk.raw_bytes.is_empty())
            .map_or(self.base_offset, |chunk| chunk.end_offset);
        let start = self
            .delivered_offset
            .min(self.next_offset.saturating_sub(OUTPUT_FLUSH_MAX_BYTES))
            .max(text_start);
        let mut data = String::with_capacity(self.next_offset.saturating_sub(start));
        for chunk in self.cache.iter().filter(|chunk| chunk.end_offset > start) {
            let index =
                previous_char_boundary(&chunk.data, start.saturating_sub(chunk.start_offset));
            data.push_str(&chunk.data[index..]);
        }
        (!data.is_empty()).then(|| crate::terminal::api::dto::FinalTerminalOutput {
            start_offset: self.next_offset - data.len(),
            end_offset: self.next_offset,
            data,
        })
    }

    fn mark_delivered(&mut self, end_offset: usize) {
        self.delivered_offset = end_offset;
        // 终态事件只需补发最近一批在途文本。整块释放，避免每次按键都搬移缓存。
        let cutoff = end_offset.saturating_sub(OUTPUT_FLUSH_MAX_BYTES);
        while self
            .cache
            .front()
            .is_some_and(|chunk| chunk.end_offset <= cutoff)
        {
            let chunk = self.cache.pop_front().unwrap();
            self.cache_bytes -= chunk.cached_bytes();
            self.base_offset = chunk.end_offset;
            self.delivery_cursor = self.delivery_cursor.saturating_sub(1);
        }
    }

    fn sync_delivery_cursor(&mut self) {
        while self
            .cache
            .get(self.delivery_cursor)
            .is_some_and(|chunk| chunk.end_offset <= self.delivered_offset)
        {
            self.delivery_cursor += 1;
        }
    }

    /// 与 `push_cached_output` 的保留条件保持一致，让 codec 只复制缓存真正会保留的
    /// 原始字节：raw 通道已武装，或块携带会武装该通道的 trzsz 触发序列。
    pub(super) fn raw_bytes_mode(&self) -> RawBytesMode {
        if !self.raw_bytes_supported {
            RawBytesMode::Disabled
        } else if self.raw_output_enabled {
            RawBytesMode::Armed
        } else {
            RawBytesMode::Detect
        }
    }

    fn push_cached_output(&mut self, data: String, encoding: String, raw_bytes: Option<Vec<u8>>) {
        let raw_bytes = raw_bytes.unwrap_or_default();
        let preserve_raw_bytes = self.raw_bytes_supported
            && (self.raw_output_enabled || contains_trzsz_trigger(&raw_bytes));
        if preserve_raw_bytes {
            self.raw_output_enabled = true;
        }
        let cached_bytes = data.len()
            + if preserve_raw_bytes {
                raw_bytes.len()
            } else {
                0
            };
        let end_offset = self.next_offset + data.len();

        // 合并条件：双方都不携带 raw bytes（trzsz/raw 模式下的块必须保持字节级
        // 边界）且编码一致。raw 通道一旦武装，之后的块都会保留 raw bytes，自然
        // 落到独立入缓存的分支。
        let merge_into_tail = !preserve_raw_bytes
            && self.cache.back().is_some_and(|tail| {
                tail.raw_bytes.is_empty()
                    && tail.encoding == encoding
                    && tail.data.len() + data.len() <= CACHE_CHUNK_MERGE_MAX_BYTES
            });
        if merge_into_tail {
            let tail_index = self.cache.len() - 1;
            let tail = self.cache.back_mut().expect("tail chunk must exist");
            tail.data.push_str(&data);
            tail.end_offset = end_offset;
            // 尾块若已完全交付，游标可能已越过它；合并后它重新包含未交付字节，
            // 必须把游标退回尾块，否则追加的数据会被 emit 扫描永久跳过。
            self.delivery_cursor = self.delivery_cursor.min(tail_index);
        } else {
            self.cache.push_back(CachedOutputChunk {
                start_offset: self.next_offset,
                end_offset,
                encoding,
                data,
                raw_bytes: if preserve_raw_bytes {
                    raw_bytes
                } else {
                    Vec::new()
                },
            });
        }
        self.next_offset = end_offset;
        self.cache_bytes += cached_bytes;
        prune_terminal_replay_cache_bytes(self);
    }
}

pub(super) fn flush_terminal_output(
    app: &AppHandle,
    session_id: &str,
    codec: &mut CodecState,
    delivery: &mut SessionDeliveryState,
) {
    let tail = flush_decoded_backend_bytes_with_raw(codec, delivery.raw_bytes_mode());
    if !tail.data.is_empty() {
        emit_terminal_data(
            app,
            session_id,
            delivery,
            tail.data,
            tail.encoding,
            Some(tail.raw_bytes),
        );
    }
    drain_live_output(app, session_id, delivery);
}

pub(super) fn emit_terminal_data(
    app: &AppHandle,
    session_id: &str,
    delivery: &mut SessionDeliveryState,
    data: String,
    encoding: String,
    raw_bytes: Option<Vec<u8>>,
) {
    if data.is_empty() {
        return;
    }

    for directory in extract_working_directories(&data) {
        let _ = crate::terminal::events::emit_terminal_event(
            app,
            "session.working_directory",
            TerminalWorkingDirectoryEvent {
                session_id: session_id.to_string(),
                path: directory.path,
            },
        );
    }
    delivery.push_cached_output(data, encoding, raw_bytes);
    // 输出不攒批：数据进缓存后由会话循环在同一回合内立即冲刷。
}

pub(super) fn should_flush_live_output(delivery: &SessionDeliveryState) -> bool {
    delivery.active_channel_id.is_some() && delivery.delivered_offset < delivery.next_offset
}

pub(super) fn flush_output_batch(
    app: &AppHandle,
    session_id: &str,
    delivery: &mut SessionDeliveryState,
) {
    let Some(channel_id) = delivery.active_channel_id else {
        return;
    };
    if delivery.delivered_offset >= delivery.next_offset {
        return;
    }
    if !emit_output_batch(
        app,
        session_id,
        delivery,
        channel_id,
        OUTPUT_FLUSH_MAX_BYTES,
    ) {
        // 发送快照取出后可能已有新订阅加入同一通道，下一轮应向它重试。
        if app
            .state::<AppState>()
            .terminal
            .active_session_channel(session_id)
            != Some(channel_id)
        {
            delivery.active_channel_id = None;
        }
    }
}

// 关闭、编码切换等边界必须同步排空旧模式下的剩余输出。
pub(super) fn drain_live_output(
    app: &AppHandle,
    session_id: &str,
    delivery: &mut SessionDeliveryState,
) {
    while should_flush_live_output(delivery) {
        flush_output_batch(app, session_id, delivery);
    }
}

/// 回放缓存的字节硬上限。裁剪保留最新尾部，让重新挂载的前端看到最近的若干屏；
/// 行数裁剪由前端 scrollback（xterm 写入时自行按行数截断）承担，后端不再重复
/// 维护行计数。
fn prune_terminal_replay_cache_bytes(delivery: &mut SessionDeliveryState) {
    while delivery.cache_bytes > REPLAY_CACHE_MAX_BYTES {
        let Some(mut chunk) = delivery.cache.pop_front() else {
            delivery.cache_bytes = 0;
            delivery.delivery_cursor = 0;
            delivery.base_offset = delivery.next_offset;
            delivery.delivered_offset = delivery.base_offset;
            return;
        };
        delivery.delivery_cursor = delivery.delivery_cursor.saturating_sub(1);

        let excess = delivery.cache_bytes - REPLAY_CACHE_MAX_BYTES;
        let chunk_bytes = chunk.cached_bytes();
        let trim_index = previous_char_boundary(&chunk.data, excess.min(chunk.data.len()));
        if chunk_bytes <= excess || trim_index == 0 || trim_index == chunk.data.len() {
            // 必须整块移除才能降到上限以下（或裁剪点落在开头多字节字符内部）。
            delivery.cache_bytes = delivery.cache_bytes.saturating_sub(chunk_bytes);
            delivery.base_offset = chunk.end_offset;
            continue;
        }

        let removed_raw_bytes = chunk.trim_prefix(trim_index);
        delivery.cache_bytes = delivery
            .cache_bytes
            .saturating_sub(trim_index + removed_raw_bytes);
        delivery.base_offset = chunk.start_offset;
        delivery.cache.push_front(chunk);
    }

    if delivery.cache.is_empty() {
        delivery.base_offset = delivery.next_offset;
        delivery.delivery_cursor = 0;
    }
    if delivery.delivered_offset < delivery.base_offset {
        delivery.delivered_offset = delivery.base_offset;
    }
}

fn emit_output_batch(
    app: &AppHandle,
    session_id: &str,
    delivery: &mut SessionDeliveryState,
    channel_id: u64,
    max_bytes: usize,
) -> bool {
    let Some(batch) = plan_output_batch(delivery, channel_id, max_bytes) else {
        return false;
    };

    let end_offset = batch.end_offset();
    let payload = match batch {
        OutputBatch::Text {
            data, start_offset, ..
        } => TerminalSessionChannelPayload::Text {
            connection_id: delivery.connection_id.clone(),
            session_id: session_id.to_string(),
            channel_id,
            data,
            start_offset,
            end_offset,
        },
        OutputBatch::RawBytes {
            data_base64,
            encoding,
            start_offset,
            ..
        } => TerminalSessionChannelPayload::Bytes {
            connection_id: delivery.connection_id.clone(),
            session_id: session_id.to_string(),
            channel_id,
            data_base64,
            encoding,
            start_offset,
            end_offset,
        },
    };
    let delivered = app
        .state::<AppState>()
        .terminal
        .send_terminal_output(session_id, payload);
    if delivered == 0 {
        log::trace!(target: "terminal.delivery", "terminal output for session '{session_id}' had no channel subscribers");
    }
    let emitted = delivered > 0;
    if emitted {
        delivery.mark_delivered(end_offset);
    }
    emitted
}

/// 规划好的一批输出。`RawBytes` 始终携带后端收到的原始字节；重编码文本绝不冒充
/// 原始字节，因为前端会把 `Bytes` 载荷直接交给二进制消费者（trzsz）。
enum OutputBatch {
    Text {
        data: String,
        start_offset: usize,
        end_offset: usize,
    },
    RawBytes {
        data_base64: String,
        encoding: String,
        start_offset: usize,
        end_offset: usize,
    },
}

impl OutputBatch {
    fn end_offset(&self) -> usize {
        match self {
            Self::Text { end_offset, .. } | Self::RawBytes { end_offset, .. } => *end_offset,
        }
    }
}

fn plan_output_batch(
    delivery: &mut SessionDeliveryState,
    channel_id: u64,
    max_bytes: usize,
) -> Option<OutputBatch> {
    if delivery.delivered_offset >= delivery.next_offset {
        return None;
    }

    delivery.sync_delivery_cursor();
    // 偏移以字节计，但过期游标可能指向多字节字符内部（如回放缓存裁剪后）；
    // 切片前先丢掉残缺字符部分，把游标对齐到字符边界。
    if let Some(chunk) = delivery.cache.get(delivery.delivery_cursor) {
        let local = delivery.delivered_offset.saturating_sub(chunk.start_offset);
        let aligned = next_char_boundary(&chunk.data, local);
        if aligned > local {
            delivery.delivered_offset = chunk.start_offset + aligned;
        }
    }
    let start_offset = delivery.delivered_offset;
    if delivery.raw_output_enabled && delivery.active_channel_id == Some(channel_id) {
        plan_raw_output_batch(delivery, start_offset, max_bytes)
    } else {
        plan_text_output_batch(delivery, start_offset, max_bytes)
    }
}

fn plan_text_output_batch(
    delivery: &SessionDeliveryState,
    start_offset: usize,
    max_bytes: usize,
) -> Option<OutputBatch> {
    let mut payload = String::with_capacity(
        delivery
            .next_offset
            .saturating_sub(start_offset)
            .min(max_bytes),
    );
    let mut end_offset = start_offset;

    for chunk in delivery.cache.iter().skip(delivery.delivery_cursor) {
        if chunk.end_offset <= end_offset {
            continue;
        }
        let local_start =
            next_char_boundary(&chunk.data, end_offset.saturating_sub(chunk.start_offset));
        if local_start >= chunk.data.len() {
            continue;
        }
        let remaining = max_bytes.saturating_sub(payload.len());
        if remaining == 0 {
            break;
        }
        let local_end = previous_char_boundary(
            &chunk.data,
            std::cmp::min(chunk.data.len(), local_start + remaining),
        );
        if local_end <= local_start {
            break;
        }
        payload.push_str(&chunk.data[local_start..local_end]);
        end_offset += local_end - local_start;
        if payload.len() >= max_bytes {
            break;
        }
    }

    if payload.is_empty() {
        return None;
    }
    Some(OutputBatch::Text {
        data: payload,
        start_offset,
        end_offset,
    })
}

/// raw 模式组批。批次边界始终对齐块边界，使载荷是后端收到的原始字节切片的拼接；
/// 单个超过 `max_bytes` 的块也整块发出（上限只是软性组批提示，不值得为此破坏二进制流）。
///
/// 无法提供精确原始字节的块（进入 raw 模式前已部分投递，或原始字节被回放缓存裁剪丢弃）
/// 改以 `Text` 批次投递；文本段在遇到下一个可携带原始字节的块之前停止，
/// 避免传输字节混入解码文本载荷。
fn plan_raw_output_batch(
    delivery: &SessionDeliveryState,
    start_offset: usize,
    max_bytes: usize,
) -> Option<OutputBatch> {
    let mut raw_len = 0_usize;
    let mut raw_encoder = None;
    let mut text: Option<String> = None;
    let mut end_offset = start_offset;
    let mut encoding: Option<&str> = None;

    for chunk in delivery.cache.iter().skip(delivery.delivery_cursor) {
        if chunk.end_offset <= end_offset {
            continue;
        }
        // `start_offset` 已按字符边界对齐且各块区间连续，因此只有首个块可能被部分消费。
        let local_start = end_offset.saturating_sub(chunk.start_offset);
        if local_start >= chunk.data.len() {
            continue;
        }
        let exact_raw_available = local_start == 0 && !chunk.raw_bytes.is_empty();
        if exact_raw_available {
            if text.is_some() {
                break;
            }
            // 每个 IPC 批次只能携带一种编码。
            if encoding.is_some_and(|name| name != chunk.encoding.as_str())
                || (raw_len > 0 && raw_len.saturating_add(chunk.raw_bytes.len()) > max_bytes)
            {
                break;
            }
            // 分块流式编码由 base64 的 EncoderStringWriter 承担（内部已处理
            // 跨 write 的三字节分组），不再手写 carry 状态机。
            raw_encoder
                .get_or_insert_with(|| EncoderStringWriter::new(&STANDARD_NO_PAD))
                .write_all(&chunk.raw_bytes)
                .expect("base64 encoding into a String cannot fail");
            raw_len += chunk.raw_bytes.len();
            end_offset = chunk.end_offset;
            encoding = Some(chunk.encoding.as_str());
        } else {
            if raw_len > 0 {
                break;
            }
            let buffer = text.get_or_insert_with(|| {
                String::with_capacity(
                    delivery
                        .next_offset
                        .saturating_sub(start_offset)
                        .min(max_bytes),
                )
            });
            let remaining = max_bytes.saturating_sub(buffer.len());
            if remaining == 0 {
                break;
            }
            let local_end = previous_char_boundary(
                &chunk.data,
                std::cmp::min(chunk.data.len(), local_start + remaining),
            );
            if local_end <= local_start {
                break;
            }
            buffer.push_str(&chunk.data[local_start..local_end]);
            end_offset += local_end - local_start;
        }
    }

    if raw_len > 0 {
        let raw_encoder = raw_encoder?;
        return Some(OutputBatch::RawBytes {
            data_base64: raw_encoder.into_inner(),
            encoding: encoding?.to_owned(),
            start_offset,
            end_offset,
        });
    }
    text.filter(|text| !text.is_empty())
        .map(|data| OutputBatch::Text {
            data,
            start_offset,
            end_offset,
        })
}

fn previous_char_boundary(text: &str, mut index: usize) -> usize {
    index = index.min(text.len());
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn next_char_boundary(text: &str, mut index: usize) -> usize {
    index = index.min(text.len());
    while index < text.len() && !text.is_char_boundary(index) {
        index += 1;
    }
    index
}

#[cfg(test)]
mod tests {
    use super::{
        next_char_boundary, plan_output_batch, previous_char_boundary, OutputBatch,
        SessionDeliveryState, REPLAY_CACHE_MAX_BYTES,
    };
    use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine as _};

    fn delivery() -> SessionDeliveryState {
        SessionDeliveryState::new("connection".into(), false)
    }

    fn raw_delivery() -> SessionDeliveryState {
        let mut state = SessionDeliveryState::new("connection".into(), true);
        state.raw_output_enabled = true;
        state.active_channel_id = Some(7);
        state
    }

    fn text_batch(state: &mut SessionDeliveryState, max: usize) -> (String, usize, usize) {
        match plan_output_batch(state, 7, max) {
            Some(OutputBatch::Text {
                data,
                start_offset,
                end_offset,
            }) => (data, start_offset, end_offset),
            _ => panic!("expected text batch"),
        }
    }

    fn raw_batch(state: &mut SessionDeliveryState, max: usize) -> (Vec<u8>, String, usize, usize) {
        match plan_output_batch(state, 7, max) {
            Some(OutputBatch::RawBytes {
                data_base64,
                encoding,
                start_offset,
                end_offset,
            }) => (
                STANDARD_NO_PAD.decode(data_base64).unwrap(),
                encoding,
                start_offset,
                end_offset,
            ),
            _ => panic!("expected raw batch"),
        }
    }

    #[test]
    fn final_output_covers_text_tail_and_skips_binary_transfers() {
        let mut state = delivery();
        assert!(state.final_output().is_none());
        state.push_cached_output("old中".into(), "utf-8".into(), None);
        let sent_all = state.final_output().unwrap();
        assert_eq!(
            (sent_all.start_offset, sent_all.data.as_str()),
            (0, "old中")
        );

        let mut raw = raw_delivery();
        raw.push_cached_output("binary".into(), "utf-8".into(), Some(vec![1, 2]));
        assert!(raw.final_output().is_none());
        raw.raw_output_enabled = false;
        raw.push_cached_output("done".into(), "utf-8".into(), None);
        let tail = raw.final_output().unwrap();
        assert_eq!(
            (tail.start_offset, tail.end_offset, tail.data.as_str()),
            (6, 10, "done")
        );
    }

    #[test]
    fn cache_retains_only_recent_tail_and_tracks_delivered_cursor() {
        let mut state = delivery();
        let size = super::OUTPUT_FLUSH_MAX_BYTES;
        for _ in 0..8 {
            state.push_cached_output("X".repeat(size), "utf-8".into(), None);
            state.mark_delivered(state.next_offset);
        }
        assert_eq!(state.cache_bytes, size);

        let mut capped = delivery();
        capped.push_cached_output(
            "y".repeat(REPLAY_CACHE_MAX_BYTES + 1024),
            "utf-8".into(),
            None,
        );
        assert_eq!(capped.cache_bytes, REPLAY_CACHE_MAX_BYTES);
        assert_eq!(capped.base_offset + capped.cache_bytes, capped.next_offset);
        assert_eq!(capped.delivered_offset, capped.base_offset);

        let mut cursor_state = delivery();
        for (text, enc) in [("aaa", "utf-8"), ("bbb", "gbk"), ("ccc", "utf-8")] {
            cursor_state.push_cached_output(text.into(), enc.into(), None);
        }
        for (offset, expected) in [(6, 2), (7, 2), (9, 3)] {
            cursor_state.delivered_offset = offset;
            cursor_state.sync_delivery_cursor();
            assert_eq!(cursor_state.delivery_cursor, expected);
        }
        assert_eq!(previous_char_boundary("流量审计", 2), 0);
        assert_eq!(next_char_boundary("流量审计", 1), 3);
    }

    #[test]
    fn raw_batches_preserve_bytes_encodings_and_detached_streams() {
        let mut state = raw_delivery();
        state.active_channel_id = None;
        state.push_cached_output("流".into(), "gbk".into(), Some(vec![0xc1, 0xf7]));
        state.active_channel_id = Some(7);
        assert_eq!(raw_batch(&mut state, 1024).0, vec![0xc1, 0xf7]);

        let mut split = raw_delivery();
        split.push_cached_output(
            "流量".into(),
            "gbk".into(),
            Some(vec![0xc1, 0xf7, 0xc1, 0xbf]),
        );
        split.push_cached_output(
            "审计".into(),
            "gbk".into(),
            Some(vec![0xc9, 0xf3, 0xbc, 0xc6]),
        );
        for (bytes, range) in [
            (vec![0xc1, 0xf7, 0xc1, 0xbf], (0, 6)),
            (vec![0xc9, 0xf3, 0xbc, 0xc6], (6, 12)),
        ] {
            assert_eq!(
                raw_batch(&mut split, 4),
                (bytes, "gbk".into(), range.0, range.1)
            );
            split.delivered_offset = range.1;
        }
        assert!(plan_output_batch(&mut split, 7, 4).is_none());

        let mut change = raw_delivery();
        change.push_cached_output("中".into(), "gbk".into(), Some(vec![0xd6, 0xd0]));
        change.push_cached_output("a".into(), "utf-8".into(), Some(vec![b'a']));
        assert_eq!(raw_batch(&mut change, 1024).1, "gbk");
        change.delivered_offset = 3;
        assert_eq!(raw_batch(&mut change, 1024).1, "utf-8");
        let mut big = raw_delivery();
        let raw: Vec<u8> = [0xc1, 0xf7].repeat(100).to_vec();
        big.push_cached_output("流".repeat(100), "gbk".into(), Some(raw.clone()));
        assert_eq!(raw_batch(&mut big, 128), (raw, "gbk".into(), 0, 300));
    }

    #[test]
    fn raw_mode_sends_uncached_and_partial_text_as_text() {
        let mut state = raw_delivery();
        state.push_cached_output("hello ".into(), "utf-8".into(), None);
        state.push_cached_output(
            "流量".into(),
            "gbk".into(),
            Some(vec![0xc1, 0xf7, 0xc1, 0xbf]),
        );
        assert_eq!(text_batch(&mut state, 1024), ("hello ".into(), 0, 6));
        state.delivered_offset = 6;
        assert_eq!(raw_batch(&mut state, 1024).0, vec![0xc1, 0xf7, 0xc1, 0xbf]);

        let mut partial = raw_delivery();
        partial.push_cached_output(
            "流量审计".into(),
            "gbk".into(),
            Some(vec![0xc1, 0xf7, 0xc1, 0xbf, 0xc9, 0xf3, 0xbc, 0xc6]),
        );
        partial.delivered_offset = 6;
        assert_eq!(text_batch(&mut partial, 1024), ("审计".into(), 6, 12));
    }

    #[test]
    fn tail_merge_respects_cap_raw_boundaries_and_cursor() {
        let mut merged = delivery();
        for i in 0..100 {
            merged.push_cached_output(format!("chunk{i}\n"), "utf-8".into(), None);
        }
        assert_eq!(merged.cache.len(), 1);

        let mut capped = delivery();
        capped.push_cached_output(
            "x".repeat(super::CACHE_CHUNK_MERGE_MAX_BYTES),
            "utf-8".into(),
            None,
        );
        capped.push_cached_output("y".into(), "utf-8".into(), None);
        assert_eq!(capped.cache.len(), 2);

        let mut raw = raw_delivery();
        raw.push_cached_output("hello".into(), "utf-8".into(), None);
        raw.push_cached_output("流量".into(), "gbk".into(), Some(vec![0xc1, 0xf7]));
        raw.push_cached_output("world".into(), "utf-8".into(), None);
        raw.push_cached_output("!".into(), "ascii".into(), None);
        assert_eq!(raw.cache.len(), 4);

        let mut cursor = delivery();
        cursor.push_cached_output("abc".into(), "utf-8".into(), None);
        cursor.delivered_offset = text_batch(&mut cursor, 1024).2;
        cursor.sync_delivery_cursor();
        assert_eq!(cursor.delivery_cursor, 1);
        cursor.push_cached_output("def".into(), "utf-8".into(), None);
        assert_eq!(text_batch(&mut cursor, 1024), ("def".into(), 3, 6));
    }
}
