#![allow(missing_docs)]

pub mod common;

use common::{available_pooled_ports, read_from_server, send_to_server};
use libunftp::ServerBuilder;
use libunftp::options::ActivePassiveMode;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use tokio::io::AsyncReadExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use unftp_core::auth::DefaultUser;
use unftp_sbe_fs::Filesystem;

/// A pooled server on `listener`, with its root kept alive for as long as the server is.
struct PooledServer {
    addr: SocketAddr,
    _root: common::TempRoot,
    task: JoinHandle<()>,
}

impl Drop for PooledServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Starts a pooled server on `listener` and connects a first client while the
/// candidate data ports are still held, so that client cannot get one of them as
/// its ephemeral source port.
async fn start_pooled(listener: TcpListener) -> (PooledServer, TcpStream) {
    start_pooled_with(listener, |builder| builder).await
}

async fn start_pooled_with(
    listener: TcpListener,
    configure: impl FnOnce(ServerBuilder<Filesystem, DefaultUser>) -> ServerBuilder<Filesystem, DefaultUser>,
) -> (PooledServer, TcpStream) {
    let addr = listener.local_addr().unwrap();
    let (passive_ports, reserved_listeners) = available_pooled_ports(addr.ip()).await;
    let control = TcpStream::connect(addr).await.unwrap();
    let root = common::TempRoot::new();
    let storage_root = root.0.clone();
    let builder = ServerBuilder::new(Box::new(move || Filesystem::new(storage_root.clone()).unwrap()))
        .passive_ports(passive_ports)
        .pooled_listener_mode();
    let server = configure(builder).build().unwrap();
    drop(reserved_listeners);
    let task = tokio::spawn(async move { server.listen_with_listener(listener).await.unwrap() });
    (PooledServer { addr, _root: root, task }, control)
}

async fn log_in(control: &TcpStream) {
    let mut reply = [0_u8; 1024];
    assert!(read_from_server(&mut reply, control).await.starts_with("220 "));
    send_to_server("USER anonymous\r\n", control).await;
    assert!(read_from_server(&mut reply, control).await.starts_with("331 "));
    send_to_server("PASS anonymous\r\n", control).await;
    assert!(read_from_server(&mut reply, control).await.starts_with("230 "));
}

async fn features(control: &TcpStream) -> String {
    let mut reply = [0_u8; 1024];
    send_to_server("FEAT\r\n", control).await;
    let mut features = String::new();
    while !features.contains("211 END\r\n") {
        features.push_str(read_from_server(&mut reply, control).await);
    }
    features
}

async fn epsv(control: &TcpStream) -> String {
    let mut reply = [0_u8; 1024];
    send_to_server("EPSV\r\n", control).await;
    read_from_server(&mut reply, control).await.to_owned()
}

/// The port of a `229 Entering Extended Passive Mode (|||port|)` reply.
fn epsv_port(reply: &str) -> u16 {
    assert!(reply.starts_with("229 "), "EPSV reply: {reply:?}");
    let start = reply.find("(|||").expect("no port in EPSV reply") + 4;
    let end = reply[start..].find('|').expect("no port in EPSV reply") + start;
    reply[start..end].parse().unwrap()
}

/// Lists the root over the data connection that `EPSV` set up on `ip`.
async fn list_through_epsv(control: &TcpStream, ip: IpAddr) {
    let mut reply = [0_u8; 1024];
    let port = epsv_port(&epsv(control).await);
    let mut data = TcpStream::connect((ip, port)).await.unwrap();
    send_to_server("NLST\r\n", control).await;
    assert!(read_from_server(&mut reply, control).await.starts_with("150 "));
    let mut listing = Vec::new();
    data.read_to_end(&mut listing).await.unwrap();
    assert!(read_from_server(&mut reply, control).await.starts_with("226 "));
}

#[tokio::test(flavor = "current_thread")]
async fn feat_lists_epsv_in_legacy_passive_mode() {
    let server = common::TestServer::start().await;
    let control = server.connect().await;
    let mut reply = [0_u8; 1024];
    assert!(read_from_server(&mut reply, &control).await.starts_with("220 "));

    let features = features(&control).await;
    assert!(features.contains(" EPSV\r\n"), "FEAT response: {features}");
}

#[tokio::test(flavor = "current_thread")]
async fn epsv_opens_a_data_connection_in_pooled_listener_mode() {
    let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let (_server, control) = start_pooled(TcpListener::bind((ip, 0)).await.unwrap()).await;
    log_in(&control).await;

    let features = features(&control).await;
    assert!(features.contains(" EPSV\r\n"), "FEAT response: {features}");
    list_through_epsv(&control, ip).await;
}

// PASV cannot express an IPv6 address, so EPSV is the only passive command an IPv6 client of a pooled server has.
#[tokio::test(flavor = "current_thread")]
async fn epsv_opens_a_data_connection_over_ipv6_in_pooled_listener_mode() {
    let ip = IpAddr::V6(Ipv6Addr::LOCALHOST);
    let Ok(listener) = TcpListener::bind((ip, 0)).await else {
        return;
    };
    let (_server, control) = start_pooled(listener).await;
    log_in(&control).await;

    list_through_epsv(&control, ip).await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_pooled_epsv_port_is_free_again_when_its_session_ends() {
    let (server, first) = start_pooled(TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap()).await;
    log_in(&first).await;
    epsv_port(&epsv(&first).await);

    // Every session comes from the same address, so sessions claim the configured ports until none is left.
    let mut holders = Vec::new();
    let refused = loop {
        assert!(holders.len() < 2, "every EPSV got a port from a range of two");
        let control = TcpStream::connect(server.addr).await.unwrap();
        log_in(&control).await;
        let reply = epsv(&control).await;
        if !reply.starts_with("229 ") {
            assert_eq!(reply, "425 Could not allocate passive port\r\n");
            break control;
        }
        holders.push(control);
    };

    let mut reply = [0_u8; 1024];
    send_to_server("QUIT\r\n", &first).await;
    assert!(read_from_server(&mut reply, &first).await.starts_with("221 "));
    drop(first);

    let mut retried = epsv(&refused).await;
    for _ in 0..50 {
        if retried.starts_with("229 ") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        retried = epsv(&refused).await;
    }
    epsv_port(&retried);
}

async fn assert_passive_refused(control: &TcpStream) {
    let mut reply = [0_u8; 1024];
    let features = features(control).await;
    assert!(!features.contains(" EPSV\r\n"), "FEAT response: {features}");
    assert_eq!(epsv(control).await, "502 Passive mode not enabled.\r\n");
    send_to_server("PASV\r\n", control).await;
    assert_eq!(read_from_server(&mut reply, control).await, "502 Passive mode not enabled.\r\n");
}

#[tokio::test(flavor = "current_thread")]
async fn epsv_is_refused_in_active_only_mode() {
    let server = common::TestServer::start_with(|builder| builder.active_passive_mode(ActivePassiveMode::ActiveOnly)).await;
    let control = server.connect().await;
    log_in(&control).await;

    assert_passive_refused(&control).await;
}

#[tokio::test(flavor = "current_thread")]
async fn epsv_is_refused_in_active_only_pooled_listener_mode() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let (_server, control) = start_pooled_with(listener, |builder| builder.active_passive_mode(ActivePassiveMode::ActiveOnly)).await;
    log_in(&control).await;

    assert_passive_refused(&control).await;
}
