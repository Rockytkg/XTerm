#![allow(missing_docs)]

//! Tests active FTP data transfers for an IPv4 client connected to a dual-stack listener.
//!
//! The client connects to `127.0.0.1`, but the server accepts it on an IPv6 socket
//! bound to `[::]` and sees its address as `::ffff:127.0.0.1`. The client sends
//! `PORT` with its plain IPv4 address. The test checks that the server recognizes
//! both forms as the same peer, connects back to the client, and sends an `NLST` listing.
//! The test skips hosts where an IPv6 wildcard listener cannot accept IPv4 connections.

use libunftp::ServerBuilder;
use libunftp::options::ActivePassiveMode;
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use unftp_sbe_fs::Filesystem;

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("libunftp-active-dual-stack-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Returns true when binding `[::]` accepts IPv4 connections by default.
/// Windows, BSDs, and Linux hosts with `net.ipv6.bindv6only=1` create
/// IPv6-only sockets, and IPv6-disabled hosts cannot bind `[::]` at all.
async fn dual_stack_supported() -> bool {
    let Ok(listener) = TcpListener::bind("[::]:0").await else {
        return false;
    };
    let port = listener.local_addr().unwrap().port();
    matches!(
        tokio::time::timeout(Duration::from_secs(3), TcpStream::connect(("127.0.0.1", port))).await,
        Ok(Ok(_))
    )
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
async fn active_mode_works_for_an_ipv4_client_of_a_dual_stack_listener() {
    if !dual_stack_supported().await {
        return;
    }

    let root = TempDir::new();
    std::fs::write(root.0.join("marker.txt"), b"ok").unwrap();
    let root_path = root.0.clone();

    let listener = TcpListener::bind("[::]:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
            .greeting("Welcome test")
            .active_passive_mode(ActivePassiveMode::ActiveAndPassive)
            .build()
            .unwrap()
            .listen_with_listener(listener)
            .await
            .unwrap();
    });
    // Connect over IPv4 so the server sees an IPv4-mapped IPv6 address.
    let mut stream = BufReader::new(TcpStream::connect(("127.0.0.1", port)).await.unwrap());
    assert_eq!(reply(&mut stream).await, "220 Welcome test\r\n");

    let r = command(&mut stream, "USER anonymous").await;
    assert!(r.starts_with("331"), "unexpected USER reply: {r:?}");
    let r = command(&mut stream, "PASS anonymous").await;
    assert!(r.starts_with("230"), "unexpected PASS reply: {r:?}");

    let client = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = client.local_addr().unwrap().port();

    let r = command(&mut stream, &format!("PORT 127,0,0,1,{},{}", port / 256, port % 256)).await;
    assert!(r.starts_with("200"), "unexpected PORT reply: {r:?}");

    let (mut data, _) = tokio::time::timeout(Duration::from_secs(5), client.accept())
        .await
        .expect("no data connection")
        .unwrap();

    let r = command(&mut stream, "NLST").await;
    assert!(r.starts_with("150"), "unexpected NLST reply: {r:?}");

    let mut listing = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), data.read_to_end(&mut listing))
        .await
        .expect("the listing did not end")
        .unwrap();
    let listing = String::from_utf8_lossy(&listing);
    assert!(listing.contains("marker.txt"), "unexpected NLST output: {listing:?}");

    let r = reply(&mut stream).await;
    assert!(r.starts_with("226"), "unexpected final reply: {r:?}");
}
