#![allow(missing_docs)]

//! FTPS control channel upgrade via `AUTH TLS` (RFC 4217, section 4) and TLS session reuse.

mod common;

use libunftp::ServerBuilder;
use libunftp::options::{ActivePassiveMode, FtpsSessionReuse, TlsFlags};
use rustls::client::Resumption;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, pem::PemObject};
use rustls::{ClientConfig, ClientConnection, RootCertStore, SupportedProtocolVersion};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use unftp_sbe_fs::Filesystem;

const CERTS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/resources/ftps/server.pem");
const KEY: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/resources/ftps/server.key");
const CA: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/resources/ftps/ca.pem");

/// How many control connections each test upgrades.
const SESSIONS: usize = 50;

async fn start_server() -> common::TestServer {
    let root = common::TempRoot::new();
    let storage_root = root.0.clone();
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(storage_root.clone()).unwrap()))
        .greeting("Welcome test")
        .ftps(CERTS, KEY)
        .build()
        .unwrap();
    common::TestServer::serve(root, server).await
}

/// The crypto provider the server uses too (see `src/server/tls.rs`).
fn crypto_provider() -> Arc<CryptoProvider> {
    #[cfg(feature = "aws_lc_rs")]
    let provider = rustls::crypto::aws_lc_rs::default_provider();
    #[cfg(all(not(feature = "aws_lc_rs"), feature = "ring"))]
    let provider = rustls::crypto::ring::default_provider();
    Arc::new(provider)
}

fn client_config() -> Arc<ClientConfig> {
    let mut roots = RootCertStore::empty();
    for cert in CertificateDer::pem_file_iter(CA).unwrap() {
        roots.add(cert.unwrap()).unwrap();
    }
    Arc::new(
        ClientConfig::builder_with_provider(crypto_provider())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth(),
    )
}

/// Reads one reply line, one byte at a time so that nothing after the line is consumed.
fn read_line(stream: &mut impl Read) -> std::io::Result<String> {
    let mut line = Vec::new();
    let mut byte = [0_u8; 1];
    while !line.ends_with(b"\r\n") {
        if stream.read(&mut byte)? == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        line.push(byte[0]);
    }
    Ok(String::from_utf8_lossy(&line).into_owned())
}

/// Upgrades one control connection with `AUTH TLS` and sends a command over TLS.
///
/// The client sends its TLS ClientHello as soon as it has read the 234 reply, or, when
/// `pipelined` is set, in the same write as the `AUTH TLS` command.
fn upgrade_session(addr: &str, config: &Arc<ClientConfig>, pipelined: bool) -> Result<(), String> {
    let mut stream = TcpStream::connect(addr).map_err(|e| e.to_string())?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).map_err(|e| e.to_string())?;
    let greeting = read_line(&mut stream).map_err(|e| format!("greeting: {e}"))?;
    if !greeting.starts_with("220") {
        return Err(format!("greeting: {greeting:?}"));
    }

    let mut tls = ClientConnection::new(config.clone(), ServerName::try_from("localhost").unwrap()).map_err(|e| e.to_string())?;
    let mut client_hello = Vec::new();
    tls.write_tls(&mut client_hello).map_err(|e| e.to_string())?;

    let reply = if pipelined {
        stream
            .write_all(&[b"AUTH TLS\r\n".as_slice(), &client_hello].concat())
            .map_err(|e| e.to_string())?;
        read_line(&mut stream).map_err(|e| format!("AUTH reply: {e}"))?
    } else {
        stream.write_all(b"AUTH TLS\r\n").map_err(|e| e.to_string())?;
        let reply = read_line(&mut stream).map_err(|e| format!("AUTH reply: {e}"))?;
        stream.write_all(&client_hello).map_err(|e| e.to_string())?;
        reply
    };
    if !reply.starts_with("234") {
        return Err(format!("AUTH reply: {reply:?}"));
    }

    let mut channel = rustls::Stream::new(&mut tls, &mut stream);
    channel.write_all(b"NOOP\r\n").map_err(|e| format!("TLS handshake: {e}"))?;
    let reply = read_line(&mut channel).map_err(|e| format!("NOOP over TLS: {e}"))?;
    if !reply.starts_with("200") {
        return Err(format!("NOOP over TLS: {reply:?}"));
    }
    Ok(())
}

