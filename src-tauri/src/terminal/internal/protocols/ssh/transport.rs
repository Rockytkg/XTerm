use std::time::Duration;

use super::{
    core::{SessionWorkerEvent, TransportCommand, TransportCommandOutcome, WRITE_STALL_TIMEOUT},
    ssh_client::{SharedSshSession, SshShellTransport},
    transport_events::{
        resolve_unsupported_transport_capability, send_transport_data, send_transport_ready,
        write_all_and_flush_transport,
    },
};

pub(super) fn spawn_ssh_transport_actor(
    session_id: String,
    transport: SshShellTransport,
    mut rx: tokio::sync::mpsc::UnboundedReceiver<TransportCommand>,
    event_tx: tokio::sync::mpsc::Sender<SessionWorkerEvent>,
) {
    tauri::async_runtime::spawn(async move {
        if !send_transport_ready(&event_tx).await {
            return;
        }
        if !send_transport_data(&event_tx, transport.early_data).await {
            return;
        }
        log::debug!(target: "ssh.transport", "backend SSH actor for '{session_id}' started");
        let (mut read_half, write_half) = transport.channel.split();
        let mut writer = write_half.make_writer();

        // 独立轮询两个方向，慢写不阻塞读取；只有会话结束才取消在途写入。
        let writes = async {
            while let Some(command) = rx.recv().await {
                match handle_ssh_transport_command(command, &mut writer, &write_half).await {
                    Ok(TransportCommandOutcome::Continue) => {}
                    Ok(TransportCommandOutcome::Close) => break,
                    Err(error) => return SessionWorkerEvent::Failed(error),
                }
            }
            SessionWorkerEvent::Closed(None)
        };
        let reads = async {
            use russh::ChannelMsg;
            loop {
                match read_half.wait().await {
                    Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }) => {
                        if !send_transport_data(&event_tx, data).await {
                            break SessionWorkerEvent::Closed(None);
                        }
                    }
                    Some(ChannelMsg::Eof | ChannelMsg::Close) | None => {
                        break SessionWorkerEvent::Closed(Some(
                            "SSH channel closed by remote host".into(),
                        ));
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => {
                        let reason = format!("SSH shell exited with status {exit_status}");
                        break if exit_status == 0 {
                            SessionWorkerEvent::Closed(Some(reason))
                        } else {
                            SessionWorkerEvent::Failed(reason)
                        };
                    }
                    Some(ChannelMsg::ExitSignal {
                        signal_name,
                        error_message,
                        ..
                    }) => {
                        let reason = if error_message.is_empty() {
                            format!("SSH shell exited by signal {signal_name:?}")
                        } else {
                            format!("SSH shell exited by signal {signal_name:?}: {error_message}")
                        };
                        break SessionWorkerEvent::Failed(reason);
                    }
                    Some(_) => {}
                }
            }
        };
        let end = tokio::select! {
            result = reads => result,
            result = writes => result,
            _ = event_tx.closed() => SessionWorkerEvent::Closed(None),
        };
        let _ = event_tx.send(end).await;
        let _ = disconnect_ssh_session(&transport.session).await;
    });
}

async fn disconnect_ssh_session(session: &SharedSshSession) -> Result<(), russh::Error> {
    // 死网络下 disconnect 可能无限挂起；关停必须有界，否则 actor 任务
    // 滞留到 TCP 超时才消失。
    match tokio::time::timeout(Duration::from_secs(5), async {
        session
            .lock()
            .await
            .disconnect(russh::Disconnect::ByApplication, "", "")
            .await
    })
    .await
    {
        Ok(result) => result,
        Err(_) => {
            log::warn!(target: "ssh.transport", "SSH session disconnect timed out; giving up");
            Ok(())
        }
    }
}

async fn handle_ssh_transport_command(
    command: TransportCommand,
    writer: &mut (impl tokio::io::AsyncWrite + Unpin),
    write_half: &russh::ChannelWriteHalf<russh::client::Msg>,
) -> Result<TransportCommandOutcome, String> {
    match command {
        TransportCommand::Write(bytes) => {
            // A stalled write means the channel is wedged; fail the transport
            // so the session is torn down instead of blocking the actor.
            tokio::time::timeout(
                WRITE_STALL_TIMEOUT,
                write_all_and_flush_transport(writer, &bytes, "SSH channel"),
            )
            .await
            .map_err(|_| "SSH channel write timed out".to_string())??;
            Ok(TransportCommandOutcome::Continue)
        }
        TransportCommand::InvokeCapability(command) => {
            resolve_unsupported_transport_capability(command)
        }
        TransportCommand::Resize(resize) => {
            if let Err(error) = tokio::time::timeout(
                WRITE_STALL_TIMEOUT,
                write_half.window_change(
                    resize.cols,
                    resize.rows,
                    resize.width_px.unwrap_or(0),
                    resize.height_px.unwrap_or(0),
                ),
            )
            .await
            .map_err(|_| "SSH resize timed out".to_owned())?
            {
                log::debug!(target: "ssh.transport", "failed to resize SSH PTY: {error}");
            }
            Ok(TransportCommandOutcome::Continue)
        }
        TransportCommand::Close => {
            // 与 disconnect_ssh_session 同理：死网络下 close 可能挂住 actor。
            let _ = tokio::time::timeout(Duration::from_secs(5), write_half.close()).await;
            Ok(TransportCommandOutcome::Close)
        }
    }
}
