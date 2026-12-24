use std::{collections::VecDeque, future::poll_fn, time::Duration};

use bytes::{Buf, Bytes};
use tokio::io::AsyncWrite;

use super::{
    core::{
        ConnectionError, SessionWorkerEvent, TransportCapabilityCommand, TransportCommand,
        TransportCommandOutcome, SERIAL_READ_BATCH_MAX_BYTES, SERIAL_WRITE_STALL_TIMEOUT_MS,
    },
    serial::redetect_serial_baud_on_open_port,
    transport_events::{
        drain_after_write_error, send_transport_closed, send_transport_data, send_transport_failed,
        send_transport_ready, supervise_transport,
    },
};

pub(super) fn spawn_serial_transport_actor(
    session_id: String,
    port: tokio_serial::SerialStream,
    port_name: String,
    mut rx: tokio::sync::mpsc::UnboundedReceiver<TransportCommand>,
    event_tx: tokio::sync::mpsc::Sender<SessionWorkerEvent>,
    port_release: std::sync::Arc<tokio::sync::watch::Sender<bool>>,
) {
    tauri::async_runtime::spawn(async move {
        let mut port = port;
        // catch_unwind 让 panic 路径也走到 drop(port) 之后的置位:POSIX 下串口
        // 以 TIOCEXCL + 独占 flock 打开,置位早于 fd 释放会让等待方重开同一端口
        // 得到 EBUSY(Windows 为 Access denied)。错误返回路径的事件已自行上报,
        // 这里只需保证释放顺序。
        let _ = futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(
            supervise_transport(
                &event_tx,
                run_serial_transport_actor(session_id, &mut port, &port_name, &mut rx, &event_tx),
            ),
        ))
        .await;
        drop(port);
        let _ = port_release.send(true);
    });
}

async fn run_serial_transport_actor(
    session_id: String,
    port: &mut tokio_serial::SerialStream,
    port_name: &str,
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<TransportCommand>,
    event_tx: &tokio::sync::mpsc::Sender<SessionWorkerEvent>,
) {
    if !send_transport_ready(event_tx).await {
        return;
    }
    let mut buffer = vec![0u8; SERIAL_READ_BATCH_MAX_BYTES];
    let mut aborted_read_recovery_available = true;
    // 写入和波特率探测期间保持命令顺序，只有 Close 可以立即中断。
    let mut pending_commands = VecDeque::new();
    log::debug!(target: "serial.transport", "backend serial actor for '{session_id}' started on {port_name}");
    let mut writing = Bytes::new();
    let mut prefer_read = false;
    let mut deadline = tokio::time::Instant::now();
    let write_error = loop {
        tokio::select! {
            command = async {
                if writing.is_empty() {
                    if let Some(command) = pending_commands.pop_front() {
                        return Some(command);
                    }
                }
                rx.recv().await
            } => {
                let Some(command) = command else {
                    return;
                };
                if !writing.is_empty() && !matches!(command, TransportCommand::Close) {
                    pending_commands.push_back(command);
                    continue;
                }
                let outcome = match command {
                    TransportCommand::Write(bytes) => {
                        writing = bytes;
                        deadline = write_deadline();
                        continue;
                    }
                    TransportCommand::Resize(_) => continue,
                    TransportCommand::Close => Ok(TransportCommandOutcome::Close),
                    TransportCommand::InvokeCapability(command) => {
                        handle_serial_transport_capability(
                            port_name, port, command, rx, &mut pending_commands, event_tx,
                        ).await
                    }
                };
                match outcome {
                    Ok(TransportCommandOutcome::Continue) => {}
                    Ok(TransportCommandOutcome::Close) => {
                        send_transport_closed(event_tx, None).await;
                        return;
                    }
                    Err(error) => {
                        send_transport_failed(event_tx, error).await;
                        return;
                    }
                }
            }
            _ = tokio::time::sleep_until(deadline), if !writing.is_empty() => {
                break "serial write timed out".to_string();
            }
            result = serial_io(port, &mut buffer, &mut aborted_read_recovery_available, &writing, prefer_read) => {
                match result {
                    Ok(SerialIo::WriteFailed(detail)) => break detail,
                    Ok(SerialIo::Written(size)) => {
                        prefer_read = true;
                        writing.advance(size);
                        if writing.is_empty() {
                            writing = Bytes::new();
                        }
                        deadline = write_deadline();
                    }
                    Ok(SerialIo::Read(size)) if size > 0 => {
                        // 一次成功读取说明重叠 IO 健康,重新武装 aborted 恢复名额。
                        prefer_read = false;
                        aborted_read_recovery_available = true;
                        // 按实际读取量拷贝：低波特率下每块仅几字节，此前的
                        // split_to + resize 会每块重新清零整个 32KiB 缓冲。
                        let bytes = Bytes::copy_from_slice(&buffer[..size]);
                        if !send_transport_data(event_tx, bytes).await {
                            return;
                        }
                    }
                    Ok(_) => {}
                    Err(error) => {
                        send_transport_failed(event_tx, error).await;
                        return;
                    }
                }
            }
        };
    };
    drain_after_write_error(port, &mut buffer, event_tx, Bytes::copy_from_slice).await;
    send_transport_failed(event_tx, write_error).await;
}

