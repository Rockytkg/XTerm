use std::time::Duration;

use russh::ChannelMsg;
use tokio::time::Instant;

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
        log::info!(target: "ssh.transport",
            "event=ssh.shell.start session_id={session_id} ssh_channel_id={}", transport.channel.id());
        let started = Instant::now();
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
        tokio::pin!(writes);
        let mut ending = ShellEnding::default();
        let (cause, end) = loop {
            // 只在等待下一条消息时竞争写端。已取出的数据必须完整进入 FIFO，
            // 不能在 send 等待背压时被并发写失败取消。
            let message = tokio::select! {
                _ = event_tx.closed() => break ("consumer_closed", SessionWorkerEvent::Closed(None)),
                result = &mut writes, if ending.deadline.is_none() => match result {
                    SessionWorkerEvent::Failed(error) => {
                        ending.begin(Some(SessionWorkerEvent::Failed(error)));
                        continue;
                    }
                    end => break ("local_close", end),
                },
                message = read_half.wait() => message,
                _ = async { tokio::time::sleep_until(ending.deadline.unwrap()).await },
                    if ending.deadline.is_some() => break ("drain_deadline", ending.finish(false)),
            };
            match message {
                Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }) => {
                    if !send_transport_data(&event_tx, data).await {
                        break ("consumer_closed", SessionWorkerEvent::Closed(None));
                    }
                }
                Some(ChannelMsg::Close) => break ("remote_close", ending.finish(true)),
                None => break ("stream_ended", ending.finish(false)),
                Some(message) => ending.observe(message),
            }
        };
        log::info!(
            target: "ssh.transport",
            "event=ssh.shell.end session_id={session_id} cause={cause} failed={} elapsed_ms={}",
            matches!(end, SessionWorkerEvent::Failed(_)),
            started.elapsed().as_millis()
        );
        let _ = event_tx.send(end).await;
        let _ = disconnect_ssh_session(&transport.session).await;
    });
}

// RFC 4254 的 EOF 是单向结束，exit-status/exit-signal 也不是 CLOSE。
// 某些设备不补发 CLOSE，首次结束信号后只等待一个固定窗口。
#[derive(Default)]
struct ShellEnding {
    deadline: Option<Instant>,
    reason: Option<SessionWorkerEvent>,
    eof: bool,
}

impl ShellEnding {
    fn begin(&mut self, reason: Option<SessionWorkerEvent>) {
        self.deadline
            .get_or_insert_with(|| Instant::now() + Duration::from_millis(500));
        if reason.is_some() {
            self.reason = reason;
        }
    }

    fn observe(&mut self, message: ChannelMsg) {
        match message {
            ChannelMsg::Eof => {
                self.eof = true;
                self.begin(None);
            }
            ChannelMsg::ExitStatus { exit_status } => {
                let reason = format!("SSH shell exited with status {exit_status}");
                self.begin(Some(if exit_status == 0 {
                    SessionWorkerEvent::Closed(Some(reason))
                } else {
                    SessionWorkerEvent::Failed(reason)
                }));
            }
            ChannelMsg::ExitSignal {
                signal_name,
                error_message,
                ..
            } => {
                let mut reason = format!("SSH shell exited by signal {signal_name:?}");
                if !error_message.is_empty() {
                    reason.push_str(": ");
                    reason.push_str(&error_message);
                }
                self.begin(Some(SessionWorkerEvent::Failed(reason)));
            }
            _ => {}
        }
    }

    fn finish(self, remote_close: bool) -> SessionWorkerEvent {
        self.reason.unwrap_or_else(|| {
            let detail = if remote_close {
                "SSH channel closed by remote host"
            } else if self.eof {
                "SSH channel reached EOF"
            } else {
                return SessionWorkerEvent::Failed(
                    "SSH transport stream ended unexpectedly".into(),
                );
            };
            SessionWorkerEvent::Closed(Some(detail.into()))
        })
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eof_and_exit_status_can_arrive_in_either_order() {
        for eof_first in [true, false] {
            let mut end = ShellEnding::default();
            let mut messages = [ChannelMsg::Eof, ChannelMsg::ExitStatus { exit_status: 7 }];
            if !eof_first {
                messages.reverse();
            }
            let [first, second] = messages;
            end.observe(first);
            let deadline = end.deadline.unwrap();
            end.observe(second);
            assert_eq!(end.deadline, Some(deadline));
            assert!(
                matches!(end.finish(true), SessionWorkerEvent::Failed(reason) if reason.ends_with("status 7"))
            );
        }
    }

    #[test]
    fn dropped_receiver_does_not_imply_remote_close() {
        assert!(
            matches!(ShellEnding::default().finish(false), SessionWorkerEvent::Failed(reason) if reason == "SSH transport stream ended unexpectedly")
        );
    }
}
