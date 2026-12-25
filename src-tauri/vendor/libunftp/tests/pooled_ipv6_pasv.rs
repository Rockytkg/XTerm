#![allow(missing_docs)]

mod common;

use common::available_pooled_ports;
use libunftp::ServerBuilder;
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use unftp_sbe_fs::Filesystem;

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("libunftp-pooled-ipv6-pasv-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Sends a command and returns the reply, which is one line
async fn command(stream: &mut BufReader<TcpStream>, command: &str) -> String {
    stream.get_mut().write_all(format!("{command}\r\n").as_bytes()).await.unwrap();
    reply(stream).await
}

async fn reply(stream: &mut BufReader<TcpStream>) -> String {
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(5), stream.read_line(&mut line))
        .await
        .expect("no reply")
        .unwrap();
    line
}

#[tokio::test(flavor = "current_thread")]
async fn pasv_over_ipv6_control_connection_gets_an_error_reply_in_pooled_mode() {
    let Ok(listener) = TcpListener::bind("[::1]:0").await else {
        return;
    };
    let control_addr = listener.local_addr().unwrap();

    let (passive_ports, reserved_listeners) = available_pooled_ports(control_addr.ip()).await;
    let client = TcpStream::connect(control_addr).await.unwrap();

    let root = TempDir::new();
    let root_path = root.0.clone();

    let mut server = tokio::spawn(async move {
        let server = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
            .greeting("Welcome test")
            .passive_ports(passive_ports)
            .pooled_listener_mode()
            .build()
            .unwrap();
        drop(reserved_listeners);
        server.listen_with_listener(listener).await.unwrap();
    });

    let mut stream = BufReader::new(client);
    let greeting = tokio::select! {
        greeting = reply(&mut stream) => greeting,
        result = &mut server => panic!("server exited before greeting: {result:?}"),
    };
    assert_eq!(greeting, "220 Welcome test\r\n");

    let r = command(&mut stream, "USER anonymous").await;
    assert!(r.starts_with("331"), "unexpected USER reply: {r:?}");
    let r = command(&mut stream, "PASS anonymous").await;
    assert!(r.starts_with("230"), "unexpected PASS reply: {r:?}");

    // PASV cannot express an IPv6 address, so the server must refuse it with a 425 reply.
    let r = command(&mut stream, "PASV").await;
    assert!(r.starts_with("425"), "expected 425 for PASV over IPv6, got {r:?}");

    // The listener must survive the PASV request: a panic here would take it down with it.
    let second = TcpStream::connect(control_addr).await.expect("listener stopped accepting after PASV over IPv6");
    let mut second = BufReader::new(second);
    assert_eq!(reply(&mut second).await, "220 Welcome test\r\n");
}
