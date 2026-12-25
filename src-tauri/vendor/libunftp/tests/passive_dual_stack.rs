#![allow(missing_docs)]

//! Tests passive FTP data transfers for an IPv4 client connected to a dual-stack listener.
//!
//! The server accepts the IPv4 control connection on an IPv6 socket bound to `[::]`,
//! so the control socket represents the IPv4 endpoints as IPv4-mapped IPv6 addresses.
//! In both legacy and pooled modes, `PASV` must advertise a plain IPv4 address the
//! client can connect to for an `NLST` listing. The custom binder test also checks
//! that the legacy server passes a plain IPv4 address to the binder.
//! These tests skip hosts where an IPv6 wildcard listener cannot accept IPv4 connections.

mod common;

use common::available_pooled_ports;
use libunftp::ServerBuilder;
use libunftp::options::{ActivePassiveMode, Binder};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::ops::RangeInclusive;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use unftp_sbe_fs::Filesystem;

#[derive(Debug)]
struct RecordingBinder(Arc<Mutex<Option<IpAddr>>>);

#[async_trait::async_trait]
impl Binder for RecordingBinder {
    async fn bind(&mut self, local_addr: IpAddr, _passive_ports: RangeInclusive<u16>) -> std::io::Result<TcpSocket> {
        *self.0.lock().unwrap() = Some(local_addr);
        let socket = match local_addr {
            IpAddr::V4(_) => TcpSocket::new_v4()?,
            IpAddr::V6(_) => TcpSocket::new_v6()?,
        };
        socket.bind(SocketAddr::new(local_addr, 0))?;
        Ok(socket)
    }
}

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("libunftp-passive-dual-stack-{}", uuid::Uuid::new_v4()));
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

fn passive_address(reply: &str) -> SocketAddr {
    let address = reply.split_once('(').unwrap().1.split_once(')').unwrap().0;
    let octets: Vec<u8> = address.split(',').map(|part| part.parse().unwrap()).collect();
    assert_eq!(octets.len(), 6, "unexpected PASV reply: {reply:?}");
    SocketAddr::from(([octets[0], octets[1], octets[2], octets[3]], u16::from(octets[4]) * 256 + u16::from(octets[5])))
}

async fn complete_nlst(stream: &mut BufReader<TcpStream>, pasv_reply: &str) {
    let mut data = TcpStream::connect(passive_address(pasv_reply)).await.unwrap();
    let r = command(stream, "NLST").await;
    assert!(r.starts_with("150"), "unexpected NLST preliminary reply: {r:?}");

    let mut listing = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), data.read_to_end(&mut listing))
        .await
        .expect("passive data connection did not close")
        .unwrap();
    let r = reply(stream).await;
    assert!(r.starts_with("226"), "unexpected NLST completion reply: {r:?}");
}

/// Starts a dual-stack server and connects to it over IPv4, logging in as anonymous.
async fn connect_ipv4_client(pooled: bool, binder: Option<RecordingBinder>) -> (TempDir, BufReader<TcpStream>) {
    let root = TempDir::new();
    let root_path = root.0.clone();

    let listener = TcpListener::bind("[::]:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let pooled_ports = if pooled { Some(available_pooled_ports(addr.ip()).await) } else { None };
    // Connect over IPv4 so the server sees an IPv4-mapped IPv6 address. The candidate data
    // ports are still held, so the client cannot get one of them as its source port.
    let client = TcpStream::connect(("127.0.0.1", addr.port())).await.unwrap();
    tokio::spawn(async move {
        let mut builder = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
            .greeting("Welcome test")
            .active_passive_mode(ActivePassiveMode::ActiveAndPassive);
        if let Some(binder) = binder {
            builder = builder.binder(binder);
        }
        if let Some((passive_ports, reserved_listeners)) = pooled_ports {
            builder = builder.passive_ports(passive_ports).pooled_listener_mode();
            drop(reserved_listeners);
        }
        builder.build().unwrap().listen_with_listener(listener).await.unwrap();
    });
    let mut stream = BufReader::new(client);
    assert_eq!(reply(&mut stream).await, "220 Welcome test\r\n");

    let r = command(&mut stream, "USER anonymous").await;
    assert!(r.starts_with("331"), "unexpected USER reply: {r:?}");
    let r = command(&mut stream, "PASS anonymous").await;
    assert!(r.starts_with("230"), "unexpected PASS reply: {r:?}");

    (root, stream)
}

#[tokio::test(flavor = "current_thread")]
async fn legacy_passive_mode_works_for_an_ipv4_client_of_a_dual_stack_listener() {
    if !dual_stack_supported().await {
        return;
    }

    let (_root, mut stream) = connect_ipv4_client(false, None).await;

    let r = command(&mut stream, "PASV").await;
    assert!(r.starts_with("227 Entering Passive Mode (127,0,0,1,"), "unexpected PASV reply: {r:?}");
    complete_nlst(&mut stream, &r).await;
}

#[tokio::test(flavor = "current_thread")]
async fn pooled_passive_mode_works_for_an_ipv4_client_of_a_dual_stack_listener() {
    if !dual_stack_supported().await {
        return;
    }

    let (_root, mut stream) = connect_ipv4_client(true, None).await;

    let r = command(&mut stream, "PASV").await;
    assert!(r.starts_with("227 Entering Passive Mode (127,0,0,1,"), "unexpected PASV reply: {r:?}");
    complete_nlst(&mut stream, &r).await;
}

#[tokio::test(flavor = "current_thread")]
async fn legacy_passive_binder_receives_canonical_ipv4_for_a_dual_stack_client() {
    if !dual_stack_supported().await {
        return;
    }

    let observed_addr = Arc::new(Mutex::new(None));
    let (_root, mut stream) = connect_ipv4_client(false, Some(RecordingBinder(Arc::clone(&observed_addr)))).await;

    let r = command(&mut stream, "PASV").await;
    assert!(r.starts_with("227 Entering Passive Mode (127,0,0,1,"), "unexpected PASV reply: {r:?}");
    assert_eq!(*observed_addr.lock().unwrap(), Some(IpAddr::V4(Ipv4Addr::LOCALHOST)));
}
