#![allow(missing_docs)]

use async_trait::async_trait;
use libunftp::ServerBuilder;
use libunftp::options::{Binder, FailedLoginsBlock, FailedLoginsPolicy};
use std::{
    io,
    net::{IpAddr, SocketAddr},
    ops::RangeInclusive,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use unftp_core::auth::{AuthenticationError, Authenticator, Credentials, Principal};
use unftp_sbe_fs::Filesystem;

#[derive(Debug)]
struct PasswordAuthenticator;

#[async_trait]
impl Authenticator for PasswordAuthenticator {
    async fn authenticate(&self, username: &str, credentials: &Credentials) -> Result<Principal, AuthenticationError> {
        if username == "test" && credentials.password.as_deref() == Some("correct") {
            Ok(Principal {
                username: username.to_string(),
            })
        } else {
            Err(AuthenticationError::BadPassword)
        }
    }
}

async fn command(stream: &mut BufReader<TcpStream>, input: &str) -> String {
    stream.get_mut().write_all(format!("{input}\r\n").as_bytes()).await.unwrap();
    let mut reply = String::new();
    stream.read_line(&mut reply).await.unwrap();
    reply
}

#[tokio::test(flavor = "current_thread")]
async fn failed_logins_are_shared_across_service_calls() {
    let root = std::env::temp_dir();
    let server = Arc::new(
        ServerBuilder::new(Box::new(move || Filesystem::new(root.clone()).unwrap()))
            .authenticator(Arc::new(PasswordAuthenticator))
            .failed_logins_policy(FailedLoginsPolicy::new(2, Duration::from_secs(60), FailedLoginsBlock::User))
            .build()
            .unwrap(),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();

    for password in ["wrong", "wrong", "correct"] {
        let stream = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let (accepted, _) = listener.accept().await.unwrap();
        let server = Arc::clone(&server);
        let service = tokio::spawn(async move { server.service(accepted).await.unwrap() });
        let mut stream = BufReader::new(stream);

        let mut greeting = String::new();
        stream.read_line(&mut greeting).await.unwrap();
        assert!(greeting.starts_with("220"), "{greeting:?}");
        assert_eq!(command(&mut stream, "USER test").await, "331 Password Required\r\n");
        assert_eq!(command(&mut stream, &format!("PASS {password}")).await, "530 Authentication failed\r\n");

        drop(stream);
        tokio::time::timeout(Duration::from_secs(5), service)
            .await
            .expect("service did not finish")
            .unwrap();
    }
}

#[derive(Debug)]
struct CountingBinder {
    calls: Arc<AtomicUsize>,
}

#[async_trait]
impl Binder for CountingBinder {
    async fn bind(&mut self, local_addr: IpAddr, _passive_ports: RangeInclusive<u16>) -> io::Result<TcpSocket> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let socket = match local_addr {
            IpAddr::V4(_) => TcpSocket::new_v4()?,
            IpAddr::V6(_) => TcpSocket::new_v6()?,
        };
        socket.bind(SocketAddr::new(local_addr, 0))?;
        Ok(socket)
    }
}

#[tokio::test(flavor = "current_thread")]
async fn binder_is_shared_across_service_calls() {
    let root = std::env::temp_dir();
    let calls = Arc::new(AtomicUsize::new(0));
    let server = Arc::new(
        ServerBuilder::new(Box::new(move || Filesystem::new(root.clone()).unwrap()))
            .binder(CountingBinder { calls: Arc::clone(&calls) })
            .build()
            .unwrap(),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    // Open two concurrent connections and verify both use the configured binder for PASV.
    let mut active = Vec::new();
    for _ in 0..2 {
        let stream = TcpStream::connect(addr).await.unwrap();
        let (accepted, _) = listener.accept().await.unwrap();
        let server = Arc::clone(&server);
        let service = tokio::spawn(async move { server.service(accepted).await.unwrap() });
        let mut stream = BufReader::new(stream);

        let mut greeting = String::new();
        stream.read_line(&mut greeting).await.unwrap();
        assert!(greeting.starts_with("220"), "{greeting:?}");
        assert_eq!(command(&mut stream, "USER anonymous").await, "331 Password Required\r\n");
        assert!(command(&mut stream, "PASS anonymous").await.starts_with("230"));
        active.push((stream, service));
    }

    for (stream, _) in &mut active {
        let pasv = command(stream, "PASV").await;
        assert!(pasv.starts_with("227 "), "{pasv:?}");
    }
    assert_eq!(calls.load(Ordering::SeqCst), 2);

    for (stream, service) in active {
        drop(stream);
        tokio::time::timeout(Duration::from_secs(5), service)
            .await
            .expect("service did not finish")
            .unwrap();
    }

    // A subsequent connection must also continue using the same binder.
    let stream = TcpStream::connect(addr).await.unwrap();
    let (accepted, _) = listener.accept().await.unwrap();
    let server = Arc::clone(&server);
    let service = tokio::spawn(async move { server.service(accepted).await.unwrap() });
    let mut stream = BufReader::new(stream);

    let mut greeting = String::new();
    stream.read_line(&mut greeting).await.unwrap();
    assert!(greeting.starts_with("220"), "{greeting:?}");
    assert_eq!(command(&mut stream, "USER anonymous").await, "331 Password Required\r\n");
    assert!(command(&mut stream, "PASS anonymous").await.starts_with("230"));
    let pasv = command(&mut stream, "PASV").await;
    assert!(pasv.starts_with("227 "), "{pasv:?}");
    assert_eq!(calls.load(Ordering::SeqCst), 3);

    drop(stream);
    tokio::time::timeout(Duration::from_secs(5), service)
        .await
        .expect("service did not finish")
        .unwrap();
}