async fn upgrade_sessions(pipelined: bool) {
    let server = start_server().await;
    let addr = server.addr.to_string();
    let failures = tokio::task::spawn_blocking(move || {
        let config = client_config();
        (0..SESSIONS)
            .filter_map(|_| upgrade_session(&addr, &config, pipelined).err())
            .collect::<Vec<_>>()
    })
    .await
    .unwrap();
    assert!(
        failures.is_empty(),
        "{} of {SESSIONS} upgrades failed, first: {}",
        failures.len(),
        failures.first().unwrap()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn auth_tls_upgrades_when_the_client_hello_follows_the_reply() {
    upgrade_sessions(false).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn auth_tls_upgrades_when_the_client_hello_arrives_with_the_command() {
    upgrade_sessions(true).await;
}

struct TempRoot(PathBuf);

impl TempRoot {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("libunftp_ftps_{name}_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn client_config_for(versions: &[&'static SupportedProtocolVersion], resume: bool) -> Arc<ClientConfig> {
    let mut roots = RootCertStore::empty();
    for cert in CertificateDer::pem_file_iter(CA).unwrap() {
        roots.add(cert.unwrap()).unwrap();
    }
    let mut config = ClientConfig::builder_with_provider(crypto_provider())
        .with_protocol_versions(versions)
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.resumption = if resume { Resumption::in_memory_sessions(32) } else { Resumption::disabled() };
    Arc::new(config)
}

async fn start_ftps_server(root: PathBuf, tls_flags: TlsFlags, session_reuse: FtpsSessionReuse) -> String {
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(root.clone()).unwrap()))
        .greeting("Welcome test")
        .passive_ports(0..=0)
        .ftps(CERTS, KEY)
        .ftps_tls_flags(tls_flags)
        .ftps_session_reuse(session_reuse)
        .build()
        .unwrap();
    start_ephemeral_server(server).await.to_string()
}

struct FtpsControlClient {
    stream: TcpStream,
    tls: ClientConnection,
    config: Arc<ClientConfig>,
}

impl FtpsControlClient {
    fn connect_tls_only(addr: &str, config: Arc<ClientConfig>) -> Self {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        stream.set_write_timeout(Some(Duration::from_secs(5))).unwrap();

        let greeting = read_line(&mut stream).unwrap();
        assert!(greeting.starts_with("220"), "unexpected greeting: {greeting:?}");

        stream.write_all(b"AUTH TLS\r\n").unwrap();
        let auth_reply = read_line(&mut stream).unwrap();
        assert!(auth_reply.starts_with("234"), "unexpected AUTH reply: {auth_reply:?}");

        let mut tls = ClientConnection::new(config.clone(), ServerName::try_from("localhost").unwrap()).unwrap();
        {
            let mut channel = rustls::Stream::new(&mut tls, &mut stream);
            // Send NOOP so any TLS 1.3 post-handshake NewSessionTicket messages are flushed and
            // processed by the client before we open a data connection.
            channel.write_all(b"NOOP\r\n").unwrap();
            let reply = read_line(&mut channel).unwrap();
            assert!(reply.starts_with("200"), "unexpected NOOP reply: {reply:?}");
        }

        Self { stream, tls, config }
    }

    fn connect_and_login(addr: &str, config: Arc<ClientConfig>) -> Self {
        let mut client = Self::connect_tls_only(addr, config);
        let reply = client.cmd("USER anonymous");
        assert!(reply.starts_with("331"), "USER reply: {reply:?}");
        let reply = client.cmd("PASS test");
        assert!(reply.starts_with("230"), "PASS reply: {reply:?}");
        let reply = client.cmd("PBSZ 0");
        assert!(reply.starts_with("200"), "PBSZ reply: {reply:?}");
        let reply = client.cmd("PROT P");
        assert!(reply.starts_with("200"), "PROT P reply: {reply:?}");
        client
    }

    fn cmd(&mut self, command: &str) -> String {
        let mut channel = rustls::Stream::new(&mut self.tls, &mut self.stream);
        channel.write_all(format!("{command}\r\n").as_bytes()).unwrap();
        read_line(&mut channel).unwrap()
    }

    fn read_reply(&mut self) -> String {
        let mut channel = rustls::Stream::new(&mut self.tls, &mut self.stream);
        read_line(&mut channel).unwrap()
    }

    fn pasv(&mut self) -> SocketAddr {
        let reply = self.cmd("PASV");
        assert!(reply.starts_with("227"), "PASV reply: {reply:?}");
        parse_pasv(&reply)
    }

    fn epsv(&mut self) -> SocketAddr {
        let reply = self.cmd("EPSV");
        assert!(reply.starts_with("229"), "EPSV reply: {reply:?}");
        let port = reply.split('|').nth(3).expect("EPSV port").parse().unwrap();
        SocketAddr::new(self.stream.peer_addr().unwrap().ip(), port)
    }

    /// Sends `PASV` or `EPSV` and returns the data address.
    fn passive(&mut self, command: &str) -> SocketAddr {
        if command == "PASV" { self.pasv() } else { self.epsv() }
    }

    /// Writes `text` as is, for pipelining several commands in one write.
    fn send(&mut self, text: &str) {
        let mut channel = rustls::Stream::new(&mut self.tls, &mut self.stream);
        channel.write_all(text.as_bytes()).unwrap();
    }

    fn stor(&mut self, filename: &str, data: &[u8], data_config: Arc<ClientConfig>) -> String {
        let data_addr = self.pasv();
        let mut data_tcp = TcpStream::connect(data_addr).unwrap();
        data_tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        data_tcp.set_write_timeout(Some(Duration::from_secs(5))).unwrap();

        let prelim = self.cmd(&format!("STOR {filename}"));
        assert!(prelim.starts_with("150"), "STOR prelim reply: {prelim:?}");

        let mut data_tls = ClientConnection::new(data_config, ServerName::try_from("localhost").unwrap()).unwrap();
        {
            let mut stream = rustls::Stream::new(&mut data_tls, &mut data_tcp);
            let _ = stream.write_all(data);
            let _ = stream.flush();
            stream.conn.send_close_notify();
            let _ = stream.flush();
            // Drain server close_notify (and any TLS 1.3 NewSessionTicket) before closing.
            let mut drain = [0u8; 64];
            let _ = stream.read(&mut drain);
        }
        drop(data_tcp);

        self.read_reply()
    }

    fn download(&mut self, command: &str, data_config: Arc<ClientConfig>) -> (String, Vec<u8>) {
        let data_addr = self.pasv();
        let mut data_tcp = TcpStream::connect(data_addr).unwrap();
        data_tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        data_tcp.set_write_timeout(Some(Duration::from_secs(5))).unwrap();

        let prelim = self.cmd(command);
        assert!(prelim.starts_with("150"), "{command} prelim reply: {prelim:?}");

        let mut data_tls = ClientConnection::new(data_config, ServerName::try_from("localhost").unwrap()).unwrap();
        let mut out = Vec::new();
        {
            let mut stream = rustls::Stream::new(&mut data_tls, &mut data_tcp);
            let _ = stream.read_to_end(&mut out);
        }
        drop(data_tcp);

        let final_reply = self.read_reply();
        (final_reply, out)
    }
}

fn parse_pasv(reply: &str) -> SocketAddr {
    let start = reply.find('(').expect("PASV opening paren") + 1;
    let end = reply.find(')').expect("PASV closing paren");
    let parts: Vec<u16> = reply[start..end].split(',').map(|p| p.trim().parse().unwrap()).collect();
    assert_eq!(parts.len(), 6, "unexpected PASV reply: {reply:?}");
    let ip = IpAddr::V4(Ipv4Addr::new(parts[0] as u8, parts[1] as u8, parts[2] as u8, parts[3] as u8));
    let port = (parts[4] << 8) | parts[5];
    SocketAddr::new(ip, port)
}

async fn assert_required_session_reuse_flow(test_name: &str, tls_flags: TlsFlags, client_versions: &'static [&'static SupportedProtocolVersion]) {
    let root = TempRoot::new(test_name);
    let root_path = root.0.clone();
    let addr = start_ftps_server(root_path.clone(), tls_flags, FtpsSessionReuse::Required).await;

    tokio::task::spawn_blocking(move || {
        let victim_cfg = client_config_for(client_versions, true);
        let mut victim = FtpsControlClient::connect_and_login(&addr, victim_cfg);

        // 1. Legitimate data transfers reusing the control connection's TLS session succeed.
        let payload = b"secret ftps payload\n";
        let stor_reply = victim.stor("hello.txt", payload, victim.config.clone());
        assert!(stor_reply.starts_with("226"), "expected 226 on resumed STOR, got: {stor_reply:?}");

        let (list_reply, list_body) = victim.download("LIST", victim.config.clone());
        assert!(list_reply.starts_with("226"), "expected 226 on resumed LIST, got: {list_reply:?}");
        assert!(
            String::from_utf8_lossy(&list_body).contains("hello.txt"),
            "LIST output should include uploaded file: {:?}",
            String::from_utf8_lossy(&list_body)
        );

        let (retr_reply, retr_body) = victim.download("RETR hello.txt", victim.config.clone());
        assert!(retr_reply.starts_with("226"), "expected 226 on resumed RETR, got: {retr_reply:?}");
        assert_eq!(retr_body, payload);

        // A second RETR verifies repeated transfers on the same control session keep working.
        let (retr2_reply, retr2_body) = victim.download("RETR hello.txt", victim.config.clone());
        assert!(retr2_reply.starts_with("226"), "expected 226 on second resumed RETR, got: {retr2_reply:?}");
        assert_eq!(retr2_body, payload);

        // 2. Fresh TLS handshake (no session resumption) on STOR is rejected with 522, does not
        // write the file, and keeps the control channel usable.
        let no_resume_cfg = client_config_for(client_versions, false);
        let rejected_stor = victim.stor("unauth.txt", b"should not be stored", no_resume_cfg.clone());
        assert!(rejected_stor.starts_with("522"), "expected 522 on non-resumed STOR, got: {rejected_stor:?}");
        assert!(!root_path.join("unauth.txt").exists(), "rejected STOR must not create the file on storage");
        assert!(victim.cmd("NOOP").starts_with("200"), "control channel should remain usable after 522");

        // Fresh TLS handshake on LIST is also rejected with 522 and leaks no listing data.
        let (rejected_list, leaked_list) = victim.download("LIST", no_resume_cfg);
        assert!(rejected_list.starts_with("522"), "expected 522 on non-resumed LIST, got: {rejected_list:?}");
        assert!(leaked_list.is_empty(), "rejected LIST must not leak directory data");

        // 3. Cross-session connection stealing: an attacker opens a separate control connection,
        // completes AUTH TLS to obtain a valid server-issued TLS session/ticket, and tries to
        // present that session on the victim's passive data port. It must be rejected with 522.
        let attacker_cfg = client_config_for(client_versions, true);
        let _attacker = FtpsControlClient::connect_tls_only(&addr, attacker_cfg.clone());

        let (stolen_reply, stolen_data) = victim.download("RETR hello.txt", attacker_cfg);
        assert!(
            stolen_reply.starts_with("522"),
            "expected 522 when presenting another control session's TLS session, got: {stolen_reply:?}"
        );
        assert!(stolen_data.is_empty(), "cross-session TLS ticket/ID must not leak file contents");

        // Control connection is still healthy and legitimate resumed transfers still work.
        let (after_reply, after_body) = victim.download("RETR hello.txt", victim.config.clone());
        assert!(after_reply.starts_with("226"), "expected 226 after rejected theft, got: {after_reply:?}");
        assert_eq!(after_body, payload);
    })
    .await
    .unwrap();
}

const TLS12_ONLY: &[&SupportedProtocolVersion] = &[&rustls::version::TLS12];
const TLS13_ONLY: &[&SupportedProtocolVersion] = &[&rustls::version::TLS13];

#[tokio::test(flavor = "current_thread")]
async fn tls12_session_id_reuse_allows_transfers_and_rejects_fresh_and_stolen_sessions() {
    assert_required_session_reuse_flow("tls12_sess_id", TlsFlags::V1_2 | TlsFlags::RESUMPTION_SESS_ID, TLS12_ONLY).await;
}

#[tokio::test(flavor = "current_thread")]
async fn tls12_ticket_reuse_allows_transfers_and_rejects_cross_session_tickets() {
    assert_required_session_reuse_flow("tls12_tickets", TlsFlags::V1_2 | TlsFlags::RESUMPTION_TICKETS, TLS12_ONLY).await;
}

#[tokio::test(flavor = "current_thread")]
async fn tls13_ticket_reuse_allows_multiple_transfers_and_rejects_cross_session_tickets() {
    assert_required_session_reuse_flow("tls13_tickets", TlsFlags::V1_3 | TlsFlags::RESUMPTION_TICKETS, TLS13_ONLY).await;
}

#[tokio::test(flavor = "current_thread")]
async fn tls13_stateful_session_reuse_allows_multiple_transfers_and_rejects_cross_session() {
    assert_required_session_reuse_flow("tls13_sess_id", TlsFlags::V1_3 | TlsFlags::RESUMPTION_SESS_ID, TLS13_ONLY).await;
}

#[tokio::test(flavor = "current_thread")]
async fn ftps_session_reuse_optional_allows_fresh_data_handshake() {
    let root = TempRoot::new("optional");
    let root_path = root.0.clone();
    let addr = start_ftps_server(
        root_path,
        TlsFlags::V1_2 | TlsFlags::V1_3 | TlsFlags::RESUMPTION_SESS_ID | TlsFlags::RESUMPTION_TICKETS,
        FtpsSessionReuse::Optional,
    )
    .await;

    tokio::task::spawn_blocking(move || {
        let versions = &[&rustls::version::TLS12, &rustls::version::TLS13];
        let mut client = FtpsControlClient::connect_and_login(&addr.to_string(), client_config_for(versions, true));

        let no_resume_cfg = client_config_for(versions, false);
        let stor_reply = client.stor("optional.txt", b"hello optional", no_resume_cfg.clone());
        assert!(stor_reply.starts_with("226"), "expected 226 when reuse is optional, got: {stor_reply:?}");

        let (retr_reply, retr_body) = client.download("RETR optional.txt", no_resume_cfg);
        assert!(retr_reply.starts_with("226"), "expected 226 when reuse is optional, got: {retr_reply:?}");
        assert_eq!(retr_body, b"hello optional");
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn plain_ftp_without_tls_works_with_default_session_reuse_setting() {
    let root = TempRoot::new("plain");
    let root_path = root.0.clone();
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
        .greeting("Welcome plain")
        .passive_ports(0..=0)
        .build()
        .unwrap();
    let addr = start_ephemeral_server(server).await;

    tokio::task::spawn_blocking(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("220"));
        stream.write_all(b"USER anonymous\r\n").unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("331"));
        stream.write_all(b"PASS test\r\n").unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("230"));
        stream.write_all(b"PASV\r\n").unwrap();
        let data_addr = parse_pasv(&read_line(&mut stream).unwrap());

        let mut data = TcpStream::connect(data_addr).unwrap();
        data.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        stream.write_all(b"LIST\r\n").unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("150"));
        let mut buf = Vec::new();
        data.read_to_end(&mut buf).unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("226"));
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn prot_p_on_plaintext_control_channel_rejected_when_session_reuse_required() {
    let root = TempRoot::new("prot_p_plain");
    let addr = start_ftps_server(root.0.clone(), TlsFlags::V1_2 | TlsFlags::RESUMPTION_SESS_ID, FtpsSessionReuse::Required).await;

    tokio::task::spawn_blocking(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("220"));
        stream.write_all(b"USER anonymous\r\n").unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("331"));
        stream.write_all(b"PASS test\r\n").unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("230"));
        stream.write_all(b"PBSZ 0\r\n").unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("200"));
        stream.write_all(b"PROT P\r\n").unwrap();
        let reply = read_line(&mut stream).unwrap();
        assert!(reply.starts_with("534"), "expected 534 for PROT P without AUTH TLS, got: {reply:?}");
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn active_mode_port_enforces_tls_session_reuse() {
    let root = TempRoot::new("active_port");
    let root_path = root.0.clone();
    std::fs::write(root_path.join("active.txt"), b"active ftps data").unwrap();

    let server = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
        .greeting("Welcome active")
        .active_passive_mode(ActivePassiveMode::ActiveAndPassive)
        .ftps(CERTS, KEY)
        .ftps_tls_flags(TlsFlags::V1_2 | TlsFlags::RESUMPTION_SESS_ID)
        .ftps_session_reuse(FtpsSessionReuse::Required)
        .build()
        .unwrap();
    let addr = start_ephemeral_server(server).await;

    tokio::task::spawn_blocking(move || {
        let mut client = FtpsControlClient::connect_and_login(&addr.to_string(), client_config_for(TLS12_ONLY, true));

        // 1. Resumed active-mode RETR succeeds.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let port_reply = client.cmd(&format!("PORT 127,0,0,1,{},{}", port >> 8, port & 0xff));
        assert!(port_reply.starts_with("200"), "PORT reply: {port_reply:?}");
        let (mut data_tcp, _) = listener.accept().unwrap();
        data_tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();

        let prelim = client.cmd("RETR active.txt");
        assert!(prelim.starts_with("150"), "RETR prelim: {prelim:?}");
        let mut data_tls = ClientConnection::new(client.config.clone(), ServerName::try_from("localhost").unwrap()).unwrap();
        let mut body = Vec::new();
        {
            let mut stream = rustls::Stream::new(&mut data_tls, &mut data_tcp);
            stream.read_to_end(&mut body).unwrap();
        }
        drop(data_tcp);
        assert_eq!(body, b"active ftps data");
        assert!(client.read_reply().starts_with("226"));

        // 2. Non-resumed active-mode RETR is rejected with 522.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let port_reply = client.cmd(&format!("PORT 127,0,0,1,{},{}", port >> 8, port & 0xff));
        assert!(port_reply.starts_with("200"), "PORT reply: {port_reply:?}");
        let (mut data_tcp, _) = listener.accept().unwrap();
        data_tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();

        let prelim = client.cmd("RETR active.txt");
        assert!(prelim.starts_with("150"), "RETR prelim: {prelim:?}");
        let no_resume_cfg = client_config_for(TLS12_ONLY, false);
        let mut data_tls = ClientConnection::new(no_resume_cfg, ServerName::try_from("localhost").unwrap()).unwrap();
        let mut leaked = Vec::new();
        {
            let mut stream = rustls::Stream::new(&mut data_tls, &mut data_tcp);
            let _ = stream.read_to_end(&mut leaked);
        }
        drop(data_tcp);
        assert!(leaked.is_empty(), "non-resumed active RETR must not leak data");
        let final_reply = client.read_reply();
        assert!(final_reply.starts_with("522"), "expected 522 on non-resumed active RETR, got: {final_reply:?}");
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn legacy_passive_mode_skips_mismatched_ip_and_accepts_legitimate_client() {
    // Check whether the host loopback interface allows binding 127.0.0.2 (true on Linux and
    // Windows, disabled by default on macOS).
    let probe = tokio::net::TcpSocket::new_v4().unwrap();
    if probe.bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2)), 0)).is_err() {
        return;
    }
    drop(probe);

    let root = TempRoot::new("pasv_wrong_ip");
    let root_path = root.0.clone();
    std::fs::write(root_path.join("visible.txt"), b"ok").unwrap();
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
        .greeting("Welcome pasv")
        .passive_ports(51650..=51699)
        .build()
        .unwrap();
    let addr = start_ephemeral_server(server).await;

    // Control connection originates from 127.0.0.1; enter PASV.
    let (mut ctrl, data_addr) = tokio::task::spawn_blocking(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("220"));
        stream.write_all(b"USER anonymous\r\n").unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("331"));
        stream.write_all(b"PASS test\r\n").unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("230"));
        stream.write_all(b"PASV\r\n").unwrap();
        let data_addr = parse_pasv(&read_line(&mut stream).unwrap());
        (stream, data_addr)
    })
    .await
    .unwrap();

    // First, an unrelated peer connects from 127.0.0.2 to the passive port. The server must close
    // it and keep accepting for the real client.
    let attacker_sock = tokio::net::TcpSocket::new_v4().unwrap();
    attacker_sock.bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2)), 0)).unwrap();
    let mut attacker = attacker_sock.connect(data_addr).await.unwrap();
    let mut buf = [0u8; 16];
    let n = tokio::io::AsyncReadExt::read(&mut attacker, &mut buf).await.unwrap_or(0);
    assert_eq!(n, 0, "mismatched-IP connection should be closed without data");
    drop(attacker);

    // Now the legitimate client connects from 127.0.0.1 and LIST succeeds.
    tokio::task::spawn_blocking(move || {
        let mut data = TcpStream::connect(data_addr).unwrap();
        data.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        ctrl.write_all(b"LIST\r\n").unwrap();
        assert!(read_line(&mut ctrl).unwrap().starts_with("150"));
        let mut listing = Vec::new();
        data.read_to_end(&mut listing).unwrap();
        assert!(String::from_utf8_lossy(&listing).contains("visible.txt"));
        assert!(read_line(&mut ctrl).unwrap().starts_with("226"));
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn data_tls_requirement_covers_setup_transfers_and_downgrades() {
    use libunftp::options::FtpsRequired;

    for requirement in [FtpsRequired::All, FtpsRequired::Accounts, FtpsRequired::None] {
        let root = TempRoot::new("data_tls_policy");
        let path = root.0.clone();
        let server = ServerBuilder::new(Box::new(move || Filesystem::new(path.clone()).unwrap()))
            .ftps(CERTS, KEY)
            .ftps_required(FtpsRequired::None, requirement)
            .active_passive_mode(ActivePassiveMode::ActiveAndPassive)
            .build()
            .unwrap();
        let addr = start_ephemeral_server(server).await;
        tokio::task::spawn_blocking(move || {
            for username in ["account", "anonymous"] {
                let mut client = FtpsControlClient::connect_tls_only(&addr.to_string(), client_config());
                assert!(client.cmd(&format!("USER {username}")).starts_with("331"));
                assert!(client.cmd("PASS test").starts_with("230"));
                assert!(client.cmd("PBSZ 0").starts_with("200"));
                let required = requirement == FtpsRequired::All || (requirement == FtpsRequired::Accounts && username != "anonymous");
                if required {
                    for command in [
                        "PASV",
                        "EPSV",
                        "PORT 127,0,0,1,200,1",
                        "EPRT |1|127.0.0.1|51201|",
                        "RETR absent",
                        "STOR absent",
                        "APPE absent",
                        "STOU",
                        "LIST",
                        "NLST",
                        "MLSD",
                    ] {
                        let reply = client.cmd(command);
                        assert!(reply.starts_with("534"), "{requirement:?} {command}: {reply:?}");
                    }
                }
                assert!(client.cmd("PROT P").starts_with("200"));
                client.pasv();
                assert!(client.cmd("PROT C").starts_with("200"));
                if required {
                    for command in ["RETR absent", "STOR absent", "APPE absent", "STOU", "LIST", "NLST", "MLSD"] {
                        assert!(client.cmd(command).starts_with("534"), "downgraded {command}");
                    }
                    assert!(client.cmd("PROT P").starts_with("200"));
                    let (reply, _) = client.download("LIST", client.config.clone());
                    assert!(reply.starts_with("226"), "protected transfer: {reply:?}");
                } else {
                    let data_addr = client.pasv();
                    let mut data = TcpStream::connect(data_addr).unwrap();
                    data.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                    assert!(client.cmd("LIST").starts_with("150"));
                    data.read_to_end(&mut Vec::new()).unwrap();
                    assert!(client.read_reply().starts_with("226"));
                }
            }
        })
        .await
        .unwrap();
    }
}

/// Starts an FTPS server whose root holds `listed.txt`, to check which `PROT` level a `LIST` uses.
async fn start_listing_server(requirement: libunftp::options::FtpsRequired) -> (TempRoot, SocketAddr) {
    let root = TempRoot::new("prot_at_transfer");
    std::fs::write(root.0.join("listed.txt"), b"x").unwrap();
    let path = root.0.clone();
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(path.clone()).unwrap()))
        .ftps(CERTS, KEY)
        .ftps_required(libunftp::options::FtpsRequired::None, requirement)
        .build()
        .unwrap();
    (root, start_ephemeral_server(server).await)
}

