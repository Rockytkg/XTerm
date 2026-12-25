#![cfg(feature = "proxy_protocol")]
#![allow(missing_docs)]

pub mod common;

use async_trait::async_trait;
use common::{read_from_server, send_to_server};
use libunftp::ServerBuilder;
use libunftp::options::ActivePassiveMode;
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use unftp_core::auth::{AuthenticationError, Authenticator, Credentials, Principal};
use unftp_sbe_fs::Filesystem;

const EXTERNAL_CONTROL_PORT: u16 = 2121;
const CLIENT_IP: &str = "203.0.113.7";

/// Accepts every login and records the source IP it was given.
#[derive(Debug, Default)]
struct RecordingAuthenticator(Mutex<Vec<IpAddr>>);

#[async_trait]
impl Authenticator for RecordingAuthenticator {
    async fn authenticate(&self, username: &str, creds: &Credentials) -> Result<Principal, AuthenticationError> {
        self.0.lock().await.push(creds.source_ip);
        Ok(Principal {
            username: username.to_string(),
        })
    }
}

async fn run_in_proxy_protocol_mode(listener: TcpListener, root: PathBuf, authenticator: Arc<RecordingAuthenticator>) {
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(root.clone()).unwrap()))
        .authenticator(authenticator)
        .greeting("Welcome test")
        .proxy_protocol_mode(EXTERNAL_CONTROL_PORT)
        .build()
        .unwrap();
    server.listen_with_listener(listener).await.unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn test_proxy_header_client_ip_reaches_auth_and_stat() {
    let root = common::TempRoot::new();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let authenticator = Arc::new(RecordingAuthenticator::default());
    tokio::spawn(run_in_proxy_protocol_mode(listener, root.0.clone(), authenticator.clone()));

    let mut stream = TcpStream::connect(addr).await.unwrap();
    let header = format!("PROXY TCP4 {CLIENT_IP} 127.0.0.1 51234 {EXTERNAL_CONTROL_PORT}\r\n");
    stream.write_all(header.as_bytes()).await.unwrap();

    let mut buffer = vec![0_u8; 1024];
    assert_eq!(read_from_server(&mut buffer, &stream).await, "220 Welcome test\r\n");
    send_to_server("USER test\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "331 Password Required\r\n");
    send_to_server("PASS test\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "230 User logged in, proceed\r\n");

    let expected: IpAddr = CLIENT_IP.parse().unwrap();
    assert_eq!(*authenticator.0.lock().await, vec![expected]);

    send_to_server("STAT\r\n", &stream).await;
    let mut reply = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !reply.contains("\r\n211 ") {
        let chunk = tokio::time::timeout_at(deadline, read_from_server(&mut buffer, &stream))
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for the end of the STAT reply: {reply}"));
        assert!(!chunk.is_empty(), "connection closed before the end of the STAT reply: {reply}");
        reply.push_str(chunk);
    }
    assert!(reply.contains(&format!("client addr: {CLIENT_IP}:51234\r\n")), "unexpected STAT reply: {reply}");
}

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("libunftp-proxy-active-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn read_line(stream: &mut BufReader<TcpStream>) -> String {
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(5), stream.read_line(&mut line))
        .await
        .expect("timed out waiting for control reply")
        .unwrap();
    line
}

async fn send_command(stream: &mut BufReader<TcpStream>, cmd: &str) -> String {
    stream.get_mut().write_all(format!("{cmd}\r\n").as_bytes()).await.unwrap();
    read_line(stream).await
}

fn parse_pasv_port(reply: &str) -> u16 {
    let start = reply.find('(').expect("missing '(' in PASV reply") + 1;
    let end = reply.find(')').expect("missing ')' in PASV reply");
    let parts: Vec<u16> = reply[start..end].split(',').map(|s| s.parse().unwrap()).collect();
    assert_eq!(parts.len(), 6, "unexpected PASV reply: {reply:?}");
    parts[4] * 256 + parts[5]
}

#[tokio::test(flavor = "current_thread")]
async fn test_proxy_mode_active_and_passive_transfers_use_proxy_header_client_ip() {
    // Pick a server listen address whose socket peer IP differs from the IPv4 client address
    // advertised in the PROXY header so the test exercises proxy-IP != client-IP.
    let (listener, client_ip, foreign_ip, proxy_eprt) = if let Ok(listener) = TcpListener::bind("[::1]:0").await {
        (listener, Ipv4Addr::new(127, 0, 0, 1), Ipv4Addr::new(127, 0, 0, 2), "EPRT |2|::1|51201|")
    } else if TcpListener::bind("127.0.0.2:0").await.is_ok() {
        (
            TcpListener::bind("127.0.0.1:0").await.unwrap(),
            Ipv4Addr::new(127, 0, 0, 2),
            Ipv4Addr::new(127, 0, 0, 1),
            "EPRT |1|127.0.0.1|51201|",
        )
    } else {
        return;
    };

    let root = TempDir::new();
    std::fs::write(root.0.join("marker.txt"), b"ok").unwrap();
    let root_path = root.0.clone();

    let server_addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let server = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
            .greeting("Welcome test")
            .active_passive_mode(ActivePassiveMode::ActiveAndPassive)
            .passive_ports(50100..=50110)
            .proxy_protocol_mode(EXTERNAL_CONTROL_PORT)
            .build()
            .unwrap();
        server.listen_with_listener(listener).await.unwrap();
    });

    let mut raw_stream = TcpStream::connect(server_addr).await.unwrap();
    let header = format!("PROXY TCP4 {client_ip} 127.0.0.1 51234 {EXTERNAL_CONTROL_PORT}\r\n");
    raw_stream.write_all(header.as_bytes()).await.unwrap();

    let mut control = BufReader::new(raw_stream);
    assert_eq!(read_line(&mut control).await, "220 Welcome test\r\n");
    assert!(send_command(&mut control, "USER anonymous").await.starts_with("331"));
    assert!(send_command(&mut control, "PASS anonymous").await.starts_with("230"));

    // A foreign IPv4 address or the proxy's own socket address must be refused.
    let [f1, f2, f3, f4] = foreign_ip.octets();
    assert_eq!(
        send_command(&mut control, &format!("PORT {f1},{f2},{f3},{f4},200,1")).await,
        "501 Illegal PORT command\r\n"
    );
    assert_eq!(send_command(&mut control, proxy_eprt).await, "501 Illegal EPRT address\r\n");

    // Active PORT transfer to the PROXY-header client IP must complete end to end.
    let client_listener = TcpListener::bind((client_ip, 0)).await.unwrap();
    let port = client_listener.local_addr().unwrap().port();
    let [c1, c2, c3, c4] = client_ip.octets();
    assert_eq!(
        send_command(&mut control, &format!("PORT {c1},{c2},{c3},{c4},{},{}", port / 256, port % 256)).await,
        "200 PORT command successful\r\n"
    );
    let (mut data, _) = tokio::time::timeout(Duration::from_secs(5), client_listener.accept())
        .await
        .expect("no active PORT data connection")
        .unwrap();
    assert!(send_command(&mut control, "NLST").await.starts_with("150"));
    let mut listing = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), data.read_to_end(&mut listing))
        .await
        .expect("PORT listing did not finish")
        .unwrap();
    assert!(
        String::from_utf8_lossy(&listing).contains("marker.txt"),
        "unexpected PORT NLST output: {:?}",
        String::from_utf8_lossy(&listing)
    );
    assert!(read_line(&mut control).await.starts_with("226"));

    // Active EPRT transfer to the PROXY-header client IP must also complete end to end.
    let client_listener = TcpListener::bind((client_ip, 0)).await.unwrap();
    let port = client_listener.local_addr().unwrap().port();
    assert_eq!(
        send_command(&mut control, &format!("EPRT |1|{client_ip}|{port}|")).await,
        "200 EPRT command successful\r\n"
    );
    let (mut data, _) = tokio::time::timeout(Duration::from_secs(5), client_listener.accept())
        .await
        .expect("no active EPRT data connection")
        .unwrap();
    assert!(send_command(&mut control, "NLST").await.starts_with("150"));
    let mut listing = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), data.read_to_end(&mut listing))
        .await
        .expect("EPRT listing did not finish")
        .unwrap();
    assert!(
        String::from_utf8_lossy(&listing).contains("marker.txt"),
        "unexpected EPRT NLST output: {:?}",
        String::from_utf8_lossy(&listing)
    );
    assert!(read_line(&mut control).await.starts_with("226"));

    // Passive PASV transfer through the proxy must still work when proxy IP != client IP.
    let pasv_reply = send_command(&mut control, "PASV").await;
    assert!(pasv_reply.starts_with("227 "), "unexpected PASV reply: {pasv_reply:?}");
    let pasv_port = parse_pasv_port(&pasv_reply);
    let mut pasv_data = TcpStream::connect(server_addr).await.unwrap();
    let data_header = format!("PROXY TCP4 {client_ip} 127.0.0.1 51235 {pasv_port}\r\n");
    pasv_data.write_all(data_header.as_bytes()).await.unwrap();
    assert!(send_command(&mut control, "NLST").await.starts_with("150"));
    let mut listing = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), pasv_data.read_to_end(&mut listing))
        .await
        .expect("PASV listing did not finish")
        .unwrap();
    assert!(
        String::from_utf8_lossy(&listing).contains("marker.txt"),
        "unexpected PASV NLST output: {:?}",
        String::from_utf8_lossy(&listing)
    );
    assert!(read_line(&mut control).await.starts_with("226"));

    server_task.abort();
}

