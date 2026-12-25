use super::models::FileTransferEvent;
use std::{sync::Arc, time::Duration};
use tokio::time::Instant;

const PROGRESS_INTERVAL: Duration = Duration::from_millis(80);
pub(super) type TransferEmitter = Arc<dyn Fn(&FileTransferEvent) + Send + Sync>;

pub(super) fn emitter(app: tauri::AppHandle) -> TransferEmitter {
    Arc::new(move |event| super::models::emit_file_transfer(&app, event))
}

impl FileTransferEvent {
    pub(super) fn new(
        transfer_id: String,
        direction: &str,
        name: String,
        peer: String,
        total: u64,
    ) -> Self {
        let now = crate::unix_timestamp_millis();
        Self {
            transfer_id,
            direction: direction.into(),
            name,
            peer,
            total,
            transferred: 0,
            started_at_ms: now,
            updated_at_ms: now,
            done: false,
            error: None,
        }
    }
}

// 每次传输只有一个写入者：TFTP 会话任务或 SFTP 文件句柄。
// 结束时消费句柄，任务取消或连接中断也由 Drop 发出唯一终态。
pub(super) struct TransferProgress {
    event: FileTransferEvent,
    emit: TransferEmitter,
    last_emit: Instant,
    interrupted: &'static str,
}

impl TransferProgress {
    pub(super) fn start(
        event: FileTransferEvent,
        emit: TransferEmitter,
        interrupted: &'static str,
    ) -> Self {
        emit(&event);
        Self {
            event,
            emit,
            last_emit: Instant::now(),
            interrupted,
        }
    }

    // 存储校验后才拿到真实文件大小时回填；由后续节流事件或终态事件发出。
    pub(super) fn set_progress(&mut self, transferred: u64, total: u64) {
        self.event.transferred = transferred;
        self.event.total = total;
    }

    pub(super) fn add(&mut self, bytes: usize) {
        self.event.transferred = self.event.transferred.saturating_add(bytes as u64);
        if self.last_emit.elapsed() >= PROGRESS_INTERVAL {
            self.last_emit = Instant::now();
            self.event.updated_at_ms = crate::unix_timestamp_millis();
            (self.emit)(&self.event);
        }
    }

    pub(super) fn finish(mut self, error: Option<String>) {
        self.event.done = error.is_none();
        self.event.error = error;
    }
}

impl Drop for TransferProgress {
    fn drop(&mut self) {
        if !self.event.done && self.event.error.is_none() {
            self.event.error = Some(self.interrupted.into());
        }
        self.event.total = self.event.total.max(self.event.transferred);
        self.event.updated_at_ms = crate::unix_timestamp_millis();
        (self.emit)(&self.event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_is_throttled_and_finishes_once_even_on_cancellation() {
        for outcome in [None, Some(None), Some(Some("failed".to_string()))] {
            let (tx, rx) = std::sync::mpsc::channel();
            let event =
                FileTransferEvent::new("id".into(), "write", "file".into(), "peer".into(), 0);
            let mut progress = TransferProgress::start(
                event,
                Arc::new(move |event| tx.send(event.clone()).unwrap()),
                "cancelled",
            );
            assert_eq!(rx.try_recv().unwrap().transferred, 0);
            progress.last_emit = Instant::now() + PROGRESS_INTERVAL;
            progress.add(20);
            assert!(rx.try_recv().is_err());
            progress.last_emit = Instant::now() - PROGRESS_INTERVAL;
            progress.add(22);
            assert_eq!(rx.try_recv().unwrap().transferred, 42);
            progress.last_emit = Instant::now() + PROGRESS_INTERVAL;
            progress.add(1);
            match outcome.clone() {
                Some(error) => progress.finish(error),
                None => drop(progress),
            }
            let event = rx.try_recv().unwrap();
            assert_eq!((event.transferred, event.total), (43, 43));
            assert_eq!(event.done, outcome == Some(None));
            assert_eq!(event.error, outcome.unwrap_or(Some("cancelled".into())));
            assert!(rx.try_recv().is_err());
        }
    }
}
