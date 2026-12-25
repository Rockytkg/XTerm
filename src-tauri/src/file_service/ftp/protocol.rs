use std::{net::SocketAddr, ops::RangeInclusive, path::PathBuf, sync::Arc};

use async_trait::async_trait;
use libunftp::{
    notification::{DataEvent, DataListener, EventMeta, TransferObserver},
    options::ActivePassiveMode,
    Server, ServerBuilder,
};
use tauri::AppHandle;
use tokio::sync::watch;
use unftp_core::auth::{AuthenticationError, Authenticator, Credentials, DefaultUser, Principal};

use super::{passive::PassiveBinder, storage::FtpStorage};
use crate::file_service::listener;
use crate::{
    file_service::{
        manager::SharedPassword,
        models::{FileServicePublicConfig, DEFAULT_FTP_PASSIVE_END, DEFAULT_FTP_PASSIVE_START},
        password::passwords_equal,
        runtime::Runtime,
        transfer::{self, TransferEmitter},
        FileServiceProtocol,
    },
    logging,
};

const FTP_IDLE_SESSION_TIMEOUT_SECS: u64 = 300;

struct ProgressListener {
    peer: SocketAddr,
    emit: TransferEmitter,
}

impl std::fmt::Debug for ProgressListener {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProgressListener")
            .field("peer", &self.peer)
            .finish_non_exhaustive()
    }
}

struct Progress(parking_lot::Mutex<Option<transfer::TransferProgress>>);

impl TransferObserver for Progress {
    fn download_size(&self, offset: u64, size: u64) {
        if let Some(progress) = self.0.lock().as_mut() {
            progress.set_progress(offset.min(size), size);
        }
    }
    fn advance(&self, bytes: usize) {
        if let Some(progress) = self.0.lock().as_mut() {
            progress.add(bytes);
        }
    }
    fn finish(&self, error: Option<String>) {
        if let Some(progress) = self.0.lock().take() {
            progress.finish(error);
        }
    }
}

#[async_trait]
impl DataListener for ProgressListener {
    fn start_transfer(
        &self,
        path: &std::path::Path,
        upload: bool,
        _offset: u64,
    ) -> Option<Arc<dyn TransferObserver>> {
        let event = crate::file_service::models::FileTransferEvent::new(
            crate::ids::new_id(),
            if upload { "write" } else { "read" },
            path.to_string_lossy().into_owned(),
            self.peer.to_string(),
            0,
        );
        let progress = transfer::TransferProgress::start(
            event,
            self.emit.clone(),
            "FTP transfer interrupted before completion",
        );
        Some(Arc::new(Progress(parking_lot::Mutex::new(Some(progress)))))
    }

    async fn receive_data_event(&self, _event: DataEvent, _meta: EventMeta) {}
}

struct PasswordAuthenticator {
    username: String,
    password: SharedPassword,
}

impl std::fmt::Debug for PasswordAuthenticator {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PasswordAuthenticator")
            .finish_non_exhaustive()
    }
}

#[async_trait]
impl Authenticator for PasswordAuthenticator {
    async fn authenticate(
        &self,
        username: &str,
        credentials: &Credentials,
    ) -> Result<Principal, AuthenticationError> {
        // 审计拒绝事件：只记用户名，绝不记口令。
        let provided = credentials.password.as_deref().unwrap_or_default();
        let error = if username != self.username {
            Some(AuthenticationError::BadUser)
        } else if !passwords_equal(provided, &self.password.read()) {
            Some(AuthenticationError::BadPassword)
        } else {
            None
        };
        if let Some(error) = error {
            logging::event("ftp.runtime", "ftp.auth.rejected")
                .field("username", username)
                .info();
            return Err(error);
        }
        Ok(Principal {
            username: username.to_string(),
        })
    }
}

// service() 消耗一个 Server，每个连接单独构建协议处理器和共享其存储上下文。
struct Sessions {
    root: PathBuf,
    auth: Arc<PasswordAuthenticator>,
    passive_ports: RangeInclusive<u16>,
    emit: TransferEmitter,
}