/// Opens a data connection to a legacy passive port and returns once the server has taken it.
/// The server stops listening on the port at that point, so a new connection is refused.
fn connect_data(addr: SocketAddr) -> TcpStream {
    let data = TcpStream::connect(addr).unwrap();
    data.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while TcpStream::connect_timeout(&addr, Duration::from_secs(1)).is_ok() {
        assert!(Instant::now() < deadline, "the server is still listening on {addr}");
    }
    data
}

/// Reads a listing from the data connection, over TLS when `tls` is given.
fn read_listing(mut data: TcpStream, tls: Option<Arc<ClientConfig>>) -> String {
    let mut listing = Vec::new();
    match tls {
        Some(config) => {
            let mut conn = ClientConnection::new(config, ServerName::try_from("localhost").unwrap()).unwrap();
            let _ = rustls::Stream::new(&mut conn, &mut data).read_to_end(&mut listing);
        }
        None => {
            let _ = data.read_to_end(&mut listing);
        }
    }
    String::from_utf8_lossy(&listing).into_owned()
}

/// Data-channel protection follows the `PROT` level in force when the transfer command is sent,
/// not when the client opens the data connection.
#[tokio::test(flavor = "current_thread")]
async fn data_tls_follows_prot_at_transfer_time_not_at_connect_time() {
    use libunftp::options::FtpsRequired;

    for requirement in [FtpsRequired::All, FtpsRequired::None] {
        let (_root, addr) = start_listing_server(requirement).await;
        tokio::task::spawn_blocking(move || {
            for passive in ["PASV", "EPSV"] {
                let mut client = FtpsControlClient::connect_and_login(&addr.to_string(), client_config());
                let data_addr = client.passive(passive);
                assert!(client.cmd("PROT C").starts_with("200"));
                let data = connect_data(data_addr);
                assert!(client.cmd("PROT P").starts_with("200"));
                assert!(client.cmd("LIST").starts_with("150"), "{requirement:?} {passive}");
                let listing = read_listing(data, Some(client.config.clone()));
                assert!(listing.contains("listed.txt"), "{requirement:?} {passive}: LIST was not sent over TLS");
                assert!(client.read_reply().starts_with("226"), "{requirement:?} {passive}");
            }
        })
        .await
        .unwrap();
    }
}

