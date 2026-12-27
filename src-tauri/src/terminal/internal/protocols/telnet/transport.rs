use bytes::{Buf, Bytes};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

use super::super::{
    core::{SessionWorkerEvent, TransportCommand, SESSION_BUFFER_SIZE, WRITE_STALL_TIMEOUT},
    transport_events::{
        drain_after_write_error, resolve_unsupported_transport_capability, send_transport_closed,
        send_transport_data, send_transport_failed, send_transport_ready, supervise_transport,
    },
};
use super::{TelnetReadError, TelnetRuntime, NAWS};

pub(super) fn spawn_telnet_transport_actor(
    session_id: String,
    mut runtime: Box<TelnetRuntime>,
    rx: mpsc::UnboundedReceiver<TransportCommand>,
    event_tx: mpsc::Sender<SessionWorkerEvent>,
) {
    tokio::spawn(async move {
        log::debug!(target: "telnet.transport", "backend Telnet actor for '{session_id}' started");
        supervise_transport(&event_tx, run(&mut runtime, rx, &event_tx)).await;
    });
}

pub(super) async fn run(
    runtime: &mut TelnetRuntime,
    mut rx: mpsc::UnboundedReceiver<TransportCommand>,
    events: &mpsc::Sender<SessionWorkerEvent>,
) {
    let (mut reader, mut writer) = runtime.stream.split();
    let state = &mut runtime.state;
    let mut buffer = vec![0; SESSION_BUFFER_SIZE];
    let mut ready = false;
    let mut pending = Bytes::new();
    let mut reply = Bytes::new();
    let mut deadline = tokio::time::Instant::now();
    let error = loop {
        let was_idle = pending.is_empty();
        tokio::select! {
            command = rx.recv(), if was_idle => match command {
                Some(TransportCommand::Write(bytes)) => {
                    pending = state.engine.encode_input(bytes);
                }
                Some(TransportCommand::Resize(size)) => {
                    state.cols = size.cols.clamp(1, u16::MAX as u32) as u16;
                    state.rows = size.rows.clamp(1, u16::MAX as u32) as u16;
                    if state.engine.local_enabled(NAWS) {
                        pending = state.naws_events().into();
                    }
                }
                Some(TransportCommand::InvokeCapability(command)) => {
                    if let Err(error) = resolve_unsupported_transport_capability(command) {
                        break TelnetReadError::Failed(error);
                    }
                }
                Some(TransportCommand::Close) | None => {
                    send_transport_closed(events, None).await;
                    return;
                }
            },
            // write 可安全取消。仅实际写入字节时更新停滞截止时间，读流量不续期。
            result = tokio::time::timeout_at(deadline, writer.write(&pending)), if !was_idle => {
                let failure = match result {
                    Ok(Ok(0)) => Some("telnet write returned zero".into()),
                    Ok(Ok(n)) if n == pending.len() => {
                        pending = Bytes::new();
                        None
                    }
                    Ok(Ok(n)) => {
                        pending.advance(n);
                        deadline = tokio::time::Instant::now() + WRITE_STALL_TIMEOUT;
                        None
                    }
                    Ok(Err(error)) => Some(format!("telnet write failed: {error}")),
                    Err(_) => Some("telnet write timed out".into()),
                };
                if let Some(detail) = failure {
                    drain_after_write_error(&mut reader, &mut buffer, events, |bytes| {
                        state.receive(bytes).data.into()
                    }).await;
                    break TelnetReadError::Failed(detail);
                }
            }
            // 用户输入尚未写完时允许继续读，最多暂存一批协商应答。
            read = reader.read(&mut buffer), if reply.is_empty() => {
                let size = match read {
                    Ok(0) => break TelnetReadError::RemoteClosed,
                    Ok(n) => n,
                    Err(error) => break TelnetReadError::Failed(format!("telnet read failed: {error}")),
                };
                let outcome = state.receive(&buffer[..size]);
                reply = outcome.writes.freeze();
                if outcome.transport_ready && !ready {
                    if !send_transport_ready(events).await {
                        return;
                    }
                    ready = true;
                }
                if !send_transport_data(events, outcome.data).await {
                    return;
                }
            }
        }
        if pending.is_empty() && !reply.is_empty() {
            pending = std::mem::take(&mut reply);
            deadline = tokio::time::Instant::now() + WRITE_STALL_TIMEOUT;
        } else if was_idle && !pending.is_empty() {
            deadline = tokio::time::Instant::now() + WRITE_STALL_TIMEOUT;
        }
    };
    send_telnet_transport_failure(events, error, ready).await;
}

const REMOTE_CLOSED_DETAIL: &str = "Telnet connection closed by remote host";
const NEGOTIATION_FAILED_DETAIL: &str =
    "Telnet negotiation failed: remote host closed the connection before the session became ready";

async fn send_telnet_transport_failure(
    event_tx: &tokio::sync::mpsc::Sender<SessionWorkerEvent>,
    error: TelnetReadError,
    transport_ready: bool,
) {
    match error {
        TelnetReadError::RemoteClosed if transport_ready => {
            send_transport_closed(event_tx, Some(REMOTE_CLOSED_DETAIL.to_string())).await;
        }
        TelnetReadError::RemoteClosed => {
            send_transport_failed(event_tx, NEGOTIATION_FAILED_DETAIL).await;
        }
        TelnetReadError::Failed(detail) => send_transport_failed(event_tx, detail).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn remote_eof_before_negotiation_is_failed() {
        let (event_tx, mut event_rx) = tokio::sync::mpsc::channel(64);

        send_telnet_transport_failure(&event_tx, TelnetReadError::RemoteClosed, false).await;

        match event_rx.try_recv().unwrap() {
            SessionWorkerEvent::Failed(detail) => {
                assert!(detail.starts_with("Telnet negotiation failed:"));
            }
            _ => panic!("expected failed event"),
        }
    }

    #[tokio::test]
    async fn remote_eof_after_negotiation_is_closed() {
        let (event_tx, mut event_rx) = tokio::sync::mpsc::channel(64);

        send_telnet_transport_failure(&event_tx, TelnetReadError::RemoteClosed, true).await;

        match event_rx.try_recv().unwrap() {
            SessionWorkerEvent::Closed(Some(detail)) => {
                assert_eq!(detail, REMOTE_CLOSED_DETAIL);
            }
            _ => panic!("expected closed event"),
        }
    }

    #[tokio::test]
    async fn io_errors_are_always_failed() {
        let (event_tx, mut event_rx) = tokio::sync::mpsc::channel(64);

        send_telnet_transport_failure(&event_tx, TelnetReadError::Failed("boom".to_string()), true)
            .await;

        match event_rx.try_recv().unwrap() {
            SessionWorkerEvent::Failed(detail) => assert_eq!(detail, "boom"),
            _ => panic!("expected failed event"),
        }
    }
}
