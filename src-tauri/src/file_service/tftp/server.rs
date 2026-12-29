//! TFTP server runtime lifecycle: binding, the accept loop that hands each
//! RRQ/WRQ to its own session task, and graceful shutdown.

use std::{
    collections::HashSet,
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use tauri::AppHandle;
use tokio::{net::UdpSocket, sync::watch, task::JoinSet, time::timeout};

use crate::{
    elevated::{self, BindSpec, BoundSocket},
    file_service::{
        models::FileServicePublicConfig, runtime::Runtime, transfer, FileServiceProtocol,
    },
    logging,
};

use super::{
    packet::{parse_request, Opcode, MAX_PACKET_SIZE},
    session::{send_error, serve_session, SessionContext},
};

const TFTP_MAX_SESSIONS: usize = 64;
const MAX_RECEIVE_FAILURES: u32 = 50;
const TFTP_TASK_DRAIN_TIMEOUT: Duration = Duration::from_secs(3);

/// Identifies an in-flight request so retransmitted RRQ/WRQ packets (clients
/// resend the request until the first response arrives, RFC 1350) do not
/// spawn competing sessions for the same transfer.
type ActiveRequestKey = (SocketAddr, Opcode, String);

type ActiveRequests = Arc<parking_lot::Mutex<HashSet<ActiveRequestKey>>>;

// 预留和去重在同一个临界区内完成。任务取消或 panic 时也必须释放名额。
struct Reservation {
    active: ActiveRequests,
    key: ActiveRequestKey,
}

impl Reservation {
    fn try_new(active: &ActiveRequests, key: ActiveRequestKey) -> Option<Self> {
        let mut requests = active.lock();
        if requests.len() >= TFTP_MAX_SESSIONS || !requests.insert(key.clone()) {
            return None;
        }
        Some(Self {
            active: active.clone(),
            key,
        })
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.active.lock().remove(&self.key);
    }
}

pub(crate) async fn start_runtime(
    app: AppHandle,
    config: FileServicePublicConfig,
    root: std::path::PathBuf,
    bind_addr: SocketAddr,
) -> Result<Runtime, String> {
    let protocol = FileServiceProtocol::Tftp;
    let listeners = elevated::bind_service_sockets(
        protocol.rule(config.port),
        listener_specs(bind_addr),
        Some(BindSpec::udp(bind_addr, false)),
    )
    .await?;
    // 完成所有可能失败的初始化之后再派发任务，避免部分网卡已开始接收请求。
    let listeners = match prepare_listeners(listeners) {
        Ok(listeners) => listeners,
        Err(error) => return Err(protocol.rollback(config.port, error).await),
    };
    let active = ActiveRequests::default();
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let mut tasks = JoinSet::new();
    let emitter = transfer::emitter(app.clone());
    for (socket, local_ip) in listeners {
        let context = SessionContext {
            emitter: emitter.clone(),
            root: root.clone(),
            local_ip,
        };
        tasks.spawn(accept_loop(
            socket,
            context,
            active.clone(),
            shutdown_rx.clone(),
        ));
    }
    Ok(Runtime::monitor(
        app,
        config,
        protocol,
        shutdown_tx,
        supervise(tasks, shutdown_rx),
    ))
}

fn listener_specs(bind_addr: SocketAddr) -> Vec<BindSpec> {
    if !bind_addr.ip().is_unspecified() {
        vec![BindSpec::udp(bind_addr, false)]
    } else {
        local_listener_ips(bind_addr.is_ipv4())
            .into_iter()
            .map(|ip| BindSpec::udp(SocketAddr::new(ip, bind_addr.port()), true))
            .collect()
    }
}

fn prepare_listeners(sockets: Vec<BoundSocket>) -> Result<Vec<(UdpSocket, IpAddr)>, String> {
    if sockets.is_empty() {
        return Err("The TFTP listener was not created.".into());
    }
    sockets
        .into_iter()
        .map(|socket| {
            let BoundSocket::Udp(socket) = socket else {
                return Err("The TFTP listener protocol was invalid.".to_string());
            };
            let ip = socket.local_addr().map_err(|e| e.to_string())?.ip();
            let socket = UdpSocket::from_std(socket)
                .map_err(|error| format!("failed to prepare TFTP server socket: {error}"))?;
            Ok((socket, ip))
        })
        .collect()
}

// 多网卡共享服务状态，只有全部监听器退出后才能通知前端。
async fn supervise(mut tasks: JoinSet<()>, shutdown: watch::Receiver<bool>) -> Result<(), String> {
    while let Some(result) = tasks.join_next().await {
        if let Err(error) = result {
            logging::event("tftp.runtime", "tftp.listener.task_failed")
                .field("error", error)
                .warn();
        }
    }
    if *shutdown.borrow() {
        Ok(())
    } else {
        Err("All TFTP listeners stopped".into())
    }
}

async fn accept_loop(
    socket: UdpSocket,
    context: SessionContext,
    active: ActiveRequests,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut packet = [0u8; MAX_PACKET_SIZE];
    let mut sessions = JoinSet::new();
    let mut failures = 0u32;
    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => break,
            received = socket.recv_from(&mut packet) => {
                let (size, peer) = match received {
                    Ok(received) => {
                        failures = 0;
                        received
                    }
                    Err(error) => {
                        failures += 1;
                        if failures == 1 || failures == MAX_RECEIVE_FAILURES {
                            logging::event("tftp.runtime", "tftp.accept.failed")
                                .field("local_ip", context.local_ip)
                                .field("consecutive_failures", failures)
                                .field("error", error)
                                .warn();
                        }
                        if failures >= MAX_RECEIVE_FAILURES {
                            break;
                        }
                        tokio::select! {
                            _ = shutdown_rx.changed() => break,
                            _ = tokio::time::sleep(Duration::from_millis(100)) => continue,
                        }
                    }
                };
                let request = match parse_request(&packet[..size]) {
                    Ok(request) => request,
                    Err(error) => {
                        if let super::error::TransferError::Send(code, message) = error {
                            // The raw bytes go to the log: interop failures
                            // with boot-ROM clients are otherwise impossible
                            // to diagnose without a packet capture.
                            logging::event("tftp.protocol", "tftp.request.rejected")
                                .field("peer", peer)
                                .field("error", &message)
                                .field("packet", packet_preview(&packet[..size]))
                                .warn();
                            let _ = send_error(&socket, peer, code).await;
                        }
                        continue;
                    }
                };
                let key: ActiveRequestKey = (peer, request.opcode, request.filename.clone());
                // 重复或满载时丢弃请求，客户端会按 TFTP 的重试计时器重新发送。
                let Some(reservation) = Reservation::try_new(&active, key) else { continue; };
                let session_context = context.clone();
                let session_shutdown = shutdown_rx.clone();
                sessions.spawn(async move {
                    let result =
                        serve_session(session_context, peer, request, session_shutdown).await;
                    drop(reservation);
                    if let Err(error) = result {
                        if matches!(error, super::error::TransferError::Shutdown) { return; }
                        logging::event("tftp.runtime", "tftp.transfer.failed")
                            .field("peer", peer)
                            .field("error", error)
                            .warn();
                    }
                });
            }
            completed = sessions.join_next(), if !sessions.is_empty() => {
                if let Some(Err(error)) = completed {
                    logging::event("tftp.runtime", "tftp.transfer.task_failed")
                        .field("error", error.to_string())
                        .warn();
                }
            }
        }
    }
    // Sessions observe the shutdown flag through their own watch receivers;
    // give them a brief window to terminate transfers politely before aborting.
    let drain = async { while sessions.join_next().await.is_some() {} };
    if timeout(TFTP_TASK_DRAIN_TIMEOUT, drain).await.is_err() {
        logging::event("tftp.runtime", "tftp.sessions.drain_timeout")
            .field("local_ip", context.local_ip)
            .field("remaining", sessions.len())
            .warn();
        sessions.shutdown().await;
    }
}

