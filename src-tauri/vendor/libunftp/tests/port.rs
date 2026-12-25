#![allow(missing_docs)]

pub mod common;

use libunftp::ServerBuilder;
use libunftp::options::ActivePassiveMode;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use unftp_sbe_fs::Filesystem;

/// A logged in control connection to a server with active mode enabled
async fn logged_in() -> (BufReader<TcpStream>, common::TestServer) {
    let server = common::TestServer::start_with(|builder| builder.greeting("Welcome test").active_passive_mode(ActivePassiveMode::ActiveAndPassive)).await;
    let mut stream = BufReader::new(server.connect().await);
    let mut line = String::new();
    stream.read_line(&mut line).await.unwrap();
    assert_eq!(line, "220 Welcome test\r\n");
    assert!(command(&mut stream, "USER anonymous").await.starts_with("331"));
    assert!(command(&mut stream, "PASS anonymous").await.starts_with("230"));
    (stream, server)
}

/// Sends a command and returns the reply, which is one line
async fn command(stream: &mut BufReader<TcpStream>, command: &str) -> String {
    stream.get_mut().write_all(format!("{command}\r\n").as_bytes()).await.unwrap();
    let mut line = String::new();
    stream.read_line(&mut line).await.unwrap();
    line
}

/// The PORT command that names the address a listener is bound to
fn port_command(listener: &TcpListener) -> String {
    let addr = listener.local_addr().unwrap();
    let std::net::IpAddr::V4(ip) = addr.ip() else { panic!("an IPv4 listener") };
    let [h1, h2, h3, h4] = ip.octets();
    format!("PORT {h1},{h2},{h3},{h4},{},{}", addr.port() / 256, addr.port() % 256)
}

#[tokio::test(flavor = "current_thread")]
async fn port_to_the_clients_own_address_is_connected_to() {
    let (mut stream, _server) = logged_in().await;
    let client = TcpListener::bind("127.0.0.1:0").await.unwrap();

    let reply = command(&mut stream, &port_command(&client)).await;

    assert_eq!(reply, "200 PORT command successful\r\n");
    tokio::time::timeout(Duration::from_secs(5), client.accept())
        .await
        .expect("no data connection")
        .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn port_to_another_address_is_refused_without_connecting() {
    let (mut stream, _server) = logged_in().await;
    // Another host than the client, which is at 127.0.0.1.
    // macOS only assigns 127.0.0.1 on lo0 by default, so fall back to checking refusal
    // of 127.0.0.2 plus a non-connection check against a 127.0.0.1 listener from an IPv6 peer.
    match TcpListener::bind("127.0.0.2:0").await {
        Ok(third_party) => {
            let reply = command(&mut stream, &port_command(&third_party)).await;

            assert_eq!(reply, "501 Illegal PORT command\r\n");
            // A connection made before the reply would be waiting already
            let connection = tokio::time::timeout(Duration::from_millis(200), third_party.accept()).await;
            assert!(connection.is_err(), "the third party was connected to: {connection:?}");
        }
        Err(err) if err.kind() == std::io::ErrorKind::AddrNotAvailable => {
            let reply = command(&mut stream, "PORT 127,0,0,2,200,1").await;
            assert_eq!(reply, "501 Illegal PORT command\r\n");

            if let Ok(control_listener) = TcpListener::bind("[::1]:0").await {
                let control_addr = control_listener.local_addr().unwrap();
                let third_party = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let root = common::TempRoot::new();
                let storage_root = root.0.clone();
                let server = ServerBuilder::new(Box::new(move || Filesystem::new(storage_root.clone()).unwrap()))
                    .greeting("Welcome test")
                    .active_passive_mode(ActivePassiveMode::ActiveAndPassive)
                    .build()
                    .unwrap();
                let task = tokio::spawn(async move {
                    let (stream, _) = control_listener.accept().await.unwrap();
                    server.service(stream).await.unwrap();
                });
                let mut v6_stream = BufReader::new(TcpStream::connect(control_addr).await.unwrap());
                let mut greeting = String::new();
                v6_stream.read_line(&mut greeting).await.unwrap();
                assert_eq!(greeting, "220 Welcome test\r\n");
                assert!(command(&mut v6_stream, "USER anonymous").await.starts_with("331"));
                assert!(command(&mut v6_stream, "PASS anonymous").await.starts_with("230"));

                let reply = command(&mut v6_stream, &port_command(&third_party)).await;
                assert_eq!(reply, "501 Illegal PORT command\r\n");
                let connection = tokio::time::timeout(Duration::from_millis(200), third_party.accept()).await;
                assert!(connection.is_err(), "the third party was connected to: {connection:?}");
                assert_eq!(command(&mut v6_stream, "NOOP").await, "200 Successfully did nothing\r\n");
                task.abort();
            }
        }
        Err(err) => panic!("could not bind 127.0.0.2:0: {err}"),
    }
    // The session goes on
    assert_eq!(command(&mut stream, "NOOP").await, "200 Successfully did nothing\r\n");
}

#[tokio::test(flavor = "current_thread")]
async fn port_to_a_port_below_1024_is_refused() {
    let (mut stream, _server) = logged_in().await;

    assert_eq!(command(&mut stream, "PORT 127,0,0,1,3,255").await, "501 Illegal PORT command\r\n");
    // Port 1024 is tried: connected to or not, by whether something listens there
    let tried = command(&mut stream, "PORT 127,0,0,1,4,0").await;
    assert!(tried.starts_with("200") || tried.starts_with("425"), "{tried:?}");
}