/// A data connection opened under `PROT P` carries a transfer sent under `PROT C` in plaintext.
#[tokio::test(flavor = "current_thread")]
async fn data_tls_off_at_transfer_time_on_a_connection_opened_under_prot_p() {
    use libunftp::options::FtpsRequired;

    let (_root, addr) = start_listing_server(FtpsRequired::None).await;
    tokio::task::spawn_blocking(move || {
        for passive in ["PASV", "EPSV"] {
            let mut client = FtpsControlClient::connect_and_login(&addr.to_string(), client_config());
            let data_addr = client.passive(passive);
            let data = connect_data(data_addr);
            assert!(client.cmd("PROT C").starts_with("200"));
            assert!(client.cmd("LIST").starts_with("150"), "{passive}");
            let listing = read_listing(data, None);
            assert!(listing.contains("listed.txt"), "{passive}: LIST was not sent in plaintext");
            assert!(client.read_reply().starts_with("226"), "{passive}");
        }
    })
    .await
    .unwrap();
}

/// A `PROT C` pipelined right after `LIST` does not change the protection of that transfer.
#[tokio::test(flavor = "current_thread")]
async fn pipelined_prot_c_after_list_keeps_the_transfer_protected() {
    use libunftp::options::FtpsRequired;

    for requirement in [FtpsRequired::All, FtpsRequired::None] {
        let (_root, addr) = start_listing_server(requirement).await;
        tokio::task::spawn_blocking(move || {
            for passive in ["PASV", "EPSV"] {
                let mut client = FtpsControlClient::connect_and_login(&addr.to_string(), client_config());
                let data_addr = client.passive(passive);
                let data = connect_data(data_addr);
                client.send("LIST\r\nPROT C\r\n");
                assert!(client.read_reply().starts_with("150"), "{requirement:?} {passive}");
                assert!(client.read_reply().starts_with("200"), "{requirement:?} {passive}");
                let listing = read_listing(data, Some(client.config.clone()));
                assert!(listing.contains("listed.txt"), "{requirement:?} {passive}: LIST was not sent over TLS");
                assert!(client.read_reply().starts_with("226"), "{requirement:?} {passive}");
            }
        })
        .await
        .unwrap();
    }
}