/// Binds the request socket(s).  A specific bind address uses a single
/// socket; the wildcard binds one socket per concrete interface address
/// instead, so every reply is sent from the exact address the client used to
/// reach the server.  Routing-based source selection picks the wrong
/// interface on multi-homed hosts (overlapping subnets, virtual adapters),
/// and the client then never sees the response and keeps retransmitting.
fn local_listener_ips(ipv4: bool) -> Vec<IpAddr> {
    let mut ips: Vec<IpAddr> = match if_addrs::get_if_addrs() {
        Ok(interfaces) => interfaces
            .into_iter()
            .map(|interface| interface.ip())
            .filter(|ip| !ip.is_unspecified() && ip.is_ipv4() == ipv4)
            .collect(),
        Err(error) => {
            logging::event("tftp.runtime", "tftp.listener.enum_failed")
                .field("error", error.to_string())
                .warn();
            Vec::new()
        }
    };
    ips.sort();
    ips.dedup();
    ips
}

/// Hex-dumps the head of a rejected request packet for the rejection log.
fn packet_preview(packet: &[u8]) -> String {
    use std::fmt::Write;
    let shown = packet.len().min(96);
    let mut preview = String::with_capacity(shown * 3);
    for (index, byte) in packet[..shown].iter().enumerate() {
        if index > 0 {
            preview.push(' ');
        }
        let _ = write!(preview, "{byte:02x}");
    }
    if packet.len() > shown {
        preview.push_str(" ..");
    }
    preview
}

