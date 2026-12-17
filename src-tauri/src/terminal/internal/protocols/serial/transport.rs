use std::{
    collections::VecDeque,
    fmt::Write as _,
    future::{poll_fn, Future},
    time::Duration,
};

use bytes::{Buf, Bytes};
use tokio::io::AsyncWrite;

use super::{
    core::{
        ConnectionError, SessionWorkerEvent, TransportCapabilityCommand, TransportCommand,
        TransportCommandOutcome, SERIAL_READ_BATCH_MAX_BYTES, SERIAL_WRITE_STALL_TIMEOUT_MS,
    },
    serial::redetect_serial_baud_on_open_port,
    transport_events::{
        send_transport_closed, send_transport_data, send_transport_failed, send_transport_ready,
    },
};

const SERIAL_READ_LOG_PREVIEW_BYTES: usize = 64;

pub(super) fn spawn_serial_transport_actor(
    session_id: String,
    port: tokio_serial::SerialStream,
    port_name: String,
    mut rx: tokio::sync::mpsc::UnboundedReceiver<TransportCommand>,
    event_tx: tokio::sync::mpsc::UnboundedSender<SessionWorkerEvent>,
    port_release: std::sync::Arc<tokio::sync::watch::Sender<bool>>,
) {
    tauri::async_runtime::spawn(async move {
        let mut port = port;
        // catch_unwind 让 panic 路径也走到 drop(port) 之后的置位:POSIX 下串口
        // 以 TIOCEXCL + 独占 flock 打开,置位早于 fd 释放会让等待方重开同一端口
        // 得到 EBUSY(Windows 为 Access denied)。错误返回路径的事件已自行上报,
        // 这里只需保证释放顺序。
        let _ = futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(
            run_serial_transport_actor(session_id, &mut port, &port_name, &mut rx, &event_tx),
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
    event_tx: &tokio::sync::mpsc::UnboundedSender<SessionWorkerEvent>,
) {
    if !send_transport_ready(event_tx) {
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
    loop {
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
                        writing = Bytes::from(bytes);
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
                        send_transport_closed(event_tx, None);
                        return;
                    }
                    Err(error) => {
                        send_transport_failed(event_tx, error);
                        return;
                    }
                }
            }
            _ = tokio::time::sleep_until(deadline), if !writing.is_empty() => {
                send_transport_failed(event_tx, "serial write timed out");
                return;
            }
            result = serial_io(port, &mut buffer, &mut aborted_read_recovery_available, &writing, prefer_read) => {
                match result {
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
                        log_serial_read_chunk(port_name, &buffer[..size]);
                        // 按实际读取量拷贝：低波特率下每块仅几字节，此前的
                        // split_to + resize 会每块重新清零整个 32KiB 缓冲。
                        let bytes = Bytes::copy_from_slice(&buffer[..size]);
                        if !send_transport_data(event_tx, bytes, None) {
                            return;
                        }
                    }
                    Ok(_) => {}
                    Err(error) => {
                        send_transport_failed(event_tx, error);
                        return;
                    }
                }
            }
        };
    }
}

/// Read one batch of serial input: wait for the first byte(s), then drain
/// everything already queued so one wakeup delivers a whole chunk.
///
/// Waiting for the first byte is platform-specific:
/// - Unix goes through `AsyncRead`, which drives the fd via `AsyncFd::try_io`
///   and therefore clears/waits epoll readiness correctly. tokio-serial's own
///   `readable()` drops the readiness guard without clearing it, so once the
///   port becomes readable (or the open-time probe leaves stale readiness
///   behind) it resolves immediately forever and the actor spins instead of
///   sleeping until the next byte.
/// - Windows keeps `readable()` + `try_read`: the handle is driven by
///   overlapped IO, and starting (then cancelling) an `AsyncRead` future can
///   leave a stale ERROR_OPERATION_ABORTED completion queued.
async fn read_serial_transport(
    port: &mut tokio_serial::SerialStream,
    buffer: &mut [u8],
    aborted_read_recovery_available: &mut bool,
) -> Result<usize, String> {
    let arrived = wait_serial_input(port, buffer).await?;
    drain_ready_serial_input(port, buffer, arrived, aborted_read_recovery_available)
}

#[cfg(unix)]
async fn wait_serial_input(
    port: &mut tokio_serial::SerialStream,
    buffer: &mut [u8],
) -> Result<usize, String> {
    use tokio::io::AsyncReadExt;

    let size = port.read(buffer)
        .await
        .map_err(|error| format!("failed to read serial data: {error}"))?;
    // Unix 挂断后 fd 会持续可读并返回 EOF，继续轮询会占满运行时线程。
    if size == 0 {
        return Err("serial port disconnected".to_string());
    }
    Ok(size)
}

#[cfg(windows)]
async fn wait_serial_input(
    port: &mut tokio_serial::SerialStream,
    _buffer: &mut [u8],
) -> Result<usize, String> {
    port.readable()
        .await
        .map_err(|error| format!("failed to wait for serial data: {error}"))?;
    Ok(0)
}