impl Sessions {
    fn server(
        &self,
        binder: PassiveBinder,
        peer: SocketAddr,
    ) -> Result<Server<FtpStorage, DefaultUser>, String> {
        // 存储工厂本身不能返回错误；在阻塞线程提前确认共享目录可用，失效时只拒绝当前连接。
        let storage = FtpStorage::new(&self.root)
            .map_err(|error| format!("failed to open FTP shared directory: {error}"))?;
        ServerBuilder::with_authenticator(Box::new(move || storage.clone()), self.auth.clone())
            .notify_data(ProgressListener {
                peer,
                emit: self.emit.clone(),
            })
            .binder(binder)
            .passive_ports(self.passive_ports.clone())
            .active_passive_mode(ActivePassiveMode::ActiveAndPassive)
            .idle_session_timeout(FTP_IDLE_SESSION_TIMEOUT_SECS)
            .build()
            .map_err(|error| error.to_string())
    }

    async fn start(
        self,
        socket: std::net::TcpListener,
        shutdown: watch::Receiver<bool>,
    ) -> Result<listener::Worker, String> {
        let sessions = Arc::new(self);
        let binder = PassiveBinder::default();
        listener::start("ftp.runtime", socket, shutdown, move |stream, peer| {
            let binder = binder.clone();
            let sessions = sessions.clone();
            async move {
                // 打开网络共享目录可能阻塞，不能占用所有会话共用的 I/O 线程。
                let server = tokio::task::spawn_blocking(move || sessions.server(binder, peer))
                    .await
                    .map_err(|error| error.to_string())??;
                server
                    .service(stream)
                    .await
                    .map_err(|error| error.to_string())
            }
        })
        .await
    }
}

pub(crate) async fn start_runtime(
    app: AppHandle,
    config: FileServicePublicConfig,
    root: PathBuf,
    bind_addr: std::net::SocketAddr,
    password: SharedPassword,
) -> Result<Runtime, String> {
    let passive_ports = DEFAULT_FTP_PASSIVE_START..=DEFAULT_FTP_PASSIVE_END;
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let auth = Arc::new(PasswordAuthenticator {
        username: config.username.clone(),
        password,
    });
    let sessions = Sessions {
        root,
        auth,
        passive_ports,
        emit: transfer::emitter(app.clone()),
    };
    // 在授权前确认文件系统后端能够打开共享目录，无需创建一次性协议实例。
    let path = sessions.root.clone();
    tokio::task::spawn_blocking(move || FtpStorage::validate_root(&path))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("failed to open FTP shared directory: {error}"))?;
    let protocol = FileServiceProtocol::Ftp;
    let socket = protocol.bind_tcp(bind_addr).await?;
    let worker = sessions.start(socket, shutdown_rx).await;
    Runtime::tcp(app, config, protocol, shutdown_tx, worker).await
}