#[cfg(test)]
mod tests {
    use std::{net::Ipv4Addr, sync::Arc, time::Duration};

    use tokio::{net::UdpSocket, sync::watch, time::timeout};

    use super::{
        super::packet::TFTP_MAX_BLOCK_SIZE, super::session::SessionContext, accept_loop,
        listener_specs, prepare_listeners, ActiveRequests, BoundSocket,
    };
    use crate::ids;

    const IO_TIMEOUT: Duration = Duration::from_secs(5);

    #[tokio::test]
    async fn reservations_limit_all_listeners_and_recover_after_abort() {
        use super::{Opcode, Reservation, TFTP_MAX_SESSIONS};
        let active = ActiveRequests::default();
        let key = |i| {
            (
                "127.0.0.1:1234".parse().unwrap(),
                Opcode::Read,
                format!("{i}"),
            )
        };
        let first = Reservation::try_new(&active, key(0)).unwrap();
        assert!(Reservation::try_new(&active, key(0)).is_none());
        let task = tokio::spawn(async move {
            let _reservation = first;
            std::future::pending::<()>().await;
        });
        let rest: Vec<_> = (1..TFTP_MAX_SESSIONS)
            .map(|i| Reservation::try_new(&active, key(i)).unwrap())
            .collect();
        assert!(Reservation::try_new(&active, key(99)).is_none());
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(Reservation::try_new(&active, key(0)).is_some());
        drop(rest);
        assert!(active.lock().is_empty());
    }

    #[tokio::test]
    async fn partial_listener_failure_waits_for_last_interface() {
        for stop in [false, true] {
            let (shutdown, rx) = watch::channel(false);
            let (release, wait) = tokio::sync::oneshot::channel();
            let mut listeners = super::JoinSet::new();
            listeners.spawn(async {});
            listeners.spawn(async move {
                wait.await.unwrap();
            });
            let mut supervisor = tokio::spawn(super::supervise(listeners, rx));
            assert!(timeout(Duration::from_millis(50), &mut supervisor)
                .await
                .is_err());
            if stop {
                shutdown.send(true).unwrap();
            }
            release.send(()).unwrap();
            assert_eq!(
                timeout(IO_TIMEOUT, supervisor)
                    .await
                    .unwrap()
                    .unwrap()
                    .is_ok(),
                stop
            );
        }
    }

    fn request_packet(opcode: u16, filename: &str) -> Vec<u8> {
        let mut packet = opcode.to_be_bytes().to_vec();
        packet.extend_from_slice(filename.as_bytes());
        packet.push(0);
        packet.extend_from_slice(b"octet");
        packet.push(0);
        packet
    }