/// ERROR_OPERATION_ABORTED (995) only exists on Windows.
fn is_windows_operation_aborted(error: &std::io::Error) -> bool {
    cfg!(windows) && error.raw_os_error() == Some(995)
}

async fn handle_serial_transport_capability(
    port_name: &str,
    port: &mut tokio_serial::SerialStream,
    command: TransportCapabilityCommand,
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<TransportCommand>,
    pending_commands: &mut VecDeque<TransportCommand>,
    event_tx: &tokio::sync::mpsc::Sender<SessionWorkerEvent>,
) -> Result<TransportCommandOutcome, String> {
    match command {
        TransportCapabilityCommand::RedetectSerialBaud { encoding, reply } => {
            // Keep the probe future cancellable. The old inline await blocked
            // this actor from receiving Close, so the fd stayed exclusively
            // open until every baud and sleep window had elapsed.
            let mut probe = Box::pin(redetect_serial_baud_on_open_port(
                port_name,
                port,
                encoding.as_deref(),
            ));
            let mut result = loop {
                tokio::select! {
                    biased;
                    command = rx.recv() => {
                        let reason = match command {
                            Some(TransportCommand::Close) => {
                                "serial baud detection was cancelled because the session closed"
                            }
                            Some(command) => {
                                pending_commands.push_back(command);
                                continue;
                            }
                            None => {
                                "serial baud detection was cancelled because the transport closed"
                            }
                        };
                        let _ = reply.send(Err(serial_baud_detection_cancelled(reason)));
                        return Ok(TransportCommandOutcome::Close);
                    }
                    result = &mut probe => break result,
                }
            };
            // 每轮重检与数据共用 FIFO，确保旧输出先交付，新窗口先于首包登录提示。
            let confirmed_port = result
                .as_ref()
                .is_ok_and(|r| r.confirmed)
                .then(|| port_name.to_owned());
            if event_tx
                .send(SessionWorkerEvent::SerialBaudFinished { confirmed_port })
                .await
                .is_err()
            {
                return Ok(TransportCommandOutcome::Close);
            }
            if let Ok(result) = result.as_mut() {
                let sample = std::mem::take(&mut result.initial_sample);
                if !send_transport_data(event_tx, Bytes::from(sample)).await {
                    return Ok(TransportCommandOutcome::Close);
                }
            }
            let _ = reply.send(result);
            Ok(TransportCommandOutcome::Continue)
        }
    }
}

fn serial_baud_detection_cancelled(reason: &'static str) -> ConnectionError {
    ConnectionError::new("serial_baud_detection_cancelled", reason, false)
}

fn write_deadline() -> tokio::time::Instant {
    tokio::time::Instant::now() + Duration::from_millis(SERIAL_WRITE_STALL_TIMEOUT_MS)
}

enum SerialIo {
    Read(usize),
    Written(usize),
    WriteFailed(String),
}

