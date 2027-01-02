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
        net::{Ipv4Addr, SocketAddr},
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

    use super::{listener, PasswordAuthenticator, Sessions};
    use crate::file_service::{models::FileTransferEvent, transfer::TransferEmitter};

    const IO_TIMEOUT: Duration = Duration::from_secs(10);

    type SharedEvents = Arc<Mutex<Vec<FileTransferEvent>>>;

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
        timeout(IO_TIMEOUT, async {
            loop {
                if let Some(event) = events.lock().unwrap().iter().find(|e| pred(e)).cloned() {
                    return event;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("timed out waiting for FTP transfer event")
    }

    fn has_staging_files(root: &Path) -> bool {
        std::fs::read_dir(root)
            .unwrap()
            .any(|e| e.unwrap().file_name().to_string_lossy().contains(".part"))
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
            let mut line = String::new();
            let n = timeout(IO_TIMEOUT, self.reader.read_line(&mut line))
                .await
                .expect("reply timeout")
                .expect("read reply");
            assert!(n >= 3 && line[..3].bytes().all(|b| b.is_ascii_digit()));
            (line[..3].parse().unwrap(), line)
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

    // 通配绑定时 PASV 必须通告客户端接入的具体接口地址而非 0.0.0.0。
    async fn passive_data_stream(client: &mut FtpClient) -> (TcpStream, Ipv4Addr) {
        let (code, text) = client.command("PASV").await;
        assert_eq!(code, 227, "PASV reply: {text}");
        let open = text.find('(').unwrap() + 1;
        let close = open + text[open..].find(')').unwrap();
        let parts: Vec<u8> = text[open..close]
            .split(',')
            .map(|p| p.trim().parse().unwrap())
            .collect();
        assert_eq!(parts.len(), 6);
        let host = Ipv4Addr::new(parts[0], parts[1], parts[2], parts[3]);
        assert!(
            !host.is_unspecified(),
            "PASV must not advertise 0.0.0.0: {text}"
        );
        let port = u16::from_be_bytes([parts[4], parts[5]]);
        let stream = timeout(IO_TIMEOUT, TcpStream::connect((host, port)))
            .await
            .unwrap()
            .unwrap();
        (stream, host)
    }

    async fn retr(client: &mut FtpClient, name: &str) -> (u16, Vec<u8>) {
        let (mut data, _) = passive_data_stream(client).await;
        let (code, _) = client.command(&format!("RETR {name}")).await;
        let body = read_to_end(&mut data).await;
        let (final_code, _) = client.read_reply().await;
        (if code == 150 { final_code } else { code }, body)
    }

    async fn read_to_end(stream: &mut TcpStream) -> Vec<u8> {
        let mut data = Vec::new();
        timeout(IO_TIMEOUT, stream.read_to_end(&mut data))
            .await
            .expect("data read timed out")
            .expect("data read failed");
        data
    }

    async fn start_recording_server() -> (TestServer, SharedEvents) {
        let events: SharedEvents = Arc::new(Mutex::new(Vec::new()));
        let port = free_port();
        let server = start_test_server_with_emitter(port..=port, recording_emitter(&events)).await;
        (server, events)
    }

    struct TestServer {
        shutdown: watch::Sender<bool>,
        task: listener::Worker,
        root: PathBuf,
        control_addr: SocketAddr,
    }

    /// 只跳过系统防火墙操作，监听和协议处理与生产路径一致。
    async fn start_test_server(passive_ports: RangeInclusive<u16>) -> TestServer {
        start_test_server_with_emitter(passive_ports, Arc::new(|_| {})).await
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

    #[test]
    fn password_authenticator_debug_redacts_secret() {
        let auth = PasswordAuthenticator {
            username: "admin".into(),
            password: Arc::new(parking_lot::RwLock::new("test-only".into())),
        };
        assert!(!format!("{auth:?}").contains("test-only"));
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

    /// 经 127.0.0.1 走完被动下载/上传和主动列表：0.0.0.0 绑定下握手成功之后
    /// 数据通道必须同样可用。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn wildcard_bind_serves_passive_and_active_transfers() {
        let passive_start = free_port();
        let server = start_test_server(passive_start..=passive_start.saturating_add(4)).await;
        std::fs::write(server.root.join("seed.bin"), b"seed").unwrap();
        std::fs::write(server.root.join("upload.bin"), b"hello").unwrap();
        let mut client = FtpClient::connect(server.control_addr).await;
        login(&mut client).await;
        // 被动 RETR/STOR 已由 rest_offset 与 stor 进度测试覆盖，此处验证环回地址与主动 PORT NLST。
        let (_, host) = passive_data_stream(&mut client).await;
        assert!(host.is_loopback(), "loopback session advertises {host}");
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_eq!(
            client
                .command(&format!("PORT 127,0,0,1,{},{}", port >> 8, port & 0xFF))
                .await
                .0,
            200
        );
        let accept = tokio::spawn(async move {
            let (mut stream, _) = timeout(IO_TIMEOUT, listener.accept())
                .await
                .unwrap()
                .unwrap();
            read_to_end(&mut stream).await
        });
        assert_eq!(client.command("NLST").await.0, 150);
        let listing = String::from_utf8(accept.await.unwrap()).unwrap();
        assert_eq!(client.read_reply().await.0, 226);
        assert!(listing.contains("seed.bin") && listing.contains("upload.bin"));
        server.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stor_streams_live_progress_and_atomically_replaces_target() {
        let (server, events) = start_recording_server().await;
        std::fs::write(server.root.join("report.cfg"), b"original config").unwrap();
        let mut client = FtpClient::connect(server.control_addr).await;
        login(&mut client).await;
        let (mut data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("STOR report.cfg").await.0, 150);

        let chunk = vec![0x5au8; 64 * 1024];
        data.write_all(&chunk).await.unwrap();
        tokio::time::sleep(Duration::from_millis(120)).await;
        data.write_all(&chunk).await.unwrap();
        let live = wait_for_event(&events, |e| {
            !e.done && e.error.is_none() && e.transferred > 0
        })
        .await;
        assert_eq!((live.direction.as_str(), live.total), ("write", 0));
        assert!(live.peer.starts_with("127.0.0.1:"));
        assert_eq!(
            std::fs::read(server.root.join("report.cfg")).unwrap(),
            b"original config"
        );
        assert!(has_staging_files(&server.root));

        data.write_all(b"tail-bytes").await.unwrap();
        data.shutdown().await.unwrap();
        assert_eq!(client.read_reply().await.0, 226);
        drop(data);
        let done = wait_for_event(&events, |e| e.transfer_id == live.transfer_id && e.done).await;
        let expected = [&chunk[..], &chunk[..], b"tail-bytes"].concat();
        assert_eq!(
            (done.error, done.transferred, done.total),
            (None, expected.len() as u64, expected.len() as u64)
        );
        assert_eq!(
            std::fs::read(server.root.join("report.cfg")).unwrap(),
            expected
        );
        assert!(!has_staging_files(&server.root));

        // 空文件上传同样必须产生完成终态。
        let (mut empty_data, _) = passive_data_stream(&mut client).await;
        assert_eq!(client.command("STOR empty.bin").await.0, 150);
        empty_data.shutdown().await.unwrap();
        assert_eq!(client.read_reply().await.0, 226);
        drop(empty_data);
        let empty_done = wait_for_event(&events, |e| {
            e.name.contains("empty.bin") && e.done && e.error.is_none()
        })
        .await;
        assert_eq!(empty_done.transferred, 0);
        server.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stor_early_error_emits_terminal_event_and_no_temp_files() {
        let (server, events) = start_recording_server().await;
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
    async fn aborted_uploads_preserve_target_and_clean_staging() {
        for stop_server in [false, true] {
            let (server, events) = start_recording_server().await;
            std::fs::write(server.root.join("abort.cfg"), b"keep me intact").unwrap();
            let mut client = FtpClient::connect(server.control_addr).await;
            login(&mut client).await;
            let (mut data, _) = passive_data_stream(&mut client).await;
            assert_eq!(client.command("STOR abort.cfg").await.0, 150);
            data.write_all(&vec![7u8; 64 * 1024]).await.unwrap();
            tokio::time::sleep(Duration::from_millis(120)).await;
            data.write_all(&[1u8; 1024]).await.unwrap();
            let live = wait_for_event(&events, |e| !e.done && e.transferred > 0).await;

            if stop_server {
                let TestServer {
                    shutdown,
                    task,
                    root,
                    ..
                } = server;
                let _ = shutdown.send(true);
                timeout(IO_TIMEOUT, task).await.unwrap().unwrap().unwrap();
                drop(data);
                let failed = wait_for_event(&events, |e| {
                    e.transfer_id == live.transfer_id && e.error.is_some()
                })
                .await;
                assert!(!failed.done);
                assert_eq!(
                    std::fs::read(root.join("abort.cfg")).unwrap(),
                    b"keep me intact"
                );
                assert!(!has_staging_files(&root));
                drop(client);
                std::fs::remove_dir_all(&root).ok();
            } else {
                assert_eq!(client.command("ABOR").await.0, 226);
                assert_eq!(client.command("NOOP").await.0, 200);
                drop(data);
                let failed = wait_for_event(&events, |e| {
                    e.transfer_id == live.transfer_id && e.error.is_some()
                })
                .await;
                assert!(!failed.done);
                assert_eq!(
                    std::fs::read(server.root.join("abort.cfg")).unwrap(),
                    b"keep me intact"
                );
                assert!(!has_staging_files(&server.root));
                server.stop().await;
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn abor_during_retr_with_stalled_client_stops_at_once() {
        let (server, events) = start_recording_server().await;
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
    async fn rest_offset_is_single_use_and_pipelined_quit_never_hangs() {
        async fn upload(client: &mut FtpClient, cmd: &str, name: &str, bytes: &[u8]) {
            let (mut data, _) = passive_data_stream(client).await;
            assert_eq!(client.command(&format!("{cmd} {name}")).await.0, 150);
            data.write_all(bytes).await.unwrap();
            data.shutdown().await.unwrap();
            assert_eq!(client.read_reply().await.0, 226);
        }

        let port = free_port();
        let server = start_test_server(port..=port).await;
        std::fs::write(server.root.join("seed.bin"), b"0123456789").unwrap();
        std::fs::write(server.root.join("文件 01.bin"), b"abcdef").unwrap();
        let mut client = FtpClient::connect(server.control_addr).await;
        login(&mut client).await;

        assert_eq!(client.command("REST 3").await.0, 350);
        assert_eq!(
            retr(&mut client, "文件 01.bin").await,
            (226, b"def".to_vec())
        );
        assert_eq!(client.command("REST 4").await.0, 350);
        assert_eq!(retr(&mut client, "missing.bin").await.0, 550);
        assert_eq!(
            retr(&mut client, "seed.bin").await,
            (226, b"0123456789".to_vec())
        );

        assert_eq!(client.command("REST 11").await.0, 350);
        assert_eq!(retr(&mut client, "seed.bin").await.0, 550);
        assert_eq!(client.command("REST 6").await.0, 350);
        assert_eq!(client.command("STOR leak.bin").await.0, 425);
        upload(&mut client, "STOR", "leak.bin", b"abc").await;
        assert_eq!(std::fs::read(server.root.join("leak.bin")).unwrap(), b"abc");
        upload(&mut client, "APPE", "leak.bin", b"def").await;
        assert_eq!(
            std::fs::read(server.root.join("leak.bin")).unwrap(),
            b"abcdef"
        );

        assert_eq!(client.command("REST 4").await.0, 350);
        upload(&mut client, "STOR", "seed.bin", b"XYZ").await;
        assert_eq!(
            std::fs::read(server.root.join("seed.bin")).unwrap(),
            b"0123XYZ"
        );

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
        assert!(codes.contains(&200) && codes.contains(&221));
        server.stop().await;
    }
}
