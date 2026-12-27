use std::collections::VecDeque;
use std::io::Write as _;

use base64::{engine::general_purpose::STANDARD_NO_PAD, write::EncoderStringWriter};
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    state::AppState,
    terminal::{
        api::dto::{TerminalEventEnvelope, TerminalSessionChannelPayload},
        internal::{
            codec::{contains_trzsz_trigger, flush_decoded_backend_bytes_with_raw, RawBytesMode},
            core::{
                CodecState, TerminalWorkingDirectoryEvent, OUTPUT_FLUSH_MAX_BYTES,
                REPLAY_CACHE_MAX_BYTES,
            },
            osc::extract_working_directories,
            util::RemoteWorkingDirectory,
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
    /// Index of the first cache chunk that may still hold undelivered bytes;
    /// every chunk before it is fully delivered and skipped by emit scans.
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

    /// Mirrors the preserve condition in `push_cached_output` so the codec only
    /// copies raw bytes that the cache would actually keep: armed raw channel,
    /// or a chunk carrying the trzsz trigger (which arms the channel).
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

    cache_terminal_data(app, session_id, delivery, data, encoding, raw_bytes);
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

fn cache_terminal_data(
    app: &AppHandle,
    session_id: &str,
    delivery: &mut SessionDeliveryState,
    data: String,
    encoding: String,
    raw_bytes: Option<Vec<u8>>,
) {
    for directory in extract_working_directories(&data) {
        emit_working_directory(app, session_id, directory);
    }
    delivery.push_cached_output(data, encoding, raw_bytes);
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
            // The whole chunk must go to get below the cap (or the cap cut
            // lands inside a single leading multi-byte character).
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
    let emitted = send_terminal_data_payload(app, session_id, payload);
    if emitted {
        delivery.mark_delivered(end_offset);
    }
    emitted
}

/// One planned output batch. `RawBytes` always carries the exact bytes the
/// backend received; re-encoded text is never passed off as raw bytes because
/// the frontend pipes `Bytes` payloads straight into binary consumers (trzsz).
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
    // Offsets are byte-based, but a stale cursor can point into a multi-byte
    // character (for example after replay-cache pruning). Drop the partial
    // character and realign the cursor before taking any slices.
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
    let mut payload = String::new();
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

/// Raw-mode batching. Batch boundaries always align to chunk boundaries so the
/// payload is a concatenation of the exact raw byte slices the backend
/// received; a single chunk larger than `max_bytes` is emitted whole (the cap
/// is a soft batching hint, not worth corrupting a binary stream for).
///
/// A chunk that cannot provide exact raw bytes (partially delivered before raw
/// mode engaged, or raw bytes dropped by replay-cache pruning) is delivered as
/// a `Text` batch instead, and the text run stops before the next raw-capable
/// chunk so transfer bytes never leak into a decoded-text payload.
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
        // `start_offset` is char-boundary aligned and chunk ranges are
        // contiguous, so only the first chunk can be partially consumed.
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
            let buffer = text.get_or_insert_with(String::new);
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

fn send_terminal_data_payload(
    app: &AppHandle,
    session_id: &str,
    payload: TerminalSessionChannelPayload,
) -> bool {
    let delivered = app
        .state::<AppState>()
        .terminal
        .send_terminal_output(session_id, payload);
    if delivered == 0 {
        log::trace!(target: "terminal.delivery", "terminal output for session '{session_id}' had no channel subscribers");
    }
    delivered > 0
}

fn emit_working_directory(app: &AppHandle, session_id: &str, directory: RemoteWorkingDirectory) {
    let _ = app.emit(
        "terminal-event",
        TerminalEventEnvelope::new(
            "session.working_directory",
            TerminalWorkingDirectoryEvent {
                session_id: session_id.to_string(),
                path: directory.path,
            },
        ),
    );
}

#[cfg(test)]
mod tests {
    use super::{
        next_char_boundary, plan_output_batch, previous_char_boundary, should_flush_live_output,
        OutputBatch, SessionDeliveryState, REPLAY_CACHE_MAX_BYTES,
    };
    use base64::engine::general_purpose::STANDARD_NO_PAD;
    use base64::Engine as _;

    fn delivery() -> SessionDeliveryState {
        SessionDeliveryState::new("connection".to_string(), false)
    }

    fn raw_delivery() -> SessionDeliveryState {
        let mut delivery = SessionDeliveryState::new("connection".to_string(), true);
        delivery.active_channel_id = Some(7);
        delivery.raw_output_enabled = true;
        delivery
    }

    #[test]
    fn final_output_covers_unattached_and_in_flight_utf8_text() {
        let mut state = delivery();
        assert!(state.final_output().is_none());
        let tail = "x".repeat(super::OUTPUT_FLUSH_MAX_BYTES - 1);
        state.push_cached_output("old中".into(), "utf-8".into(), None);
        state.push_cached_output(tail.clone(), "utf-8".into(), None);
        let early = state.final_output().unwrap();
        assert_eq!(early.start_offset, 0);
        assert_eq!(early.data, format!("old中{tail}"));
        state.delivered_offset = state.next_offset;
        let sent = state.final_output().unwrap();
        assert_eq!(sent.start_offset, 3);
        assert_eq!(sent.end_offset, state.next_offset);
        assert_eq!(sent.data, format!("中{tail}"));
    }

    #[test]
    fn final_output_never_replays_binary_transfers_as_text() {
        let mut state = raw_delivery();
        state.push_cached_output("binary".into(), "utf-8".into(), Some(vec![1, 2]));
        assert!(state.final_output().is_none());
        state.raw_output_enabled = false;
        state.push_cached_output("done".into(), "utf-8".into(), None);
        let tail = state.final_output().unwrap();
        assert_eq!((tail.start_offset, tail.end_offset), (6, 10));
        assert_eq!(tail.data, "done");
    }

    #[test]
    fn delivered_history_retains_only_the_in_flight_tail_and_pending_bytes() {
        let mut state = delivery();
        let size = super::OUTPUT_FLUSH_MAX_BYTES;
        for _ in 0..8 {
            state.push_cached_output("X".repeat(size), "utf-8".into(), None);
            state.mark_delivered(state.next_offset);
        }
        assert_eq!(state.cache_bytes, size);
        state.push_cached_output("尾".into(), "utf-8".into(), None);
        let batch = plan_output_batch(&mut state, 7, size).unwrap();
        assert_eq!(batch.end_offset(), state.next_offset);
        let tail = state.final_output().unwrap();
        assert!(tail.data.ends_with('尾'));
        assert_eq!(tail.data.len(), size);
    }

    #[test]
    fn detached_raw_stream_retains_exact_bytes_for_the_next_channel() {
        let mut state = raw_delivery();
        state.active_channel_id = None;
        state.push_cached_output("流".into(), "gbk".into(), Some(vec![0xc1, 0xf7]));
        state.active_channel_id = Some(8);
        let Some(OutputBatch::RawBytes { data_base64, .. }) =
            plan_output_batch(&mut state, 8, 1024)
        else {
            panic!("raw bytes lost")
        };
        assert_eq!(STANDARD_NO_PAD.decode(data_base64).unwrap(), [0xc1, 0xf7]);
    }

    #[test]
    fn trickle_output_flushes_immediately_without_coalescing() {
        let mut delivery = delivery();
        delivery.active_channel_id = Some(7);
        // 无待交付字节时不冲刷。
        assert!(!should_flush_live_output(&delivery));

        delivery.push_cached_output("echo".to_string(), "utf-8".to_string(), None);
        assert!(should_flush_live_output(&delivery));

        delivery.active_channel_id = None;
        assert!(!should_flush_live_output(&delivery));
        delivery.active_channel_id = Some(8);
        assert!(should_flush_live_output(&delivery));
    }

    #[test]
    fn replay_cache_byte_cap_trims_unbroken_output() {
        let mut delivery = delivery();
        let blob = "x".repeat(16 * 1024 * 1024);
        delivery.push_cached_output(blob, "utf-8".to_string(), None);

        assert!(delivery.cache_bytes <= REPLAY_CACHE_MAX_BYTES);
        assert_eq!(
            delivery.base_offset + delivery.cache_bytes,
            delivery.next_offset
        );
        assert_eq!(delivery.delivered_offset, delivery.base_offset);
    }

    #[test]
    fn replay_cache_byte_cap_keeps_the_recent_tail() {
        let mut delivery = delivery();
        let blob = "y".repeat(REPLAY_CACHE_MAX_BYTES + 1024);
        delivery.push_cached_output(blob, "utf-8".to_string(), None);

        assert_eq!(delivery.cache_bytes, REPLAY_CACHE_MAX_BYTES);
        let retained: usize = delivery.cache.iter().map(|chunk| chunk.data.len()).sum();
        assert_eq!(retained, REPLAY_CACHE_MAX_BYTES);
        assert!(delivery
            .cache
            .iter()
            .all(|chunk| chunk.data.bytes().all(|byte| byte == b'y')));
    }

    #[test]
    fn delivery_cursor_skips_fully_delivered_chunks() {
        let mut delivery = delivery();
        // 交替编码阻止尾块合并，保留三个独立块来验证游标语义。
        delivery.push_cached_output("aaa".to_string(), "utf-8".to_string(), None);
        delivery.push_cached_output("bbb".to_string(), "gbk".to_string(), None);
        delivery.push_cached_output("ccc".to_string(), "utf-8".to_string(), None);

        delivery.delivered_offset = 6;
        delivery.sync_delivery_cursor();
        assert_eq!(delivery.delivery_cursor, 2);

        delivery.delivered_offset = 7;
        delivery.sync_delivery_cursor();
        assert_eq!(delivery.delivery_cursor, 2);

        delivery.delivered_offset = 9;
        delivery.sync_delivery_cursor();
        assert_eq!(delivery.delivery_cursor, 3);
    }

    #[test]
    fn output_offsets_are_normalized_to_utf8_boundaries() {
        let text = "流量审计";
        assert_eq!(previous_char_boundary(text, 2), 0);
        assert_eq!(next_char_boundary(text, 1), 3);
        assert_eq!(next_char_boundary(text, 3), 3);
    }

    #[test]
    fn raw_batches_stop_at_encoding_changes() {
        let mut delivery = raw_delivery();
        delivery.push_cached_output("中".into(), "gbk".into(), Some(vec![0xd6, 0xd0]));
        delivery.push_cached_output("a".into(), "utf-8".into(), Some(vec![b'a']));
        for (expected, end) in [("gbk", 3), ("utf-8", 4)] {
            let batch = plan_output_batch(&mut delivery, 7, 1024).unwrap();
            assert_eq!(batch.end_offset(), end);
            assert!(
                matches!(batch, OutputBatch::RawBytes { encoding, .. } if encoding == expected)
            );
            delivery.delivered_offset = end;
        }
    }

    #[test]
    fn raw_batches_align_to_chunk_boundaries_with_exact_bytes() {
        // GBK-like chunks: the decoded text (6 UTF-8 bytes) is longer than the
        // raw byte stream (4 bytes), so a text-byte batch cap must not split
        // the raw payload.
        let mut delivery = raw_delivery();
        delivery.push_cached_output(
            "流量".to_string(),
            "gbk".to_string(),
            Some(vec![0xC1, 0xF7, 0xC1, 0xBF]),
        );
        delivery.push_cached_output(
            "审计".to_string(),
            "gbk".to_string(),
            Some(vec![0xC9, 0xF3, 0xBC, 0xC6]),
        );

        let batch = plan_output_batch(&mut delivery, 7, 4).expect("first batch");
        let end = batch.end_offset();
        match batch {
            OutputBatch::RawBytes {
                data_base64,
                encoding,
                start_offset,
                end_offset,
            } => {
                assert_eq!(
                    STANDARD_NO_PAD.decode(data_base64).expect("valid Base64"),
                    vec![0xC1, 0xF7, 0xC1, 0xBF]
                );
                assert_eq!(encoding, "gbk");
                assert_eq!((start_offset, end_offset), (0, 6));
            }
            _ => panic!("expected a raw bytes batch"),
        }
        delivery.delivered_offset = end;

        let batch = plan_output_batch(&mut delivery, 7, 4).expect("second batch");
        let end = batch.end_offset();
        match batch {
            OutputBatch::RawBytes {
                data_base64,
                start_offset,
                end_offset,
                ..
            } => {
                assert_eq!(
                    STANDARD_NO_PAD.decode(data_base64).expect("valid Base64"),
                    vec![0xC9, 0xF3, 0xBC, 0xC6]
                );
                assert_eq!((start_offset, end_offset), (6, 12));
            }
            _ => panic!("expected a raw bytes batch"),
        }
        delivery.delivered_offset = end;

        assert!(plan_output_batch(&mut delivery, 7, 4).is_none());
    }

    #[test]
    fn raw_batch_emits_oversized_chunk_whole_instead_of_splitting() {
        let mut delivery = raw_delivery();
        let mut raw = Vec::new();
        for _ in 0..100 {
            raw.extend_from_slice(&[0xC1, 0xF7]);
        }
        delivery.push_cached_output("流".repeat(100), "gbk".to_string(), Some(raw.clone()));

        let batch = plan_output_batch(&mut delivery, 7, 128).expect("batch");
        match batch {
            OutputBatch::RawBytes {
                data_base64,
                start_offset,
                end_offset,
                ..
            } => {
                assert_eq!(STANDARD_NO_PAD.decode(data_base64).unwrap(), raw);
                assert_eq!((start_offset, end_offset), (0, 300));
            }
            _ => panic!("expected a raw bytes batch"),
        }
    }

    #[test]
    fn raw_mode_never_sends_recoded_text_as_bytes() {
        let mut delivery = raw_delivery();
        // Chunk without raw bytes (cached before raw mode engaged, or raw
        // dropped by replay-cache pruning) followed by a raw-capable chunk.
        delivery.push_cached_output("hello ".to_string(), "utf-8".to_string(), None);
        delivery.push_cached_output(
            "流量".to_string(),
            "gbk".to_string(),
            Some(vec![0xC1, 0xF7, 0xC1, 0xBF]),
        );

        let batch = plan_output_batch(&mut delivery, 7, 1024).expect("text batch");
        let end = batch.end_offset();
        match batch {
            OutputBatch::Text {
                data,
                start_offset,
                end_offset,
                ..
            } => {
                // The text run must stop before the raw-capable chunk.
                assert_eq!(data, "hello ");
                assert_eq!((start_offset, end_offset), (0, 6));
            }
            OutputBatch::RawBytes { .. } => panic!("recoded text must never pose as raw bytes"),
        }
        delivery.delivered_offset = end;

        let batch = plan_output_batch(&mut delivery, 7, 1024).expect("raw batch");
        match batch {
            OutputBatch::RawBytes {
                data_base64,
                start_offset,
                end_offset,
                ..
            } => {
                assert_eq!(
                    STANDARD_NO_PAD.decode(data_base64).expect("valid Base64"),
                    vec![0xC1, 0xF7, 0xC1, 0xBF]
                );
                assert_eq!((start_offset, end_offset), (6, 12));
            }
            _ => panic!("expected a raw bytes batch"),
        }
    }

    #[test]
    fn raw_mode_delivers_partially_consumed_chunk_remainder_as_text() {
        let mut delivery = raw_delivery();
        delivery.push_cached_output(
            "流量审计".to_string(),
            "gbk".to_string(),
            Some(vec![0xC1, 0xF7, 0xC1, 0xBF, 0xC9, 0xF3, 0xBC, 0xC6]),
        );
        // The first half was already delivered before raw mode engaged, so the
        // full-chunk raw bytes would duplicate output; the remainder goes out
        // as text instead.
        delivery.delivered_offset = 6;

        let batch = plan_output_batch(&mut delivery, 7, 1024).expect("batch");
        match batch {
            OutputBatch::Text {
                data,
                start_offset,
                end_offset,
                ..
            } => {
                assert_eq!(data, "审计");
                assert_eq!((start_offset, end_offset), (6, 12));
            }
            OutputBatch::RawBytes { .. } => panic!("partial chunk must not be resent as raw bytes"),
        }
    }

    #[test]
    fn small_text_chunks_merge_into_the_tail_chunk() {
        let mut delivery = delivery();
        for index in 0..100 {
            delivery.push_cached_output(format!("chunk{index}\n"), "utf-8".to_string(), None);
        }

        assert_eq!(delivery.cache.len(), 1);
        let chunk = &delivery.cache[0];
        assert_eq!(chunk.start_offset, 0);
        assert_eq!(chunk.end_offset, delivery.next_offset);
        assert_eq!(delivery.cache_bytes, chunk.cached_bytes());
        assert!(chunk.data.starts_with("chunk0\n"));
        assert!(chunk.data.ends_with("chunk99\n"));
    }

    #[test]
    fn tail_merge_stops_at_the_chunk_cap() {
        let mut delivery = delivery();
        delivery.push_cached_output(
            "x".repeat(super::CACHE_CHUNK_MERGE_MAX_BYTES),
            "utf-8".to_string(),
            None,
        );
        delivery.push_cached_output("y".to_string(), "utf-8".to_string(), None);

        assert_eq!(delivery.cache.len(), 2);
        assert_eq!(
            delivery.cache[0].data.len(),
            super::CACHE_CHUNK_MERGE_MAX_BYTES
        );
        assert_eq!(delivery.cache[1].data, "y");
        assert_eq!(
            delivery.cache[1].start_offset,
            super::CACHE_CHUNK_MERGE_MAX_BYTES
        );
    }

    #[test]
    fn chunks_with_raw_bytes_or_a_new_encoding_do_not_merge() {
        let mut delivery = raw_delivery();
        delivery.push_cached_output("hello".to_string(), "utf-8".to_string(), None);
        // raw 通道已武装：后续块保留 raw bytes，不得并入纯文本尾块。
        delivery.push_cached_output(
            "流量".to_string(),
            "gbk".to_string(),
            Some(vec![0xC1, 0xF7, 0xC1, 0xBF]),
        );
        delivery.push_cached_output("world".to_string(), "utf-8".to_string(), None);
        delivery.push_cached_output("!".to_string(), "ascii".to_string(), None);

        assert_eq!(delivery.cache.len(), 4);
        assert_eq!(delivery.cache[1].raw_bytes.len(), 4);
        assert_eq!(delivery.cache[2].data, "world");
        assert_eq!(delivery.cache[3].data, "!");
        let total: usize = delivery.cache.iter().map(|chunk| chunk.data.len()).sum();
        assert_eq!(
            total,
            "hello".len() + "流量".len() + "world".len() + "!".len()
        );
    }

    #[test]
    fn tail_merge_rewinds_the_delivery_cursor_past_a_fully_delivered_tail() {
        let mut delivery = delivery();
        delivery.push_cached_output("abc".to_string(), "utf-8".to_string(), None);
        // 完整交付一次后游标越过尾块。
        let batch = plan_output_batch(&mut delivery, 7, 1024).expect("first batch");
        delivery.delivered_offset = batch.end_offset();
        delivery.sync_delivery_cursor();
        assert_eq!(delivery.delivery_cursor, 1);

        // 新数据合并进尾块后必须仍然可交付，不能落在游标之后。
        delivery.push_cached_output("def".to_string(), "utf-8".to_string(), None);
        assert_eq!(delivery.cache.len(), 1);
        let batch = plan_output_batch(&mut delivery, 7, 1024).expect("merged bytes deliverable");
        match batch {
            OutputBatch::Text {
                data,
                start_offset,
                end_offset,
            } => {
                assert_eq!(data, "def");
                assert_eq!((start_offset, end_offset), (3, 6));
            }
            OutputBatch::RawBytes { .. } => panic!("expected a text batch"),
        }
    }
}
