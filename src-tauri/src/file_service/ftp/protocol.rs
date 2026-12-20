use std::{ops::RangeInclusive, path::PathBuf, sync::Arc};

use async_trait::async_trait;
use libunftp::{
    notification::{DataEvent, DataListener, EventMeta},
    options::ActivePassiveMode,
    Server, ServerBuilder,
};
use tauri::AppHandle;
use tokio::sync::watch;
use unftp_core::auth::{AuthenticationError, Authenticator, Credentials, DefaultUser, Principal};
use unftp_sbe_fs::Filesystem;

use super::passive::PassiveBinder;
use crate::file_service::listener;
use crate::{
    elevated::{self, BindSpec, BoundSocket, ServiceRule},
    file_service::{
        firewall::{self, FTP_RULE_PREFIX},
        manager::SharedPassword,
        models::{
            await_runtime_task, canonical_shared_dir, emit_file_service_config, emit_file_transfer,
            parse_bind_address, validate_service_config, FileServiceConfig, FileTransferEvent,
            DEFAULT_FTP_PASSIVE_END, DEFAULT_FTP_PASSIVE_START,
        },
        password::passwords_equal,
    },
    logging,
};

const FTP_IDLE_SESSION_TIMEOUT_SECS: u64 = 300;

pub(crate) struct FtpRuntimeHandle {
    shutdown_tx: watch::Sender<bool>,
    cleanup: Arc<tokio::sync::OnceCell<Result<(), String>>>,
    pub(crate) accept_task: tauri::async_runtime::JoinHandle<()>,
    passive_ports: RangeInclusive<u16>,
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
        if username != self.username {
            logging::event("ftp.runtime", "ftp.auth.rejected")
                .field("username", username)
                .info();
            return Err(AuthenticationError::BadUser);
        }
        let provided = credentials.password.as_deref().unwrap_or("");
        if !passwords_equal(provided, &self.password.read()) {
            logging::event("ftp.runtime", "ftp.auth.rejected")
                .field("username", username)
                .info();
            return Err(AuthenticationError::BadPassword);
        }
        Ok(Principal {
            username: username.to_string(),
        })
    }
}

#[derive(Clone, Debug)]
struct TransferListener(AppHandle);

#[async_trait]
impl DataListener for TransferListener {
    async fn receive_data_event(&self, event: DataEvent, meta: EventMeta) {
        if let Some(event) = completed_transfer(event, meta.username) {
            emit_file_transfer(&self.0, event);
        }
    }
}

// libunftp 只在传输成功结束后回调一次，没有可用于计算进度的开始时间。
fn completed_transfer(event: DataEvent, peer: String) -> Option<FileTransferEvent> {
    let (direction, name, bytes) = match event {
        DataEvent::Got { path, bytes } => ("read", path, bytes),
        DataEvent::Put { path, bytes } => ("write", path, bytes),
        _ => return None,
    };
    let now = crate::unix_timestamp_millis();
    Some(FileTransferEvent {
        transfer_id: crate::ids::new_id(),
        direction: direction.into(),
        name,
        peer,
        transferred: bytes,
        total: bytes,
        started_at_ms: now,
        updated_at_ms: now,
        done: true,
        error: None,
    })
}

// service() 消耗一个 Server，每个连接单独构建协议处理器。
struct Sessions<L> {
    root: PathBuf,
    auth: Arc<PasswordAuthenticator>,
    passive_ports: RangeInclusive<u16>,
    events: L,
}

