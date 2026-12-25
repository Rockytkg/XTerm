#![allow(missing_docs)]
#![cfg(target_os = "linux")]
//! Linux allows two reuse-address sockets to bind before either listens. Force that
//! ordering through Binder to ensure a lost passive-port race does not kill an FTP session.

mod common;

use libunftp::options::Binder;
use std::{io, net::IpAddr, ops::RangeInclusive, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpSocket, TcpStream},
};

#[derive(Debug, Default)]
struct ConflictingBinder {
    winner: Option<TcpListener>,
}

#[async_trait::async_trait]
impl Binder for ConflictingBinder {
    async fn bind(&mut self, ip: IpAddr, _: RangeInclusive<u16>) -> io::Result<TcpSocket> {
        let first = TcpSocket::new_v4()?;
        first.set_reuseaddr(true)?;
        first.bind((ip, 0).into())?;
        let second = TcpSocket::new_v4()?;
        second.set_reuseaddr(true)?;
        second.bind(first.local_addr()?)?;
        // Keep the winning listener alive until the server tries to listen on second.
        self.winner = Some(first.listen(1)?);
        Ok(second)
    }
}

async fn reply(client: &mut BufReader<TcpStream>) -> String {
    let mut line = String::new();
    let n = tokio::time::timeout(Duration::from_secs(5), client.read_line(&mut line))
        .await
        .expect("server did not reply")
        .unwrap();
    assert_ne!(n, 0, "server closed the control connection");
    line
}

async fn command(client: &mut BufReader<TcpStream>, command: &str) -> String {
    client.get_mut().write_all(format!("{command}\r\n").as_bytes()).await.unwrap();
    reply(client).await
}

#[tokio::test(flavor = "current_thread")]
async fn passive_listen_failure_replies_425_and_preserves_control_connection() {
    let server = common::TestServer::start_with(|builder| builder.binder(ConflictingBinder::default())).await;
    let mut client = BufReader::new(server.connect().await);
    assert!(reply(&mut client).await.starts_with("220 "));
    assert!(command(&mut client, "USER anonymous").await.starts_with("331 "));
    assert!(command(&mut client, "PASS anonymous").await.starts_with("230 "));
    for passive in ["PASV", "EPSV"] {
        assert_eq!(command(&mut client, passive).await, "425 No data connection established\r\n");
        assert!(command(&mut client, "NOOP").await.starts_with("200 "));
    }
}

// A shipping client's error parser must also see a recoverable FTP reply rather than EOF.
#[tokio::test(flavor = "current_thread")]
#[ignore = "requires Python 3; run with the real-client interoperability suite"]
async fn python_passive_listen_failure_preserves_session() {
    let server = common::TestServer::start_with(|builder| builder.binder(ConflictingBinder::default())).await;
    let output = tokio::process::Command::new(std::env::var("UNFTP_INTEROP_PYTHON3").unwrap_or_else(|_| "python3".into()))
        .args([
            "-c",
            r#"
import ftplib, sys
ftp = ftplib.FTP()
ftp.connect("127.0.0.1", int(sys.argv[1]), timeout=5)
ftp.login()
for command in ("PASV", "EPSV"):
    try:
        ftp.sendcmd(command)
    except ftplib.error_temp as error:
        assert str(error) == "425 No data connection established", str(error)
    else:
        raise AssertionError("Expected a temporary passive connection failure")
    assert ftp.voidcmd("NOOP").startswith("200 ")
ftp.quit()
"#,
            &server.addr.port().to_string(),
        ])
        .output()
        .await
        .expect("Python 3 is required for this interoperability test");
    assert!(output.status.success(), "Python failed: {}", String::from_utf8_lossy(&output.stderr));
}