    /// Mirrors the RRQ a U-Boot built with CONFIG_MCAST_TFTP sends (Marvell
    /// switch boot ROMs): options include an EMPTY `multicast` value, which
    /// strict RFC 2347 parsers reject with ERROR 4 while tftpd32 accepts.
    fn uboot_mcast_request_packet(filename: &str) -> Vec<u8> {
        let mut packet = request_packet(1, filename);
        for field in [
            &b"timeout"[..],
            b"5",
            b"tsize",
            b"0",
            b"blksize",
            b"1468",
            b"multicast",
            b"",
        ] {
            packet.extend_from_slice(field);
            packet.push(0);
        }
        packet
    }

    async fn recv_packet(client: &UdpSocket, buffer: &mut [u8]) -> (usize, std::net::SocketAddr) {
        timeout(IO_TIMEOUT, client.recv_from(buffer))
            .await
            .expect("timed out waiting for a server packet")
            .expect("client socket failed")
    }

    /// Drives the real accept loop through a full WRQ upload and RRQ download
    /// over UDP, proving the session TID handoff works end to end.
    #[tokio::test]
    async fn upload_and_download_round_trip_over_udp() {
        let directory = std::env::temp_dir().join(format!("xterm-tftp-e2e-{}", ids::new_id()));
        std::fs::create_dir(&directory).unwrap();
        // The runtime stores a canonicalized root; path validation compares
        // against it, so the test must use the canonical form too (Windows
        // canonicalize returns verbatim \\?\ paths).
        let directory = std::fs::canonicalize(&directory).unwrap();
        let download_payload: Vec<u8> = (0..1500u32).map(|value| (value % 251) as u8).collect();
        std::fs::write(directory.join("seed.bin"), &download_payload).unwrap();

        let listener = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let listen_addr = listener.local_addr().unwrap();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let active_requests = ActiveRequests::default();
        let context = SessionContext {
            emitter: Arc::new(|_| {}),
            root: directory.clone(),
            local_ip: Ipv4Addr::LOCALHOST.into(),
        };
        let server = tokio::spawn(accept_loop(
            listener,
            context,
            active_requests.clone(),
            shutdown_rx,
        ));

        let client = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let mut buffer = [0u8; 2048];

        for (name, expected) in [
            ("missing.img", &b"\0\x05\0\x01File not found\0"[..]),
            ("bad\t.img", &b"\0\x05\0\x04Illegal TFTP operation\0"[..]),
            ("../outside", &b"\0\x05\0\x02Access violation\0"[..]),
        ] {
            client
                .send_to(&request_packet(1, name), listen_addr)
                .await
                .unwrap();
            let (size, _) = recv_packet(&client, &mut buffer).await;
            assert_eq!(&buffer[..size], expected);
        }

        // --- WRQ upload ---
        client
            .send_to(&request_packet(2, "upload.bin"), listen_addr)
            .await
            .unwrap();
        let (size, transfer_addr) = recv_packet(&client, &mut buffer).await;
        assert_eq!(
            &buffer[..size],
            &[0, 4, 0, 0],
            "WRQ must be answered by ACK(0)"
        );
        assert_ne!(
            transfer_addr.port(),
            listen_addr.port(),
            "server must answer from a new transfer ID (ephemeral port)"
        );

        // A retransmitted WRQ (client never saw ACK(0)) must not spawn a
        // competing session; the existing session retransmits on its own.
        client
            .send_to(&request_packet(2, "upload.bin"), listen_addr)
            .await
            .unwrap();
        let duplicate = timeout(Duration::from_millis(500), client.recv_from(&mut buffer)).await;
        assert!(
            duplicate.is_err(),
            "duplicate WRQ should not produce another session response"
        );
        assert_eq!(active_requests.lock().len(), 1);

        let upload_payload = b"hello tftp upload";
        let mut data = 3u16.to_be_bytes().to_vec();
        data.extend_from_slice(&1u16.to_be_bytes());
        data.extend_from_slice(upload_payload);
        client.send_to(&data, transfer_addr).await.unwrap();
        let (size, _) = recv_packet(&client, &mut buffer).await;
        assert_eq!(&buffer[..size], &[0, 4, 0, 1], "final DATA must be ACKed");

        // The upload commits asynchronously; poll briefly for the rename.
        let committed = directory.join("upload.bin");
        for _ in 0..50 {
            if committed.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(std::fs::read(&committed).unwrap(), upload_payload);

        // --- RRQ download ---
        client
            .send_to(&request_packet(1, "seed.bin\r\n"), listen_addr)
            .await
            .unwrap();
        let mut received = Vec::new();
        let mut expected_block = 1u16;
        loop {
            let (size, from) = recv_packet(&client, &mut buffer).await;
            assert_eq!(
                u16::from_be_bytes([buffer[0], buffer[1]]),
                3,
                "expected DATA"
            );
            let block = u16::from_be_bytes([buffer[2], buffer[3]]);
            assert_eq!(block, expected_block, "blocks must arrive in order");
            received.extend_from_slice(&buffer[4..size]);
            let ack = [0, 4, buffer[2], buffer[3]];
            client.send_to(&ack, from).await.unwrap();
            expected_block = expected_block.wrapping_add(1);
            if size < 4 + 512 {
                break;
            }
        }
        assert_eq!(received, download_payload);

        // --- RRQ download with U-Boot-style option negotiation ---
        // Regression: the empty-valued `multicast` option used to be rejected
        // with ERROR 4 ("malformed request"), breaking boot-ROM upgrades.
        //
        // Wait for the first download's session to retire its request key;
        // otherwise this RRQ — same peer, opcode and filename — is
        // deduplicated as a retransmission of the finished transfer.
        for _ in 0..50 {
            if active_requests.lock().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        client
            .send_to(&uboot_mcast_request_packet("seed.bin"), listen_addr)
            .await
            .unwrap();
        let (size, transfer_addr) = recv_packet(&client, &mut buffer).await;
        assert_eq!(
            u16::from_be_bytes([buffer[0], buffer[1]]),
            6,
            "an RRQ carrying options must be answered by OACK"
        );
        assert!(
            buffer[2..size].windows(7).any(|field| field == b"blksize"),
            "the OACK must acknowledge the negotiated block size"
        );
        client.send_to(&[0, 4, 0, 0], transfer_addr).await.unwrap();
        let mut received = Vec::new();
        loop {
            let (size, from) = recv_packet(&client, &mut buffer).await;
            assert_eq!(u16::from_be_bytes([buffer[0], buffer[1]]), 3);
            received.extend_from_slice(&buffer[4..size]);
            let ack = [0, 4, buffer[2], buffer[3]];
            client.send_to(&ack, from).await.unwrap();
            if size < 4 + TFTP_MAX_BLOCK_SIZE {
                break;
            }
        }
        assert_eq!(received, download_payload);

        shutdown_tx.send(true).unwrap();
        timeout(IO_TIMEOUT, server)
            .await
            .expect("accept loop did not shut down")
            .unwrap();
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[tokio::test]
    async fn wildcard_bind_creates_one_listener_per_interface() {
        let specs = listener_specs("0.0.0.0:0".parse().unwrap());
        let sockets = specs
            .into_iter()
            .filter_map(|spec| {
                assert!(spec.optional);
                let socket = std::net::UdpSocket::bind(spec.addr).ok()?;
                socket.set_nonblocking(true).unwrap();
                Some(BoundSocket::Udp(socket))
            })
            .collect();
        let sockets = prepare_listeners(sockets).unwrap();
        assert!(!sockets.is_empty());
        for (socket, ip) in &sockets {
            let addr = socket.local_addr().unwrap();
            assert_eq!(addr.ip(), *ip);
            assert!(!ip.is_unspecified());
        }
        assert!(
            sockets.iter().any(|(_, ip)| ip.is_loopback()),
            "wildcard listeners should include loopback for local clients"
        );
    }
}