// 同一个串口还要用于重新探测速率，不能永久拆分。写入等待流控时继续接收，
// 每次 poll 最多完成一项操作，确保 select 取消其他分支时不会丢失已处理的字节。
async fn serial_io(
    port: &mut tokio_serial::SerialStream,
    buffer: &mut [u8],
    recovery: &mut bool,
    writing: &[u8],
    prefer_read: bool,
) -> Result<SerialIo, String> {
    use std::{pin::Pin, task::Poll};

    poll_fn(|cx| {
        for read in [prefer_read, !prefer_read] {
            if read {
                // Windows 的 readable() future 在 Pending 后被丢弃会注销等待者。
                // poll_read 将 waker 保存在 IO 资源上，空闲时单字节回显也能唤醒任务。
                use tokio::io::{AsyncRead, ReadBuf};
                loop {
                    let mut buf = ReadBuf::new(buffer);
                    match Pin::new(&mut *port).poll_read(cx, &mut buf) {
                        Poll::Pending => break,
                        Poll::Ready(Ok(())) => {
                            let size = buf.filled().len();
                            if cfg!(unix) && size == 0 {
                                return Poll::Ready(Err("serial port disconnected".to_string()));
                            }
                            return Poll::Ready(Ok(SerialIo::Read(size)));
                        }
                        Poll::Ready(Err(error)) if is_windows_operation_aborted(&error) => {
                            // PurgeComm 后可能残留一次取消完成，连续取消按故障处理。
                            if !*recovery {
                                return Poll::Ready(Err(format!(
                                    "failed to read serial data: {error}"
                                )));
                            }
                            *recovery = false;
                        }
                        Poll::Ready(Err(error))
                            if error.kind() == std::io::ErrorKind::Interrupted =>
                        {
                            continue
                        }
                        Poll::Ready(Err(error)) => {
                            return Poll::Ready(Err(format!("failed to read serial data: {error}")))
                        }
                    }
                }
            } else if !writing.is_empty() {
                let chunk = &writing[..writing.len().min(4096)];
                if let Poll::Ready(result) = Pin::new(&mut *port).poll_write(cx, chunk) {
                    return Poll::Ready(match result {
                        Ok(0) => Ok(SerialIo::WriteFailed(
                            "serial write returned zero bytes".into(),
                        )),
                        Ok(size) => Ok(SerialIo::Written(size)),
                        Err(error) => Ok(SerialIo::WriteFailed(format!(
                            "failed to write serial data: {error}"
                        ))),
                    });
                }
            }
        }
        Poll::Pending
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use tokio::io::AsyncWriteExt;

    #[cfg(unix)]
    #[tokio::test]
    async fn redetect_opens_auth_window_before_delivering_login_sample() {
        use tokio::io::AsyncReadExt;

        let (mut peer, mut port) = tokio_serial::SerialStream::pair().unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let (events, mut output) = tokio::sync::mpsc::channel(64);
        let actor = run_serial_transport_actor("test".into(), &mut port, "pty", &mut rx, &events);
        let client = async {
            assert!(matches!(
                output.recv().await,
                Some(SessionWorkerEvent::Ready)
            ));
            let (reply, result) = tokio::sync::oneshot::channel();
            tx.send(TransportCommand::InvokeCapability(
                TransportCapabilityCommand::RedetectSerialBaud {
                    encoding: None,
                    reply,
                },
            ))
            .unwrap();
            let device = async {
                loop {
                    assert_eq!(peer.read_u8().await.unwrap(), b'\r');
                    peer.write_all(b"\r\nrouter login: ").await.unwrap();
                }
            };
            tokio::select! {
                _ = device => unreachable!(),
                result = result => assert!(result.unwrap().unwrap().confirmed),
            }
            assert!(matches!(output.recv().await,
                Some(SessionWorkerEvent::SerialBaudFinished { confirmed_port: Some(port) }) if port == "pty"));
            assert!(matches!(output.recv().await,
                Some(SessionWorkerEvent::Data(bytes)) if bytes.ends_with(b"router login: ")));
            tx.send(TransportCommand::Close).unwrap();
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(actor, client)
        })
        .await
        .unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn serial_input_delivers_first_bytes_and_stops_on_hangup() {
        let (mut peer, mut port) = tokio_serial::SerialStream::pair().unwrap();
        let mut buffer = [0; 16];
        let limit = Duration::from_secs(1);
        let mut recovery = true;
        let read = serial_io(&mut port, &mut buffer, &mut recovery, &[], false);
        let send = async {
            tokio::task::yield_now().await;
            peer.write_all(b"x").await.unwrap();
        };
        let (result, _) = tokio::time::timeout(limit, async { tokio::join!(read, send) })
            .await
            .unwrap();
        assert!(matches!(result, Ok(SerialIo::Read(1))));
        assert_eq!(buffer[0], b'x');
        drop(peer);
        assert!(tokio::time::timeout(
            limit,
            serial_io(&mut port, &mut buffer, &mut recovery, &[], false)
        )
        .await
        .unwrap()
        .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn queued_serial_writes_preserve_order_across_partial_writes() {
        use tokio::io::AsyncReadExt;

        let (mut peer, mut port) = tokio_serial::SerialStream::pair().unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let (events, _output) = tokio::sync::mpsc::channel(64);
        let actor = run_serial_transport_actor("test".into(), &mut port, "pty", &mut rx, &events);
        let client = async {
            let expected: Vec<u8> = (0..=255).cycle().take(131_073).collect();
            for chunk in expected.chunks(32_765) {
                tx.send(TransportCommand::Write(chunk.to_vec().into()))
                    .unwrap();
            }
            let mut received = vec![0; expected.len()];
            peer.read_exact(&mut received).await.unwrap();
            assert_eq!(received, expected);
            tx.send(TransportCommand::Close).unwrap();
        };
        tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(actor, client)
        })
        .await
        .unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stalled_write_allows_input_and_close() {
        let (mut peer, mut port) = tokio_serial::SerialStream::pair().unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let (events, mut output) = tokio::sync::mpsc::channel(64);
        let actor = run_serial_transport_actor("test".into(), &mut port, "pty", &mut rx, &events);
        let client = async {
            assert!(matches!(
                output.recv().await,
                Some(SessionWorkerEvent::Ready)
            ));
            tx.send(TransportCommand::Write(vec![42; 1024 * 1024].into()))
                .unwrap();
            let mut first = [0];
            tokio::io::AsyncReadExt::read_exact(&mut peer, &mut first)
                .await
                .unwrap();
            assert_eq!(first, [42]);
            peer.write_all(b"!").await.unwrap();
            assert!(
                matches!(output.recv().await, Some(SessionWorkerEvent::Data(bytes)) if &bytes[..] == b"!")
            );
            tx.send(TransportCommand::Close).unwrap();
            assert!(matches!(
                output.recv().await,
                Some(SessionWorkerEvent::Closed(None))
            ));
        };
        tokio::time::timeout(Duration::from_secs(1), async {
            tokio::join!(actor, client)
        })
        .await
        .unwrap();
    }

    #[test]
    fn identifies_windows_operation_aborted_without_hiding_other_errors() {
        let aborted = std::io::Error::from_raw_os_error(995);
        let denied = std::io::Error::from_raw_os_error(5);

        assert_eq!(is_windows_operation_aborted(&aborted), cfg!(windows));
        assert!(!is_windows_operation_aborted(&denied));
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires an idle TX/RX loopback port in XTERM_LOOPBACK_PORT"]
    async fn windows_serial_echo_latency() {
        use crate::terminal::internal::core::{open_serial_port, SerialLineSettings};
        let name = std::env::var("XTERM_LOOPBACK_PORT").unwrap();
        let settings = SerialLineSettings::from_parts(None, None, None, None).unwrap();
        let mut port = open_serial_port(&name, 115200, &settings).unwrap();
        let mut recovery = true;
        let mut buffer = [0; 64];
        let mut samples = Vec::new();
        for index in 0..100 {
            tokio::time::sleep(Duration::from_millis(25)).await;
            let key = [b'a' + index % 26];
            let start = std::time::Instant::now();
            let echo = async {
                let sent = serial_io(&mut port, &mut buffer, &mut recovery, &key, false).await;
                assert!(matches!(sent, Ok(SerialIo::Written(1))));
                let read = serial_io(&mut port, &mut buffer, &mut recovery, &[], true).await;
                assert!(matches!(read, Ok(SerialIo::Read(1))));
                assert_eq!(buffer[0], key[0]);
            };
            tokio::time::timeout(Duration::from_secs(1), echo)
                .await
                .unwrap();
            samples.push(start.elapsed());
        }
        samples.sort_unstable();
        eprintln!(
            "echo p50={:?} p95={:?} max={:?}",
            samples[49], samples[94], samples[99]
        );
    }
}