async fn start_ephemeral_server(server: libunftp::Server<Filesystem, unftp_core::auth::DefaultUser>) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = Arc::new(server);
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let server = Arc::clone(&server);
            tokio::spawn(async move {
                let _ = server.service(stream).await;
            });
        }
    });
    addr
}

/// Reads an FTP reply that may span multiple lines (`NNN-...` terminated by `NNN ...`).
fn read_reply_block(stream: &mut impl Read) -> std::io::Result<String> {
    let first = read_line(stream)?;
    if first.len() >= 4 && first.as_bytes()[3] == b'-' {
        let end_prefix = format!("{} ", &first[..3]);
        let mut all = first;
        loop {
            let line = read_line(stream)?;
            let done = line.starts_with(&end_prefix);
            all.push_str(&line);
            if done {
                return Ok(all);
            }
        }
    }
    Ok(first)
}

/// Drains the server's TLS `close_notify` alert so the client observes clean TLS EOF without
/// closing the underlying TCP socket.
fn expect_server_close_notify(tls: &mut ClientConnection, stream: &mut TcpStream) {
    let mut channel = rustls::Stream::new(tls, stream);
    let mut buf = [0u8; 64];
    let n = channel.read(&mut buf).expect("expected clean TLS close_notify from server");
    assert_eq!(n, 0, "expected TLS EOF after CCC 200 reply, got {n} bytes");
}

fn plain_cmd(stream: &mut TcpStream, command: &str) -> String {
    stream.write_all(format!("{command}\r\n").as_bytes()).unwrap();
    read_line(stream).unwrap()
}

fn plain_pasv(stream: &mut TcpStream) -> SocketAddr {
    let reply = plain_cmd(stream, "PASV");
    assert!(reply.starts_with("227"), "PASV reply: {reply:?}");
    parse_pasv(&reply)
}

fn plain_ctrl_tls_stor(stream: &mut TcpStream, filename: &str, data: &[u8], data_config: Arc<ClientConfig>) -> String {
    let data_addr = plain_pasv(stream);
    let mut data_tcp = TcpStream::connect(data_addr).unwrap();
    data_tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    data_tcp.set_write_timeout(Some(Duration::from_secs(5))).unwrap();

    let prelim = plain_cmd(stream, &format!("STOR {filename}"));
    assert!(prelim.starts_with("150"), "STOR prelim reply: {prelim:?}");

    let mut data_tls = ClientConnection::new(data_config, ServerName::try_from("localhost").unwrap()).unwrap();
    {
        let mut tls_stream = rustls::Stream::new(&mut data_tls, &mut data_tcp);
        let _ = tls_stream.write_all(data);
        let _ = tls_stream.flush();
        tls_stream.conn.send_close_notify();
        let _ = tls_stream.flush();
        let mut drain = [0u8; 64];
        let _ = tls_stream.read(&mut drain);
    }
    drop(data_tcp);

    read_line(stream).unwrap()
}

fn plain_ctrl_tls_download(stream: &mut TcpStream, command: &str, data_config: Arc<ClientConfig>) -> (String, Vec<u8>) {
    let data_addr = plain_pasv(stream);
    let mut data_tcp = TcpStream::connect(data_addr).unwrap();
    data_tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    data_tcp.set_write_timeout(Some(Duration::from_secs(5))).unwrap();

    let prelim = plain_cmd(stream, command);
    assert!(prelim.starts_with("150"), "{command} prelim reply: {prelim:?}");

    let mut data_tls = ClientConnection::new(data_config, ServerName::try_from("localhost").unwrap()).unwrap();
    let mut out = Vec::new();
    {
        let mut tls_stream = rustls::Stream::new(&mut data_tls, &mut data_tcp);
        let _ = tls_stream.read_to_end(&mut out);
    }
    drop(data_tcp);

    let final_reply = read_line(stream).unwrap();
    (final_reply, out)
}

