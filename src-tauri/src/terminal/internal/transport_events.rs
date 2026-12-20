use bytes::Bytes;
use tokio::io::{AsyncWrite, AsyncWriteExt};

use super::core::{SessionWorkerEvent, TransportCapabilityCommand, TransportCommandOutcome};

pub(super) async fn send_transport_ready(
    event_tx: &tokio::sync::mpsc::Sender<SessionWorkerEvent>,
) -> bool {
    event_tx.send(SessionWorkerEvent::Ready).await.is_ok()
}

pub(super) async fn send_transport_data(
    event_tx: &tokio::sync::mpsc::Sender<SessionWorkerEvent>,
    bytes: impl Into<Bytes>,
) -> bool {
    let bytes = bytes.into();
    bytes.is_empty() || event_tx.send(SessionWorkerEvent::Data(bytes)).await.is_ok()
}

pub(super) async fn send_transport_closed(
    event_tx: &tokio::sync::mpsc::Sender<SessionWorkerEvent>,
    reason: Option<String>,
) {
    let _ = event_tx.send(SessionWorkerEvent::Closed(reason)).await;
}

pub(super) async fn send_transport_failed(
    event_tx: &tokio::sync::mpsc::Sender<SessionWorkerEvent>,
    error: impl Into<String>,
) {
    let _ = event_tx
        .send(SessionWorkerEvent::Failed(error.into()))
        .await;
}

pub(super) fn resolve_unsupported_transport_capability(
    command: TransportCapabilityCommand,
) -> Result<TransportCommandOutcome, String> {
    match command {
        TransportCapabilityCommand::RedetectSerialBaud { reply, .. } => {
            let _ = reply.send(Err(super::core::ConnectionError::new(
                "unsupported_capability",
                "serial baud redetect is only supported for serial sessions",
                false,
            )));
            Ok(TransportCommandOutcome::Continue)
        }
    }
}

pub(super) async fn write_all_transport(
    writer: &mut (impl AsyncWrite + Unpin),
    bytes: &[u8],
    context: &str,
) -> Result<(), String> {
    writer
        .write_all(bytes)
        .await
        .map_err(|error| format!("failed to write {context} data: {error}"))
}

pub(super) async fn write_all_and_flush_transport(
    writer: &mut (impl AsyncWrite + Unpin),
    bytes: &[u8],
    context: &str,
) -> Result<(), String> {
    write_all_transport(writer, bytes, context).await?;
    writer
        .flush()
        .await
        .map_err(|error| format!("failed to flush {context} data: {error}"))
}

/// 会话接收端退出后给协议留出正常关闭的时间，避免慢写长期占用连接。
pub(super) async fn supervise_transport(
    events: &tokio::sync::mpsc::Sender<SessionWorkerEvent>,
    actor: impl std::future::Future<Output = ()>,
) {
    tokio::pin!(actor);
    tokio::select! {
        _ = &mut actor => {}
        _ = events.closed() => {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), actor).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn full_event_queue_waits_and_unblocks_on_receiver_drop() {
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        assert!(send_transport_ready(&tx).await);
        let write = send_transport_data(&tx, Bytes::from_static(b"x"));
        tokio::pin!(write);
        assert!(futures_util::poll!(&mut write).is_pending());
        assert!(matches!(rx.recv().await, Some(SessionWorkerEvent::Ready)));
        assert!(write.await);
        drop(rx);
        assert!(!send_transport_ready(&tx).await);
    }
}
