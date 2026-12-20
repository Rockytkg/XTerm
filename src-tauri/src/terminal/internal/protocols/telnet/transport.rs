use super::{
    core::{SessionWorkerEvent, TransportCommand, TransportCommandOutcome, SESSION_BUFFER_SIZE},
    telnet::{TelnetReadError, TelnetRuntime},
    transport_events::{
        resolve_unsupported_transport_capability, send_transport_closed, send_transport_data,
        send_transport_failed, send_transport_ready, supervise_transport,
    },
};

pub(super) fn spawn_telnet_transport_actor(
    session_id: String,
    mut runtime: Box<TelnetRuntime>,
    rx: tokio::sync::mpsc::UnboundedReceiver<TransportCommand>,
    event_tx: tokio::sync::mpsc::Sender<SessionWorkerEvent>,
) {
    tauri::async_runtime::spawn(async move {
        supervise_transport(&event_tx, async {
            let mut rx = rx;
            let mut buffer = vec![0_u8; SESSION_BUFFER_SIZE];
            let mut transport_ready = false;
            log::debug!(target: "telnet.transport", "backend Telnet actor for '{session_id}' started");
            loop {
                tokio::select! {
                    command = rx.recv() => {
                        let Some(command) = command else {
                            let _ = runtime.close().await;
                            return;
                        };
                        match handle_telnet_transport_command(&mut runtime, command).await {
                            Ok(TransportCommandOutcome::Continue) => {}
                            Ok(TransportCommandOutcome::Close) => {
                                send_transport_closed(&event_tx, None).await;
                                return;
                            }
                            Err(error) => {
                                send_transport_failed(&event_tx, error).await;
                                return;
                            }
                        }
                    }
                    read = runtime.read_raw(&mut buffer) => {
                        // Once bytes are consumed, finish replies and deliver the payload
                        // before accepting another command.
                        let result = match read {
                            Ok(size) => runtime.process_socket_bytes(&buffer[..size]).await,
                            Err(error) => Err(error),
                        };
                        match result {
                            Ok((data, became_ready)) => {
                                if became_ready && !transport_ready {
                                    transport_ready = true;
                                    if !send_transport_ready(&event_tx).await {
                                        let _ = runtime.close().await;
                                        return;
                                    }
                                }
                                // A pure negotiation read yields no payload; skip
                                // the empty Data event.
                                if data.is_empty() {
                                    continue;
                                }
                                if send_transport_data(&event_tx, data).await {
                                    continue;
                                }
                                let _ = runtime.close().await;
                                return;
                            }
                            Err(error) => {
                                send_telnet_transport_failure(&event_tx, error, transport_ready).await;
                                return;
                            }
                        }
                    }
                }
            }
        }).await;
    });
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

async fn handle_telnet_transport_command(
    runtime: &mut TelnetRuntime,
    command: TransportCommand,
) -> Result<TransportCommandOutcome, String> {
    match command {
        TransportCommand::Write(bytes) => {
            runtime.write(&bytes).await?;
            Ok(TransportCommandOutcome::Continue)
        }
        TransportCommand::InvokeCapability(command) => {
            resolve_unsupported_transport_capability(command)
        }
        TransportCommand::Resize(resize) => {
            runtime.resize(resize.cols, resize.rows).await?;
            Ok(TransportCommandOutcome::Continue)
        }
        TransportCommand::Close => {
            runtime.close().await?;
            Ok(TransportCommandOutcome::Close)
        }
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

    #[tokio::test]
    async fn readiness_is_a_distinct_lifecycle_event() {
        let (event_tx, mut event_rx) = tokio::sync::mpsc::channel(64);

        assert!(send_transport_ready(&event_tx).await);

        assert!(matches!(event_rx.try_recv(), Ok(SessionWorkerEvent::Ready)));
    }
}