#[cfg(test)]
mod tests {
    use std::{
        net::{IpAddr, Ipv4Addr, SocketAddr},
        ops::RangeInclusive,
        path::{Path, PathBuf},
        sync::{Arc, Mutex},
        time::{Duration, Instant},
    };

    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
        net::{
            tcp::{OwnedReadHalf, OwnedWriteHalf},
            TcpListener, TcpStream,
        },
        sync::watch,
        time::timeout,
    };

    use super::{listener, FileServiceProtocol, PasswordAuthenticator, Sessions};
    use crate::file_service::{models::FileTransferEvent, transfer::TransferEmitter};

    const IO_TIMEOUT: Duration = Duration::from_secs(10);

    type SharedEvents = Arc<Mutex<Vec<FileTransferEvent>>>;

    fn noop_emitter() -> TransferEmitter {
        Arc::new(|_| {})
    }

    fn recording_emitter(events: &SharedEvents) -> TransferEmitter {
        let events = events.clone();
        Arc::new(move |event| {
            events.lock().unwrap().push(event.clone());
        })
    }

    async fn wait_for_event(
        events: &SharedEvents,
        pred: impl Fn(&FileTransferEvent) -> bool,
    ) -> FileTransferEvent {
        let deadline = Instant::now() + IO_TIMEOUT;
        loop {
            if let Some(event) = events
                .lock()
                .unwrap()
                .iter()
                .find(|event| pred(event))
                .cloned()
            {
                return event;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for FTP transfer event"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    fn has_staging_files(root: &Path) -> bool {
        std::fs::read_dir(root)
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().contains(".part"))
    }

    fn free_port() -> u16 {
        std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    struct FtpClient {
        reader: BufReader<OwnedReadHalf>,
        writer: OwnedWriteHalf,
    }

    impl FtpClient {
        async fn connect(addr: SocketAddr) -> Self {
            let stream = timeout(IO_TIMEOUT, TcpStream::connect(addr))
                .await
                .expect("control connect timed out")
                .expect("control connect failed");
            let (reader, writer) = stream.into_split();
            let mut client = Self {
                reader: BufReader::new(reader),
                writer,
            };
            let (code, _) = client.read_reply().await;
            assert_eq!(code, 220, "server greeting");
            client
        }

        async fn command(&mut self, command: &str) -> (u16, String) {
            self.writer
                .write_all(command.as_bytes())
                .await
                .expect("write command");
            self.writer.write_all(b"\r\n").await.expect("write CRLF");
            self.read_reply().await
        }

        async fn read_reply(&mut self) -> (u16, String) {
            let mut text = String::new();
            loop {
                let mut line = String::new();
                let read = timeout(IO_TIMEOUT, self.reader.read_line(&mut line))
                    .await
                    .expect("reply timed out")
                    .expect("read reply");
                assert!(read > 0, "control connection closed unexpectedly");
                text.push_str(&line);
                if line.len() >= 4
                    && line.as_bytes()[3] == b' '
                    && line[..3].bytes().all(|byte| byte.is_ascii_digit())
                {
                    break;
                }
            }
            (text[..3].parse().unwrap(), text)
        }
    }

    async fn login(client: &mut FtpClient) {
        let (code, _) = client.command("USER admin").await;
        assert_eq!(code, 331, "USER should ask for the password");
        let (code, _) = client.command("PASS admin").await;
        assert_eq!(code, 230, "PASS should authenticate");
        let (code, _) = client.command("TYPE I").await;
        assert_eq!(code, 200, "TYPE I reply");
    }

    /// 发出 PASV 并连上通告的数据地址，返回数据流和通告的 IPv4 地址。
    /// 通配绑定时 PASV 必须通告客户端接入的具体接口地址——若回退为
    /// 0.0.0.0，握手正常但数据连接无处可去，正是本测试守护的回归。
    async fn passive_data_stream(client: &mut FtpClient) -> (TcpStream, Ipv4Addr) {
        let (code, text) = client.command("PASV").await;
        assert_eq!(code, 227, "PASV reply: {text}");
        let start = text.find('(').expect("PASV reply lacks an address tuple");
        let end = text[start..]
            .find(')')
            .map(|offset| start + offset)
            .expect("PASV reply lacks a closing parenthesis");
        let parts = text[start + 1..end]
            .split(',')
            .map(|part| part.trim().parse::<u8>().expect("PASV reply octet"))
            .collect::<Vec<_>>();
        assert_eq!(parts.len(), 6, "PASV reply must hold 6 octets: {text}");
        let host = Ipv4Addr::new(parts[0], parts[1], parts[2], parts[3]);
        assert!(
            !host.is_unspecified(),
            "PASV must not advertise the wildcard address: {text}"
        );
        let port = u16::from_be_bytes([parts[4], parts[5]]);
        let stream = timeout(IO_TIMEOUT, TcpStream::connect((host, port)))
            .await
            .expect("passive data connect timed out")
            .expect("passive data connect failed");
        (stream, host)
    }

    async fn read_to_end(stream: &mut TcpStream) -> Vec<u8> {
        let mut data = Vec::new();
        timeout(IO_TIMEOUT, stream.read_to_end(&mut data))
            .await
            .expect("data read timed out")
            .expect("data read failed");
        data
    }

    struct TestServer {
        shutdown: watch::Sender<bool>,
        task: listener::Worker,
        root: PathBuf,
        control_addr: SocketAddr,
    }

    /// 只跳过系统防火墙操作，监听和协议处理与生产路径一致。
    async fn start_test_server(passive_ports: RangeInclusive<u16>) -> TestServer {
        start_test_server_with_emitter(passive_ports, noop_emitter()).await
    }

    async fn start_test_server_with_emitter(
        passive_ports: RangeInclusive<u16>,
        emit: TransferEmitter,
    ) -> TestServer {
        let root = std::env::temp_dir().join(format!("xterm-ftp-e2e-{}", crate::ids::new_id()));
        std::fs::create_dir(&root).unwrap();
        // 与生产路径一致使用 canonical 形式（Windows 上为 \\?\ 前缀路径）。
        let root = std::fs::canonicalize(root).unwrap();
        let socket = std::net::TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap();
        socket.set_nonblocking(true).unwrap();
        let control_port = socket.local_addr().unwrap().port();
        let auth = Arc::new(PasswordAuthenticator {
            username: "admin".to_string(),
            password: Arc::new(parking_lot::RwLock::new("admin".to_string())),
        });
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let task = Sessions {
            root: root.clone(),
            auth,
            passive_ports,
            emit,
        }
        .start(socket, shutdown_rx)
        .await
        .unwrap();
        TestServer {
            shutdown: shutdown_tx,
            task,
            root,
            control_addr: SocketAddr::from((Ipv4Addr::LOCALHOST, control_port)),
        }
    }

    #[tokio::test]
    async fn occupied_control_port_fails_before_start_returns() {
        let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let auth = Arc::new(PasswordAuthenticator {
            username: "admin".into(),
            password: Arc::new(parking_lot::RwLock::new("test-only".into())),
        });
        assert!(!format!("{auth:?}").contains("test-only"));
        let result = FileServiceProtocol::Ftp
            .bind_tcp(occupied.local_addr().unwrap())
            .await;
        assert!(result.is_err());
    }

    impl TestServer {
        async fn stop(self) {
            let _ = self.shutdown.send(true);
            timeout(IO_TIMEOUT, self.task)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unavailable_root_only_rejects_new_session_and_can_recover() {
        let server = start_test_server(50000..=50100).await;
        let mut existing = FtpClient::connect(server.control_addr).await;
        login(&mut existing).await;
        let moved = server.root.with_extension("moved");
        std::fs::rename(&server.root, &moved).unwrap();
        let mut rejected = TcpStream::connect(server.control_addr).await.unwrap();
        let mut byte = [0];
        let closed = timeout(IO_TIMEOUT, rejected.read(&mut byte)).await.unwrap();
        std::fs::rename(&moved, &server.root).unwrap();
        assert!(matches!(closed, Ok(0) | Err(_)));
        assert_eq!(existing.command("NOOP").await.0, 200);
        let mut recovered = FtpClient::connect(server.control_addr).await;
        login(&mut recovered).await;
        server.stop().await;
    }

    #[tokio::test]
    async fn stop_releases_active_control_and_pending_passive_listeners() {
        let port = free_port();
        let server = start_test_server(port..=port).await;
        let address = server.control_addr;
        let mut first = FtpClient::connect(address).await;
        login(&mut first).await;
        assert_eq!(first.command("EPSV").await.0, 229);
        let mut second = FtpClient::connect(address).await;
        login(&mut second).await;
        assert_eq!(second.command("EPSV").await.0, 425);
        server.stop().await;
        let mut buf = [0; 1];
        let closed = timeout(IO_TIMEOUT, first.reader.read(&mut buf))
            .await
            .unwrap();
        assert!(matches!(closed, Ok(0) | Err(_)));
        let _control = TcpListener::bind((Ipv4Addr::UNSPECIFIED, address.port()))
            .await
            .unwrap();
        let _data = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn extended_passive_resume_handles_utf8_and_spaces() {
        let port = free_port();
        let server = start_test_server(port..=port).await;
        std::fs::write(server.root.join("文件 01.bin"), b"abcdef").unwrap();
        let mut client = FtpClient::connect(server.control_addr).await;
        login(&mut client).await;
        let (code, reply) = client.command("EPSV").await;
        assert_eq!(code, 229);
        assert!(reply.contains(&format!("(|||{port}|)")), "{reply}");
        let mut data = timeout(IO_TIMEOUT, TcpStream::connect((Ipv4Addr::LOCALHOST, port)))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(client.command("REST 3").await.0, 350);
        assert_eq!(client.command("RETR 文件 01.bin").await.0, 150);
        assert_eq!(read_to_end(&mut data).await, b"def");
        assert_eq!(client.read_reply().await.0, 226);
        server.stop().await;
    }

    /// 经 127.0.0.1 走完被动下载/上传和主动列表：0.0.0.0 绑定下握手成功之后
    /// 数据通道必须同样可用。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn wildcard_bind_serves_passive_and_active_transfers() {
        let passive_start = free_port();
        let server = start_test_server(passive_start..=passive_start.saturating_add(4)).await;
        let payload: Vec<u8> = (0..4096u32).map(|value| (value % 251) as u8).collect();
        std::fs::write(server.root.join("seed.bin"), &payload).unwrap();

        let mut client = FtpClient::connect(server.control_addr).await;
        login(&mut client).await;

        let (mut data, host) = passive_data_stream(&mut client).await;
        assert!(host.is_loopback(), "loopback session advertises {host}");
        let (code, _) = client.command("RETR seed.bin").await;
        assert_eq!(code, 150, "RETR preliminary reply");
        let received = read_to_end(&mut data).await;
        let (code, _) = client.read_reply().await;
        assert_eq!(code, 226, "RETR completion reply");
        assert_eq!(received, payload);

        let (mut data, _) = passive_data_stream(&mut client).await;
        let (code, _) = client.command("STOR upload.bin").await;
        assert_eq!(code, 150, "STOR preliminary reply");
        data.write_all(b"hello ftp upload").await.unwrap();
        data.shutdown().await.unwrap();
        let (code, _) = client.read_reply().await;
        assert_eq!(code, 226, "STOR completion reply");
        assert_eq!(
            std::fs::read(server.root.join("upload.bin")).unwrap(),
            b"hello ftp upload"
        );

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (code, _) = client
            .command(&format!("PORT 127,0,0,1,{},{}", port >> 8, port & 0xFF))
            .await;
        assert_eq!(code, 200, "PORT reply");
        let accept = tokio::spawn(async move {
            let (mut stream, _) = timeout(IO_TIMEOUT, listener.accept())
                .await
                .expect("active data connect timed out")
                .expect("active data accept failed");
            read_to_end(&mut stream).await
        });
        let (code, _) = client.command("NLST").await;
        assert_eq!(code, 150, "NLST preliminary reply");
        let listing = String::from_utf8(accept.await.unwrap()).unwrap();
        let (code, _) = client.read_reply().await;
        assert_eq!(code, 226, "NLST completion reply");
        assert!(listing.contains("seed.bin"), "listing: {listing}");
        assert!(listing.contains("upload.bin"), "listing: {listing}");

        server.stop().await;
    }

    /// 多网卡主机上，经非回环网卡接入时 PASV 必须通告该网卡的地址，
    /// 而不是 0.0.0.0 或其它网卡的地址。无可用网卡时跳过。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn wildcard_bind_advertises_the_per_connection_interface_ip() {
        let interface_ip = if_addrs::get_if_addrs()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|interface| match interface.ip() {
                IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_link_local() => Some(ip),
                _ => None,
            })
            .next();
        let Some(interface_ip) = interface_ip else {
            eprintln!("no usable non-loopback IPv4 interface; skipping");
            return;
        };
        let passive_start = free_port();
        let server = start_test_server(passive_start..=passive_start.saturating_add(4)).await;
        std::fs::write(server.root.join("nic.txt"), b"via interface").unwrap();

        let control_addr = SocketAddr::new(IpAddr::V4(interface_ip), server.control_addr.port());
        let mut client = FtpClient::connect(control_addr).await;
        login(&mut client).await;
        let (mut data, host) = passive_data_stream(&mut client).await;
        assert_eq!(
            host, interface_ip,
            "PASV must advertise the interface the client connected through"
        );
        let (code, _) = client.command("RETR nic.txt").await;
        assert_eq!(code, 150, "RETR preliminary reply");
        let received = read_to_end(&mut data).await;
        let (code, _) = client.read_reply().await;
        assert_eq!(code, 226, "RETR completion reply");
        assert_eq!(received, b"via interface");

        server.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stor_streams_live_progress_and_atomically_replaces_target() {
        let events: SharedEvents = Arc::new(Mutex::new(Vec::new()));
        let port = free_port();
        let server = start_test_server_with_emitter(port..=port, recording_emitter(&events)).await;
        std::fs::write(server.root.join("report.cfg"), b"original config").unwrap();

        let mut client = FtpClient::connect(server.control_addr).await;
        login(&mut client).await;
        let (mut data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("STOR report.cfg").await.0, 150);

        let chunk = vec![0x5au8; 64 * 1024];
        data.write_all(&chunk).await.unwrap();
        // TransferProgress 按 80ms 节流：跨过窗口再写一批，确保产生非终态进度事件。
        tokio::time::sleep(Duration::from_millis(120)).await;
        data.write_all(&chunk).await.unwrap();

        let live = wait_for_event(&events, |event| {
            !event.done && event.error.is_none() && event.transferred > 0
        })
        .await;
        assert_eq!(live.direction, "write");
        assert!(
            live.peer.starts_with("127.0.0.1:"),
            "peer must be client socket addr: {}",
            live.peer
        );
        assert_eq!(live.total, 0, "STOR total is unknown while streaming");
        assert_eq!(
            std::fs::read(server.root.join("report.cfg")).unwrap(),
            b"original config",
            "target must not be truncated while upload is in progress"
        );
        assert!(
            has_staging_files(&server.root),
            "upload should stage into a .part file"
        );

        data.write_all(b"tail-bytes").await.unwrap();
        data.shutdown().await.unwrap();
        assert_eq!(client.read_reply().await.0, 226);
        drop(data);

        let done = wait_for_event(&events, |event| {
            event.transfer_id == live.transfer_id && event.done
        })
        .await;
        assert!(done.error.is_none());
        assert_eq!(done.transferred, 2 * 64 * 1024 + b"tail-bytes".len() as u64);
        assert_eq!(done.total, done.transferred);
        let mut expected = Vec::new();
        expected.extend_from_slice(&chunk);
        expected.extend_from_slice(&chunk);
        expected.extend_from_slice(b"tail-bytes");
        assert_eq!(
            std::fs::read(server.root.join("report.cfg")).unwrap(),
            expected
        );
        assert!(
            !has_staging_files(&server.root),
            "no staging files left after commit"
        );
        assert!(
            events
                .lock()
                .unwrap()
                .iter()
                .all(|event| event.transfer_id == done.transfer_id),
            "a single STOR must use one transfer id"
        );

        // 空文件上传也必须产生完成终态（覆盖原先 DataEvent::Put 空文件测试的语义）。
        let events_before = events.lock().unwrap().len();
        let (mut empty_data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("STOR empty.bin").await.0, 150);
        empty_data.shutdown().await.unwrap();
        assert_eq!(client.read_reply().await.0, 226);
        drop(empty_data);
        let empty_done = wait_for_event(&events, |event| {
            event.name.contains("empty.bin") && event.done && event.error.is_none()
        })
        .await;
        assert_eq!(empty_done.transferred, 0);
        assert!(events.lock().unwrap().len() > events_before);

        server.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stor_early_error_emits_terminal_event_and_no_temp_files() {
        let events: SharedEvents = Arc::new(Mutex::new(Vec::new()));
        let port = free_port();
        let server = start_test_server_with_emitter(port..=port, recording_emitter(&events)).await;
        let mut client = FtpClient::connect(server.control_addr).await;
        login(&mut client).await;

        let (data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("STOR missing-dir/f.cfg").await.0, 150);
        let (code, _) = client.read_reply().await;
        assert_eq!(
            code, 550,
            "missing parent directory must be rejected with 550"
        );
        drop(data);

        let failed = wait_for_event(&events, |event| event.error.is_some()).await;
        assert!(!failed.done);
        assert_eq!(failed.transferred, 0);
        assert!(failed.name.contains("f.cfg"));
        assert!(!has_staging_files(&server.root));
        assert_eq!(client.command("NOOP").await.0, 200);

        server.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn abor_during_stor_aborts_at_once_and_preserves_target() {
        let events: SharedEvents = Arc::new(Mutex::new(Vec::new()));
        let port = free_port();
        let server = start_test_server_with_emitter(port..=port, recording_emitter(&events)).await;
        std::fs::write(server.root.join("abort.cfg"), b"keep me intact").unwrap();

        let mut client = FtpClient::connect(server.control_addr).await;
        login(&mut client).await;
        let (mut data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("STOR abort.cfg").await.0, 150);

        let chunk = vec![7u8; 64 * 1024];
        data.write_all(&chunk).await.unwrap();
        tokio::time::sleep(Duration::from_millis(120)).await;
        data.write_all(&chunk).await.unwrap();
        let live = wait_for_event(&events, |event| !event.done && event.transferred > 0).await;

        let (code, _) = client.command("ABOR").await;
        assert_eq!(code, 226, "ABOR must be answered while STOR is in progress");
        assert_eq!(
            client.command("NOOP").await.0,
            200,
            "control loop must remain usable"
        );
        drop(data);

        let failed = wait_for_event(&events, |event| {
            event.transfer_id == live.transfer_id && (event.done || event.error.is_some())
        })
        .await;
        assert!(!failed.done && failed.error.is_some());
        assert_eq!(
            std::fs::read(server.root.join("abort.cfg")).unwrap(),
            b"keep me intact"
        );
        assert!(!has_staging_files(&server.root));

        server.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn abor_during_retr_with_stalled_client_stops_at_once() {
        let events: SharedEvents = Arc::new(Mutex::new(Vec::new()));
        let port = free_port();
        let server = start_test_server_with_emitter(port..=port, recording_emitter(&events)).await;
        let sparse = std::fs::File::create(server.root.join("huge.bin")).unwrap();
        sparse.set_len(16 * 1024 * 1024).unwrap();

        let mut client = FtpClient::connect(server.control_addr).await;
        login(&mut client).await;
        let (data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("RETR huge.bin").await.0, 150);
        // 客户端不读取数据连接，让服务器在写 socket 上阻塞。
        tokio::time::sleep(Duration::from_millis(150)).await;

        let started = Instant::now();
        let (code, _) = client.command("ABOR").await;
        assert_eq!(code, 226, "ABOR must interrupt a blocked RETR");
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(client.command("NOOP").await.0, 200);
        drop(data);

        let failed = wait_for_event(&events, |event| event.error.is_some()).await;
        assert!(!failed.done);
        assert_eq!(failed.direction, "read");

        server.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stop_server_mid_upload_emits_terminal_error_and_cleans_staging() {
        let events: SharedEvents = Arc::new(Mutex::new(Vec::new()));
        let port = free_port();
        let server = start_test_server_with_emitter(port..=port, recording_emitter(&events)).await;
        std::fs::write(server.root.join("stop.cfg"), b"before stop").unwrap();

        let mut client = FtpClient::connect(server.control_addr).await;
        login(&mut client).await;
        let (mut data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("STOR stop.cfg").await.0, 150);
        data.write_all(&vec![1u8; 64 * 1024]).await.unwrap();
        tokio::time::sleep(Duration::from_millis(120)).await;
        data.write_all(&[2u8; 1024]).await.unwrap();
        wait_for_event(&events, |event| !event.done && event.transferred > 0).await;

        // listener 停机先 drop 子任务再结束 worker channel，返回时 Drop 副作用已全部发生。
        let TestServer {
            shutdown,
            task,
            root,
            ..
        } = server;
        let _ = shutdown.send(true);
        timeout(IO_TIMEOUT, task).await.unwrap().unwrap().unwrap();
        drop(data);
        drop(client);

        let interrupted = wait_for_event(&events, |event| event.error.is_some()).await;
        assert!(!interrupted.done);
        assert_eq!(
            std::fs::read(root.join("stop.cfg")).unwrap(),
            b"before stop",
            "aborted upload must preserve the previous target file"
        );
        assert!(!has_staging_files(&root));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn channel_progress_counts_append_payload_and_resumed_download() {
        let events: SharedEvents = Arc::new(Mutex::new(Vec::new()));
        let port = free_port();
        let server = start_test_server_with_emitter(port..=port, recording_emitter(&events)).await;
        std::fs::write(server.root.join("progress.bin"), b"seed").unwrap();
        let mut client = FtpClient::connect(server.control_addr).await;
        login(&mut client).await;
        let (mut data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("APPE progress.bin").await.0, 150);
        data.write_all(b"xyz").await.unwrap();
        data.shutdown().await.unwrap();
        assert_eq!(client.read_reply().await.0, 226);
        let upload = wait_for_event(&events, |e| e.done && e.direction == "write").await;
        assert_eq!((upload.transferred, upload.total), (3, 3));
        assert_eq!(client.command("REST 2").await.0, 350);
        let (mut data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("RETR progress.bin").await.0, 150);
        assert_eq!(read_to_end(&mut data).await, b"edxyz");
        assert_eq!(client.read_reply().await.0, 226);
        let download = wait_for_event(&events, |e| e.done && e.direction == "read").await;
        assert_eq!((download.transferred, download.total), (7, 7));
        assert_ne!(upload.transfer_id, download.transfer_id);
        assert_eq!(
            events
                .lock()
                .unwrap()
                .iter()
                .filter(|e| e.done || e.error.is_some())
                .count(),
            2
        );
        server.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rest_offset_is_single_use_and_pipelined_quit_never_hangs() {
        let port = free_port();
        let server = start_test_server(port..=port).await;
        std::fs::write(server.root.join("seed.bin"), b"0123456789").unwrap();

        let mut client = FtpClient::connect(server.control_addr).await;
        login(&mut client).await;

        // 失败的 RETR 后不能残留偏移。
        assert_eq!(client.command("REST 4").await.0, 350);
        let (mut data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("RETR missing.bin").await.0, 150);
        assert_eq!(read_to_end(&mut data).await, b"");
        assert_eq!(client.read_reply().await.0, 550);
        drop(data);

        let (mut data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("RETR seed.bin").await.0, 150);
        assert_eq!(read_to_end(&mut data).await, b"0123456789");
        assert_eq!(client.read_reply().await.0, 226);
        drop(data);

        assert_eq!(client.command("REST 11").await.0, 350);
        let (mut data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("RETR seed.bin").await.0, 150);
        assert_eq!(read_to_end(&mut data).await, b"");
        assert_eq!(client.read_reply().await.0, 550);
        drop(data);

        // 425（无数据连接）同样消费 REST 偏移。
        assert_eq!(client.command("REST 6").await.0, 350);
        assert_eq!(client.command("STOR leak.bin").await.0, 425);
        let (mut data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("STOR leak.bin").await.0, 150);
        data.write_all(b"abc").await.unwrap();
        data.shutdown().await.unwrap();
        assert_eq!(client.read_reply().await.0, 226);
        drop(data);
        assert_eq!(std::fs::read(server.root.join("leak.bin")).unwrap(), b"abc");

        // REST STOR 保留前缀并写入新字节。
        assert_eq!(client.command("REST 4").await.0, 350);
        let (mut data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("STOR seed.bin").await.0, 150);
        data.write_all(b"XYZ").await.unwrap();
        data.shutdown().await.unwrap();
        assert_eq!(client.read_reply().await.0, 226);
        drop(data);
        assert_eq!(
            std::fs::read(server.root.join("seed.bin")).unwrap(),
            b"0123XYZ"
        );

        // 流水线连发 QUIT 不能因内部队列满而卡死控制循环。
        client
            .writer
            .write_all(b"NOOP\r\nQUIT\r\nNOOP\r\nQUIT\r\n")
            .await
            .unwrap();
        let mut codes = Vec::new();
        for _ in 0..5 {
            let (code, _) = client.read_reply().await;
            codes.push(code);
            if code == 221 {
                break;
            }
        }
        assert!(
            codes.contains(&200) && codes.contains(&221),
            "unexpected pipelined replies: {codes:?}"
        );

        server.stop().await;
    }
}
