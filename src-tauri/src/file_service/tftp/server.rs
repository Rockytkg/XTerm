//! TFTP 服务端运行时生命周期：绑定端口、将每个 RRQ/WRQ 分发给独立会话任务的接收循环，以及优雅停机。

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

/// 标识进行中的请求，避免客户端在收到首个响应前重传的 RRQ/WRQ（RFC 1350）
/// 为同一传输创建相互竞争的新会话。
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
                            // 原始字节写入日志：没有报文抓取时，boot-ROM 客户端的
                            // 兼容性问题几乎无法排查。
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
    // 会话通过各自的 watch 接收端监听停机标志；先给短暂时间优雅结束传输，超时再强制终止。
    let drain = async { while sessions.join_next().await.is_some() {} };
    if timeout(TFTP_TASK_DRAIN_TIMEOUT, drain).await.is_err() {
        logging::event("tftp.runtime", "tftp.sessions.drain_timeout")
            .field("local_ip", context.local_ip)
            .field("remaining", sessions.len())
            .warn();
        sessions.shutdown().await;
    }
}

/// 枚举请求监听所用的本地地址。通配地址按每个具体网卡地址分别绑定监听，使每个应答
/// 都从客户端访问服务端所用的确切地址发出；否则在多宿主主机（重叠子网、虚拟网卡）上
/// 按路由选源可能选错源地址，导致客户端收不到响应而持续重传。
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

/// 将被拒绝请求报文的前部转储为十六进制字符串，用于拒绝日志。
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
    use std::fs;
    use std::{net::Ipv4Addr, sync::Arc, time::Duration};

    use tokio::{net::UdpSocket, sync::watch, time::timeout};

    use super::{super::session::SessionContext, accept_loop, ActiveRequests};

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

    fn request_packet(opcode: u16, filename: &str) -> Vec<u8> {
        let mut packet = opcode.to_be_bytes().to_vec();
        packet.extend_from_slice(filename.as_bytes());
        packet.push(0);
        packet.extend_from_slice(b"octet");
        packet.push(0);
        packet
    }

    async fn recv_packet(client: &UdpSocket, buffer: &mut [u8]) -> (usize, std::net::SocketAddr) {
        timeout(IO_TIMEOUT, client.recv_from(buffer))
            .await
            .expect("timed out waiting for a server packet")
            .expect("client socket failed")
    }

    async fn read_rrq_download(client: &UdpSocket) -> Vec<u8> {
        let mut buf = [0u8; 2048];
        let mut received = Vec::new();
        loop {
            let (size, from) = recv_packet(client, &mut buf).await;
            assert_eq!(u16::from_be_bytes([buf[0], buf[1]]), 3);
            received.extend_from_slice(&buf[4..size]);
            client.send_to(&[0, 4, buf[2], buf[3]], from).await.unwrap();
            if size < 4 + 512 {
                break;
            }
        }
        received
    }

    #[tokio::test]
    async fn upload_and_download_round_trip_over_udp() {
        let dir = tempfile::tempdir().unwrap();
        let directory = fs::canonicalize(dir.path()).unwrap();
        let download_payload: Vec<u8> = (0..1500u32).map(|value| (value % 251) as u8).collect();
        fs::write(directory.join("seed.bin"), &download_payload).unwrap();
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
        client
            .send_to(&request_packet(2, "upload.bin"), listen_addr)
            .await
            .unwrap();
        let (size, transfer_addr) = recv_packet(&client, &mut buffer).await;
        assert_eq!(&buffer[..size], &[0, 4, 0, 0]);
        assert_ne!(transfer_addr.port(), listen_addr.port());
        client
            .send_to(&request_packet(2, "upload.bin"), listen_addr)
            .await
            .unwrap();
        assert!(
            timeout(Duration::from_millis(500), client.recv_from(&mut buffer))
                .await
                .is_err()
        );
        assert_eq!(active_requests.lock().len(), 1);
        client
            .send_to(&[0, 3, 0, 1, b'h', b'e', b'l', b'l', b'o'], transfer_addr)
            .await
            .unwrap();
        let (size, _) = recv_packet(&client, &mut buffer).await;
        assert_eq!(&buffer[..size], &[0, 4, 0, 1]);
        let committed = directory.join("upload.bin");
        for _ in 0..50 {
            if committed.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(fs::read(&committed).unwrap(), b"hello");
        client
            .send_to(&request_packet(1, "seed.bin\r\n"), listen_addr)
            .await
            .unwrap();
        assert_eq!(read_rrq_download(&client).await, download_payload);
        shutdown_tx.send(true).unwrap();
        timeout(IO_TIMEOUT, server).await.unwrap().unwrap();
    }
}