impl<L: DataListener + Clone + 'static> Sessions<L> {
    fn server(&self, binder: PassiveBinder) -> Result<Server<Filesystem, DefaultUser>, String> {
        // 库的存储工厂不能返回错误。提前打开目录，目录失效时仅拒绝当前连接。
        let storage = Filesystem::new(&self.root)
            .map_err(|error| format!("failed to open FTP shared directory: {error}"))?;
        let storage = parking_lot::Mutex::new(Some(storage));
        ServerBuilder::with_authenticator(
            Box::new(move || {
                storage
                    .lock()
                    .take()
                    .expect("one storage per FTP service call")
            }),
            self.auth.clone(),
        )
        .binder(binder)
        .passive_ports(self.passive_ports.clone())
        .active_passive_mode(ActivePassiveMode::ActiveAndPassive)
        .idle_session_timeout(FTP_IDLE_SESSION_TIMEOUT_SECS)
        .notify_data(self.events.clone())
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
        listener::start("ftp.runtime", socket, shutdown, move |stream, _| {
            let binder = binder.clone();
            let sessions = sessions.clone();
            async move {
                // 打开网络共享目录可能阻塞，不能占用所有会话共用的 I/O 线程。
                let server = tokio::task::spawn_blocking(move || sessions.server(binder))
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

async fn bind_control(
    address: std::net::SocketAddr,
    passive_ports: RangeInclusive<u16>,
) -> Result<std::net::TcpListener, String> {
    let sockets = elevated::bind_service_sockets(
        ServiceRule {
            prefix: FTP_RULE_PREFIX,
            action: "ftp.firewall.allow",
            protocol: crate::firewall::FirewallProtocol::Tcp,
            ports: firewall::ftp_ports(address.port(), passive_ports),
        },
        vec![BindSpec::tcp(address)],
        None,
    )
    .await?;
    match sockets.into_iter().next() {
        Some(BoundSocket::Tcp(socket)) => Ok(socket),
        _ => Err("The FTP control listener was not created.".into()),
    }
}

pub(crate) async fn start_runtime(
    app: AppHandle,
    config: &FileServiceConfig,
    password: SharedPassword,
) -> Result<FtpRuntimeHandle, String> {
    validate_service_config("FTP", config)?;
    let root = canonical_shared_dir("FTP", &config.shared_dir).await?;
    let passive_ports = DEFAULT_FTP_PASSIVE_START..=DEFAULT_FTP_PASSIVE_END;
    let bind_addr = parse_bind_address("FTP", &config.bind_ip, config.port)?;
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let auth = Arc::new(PasswordAuthenticator {
        username: config.username.clone(),
        password,
    });
    let sessions = Sessions {
        root,
        auth,
        passive_ports: passive_ports.clone(),
        events: TransferListener(app.clone()),
    };
    // 在授权前确认文件系统后端能够打开共享目录，无需创建一次性协议实例。
    let path = sessions.root.clone();
    tokio::task::spawn_blocking(move || Filesystem::new(path).map(drop))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("failed to open FTP shared directory: {error}"))?;
    let shutdown_observer = shutdown_rx.clone();
    let socket = bind_control(bind_addr, passive_ports.clone()).await?;
    let listening = match sessions.start(socket, shutdown_rx).await {
        Ok(worker) => worker,
        Err(error) => {
            return match firewall::remove_ftp_ports(config.port, passive_ports).await {
                Ok(()) => Err(error),
                Err(cleanup) => Err(format!("{error}. Firewall cleanup failed: {cleanup}")),
            };
        }
    };
    // 异常退出与手动停止可能重叠。共享清理结果，取消授权也不自动重试。
    let cleanup = Arc::new(tokio::sync::OnceCell::new());
    let task_cleanup = cleanup.clone();
    let task_port = config.port;
    let task_passive_ports = passive_ports.clone();
    let stopped_config = config.clone();
    let status_app = app;
    let accept_task = tauri::async_runtime::spawn(async move {
        let result = listening
            .await
            .unwrap_or_else(|error| Err(error.to_string()));
        if let Err(error) = result {
            logging::event("ftp.runtime", "ftp.task.failed")
                .field("error", &error)
                .warn();
            if !*shutdown_observer.borrow() {
                // 非主动停机时没有调用方负责清理防火墙。
                if let Err(cleanup_error) = task_cleanup
                    .get_or_init(|| firewall::remove_ftp_ports(task_port, task_passive_ports))
                    .await
                {
                    logging::event("ftp.runtime", "ftp.firewall.cleanup_failed")
                        .field("error", cleanup_error)
                        .warn();
                }
                emit_file_service_config(&status_app, stopped_config);
            }
        }
    });
    logging::event("ftp.runtime", "ftp.start.success")
        .field("bind_ip", &config.bind_ip)
        .field("port", config.port)
        .field("passive_start", DEFAULT_FTP_PASSIVE_START)
        .field("passive_end", DEFAULT_FTP_PASSIVE_END)
        .info();
    Ok(FtpRuntimeHandle {
        cleanup,
        shutdown_tx,
        accept_task,
        passive_ports,
    })
}

pub(crate) async fn stop_runtime(runtime: FtpRuntimeHandle, port: u16) -> Result<(), String> {
    let _ = runtime.shutdown_tx.send(true);
    let task_result = await_runtime_task("FTP", listener::DRAIN_TIMEOUT, runtime.accept_task).await;
    let firewall_result = runtime
        .cleanup
        .get_or_init(|| firewall::remove_ftp_ports(port, runtime.passive_ports))
        .await
        .clone();
    // 两个清理步骤相互独立：任一失败都要上报，不能让先到的 `?` 吞掉另一个错误。
    match (task_result, firewall_result) {
        (Err(task), Err(firewall)) => return Err(format!("{task}; {firewall}")),
        (Err(error), _) | (_, Err(error)) => return Err(error),
        (Ok(()), Ok(())) => {}
    }
    logging::event("ftp.runtime", "ftp.stop.success")
        .field("port", port)
        .info();
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{
        net::{IpAddr, Ipv4Addr, SocketAddr},
        ops::RangeInclusive,
        path::PathBuf,
        sync::Arc,
        time::Duration,
    };

    use async_trait::async_trait;
    use libunftp::notification::{DataEvent, DataListener, EventMeta};
    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
        net::{
            tcp::{OwnedReadHalf, OwnedWriteHalf},
            TcpListener, TcpStream,
        },
        sync::watch,
        time::timeout,
    };

    use super::{bind_control, listener, PasswordAuthenticator, Sessions};

    const IO_TIMEOUT: Duration = Duration::from_secs(10);

    #[derive(Clone, Debug)]
    struct NopListener;

    #[async_trait]
    impl DataListener for NopListener {
        async fn receive_data_event(&self, _event: DataEvent, _meta: EventMeta) {}
    }

    #[test]
    fn transfer_notifications_are_terminal_even_for_empty_files() {
        for (event, direction, bytes) in [
            (
                DataEvent::Got {
                    path: "test".into(),
                    bytes: 42,
                },
                "read",
                42,
            ),
            (
                DataEvent::Put {
                    path: "test".into(),
                    bytes: 0,
                },
                "write",
                0,
            ),
        ] {
            let result = super::completed_transfer(event, "user".into()).unwrap();
            assert!(result.done && result.error.is_none());
            assert_eq!(result.direction, direction);
            assert_eq!(result.peer, "user");
            assert_eq!(result.name, "test");
            assert_eq!((result.transferred, result.total), (bytes, bytes));
        }
        assert!(super::completed_transfer(
            DataEvent::Deleted {
                path: "test".into()
            },
            "user".into()
        )
        .is_none());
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
            events: NopListener,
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
        let result = bind_control(occupied.local_addr().unwrap(), 50000..=50100).await;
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
}