#[tokio::test(flavor = "current_thread")]
async fn tcp6_proxy_headers_preserve_client_ip_for_login_and_epsv() {
    let root = common::TempRoot::new();
    let payload = b"IPv6 proxy transfer\n";
    std::fs::write(root.0.join("payload"), payload).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let authenticator = Arc::new(RecordingAuthenticator::default());
    let server_task = tokio::spawn(run_in_proxy_protocol_mode(listener, root.0.clone(), authenticator.clone()));

    let mut stream = TcpStream::connect(addr).await.unwrap();
    let header = format!("PROXY TCP6 2001:db8::10 2001:db8::20 40000 {EXTERNAL_CONTROL_PORT}\r\n");
    stream.write_all(header.as_bytes()).await.unwrap();
    let mut control = BufReader::new(stream);
    assert_eq!(read_line(&mut control).await, "220 Welcome test\r\n");
    assert_eq!(send_command(&mut control, "USER test").await, "331 Password Required\r\n");
    assert_eq!(send_command(&mut control, "PASS test").await, "230 User logged in, proceed\r\n");
    let expected: IpAddr = "2001:db8::10".parse().unwrap();
    assert_eq!(*authenticator.0.lock().await, vec![expected]);

    let reply = send_command(&mut control, "EPSV").await;
    let port = reply
        .strip_prefix("229 Entering Extended Passive Mode (|||")
        .and_then(|reply| reply.strip_suffix("|)\r\n"))
        .unwrap_or_else(|| panic!("unexpected EPSV reply: {reply:?}"));

    // Both sockets come from the same trusted proxy. Only the claimed source distinguishes them.
    let mut foreign = TcpStream::connect(addr).await.unwrap();
    let header = format!("PROXY TCP6 2001:db8::11 2001:db8::20 40001 {port}\r\n");
    foreign.write_all(header.as_bytes()).await.unwrap();
    let mut byte = [0];
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), foreign.read(&mut byte))
            .await
            .expect("mismatched data connection was not closed")
            .unwrap(),
        0
    );

    // The rejected connection must leave the EPSV reservation available for the real client.
    // Use the expanded form of the same address and a new source port for the data socket.
    let mut data = TcpStream::connect(addr).await.unwrap();
    let header = format!("PROXY TCP6 2001:0db8:0000:0000:0000:0000:0000:0010 2001:db8::20 40002 {port}\r\n");
    data.write_all(header.as_bytes()).await.unwrap();
    assert!(send_command(&mut control, "RETR payload").await.starts_with("150 "));
    let mut received = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), data.read_to_end(&mut received))
        .await
        .expect("EPSV transfer did not finish")
        .unwrap();
    assert_eq!(received, payload);
    assert!(read_line(&mut control).await.starts_with("226 "));
    server_task.abort();
}