#[tokio::test(flavor = "current_thread")]
async fn ccc_active_shutdown_preserves_protected_transfers_and_session_reuse() {
    for (name, tls_flags, client_versions) in [
        ("ccc_active_tls12", TlsFlags::V1_2 | TlsFlags::RESUMPTION_SESS_ID, TLS12_ONLY),
        ("ccc_active_tls13", TlsFlags::V1_3 | TlsFlags::RESUMPTION_TICKETS, TLS13_ONLY),
    ] {
        let root = TempRoot::new(name);
        let root_path = root.0.clone();
        let server = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
            .greeting("Welcome CCC test")
            .ftps(CERTS, KEY)
            .ftps_tls_flags(tls_flags)
            .ftps_session_reuse(FtpsSessionReuse::Required)
            .build()
            .unwrap();
        let addr = start_ephemeral_server(server).await;

        let check_root = root.0.clone();
        tokio::task::spawn_blocking(move || {
            let addr_str = addr.to_string();
            let cfg = client_config_for(client_versions, true);
            let mut client = FtpsControlClient::connect_and_login(&addr_str, cfg.clone());

            let ccc_reply = client.cmd("CCC");
            assert!(ccc_reply.starts_with("200"), "{name}: CCC reply: {ccc_reply:?}");

            // Server sends TLS close_notify; client completes bidirectional TLS shutdown.
            expect_server_close_notify(&mut client.tls, &mut client.stream);
            client.tls.send_close_notify();
            while client.tls.wants_write() {
                client.tls.write_tls(&mut client.stream).unwrap();
            }
            client.stream.flush().unwrap();

            let mut plain = client.stream;

            // Plaintext commands work on the cleared control channel.
            assert!(plain_cmd(&mut plain, "NOOP").starts_with("200"));
            assert!(plain_cmd(&mut plain, "PWD").starts_with("257"));

            // STAT reflects cmd_tls = false and data_tls = true.
            plain.write_all(b"STAT\r\n").unwrap();
            let stat = read_reply_block(&mut plain).unwrap();
            assert!(stat.contains("cmd channel in tls mode: false"), "{name}: STAT: {stat:?}");
            assert!(stat.contains("data channel in tls mode: true"), "{name}: STAT: {stat:?}");

            // RFC 4217 §5: CCC on plaintext returns 533; PBSZ and PROT are disallowed after CCC;
            // AUTH TLS is also rejected after CCC.
            assert!(plain_cmd(&mut plain, "CCC").starts_with("533"));
            assert!(plain_cmd(&mut plain, "PBSZ 0").starts_with("503"));
            assert!(plain_cmd(&mut plain, "PROT C").starts_with("503"));
            assert!(plain_cmd(&mut plain, "PROT P").starts_with("503"));
            assert!(plain_cmd(&mut plain, "AUTH TLS").starts_with("534"));

            // Protected data transfers resume the control connection's TLS session even after CCC.
            let payload = b"hello after CCC\n";
            let stor_reply = plain_ctrl_tls_stor(&mut plain, "after_ccc.txt", payload, cfg.clone());
            assert!(stor_reply.starts_with("226"), "{name}: STOR reply: {stor_reply:?}");

            let (list_reply, list_body) = plain_ctrl_tls_download(&mut plain, "LIST", cfg.clone());
            assert!(list_reply.starts_with("226"), "{name}: LIST reply: {list_reply:?}");
            assert!(String::from_utf8_lossy(&list_body).contains("after_ccc.txt"));

            let (retr_reply, retr_body) = plain_ctrl_tls_download(&mut plain, "RETR after_ccc.txt", cfg.clone());
            assert!(retr_reply.starts_with("226"), "{name}: RETR reply: {retr_reply:?}");
            assert_eq!(retr_body, payload);

            // Non-resumed data connection is still rejected with 522 after CCC.
            let no_resume_cfg = client_config_for(client_versions, false);
            let rejected = plain_ctrl_tls_stor(&mut plain, "stolen.txt", b"nope", no_resume_cfg);
            assert!(rejected.starts_with("522"), "{name}: non-resumed STOR reply: {rejected:?}");
            assert!(!check_root.join("stolen.txt").exists());

            // Cross-session TLS session theft is still rejected with 522 after CCC.
            let attacker_cfg = client_config_for(client_versions, true);
            let _attacker = FtpsControlClient::connect_tls_only(&addr_str, attacker_cfg.clone());
            let (stolen_reply, stolen_data) = plain_ctrl_tls_download(&mut plain, "RETR after_ccc.txt", attacker_cfg);
            assert!(stolen_reply.starts_with("522"), "{name}: stolen RETR reply: {stolen_reply:?}");
            assert!(stolen_data.is_empty());

            // Legitimate resumed transfer still succeeds afterwards.
            let (final_reply, final_body) = plain_ctrl_tls_download(&mut plain, "RETR after_ccc.txt", cfg);
            assert!(final_reply.starts_with("226"), "{name}: final RETR reply: {final_reply:?}");
            assert_eq!(final_body, payload);
        })
        .await
        .unwrap();
    }
}

#[tokio::test(flavor = "current_thread")]
async fn ccc_active_shutdown_handles_pipelined_and_fragmented_close_notify() {
    for (name, tls_flags, client_versions) in [
        ("ccc_pipe_tls12", TlsFlags::V1_2 | TlsFlags::RESUMPTION_SESS_ID, TLS12_ONLY),
        ("ccc_pipe_tls13", TlsFlags::V1_3 | TlsFlags::RESUMPTION_TICKETS, TLS13_ONLY),
    ] {
        let root = TempRoot::new(name);
        let root_path = root.0.clone();
        let server = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
            .ftps(CERTS, KEY)
            .ftps_tls_flags(tls_flags)
            .build()
            .unwrap();
        let addr = start_ephemeral_server(server).await;

        tokio::task::spawn_blocking(move || {
            let addr_str = addr.to_string();

            // 1. Client initiates TLS shutdown immediately after reading 200 (like lftp and
            //    `curl --ftp-ssl-ccc-mode active`), pipelining plaintext NOOP right after its
            //    close_notify, then drains the server's close_notify before reading the plaintext
            //    NOOP reply.
            let mut client_first = FtpsControlClient::connect_and_login(&addr_str, client_config_for(client_versions, true));
            assert!(client_first.cmd("CCC").starts_with("200"));
            client_first.tls.send_close_notify();
            let mut combined = Vec::new();
            while client_first.tls.wants_write() {
                client_first.tls.write_tls(&mut combined).unwrap();
            }
            combined.extend_from_slice(b"NOOP\r\n");
            client_first.stream.write_all(&combined).unwrap();
            client_first.stream.flush().unwrap();
            // Note: because the server responds with close_notify followed by the plaintext NOOP
            // reply, reading the server's exact 5-byte-framed close_notify record keeps the
            // plaintext NOOP reply intact on the TCP stream.
            let mut hdr = [0u8; 5];
            client_first.stream.read_exact(&mut hdr).unwrap();
            assert!((20..=23).contains(&hdr[0]), "{name}: expected TLS close_notify record, got {hdr:?}");
            let len = u16::from_be_bytes([hdr[3], hdr[4]]) as usize;
            let mut rec = vec![0u8; 5 + len];
            rec[..5].copy_from_slice(&hdr);
            client_first.stream.read_exact(&mut rec[5..]).unwrap();
            client_first.tls.read_tls(&mut rec.as_slice()).unwrap();
            let io_state = client_first.tls.process_new_packets().unwrap();
            assert!(io_state.peer_has_closed(), "{name}: expected server close_notify");
            let noop_reply = read_line(&mut client_first.stream).unwrap();
            assert!(noop_reply.starts_with("200"), "{name}: client-first pipelined NOOP reply: {noop_reply:?}");
            assert!(plain_cmd(&mut client_first.stream, "PWD").starts_with("257"));

            // 2. Server-first shutdown: client waits for server close_notify, then pipelines its
            //    own close_notify and plaintext NOOP in a single write.
            let mut client = FtpsControlClient::connect_and_login(&addr_str, client_config_for(client_versions, true));
            assert!(client.cmd("CCC").starts_with("200"));
            expect_server_close_notify(&mut client.tls, &mut client.stream);

            client.tls.send_close_notify();
            let mut combined = Vec::new();
            while client.tls.wants_write() {
                client.tls.write_tls(&mut combined).unwrap();
            }
            combined.extend_from_slice(b"NOOP\r\n");
            client.stream.write_all(&combined).unwrap();
            client.stream.flush().unwrap();

            let noop_reply = read_line(&mut client.stream).unwrap();
            assert!(noop_reply.starts_with("200"), "{name}: pipelined NOOP reply: {noop_reply:?}");
            assert!(plain_cmd(&mut client.stream, "PWD").starts_with("257"));

            // 3. Client dribbles its TLS close_notify one byte at a time, then sends plaintext NOOP.
            let mut client2 = FtpsControlClient::connect_and_login(&addr_str, client_config_for(client_versions, true));
            assert!(client2.cmd("CCC").starts_with("200"));
            expect_server_close_notify(&mut client2.tls, &mut client2.stream);

            client2.tls.send_close_notify();
            let mut close_record = Vec::new();
            while client2.tls.wants_write() {
                client2.tls.write_tls(&mut close_record).unwrap();
            }
            for byte in close_record {
                client2.stream.write_all(&[byte]).unwrap();
                client2.stream.flush().unwrap();
                std::thread::sleep(Duration::from_millis(2));
            }
            assert!(plain_cmd(&mut client2.stream, "NOOP").starts_with("200"));
        })
        .await
        .unwrap();
    }
}