/// Non-blocking drain of bytes that are already queued. Returns the total
/// batch size (`arrived` plus what the drain picked up).
fn drain_ready_serial_input(
    port: &mut tokio_serial::SerialStream,
    buffer: &mut [u8],
    arrived: usize,
    aborted_read_recovery_available: &mut bool,
) -> Result<usize, String> {
    let mut total = arrived;
    while total < buffer.len() {
        match port.try_read(&mut buffer[total..]) {
            Ok(0) => break,
            Ok(size) => total += size,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => break,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error)
                if *aborted_read_recovery_available && is_windows_operation_aborted(&error) =>
            {
                // PurgeComm or a cancelled readiness operation can leave one
                // ERROR_OPERATION_ABORTED completion queued on Windows. Consume
                // that stale completion once; a repeated abort remains fatal.
                *aborted_read_recovery_available = false;
                log::debug!(target: "serial.transport", "recovered one aborted serial read completion: {error}");
                continue;
            }
            // 已读到的数据先交付;错误留给下一轮等待时上报。
            Err(error) if total > 0 => {
                log::debug!(target: "serial.transport", "serial read stopped after {total} byte(s): {error}");
                break;
            }
            Err(error) => return Err(format!("failed to read serial data: {error}")),
        }
    }
    Ok(total)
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
    event_tx: &tokio::sync::mpsc::UnboundedSender<SessionWorkerEvent>,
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
            if let Ok(result) = result.as_mut() {
                let sample = std::mem::take(&mut result.initial_sample);
                if !sample.is_empty() && !send_transport_data(event_tx, Bytes::from(sample), None) {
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
                let input = read_serial_transport(port, buffer, recovery);
                if let Poll::Ready(result) = std::pin::pin!(input).poll(cx) {
                    return Poll::Ready(result.map(SerialIo::Read));
                }
            } else if !writing.is_empty() {
                let chunk = &writing[..writing.len().min(4096)];
                if let Poll::Ready(result) = Pin::new(&mut *port).poll_write(cx, chunk) {
                    return Poll::Ready(match result {
                        Ok(0) => Err("serial write returned zero bytes".to_string()),
                        Ok(size) => Ok(SerialIo::Written(size)),
                        Err(error) => Err(format!("failed to write serial data: {error}")),
                    });
                }
            }
        }
        Poll::Pending
    })
    .await
}

fn log_serial_read_chunk(port_name: &str, bytes: &[u8]) {
    if !log::log_enabled!(target: "serial.transport", log::Level::Trace) {
        return;
    }

    let preview = serial_hex_preview(bytes, SERIAL_READ_LOG_PREVIEW_BYTES);
    log::trace!(
        target: "serial.transport",
        "serial read port='{port_name}' bytes={} preview_hex={preview}",
        bytes.len()
    );
}

fn serial_hex_preview(bytes: &[u8], limit: usize) -> String {
    let shown = bytes.len().min(limit);
    let mut output = String::with_capacity(shown.saturating_mul(3) + 16);

    for (index, byte) in bytes.iter().take(shown).enumerate() {
        if index > 0 {
            output.push(' ');
        }
        let _ = write!(&mut output, "{byte:02X}");
    }

    if bytes.len() > shown {
        output.push_str(" ...");
    }

    output
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use tokio::io::AsyncWriteExt;

    #[cfg(unix)]
    #[tokio::test]
    async fn serial_input_delivers_first_bytes_and_stops_on_hangup() {
        let (mut peer, mut port) = tokio_serial::SerialStream::pair().unwrap();
        let mut buffer = [0; 16];
        let limit = Duration::from_secs(1);
        peer.write_all(b"ok").await.unwrap();
        let size = tokio::time::timeout(limit, wait_serial_input(&mut port, &mut buffer))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&buffer[..size], b"ok");
        drop(peer);
        assert!(tokio::time::timeout(limit, wait_serial_input(&mut port, &mut buffer))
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
        let (events, _output) = tokio::sync::mpsc::unbounded_channel();
        let actor = run_serial_transport_actor("test".into(), &mut port, "pty", &mut rx, &events);
        let client = async {
            let expected: Vec<u8> = (0..=255).cycle().take(131_073).collect();
            for chunk in expected.chunks(32_765) {
                tx.send(TransportCommand::Write(chunk.to_vec())).unwrap();
            }
            let mut received = vec![0; expected.len()];
            peer.read_exact(&mut received).await.unwrap();
            assert_eq!(received, expected);
            tx.send(TransportCommand::Close).unwrap();
        };
        tokio::time::timeout(Duration::from_secs(2), async { tokio::join!(actor, client) })
            .await
            .unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stalled_write_allows_input_and_close() {
        let (mut peer, mut port) = tokio_serial::SerialStream::pair().unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let (events, mut output) = tokio::sync::mpsc::unbounded_channel();
        let actor = run_serial_transport_actor("test".into(), &mut port, "pty", &mut rx, &events);
        let client = async {
            assert!(matches!(output.recv().await, Some(SessionWorkerEvent::Ready)));
            tx.send(TransportCommand::Write(vec![42; 1024 * 1024])).unwrap();
            let mut first = [0];
            tokio::io::AsyncReadExt::read_exact(&mut peer, &mut first).await.unwrap();
            assert_eq!(first, [42]);
            peer.write_all(b"!").await.unwrap();
            assert!(matches!(output.recv().await, Some(SessionWorkerEvent::Data { bytes, .. }) if &bytes[..] == b"!"));
            tx.send(TransportCommand::Close).unwrap();
            assert!(matches!(output.recv().await, Some(SessionWorkerEvent::Closed(None))));
        };
        tokio::time::timeout(Duration::from_secs(1), async { tokio::join!(actor, client) })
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

    #[test]
    fn hex_preview_marks_truncation() {
        assert_eq!(serial_hex_preview(&[0x01, 0xAB], 8), "01 AB");
        assert_eq!(serial_hex_preview(&[0x01, 0xAB], 1), "01 ...");
        assert_eq!(serial_hex_preview(&[], 8), "");
    }
}