#[tokio::test(flavor = "current_thread")]
async fn ccc_passive_shutdown_without_client_close_notify_continues_in_plaintext() {
    for (name, tls_flags, client_versions) in [
        ("ccc_passive_tls12", TlsFlags::V1_2 | TlsFlags::RESUMPTION_SESS_ID, TLS12_ONLY),
        ("ccc_passive_tls13", TlsFlags::V1_3 | TlsFlags::RESUMPTION_TICKETS, TLS13_ONLY),
    ] {
        let root = TempRoot::new(name);
        std::fs::write(root.0.join("passive.txt"), b"passive ccc ok").unwrap();
        let root_path = root.0.clone();
        let server = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
            .ftps(CERTS, KEY)
            .ftps_tls_flags(tls_flags)
            .ftps_session_reuse(FtpsSessionReuse::Required)
            .build()
            .unwrap();
        let addr = start_ephemeral_server(server).await;

        tokio::task::spawn_blocking(move || {
            let cfg = client_config_for(client_versions, true);
            let mut client = FtpsControlClient::connect_and_login(&addr.to_string(), cfg.clone());
            assert!(client.cmd("CCC").starts_with("200"));

            // Passive CCC mode (default in curl): read server's close_notify, do NOT send a client
            // close_notify, and switch directly to plaintext commands.
            expect_server_close_notify(&mut client.tls, &mut client.stream);
            let mut plain = client.stream;

            assert!(plain_cmd(&mut plain, "NOOP").starts_with("200"));
            let (retr_reply, body) = plain_ctrl_tls_download(&mut plain, "RETR passive.txt", cfg);
            assert!(retr_reply.starts_with("226"), "{name}: RETR reply: {retr_reply:?}");
            assert_eq!(body, b"passive ccc ok");
        })
        .await
        .unwrap();
    }
}

#[tokio::test(flavor = "current_thread")]
async fn ccc_enforces_auth_tls_policy_and_error_replies() {
    use libunftp::options::FtpsRequired;

    // 1. Server without TLS returns 502 to CCC.
    let root_plain = TempRoot::new("ccc_no_tls");
    let root_plain_path = root_plain.0.clone();
    let plain_server = ServerBuilder::new(Box::new(move || Filesystem::new(root_plain_path.clone()).unwrap()))
        .build()
        .unwrap();
    let plain_addr = start_ephemeral_server(plain_server).await;

    // 2. Server with TLS optional: unauthenticated CCC -> 530; plaintext CCC -> 533; duplicate AUTH -> 534;
    //    CCC without PROT P -> plaintext data transfer works.
    let root_opt = TempRoot::new("ccc_optional");
    std::fs::write(root_opt.0.join("clear.txt"), b"clear data").unwrap();
    let root_opt_path = root_opt.0.clone();
    let opt_server = ServerBuilder::new(Box::new(move || Filesystem::new(root_opt_path.clone()).unwrap()))
        .ftps(CERTS, KEY)
        .ftps_required(FtpsRequired::None, FtpsRequired::None)
        .build()
        .unwrap();
    let opt_addr = start_ephemeral_server(opt_server).await;

    // 3. Server with FtpsRequired::All on control channel rejects CCC with 534.
    let root_all = TempRoot::new("ccc_req_all");
    let root_all_path = root_all.0.clone();
    let all_server = ServerBuilder::new(Box::new(move || Filesystem::new(root_all_path.clone()).unwrap()))
        .ftps(CERTS, KEY)
        .ftps_required(FtpsRequired::All, FtpsRequired::None)
        .build()
        .unwrap();
    let all_addr = start_ephemeral_server(all_server).await;

    // 4. Server with FtpsRequired::Accounts rejects CCC for accounts with 534, allows anonymous.
    let root_acc = TempRoot::new("ccc_req_accounts");
    let root_acc_path = root_acc.0.clone();
    let acc_server = ServerBuilder::new(Box::new(move || Filesystem::new(root_acc_path.clone()).unwrap()))
        .ftps(CERTS, KEY)
        .ftps_required(FtpsRequired::Accounts, FtpsRequired::None)
        .build()
        .unwrap();
    let acc_addr = start_ephemeral_server(acc_server).await;

    tokio::task::spawn_blocking(move || {
        // 1. Plain server -> 502.
        let mut s = TcpStream::connect(plain_addr).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        assert!(read_line(&mut s).unwrap().starts_with("220"));
        assert!(plain_cmd(&mut s, "USER anonymous").starts_with("331"));
        assert!(plain_cmd(&mut s, "PASS test").starts_with("230"));
        assert!(plain_cmd(&mut s, "CCC").starts_with("502"));

        // 2a. Unauthenticated CCC over TLS -> 530, channel stays TLS; duplicate AUTH TLS -> 534.
        let mut c = FtpsControlClient::connect_tls_only(&opt_addr.to_string(), client_config());
        assert!(c.cmd("CCC").starts_with("530"));
        assert!(c.cmd("AUTH TLS").starts_with("534"));
        assert!(c.cmd("NOOP").starts_with("200"));

        // 2b. Plaintext login on TLS-capable server -> CCC returns 533 and stays plaintext.
        let mut s = TcpStream::connect(opt_addr).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        assert!(read_line(&mut s).unwrap().starts_with("220"));
        assert!(plain_cmd(&mut s, "USER anonymous").starts_with("331"));
        assert!(plain_cmd(&mut s, "PASS test").starts_with("230"));
        assert!(plain_cmd(&mut s, "CCC").starts_with("533"));
        assert!(plain_cmd(&mut s, "NOOP").starts_with("200"));

        // 2c. AUTH TLS -> login -> CCC (no PROT P) -> plaintext data transfer works.
        let mut c = FtpsControlClient::connect_tls_only(&opt_addr.to_string(), client_config());
        assert!(c.cmd("USER anonymous").starts_with("331"));
        assert!(c.cmd("PASS test").starts_with("230"));
        assert!(c.cmd("CCC").starts_with("200"));
        expect_server_close_notify(&mut c.tls, &mut c.stream);
        let mut plain = c.stream;
        let data_addr = plain_pasv(&mut plain);
        let mut data = TcpStream::connect(data_addr).unwrap();
        data.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        assert!(plain_cmd(&mut plain, "RETR clear.txt").starts_with("150"));
        let mut body = Vec::new();
        data.read_to_end(&mut body).unwrap();
        assert_eq!(body, b"clear data");
        assert!(read_line(&mut plain).unwrap().starts_with("226"));

        // 3. FtpsRequired::All -> CCC rejected with 534, control channel remains TLS.
        let mut c = FtpsControlClient::connect_and_login(&all_addr.to_string(), client_config());
        assert!(c.cmd("CCC").starts_with("534"));
        assert!(c.cmd("NOOP").starts_with("200"));

        // 4a. FtpsRequired::Accounts + non-anonymous user -> CCC rejected with 534, stays TLS.
        let mut c = FtpsControlClient::connect_tls_only(&acc_addr.to_string(), client_config());
        assert!(c.cmd("USER alice").starts_with("331"));
        assert!(c.cmd("PASS test").starts_with("230"));
        assert!(c.cmd("CCC").starts_with("534"));
        assert!(c.cmd("NOOP").starts_with("200"));

        // 4b. FtpsRequired::Accounts + anonymous user -> CCC succeeds with 200.
        let mut c = FtpsControlClient::connect_and_login(&acc_addr.to_string(), client_config());
        assert!(c.cmd("CCC").starts_with("200"));
        expect_server_close_notify(&mut c.tls, &mut c.stream);
        let mut plain = c.stream;
        assert!(plain_cmd(&mut plain, "NOOP").starts_with("200"));
        // Switching to a non-anonymous user over the now-plaintext channel is still blocked.
        assert!(plain_cmd(&mut plain, "USER alice").starts_with("534"));
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn ccc_closes_connection_on_unexpected_tls_app_data_after_ccc() {
    let root = TempRoot::new("ccc_bad_tls_data");
    let root_path = root.0.clone();
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
        .ftps(CERTS, KEY)
        .build()
        .unwrap();
    let addr = start_ephemeral_server(server).await;

    tokio::task::spawn_blocking(move || {
        let mut client = FtpsControlClient::connect_and_login(&addr.to_string(), client_config());
        assert!(client.cmd("CCC").starts_with("200"));
        expect_server_close_notify(&mut client.tls, &mut client.stream);

        // Violate RFC 4217 §5 by sending an encrypted TLS application record instead of
        // close_notify or plaintext.
        {
            let mut channel = rustls::Stream::new(&mut client.tls, &mut client.stream);
            channel.write_all(b"NOOP\r\n").unwrap();
            channel.flush().unwrap();
        }

        // Server rejects the TLS application data and closes the connection.
        let mut buf = [0u8; 256];
        let mut saw_close = false;
        for _ in 0..4 {
            match client.stream.read(&mut buf) {
                Ok(0) | Err(_) => {
                    saw_close = true;
                    break;
                }
                Ok(_) => {}
            }
        }
        assert!(saw_close, "expected server to close control connection after TLS app data post-CCC");
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn ccc_handles_key_update_fragmented_across_the_command_reply() {
    let root = TempRoot::new("ccc_fragmented_key_update");
    let root_path = root.0.clone();
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
        .ftps(CERTS, KEY)
        .ftps_tls_flags(TlsFlags::V1_3 | TlsFlags::RESUMPTION_TICKETS)
        .build()
        .unwrap();
    let addr = start_ephemeral_server(server).await;
    tokio::task::spawn_blocking(move || {
        // Exercise a partial header, a complete header, and a partial payload, as well
        // as a complete KeyUpdate record coalesced with CCC.
        for prefix_len in [1, 5, 6, usize::MAX] {
            let mut client = FtpsControlClient::connect_and_login(&addr.to_string(), client_config_for(TLS13_ONLY, true));
            client.tls.writer().write_all(b"CCC\r\n").unwrap();
            let mut command = Vec::new();
            while client.tls.wants_write() {
                client.tls.write_tls(&mut command).unwrap();
            }
            client.tls.refresh_traffic_keys().unwrap();
            let mut update = Vec::new();
            while client.tls.wants_write() {
                client.tls.write_tls(&mut update).unwrap();
            }
            assert!(update.len() > 6);
            let prefix_len = prefix_len.min(update.len());
            command.extend_from_slice(&update[..prefix_len]);
            client.stream.write_all(&command).unwrap();
            // Waiting for 200 makes the split deterministic: the remaining TLS bytes
            // cannot reach the server until it has processed CCC.
            let reply = read_line(&mut rustls::Stream::new(&mut client.tls, &mut client.stream)).unwrap();
            assert!(reply.starts_with("200"), "CCC reply: {reply:?}");
            client.stream.write_all(&update[prefix_len..]).unwrap();
            client.tls.send_close_notify();
            while client.tls.wants_write() {
                client.tls.write_tls(&mut client.stream).unwrap();
            }
            expect_server_close_notify(&mut client.tls, &mut client.stream);
            assert!(plain_cmd(&mut client.stream, "NOOP").starts_with("200"));
            assert!(plain_cmd(&mut client.stream, "PWD").starts_with("257"));
        }
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn auth_tls_rejects_plaintext_without_stalling() {
    let root = TempRoot::new("auth_tls_rejects_plaintext");
    let root_path = root.0.clone();
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
        .ftps(CERTS, KEY)
        .build()
        .unwrap();
    let addr = start_ephemeral_server(server).await;
    tokio::task::spawn_blocking(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        stream.set_write_timeout(Some(Duration::from_secs(2))).unwrap();
        assert!(read_line(&mut stream).unwrap().starts_with("220"));
        assert!(plain_cmd(&mut stream, "AUTH TLS").starts_with("234"));
        // Bytes 3..5 of "PWD\r\n" are 0x0d0a (3338 <= MAX_TLS_RECORD_PAYLOAD), so a record framer
        // that only checks length would stall waiting for thousands of bytes instead of rejecting
        // the invalid TLS record header immediately.
        stream.write_all(b"PWD\r\n").unwrap();
        let mut buf = [0u8; 64];
        match stream.read(&mut buf) {
            Ok(0) => {}
            Err(err) if err.kind() != std::io::ErrorKind::WouldBlock && err.kind() != std::io::ErrorKind::TimedOut => {}
            Err(err) => panic!("server stalled instead of closing connection on invalid TLS header: {err}"),
            Ok(n) => panic!("expected server to close connection on invalid TLS header, got {n} bytes"),
        }
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn unauthenticated_data_commands_return_530_before_data_tls_check() {
    use libunftp::options::FtpsRequired;

    for requirement in [FtpsRequired::All, FtpsRequired::Accounts] {
        let root = TempRoot::new("data_tls_unauth");
        let path = root.0.clone();
        let server = ServerBuilder::new(Box::new(move || Filesystem::new(path.clone()).unwrap()))
            .authenticator(Arc::new(common::TestAuthenticator))
            .ftps(CERTS, KEY)
            .ftps_required(FtpsRequired::None, requirement)
            .active_passive_mode(ActivePassiveMode::ActiveAndPassive)
            .build()
            .unwrap();
        // Keep the OS-assigned port reserved until the client connects.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let server_task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            server.service(stream).await.unwrap();
        });
        tokio::task::spawn_blocking(move || {
            let mut client = FtpsControlClient::connect_tls_only(&addr, client_config());
            for phase in ["before USER", "after USER", "after failed PASS"] {
                match phase {
                    "after USER" => assert!(client.cmd("USER test").starts_with("331")),
                    "after failed PASS" => assert!(client.cmd("PASS wrong-password").starts_with("530")),
                    _ => {}
                }
                for command in [
                    "PASV",
                    "EPSV",
                    "PORT 127,0,0,1,200,1",
                    "EPRT |1|127.0.0.1|51201|",
                    "RETR absent",
                    "STOR absent",
                    "APPE absent",
                    "STOU",
                    "LIST",
                    "NLST",
                    "MLSD",
                ] {
                    let reply = client.cmd(command);
                    assert!(reply.starts_with("530"), "{requirement:?} {command} {phase}: {reply:?}");
                }
            }
        })
        .await
        .unwrap();
        server_task.await.unwrap();
    }
}

// A successful upload includes an orderly TLS shutdown, not just a 226 reply.
// FTP_TLS.unwrap() waits for the peer's close_notify before reading that reply.
#[tokio::test(flavor = "current_thread")]
async fn tls_upload_replies_with_close_notify() {
    const TLS12: &[&SupportedProtocolVersion] = &[&rustls::version::TLS12];
    const TLS13: &[&SupportedProtocolVersion] = &[&rustls::version::TLS13];
    for (flags, versions) in [(TlsFlags::V1_2, TLS12), (TlsFlags::V1_3, TLS13)] {
        let server = common::TestServer::start_with(|b| {
            b.passive_ports(0..=0)
                .ftps(CERTS, KEY)
                .ftps_tls_flags(flags)
                .ftps_session_reuse(FtpsSessionReuse::Optional)
        })
        .await;
        let addr = server.addr.to_string();
        tokio::task::spawn_blocking(move || {
            let config = client_config_for(versions, false);
            let mut control = FtpsControlClient::connect_and_login(&addr, config.clone());
            for command in ["STOR upload", "APPE upload"] {
                let mut tcp = TcpStream::connect(control.pasv()).unwrap();
                tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                tcp.set_write_timeout(Some(Duration::from_secs(5))).unwrap();
                assert!(control.cmd(command).starts_with("150"));
                let mut tls = ClientConnection::new(config.clone(), ServerName::try_from("localhost").unwrap()).unwrap();
                let mut stream = rustls::Stream::new(&mut tls, &mut tcp);
                stream.write_all(b"payload").unwrap();
                stream.conn.send_close_notify();
                stream.flush().unwrap();
                // rustls returns UnexpectedEof for a bare TCP close. Ok(0) proves
                // the server sent close_notify, including after an append.
                assert_eq!(stream.read(&mut [0; 1]).unwrap(), 0);
                assert!(control.read_reply().starts_with("226"));
            }
        })
        .await
        .unwrap();
        assert_eq!(std::fs::read(server.root.0.join("upload")).unwrap(), b"payloadpayload");
    }
}
