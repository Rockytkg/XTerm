//! Phase 1 real-client interoperability checks for issue #637.
//!
//! Shipping clients exercise TLS caches, command ordering and shutdown behavior
//! that our hand-written protocol clients do not reproduce. Keep these ignored
//! so ordinary workspace tests need no external tools. Run `make test-interop`.
//! See `tests/real_clients/README.md` for the scenario rationale, prerequisites,
//! executable overrides and the documented wget/OpenSSL TLS 1.3 limitation.
mod common;

use common::TestServer;
use libunftp::options::{
    ActivePassiveMode, FtpsClientAuth, FtpsRequired, FtpsSessionReuse, Reply, ReplyCode, SiteCommandContext, SiteCommandHandler, SiteCommandHelp, TlsFlags,
};
use std::{process::Stdio, time::Duration};
use tokio::{io::AsyncReadExt, process::Command};

const CERT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/resources/ftps/server.pem");
const KEY: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/resources/ftps/server.key");
const CONTENT: &str = "real FTP client interoperability\n";

// Drain both pipes concurrently: a full verbose trace must not deadlock the child.
// On timeout, kill and reap it before collecting its diagnostics and failing.
async fn output(binary: &str, args: &[&str]) -> std::process::Output {
    let executable = std::env::var(format!("UNFTP_INTEROP_{}", binary.to_uppercase())).unwrap_or_else(|_| binary.to_owned());
    eprintln!("Running {executable} {args:?}");
    let mut child = Command::new(&executable)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap_or_else(|e| panic!("Cannot run {executable}; install the interoperability prerequisites: {e}"));
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let out = tokio::spawn(async move {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).await.unwrap();
        bytes
    });
    let err = tokio::spawn(async move {
        let mut bytes = Vec::new();
        stderr.read_to_end(&mut bytes).await.unwrap();
        bytes
    });
    let status = tokio::time::timeout(Duration::from_secs(30), child.wait()).await;
    if status.is_err() {
        child.kill().await.unwrap();
    }
    let stdout = out.await.unwrap();
    let stderr = err.await.unwrap();
    let status = status
        .unwrap_or_else(|_| {
            panic!(
                "{executable} {args:?}: timed out after 30 seconds\nstdout: {}\nstderr: {}",
                String::from_utf8_lossy(&stdout),
                String::from_utf8_lossy(&stderr)
            )
        })
        .unwrap();
    std::process::Output { status, stdout, stderr }
}

async fn run(binary: &str, args: &[&str]) -> std::process::Output {
    let output = output(binary, args).await;
    assert!(
        output.status.success(),
        "{binary} {args:?}: {}\nstdout: {}\nstderr: {}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

async fn server(flags: TlsFlags, reuse: FtpsSessionReuse) -> TestServer {
    let server = TestServer::start_with(|builder| {
        builder
            .passive_ports(0..=0)
            .active_passive_mode(ActivePassiveMode::ActiveAndPassive)
            .ftps(CERT, KEY)
            .ftps_tls_flags(flags)
            .ftps_session_reuse(reuse)
    })
    .await;
    std::fs::write(server.root.0.join("payload"), CONTENT).unwrap();
    server
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires curl with FTP and FTPS support"]
async fn curl_transfers() {
    for flags in [TlsFlags::V1_2, TlsFlags::V1_3, TlsFlags::default()] {
        let server = server(flags | TlsFlags::RESUMPTION_SESS_ID | TlsFlags::RESUMPTION_TICKETS, FtpsSessionReuse::Required).await;
        let url = format!("ftp://{}/payload", server.addr);
        for options in [
            vec![],
            vec!["--disable-epsv"],
            vec!["--ftp-port", "-"],
            vec!["--ftp-port", "-", "--disable-eprt"],
            vec!["--ssl-reqd"],
            vec!["--ftp-ssl-control"],
            vec!["--ssl-reqd", "--ftp-ssl-ccc", "--ftp-ssl-ccc-mode", "active"],
            vec!["--ssl-reqd", "--ftp-ssl-ccc", "--ftp-ssl-ccc-mode", "passive"],
            vec!["--ftp-ssl-control", "--ftp-ssl-ccc", "--ftp-ssl-ccc-mode", "active"],
            vec!["--ftp-ssl-control", "--ftp-ssl-ccc", "--ftp-ssl-ccc-mode", "passive"],
        ] {
            let mut args = vec![
                "--disable",
                "--silent",
                "--show-error",
                "--insecure",
                "--noproxy",
                "*",
                "--user",
                "anonymous:test",
                &url,
            ];
            args.extend(options);
            assert_eq!(run("curl", &args).await.stdout, CONTENT.as_bytes());
        }
    }
}

// Forward one IPv6 client connection to libunftp's IPv4 listener. Both the control and
// data relays send the original endpoints, as a TCP proxy would, before forwarding FTP.
#[cfg(feature = "proxy_protocol")]
async fn forward_with_tcp6_header(listener: tokio::net::TcpListener, backend: std::net::SocketAddr) -> std::io::Result<()> {
    use tokio::io::AsyncWriteExt;

    let (mut client, source) = listener.accept().await?;
    let destination = client.local_addr()?;
    let mut server = tokio::net::TcpStream::connect(backend).await?;
    let header = format!("PROXY TCP6 {} {} {} {}\r\n", source.ip(), destination.ip(), source.port(), destination.port());
    server.write_all(header.as_bytes()).await?;
    tokio::io::copy_bidirectional(&mut client, &mut server).await?;
    Ok(())
}

#[cfg(feature = "proxy_protocol")]
#[tokio::test(flavor = "current_thread")]
#[ignore = "requires curl with FTP support and IPv6 loopback"]
async fn curl_epsv_through_tcp6_proxy() {
    use libunftp::ServerBuilder;
    use tokio::net::TcpListener;
    use unftp_sbe_fs::Filesystem;

    let proxy_control = TcpListener::bind("[::1]:0").await.unwrap();
    let control_addr = proxy_control.local_addr().unwrap();
    // The switchboard chooses below the upper bound. Hold its one usable port open in the relay.
    let (proxy_data, data_port, passive_ports) = loop {
        let listener = TcpListener::bind("[::1]:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        if let Some(end) = port.checked_add(1) {
            break (listener, port, port..=end);
        }
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = listener.local_addr().unwrap();
    let root = common::TempRoot::new();
    std::fs::write(root.0.join("payload"), CONTENT).unwrap();
    let storage_root = root.0.clone();
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(storage_root.clone()).unwrap()))
        .proxy_protocol_mode(control_addr.port())
        .passive_ports(passive_ports)
        .proxy_protocol_peer_filter(|peer| peer.is_ipv4() && peer.ip().is_loopback())
        .build()
        .unwrap();
    let server_task = tokio::spawn(server.listen_with_listener(listener));

    let url = format!("ftp://{control_addr}/payload");
    let args = ["--disable", "--verbose", "--noproxy", "*", "--user", "anonymous:test", &url];
    let (output, relays) = tokio::join!(
        run("curl", &args),
        tokio::time::timeout(Duration::from_secs(30), async {
            tokio::try_join!(forward_with_tcp6_header(proxy_control, backend), forward_with_tcp6_header(proxy_data, backend))
        })
    );
    server_task.abort();
    relays.expect("proxy relays did not finish").expect("proxy relay failed");
    assert_eq!(output.stdout, CONTENT.as_bytes());
    let trace = String::from_utf8_lossy(&output.stderr);
    assert!(trace.contains(&format!("< 229 Entering Extended Passive Mode (|||{data_port}|)")), "{trace}");
    assert!(trace.contains("< 226 "), "{trace}");
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires Python 3 with ssl support"]
async fn python_commands() {
    for flags in [TlsFlags::V1_2, TlsFlags::V1_3, TlsFlags::default()] {
        let server = server(flags, FtpsSessionReuse::Optional).await;
        run(
            "python3",
            &["-I", "-c", include_str!("real_clients/commands.py"), &server.addr.port().to_string()],
        )
        .await;
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
#[ignore = "requires Python 3 with ftplib"]
async fn python_symlink_transfers() {
    use std::{
        fs::{File, FileTimes},
        os::unix::fs::symlink,
        path::Path,
        time::UNIX_EPOCH,
    };

    let server = TestServer::start_with(|builder| builder.passive_ports(0..=0)).await;
    let root = &server.root.0;
    let target = root.join("payload");
    std::fs::write(&target, b"hello world").unwrap();
    // Give the target a different mtime from the link so MDTM must follow it.
    File::options()
        .write(true)
        .open(&target)
        .unwrap()
        .set_times(FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1_577_836_800)))
        .unwrap();
    symlink("payload", root.join("alias")).unwrap();
    symlink("missing", root.join("dangling")).unwrap();

    let outside = common::TempRoot::new();
    std::fs::write(outside.0.join("outside.txt"), b"outside the FTP root").unwrap();
    let relative_target = Path::new("..").join(outside.0.file_name().unwrap()).join("outside.txt");
    symlink(relative_target, root.join("escaping")).unwrap();

    run(
        "python3",
        &["-I", "-c", include_str!("real_clients/symlinks.py"), &server.addr.port().to_string()],
    )
    .await;
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires Python 3 with ftplib"]
async fn python_empty_greeting() {
    let server = TestServer::start_with(|builder| builder.greeting("")).await;
    let script = r#"
import ftplib
import sys

with ftplib.FTP() as ftp:
    assert ftp.connect('127.0.0.1', int(sys.argv[1]), timeout=10) == '220 '
    assert ftp.login().startswith('230 ')
    assert ftp.sendcmd('NOOP').startswith('200 ')
"#;
    run("python3", &["-I", "-c", script, &server.addr.port().to_string()]).await;
}

#[derive(Debug)]
struct EchoHandler;

#[async_trait::async_trait]
impl<Storage, User> SiteCommandHandler<Storage, User> for EchoHandler
where
    Storage: unftp_core::storage::StorageBackend<User> + 'static,
    User: unftp_core::auth::UserDetail + 'static,
{
    async fn handle(&self, ctx: &SiteCommandContext<Storage, User>) -> Reply {
        Reply::new(ReplyCode::CommandOkay, ctx.arguments())
    }

    fn help(&self) -> SiteCommandHelp {
        SiteCommandHelp::new("Reply with the arguments").with_usage("<text>")
    }
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires Python 3 with ftplib"]
async fn python_help_site() {
    let server = TestServer::start_with(|builder| builder.site_command("ECHO", EchoHandler)).await;
    let script = r#"
import ftplib
import sys

def rejected(command, reply):
    try:
        ftp.sendcmd(command)
    except ftplib.error_perm as error:
        assert str(error) == reply, str(error)
    else:
        raise AssertionError(command + ' must be rejected')

with ftplib.FTP() as ftp:
    ftp.connect('127.0.0.1', int(sys.argv[1]), timeout=10)
    rejected('HELP SITE', '530 Please authenticate')
    ftp.login()
    assert ftp.sendcmd('HELP SITE') == '\n'.join([
        '214-The following SITE commands are recognized:',
        ' ECHO  Reply with the arguments',
        ' HELP  Show help for SITE commands',
        '214 Use HELP SITE <NAME> for details',
    ]), ftp.lastresp
    detail = '\n'.join(['214-SITE ECHO: Reply with the arguments', ' Usage: SITE ECHO <text>', '214 End'])
    assert ftp.sendcmd('HELP SITE ECHO') == detail
    assert ftp.sendcmd('SITE HELP ECHO') == detail
    rejected('HELP SITE BOGUS', '502 Unknown SITE command')
    assert ftp.sendcmd('SITE ECHO hello') == '200 hello'
"#;
    run("python3", &["-I", "-c", script, &server.addr.port().to_string()]).await;
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires Python 3 with ftplib"]
async fn python_timestamp_ranges() {
    let server = common::timestamps::server().await;
    run(
        "python3",
        &["-I", "-c", include_str!("real_clients/timestamps.py"), &server.addr.port().to_string()],
    )
    .await;
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
#[ignore = "requires Python 3 with ftplib"]
async fn python_symlink_rename() {
    use std::{os::unix::fs::symlink, path::Path};

    let (parent, server) = common::symlink_rename_server().await;
    let root = &server.root.0;
    std::fs::write(root.join("hello.txt"), "hello world").unwrap();
    symlink("hello.txt", root.join("link_to_file")).unwrap();
    symlink("missing", root.join("dangling")).unwrap();
    run(
        "python3",
        &["-I", "-c", include_str!("real_clients/symlink_rename.py"), &server.addr.port().to_string()],
    )
    .await;
    assert_eq!(std::fs::read_link(root.join("renamed_file")).unwrap(), Path::new("hello.txt"));
    assert_eq!(std::fs::read_link(root.join("renamed_dangling")).unwrap(), Path::new("missing"));
    assert_eq!(std::fs::read_to_string(root.join("hello.txt")).unwrap(), "hello world");
    assert_eq!(std::fs::read_to_string(parent.0.join("outside.txt")).unwrap(), "outside");
    assert!(!parent.0.join("moved").exists());
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires lftp with TLS support"]
async fn lftp_transfers() {
    for flags in [TlsFlags::V1_2, TlsFlags::V1_3, TlsFlags::default()] {
        let server = server(flags, FtpsSessionReuse::Optional).await;
        for ccc in [false, true] {
            let script = format!(
                "set cmd:fail-exit yes; set net:timeout 5; set net:max-retries 1; set net:reconnect-interval-base 1; set xfer:timeout 8; set ssl:verify-certificate no; \
                 set ftp:ssl-force yes; set ftp:ssl-protect-data yes; set ftp:ssl-use-ccc {}; \
                 open -u anonymous,test ftp://{}; cat payload; bye",
                if ccc { "yes" } else { "no" },
                server.addr
            );
            assert_eq!(run("lftp", &["--norc", "-c", &script]).await.stdout, CONTENT.as_bytes());
        }
    }
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires GNU wget with FTPS support"]
async fn wget_transfers() {
    for flags in [TlsFlags::V1_2, TlsFlags::V1_3, TlsFlags::default()] {
        // Wget/OpenSSL captures the session before TLS 1.3 NewSessionTicket.
        // Its TLS 1.2 test enforces reuse; curl enforces reuse for every version.
        let reuse = if flags == TlsFlags::V1_2 {
            FtpsSessionReuse::Required
        } else {
            FtpsSessionReuse::Optional
        };
        let server = server(flags | TlsFlags::RESUMPTION_SESS_ID | TlsFlags::RESUMPTION_TICKETS, reuse).await;

        for clear in [false, true] {
            let url = format!("ftps://{}/payload", server.addr);
            let mut args = vec![
                "--no-config",
                "--no-proxy",
                "--no-check-certificate",
                "--timeout=10",
                "--tries=1",
                "--ftps-resume-ssl",
                "-O",
                "-",
                &url,
            ];
            if clear {
                args.push("--ftps-clear-data-connection");
            }
            assert_eq!(run("wget", &args).await.stdout, CONTENT.as_bytes());
        }
    }
}

// A nonzero exit alone could mean a missing option, connection refusal or crash.
// Negative protocol tests must also show the expected server reply in the trace.
fn rejected(output: &std::process::Output, reply: &str) {
    let trace = String::from_utf8_lossy(&output.stderr);
    assert!(
        !output.status.success() && trace.contains(reply),
        "expected {reply}; status={}\n{trace}",
        output.status
    );
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires lftp with TLS support"]
async fn lftp_ccc_reuse_policy() {
    let local = common::TempRoot::new();
    let destination = local.0.join("download");
    for reuse in [FtpsSessionReuse::Required, FtpsSessionReuse::Optional] {
        let server = server(TlsFlags::default(), reuse).await;
        for protect in ["yes", "no"] {
            // lftp discards control_ssl after CCC, so PROT P can no longer resume
            // that session. PROT C has no TLS handshake and needs no resumption.
            let script = format!(
                "set cmd:fail-exit yes; set net:timeout 5; set net:max-retries 1; set net:reconnect-interval-base 1; set xfer:timeout 8; set ssl:verify-certificate no; \
                 set ftp:ssl-force yes; set ftp:ssl-protect-data {protect}; set ftp:ssl-use-ccc yes; \
                 open -u anonymous,test ftp://{}; get payload -o {}; bye",
                server.addr,
                destination.display()
            );
            let result = output("lftp", &["--norc", "-d", "-c", &script]).await;
            if reuse == FtpsSessionReuse::Required && protect == "yes" {
                rejected(&result, "522");
            } else {
                assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
                assert_eq!(std::fs::read(&destination).unwrap(), CONTENT.as_bytes());
                std::fs::remove_file(&destination).unwrap();
            }
        }
    }
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires Python 3 with ssl support"]
async fn python_ftps_policy() {
    for control in [FtpsRequired::All, FtpsRequired::Accounts] {
        let server = TestServer::start_with(|b| {
            b.passive_ports(0..=0)
                .ftps(CERT, KEY)
                .authenticator(std::sync::Arc::new(common::TestAuthenticator))
                .ftps_required(control, FtpsRequired::All)
        })
        .await;
        run(
            "python3",
            &["-I", "-c", include_str!("real_clients/policy.py"), &server.addr.port().to_string()],
        )
        .await;
    }
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires OpenSSL and curl with FTPS support"]
async fn curl_mutual_tls() {
    // Generate disposable identities rather than committing private CA keys or
    // certificates with expiry dates. Trust only the first self-signed identity.
    let certs = common::TempRoot::new();
    for name in ["trusted", "untrusted"] {
        run(
            "openssl",
            &[
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-days",
                "1",
                "-subj",
                &format!("/CN={name}"),
                "-addext",
                "extendedKeyUsage=clientAuth",
                "-addext",
                "basicConstraints=critical,CA:FALSE",
                "-keyout",
                certs.0.join(format!("{name}.key")).to_str().unwrap(),
                "-out",
                certs.0.join(format!("{name}.pem")).to_str().unwrap(),
            ],
        )
        .await;
    }
    for auth in [FtpsClientAuth::Request, FtpsClientAuth::Require] {
        let server = TestServer::start_with(|b| {
            b.passive_ports(0..=0)
                .ftps(CERT, KEY)
                .ftps_session_reuse(FtpsSessionReuse::Optional)
                .ftps_client_auth(auth)
                .ftps_trust_store(certs.0.join("trusted.pem"))
        })
        .await;
        std::fs::write(server.root.0.join("payload"), CONTENT).unwrap();
        for identity in [Some("trusted"), Some("untrusted"), None] {
            let url = format!("ftp://localhost:{}/payload", server.addr.port());
            let ca = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/resources/ftps/ca.pem");
            let mut args = vec![
                "--disable",
                "--verbose",
                "--noproxy",
                "*",
                "--ssl-reqd",
                "--cacert",
                ca,
                "--user",
                "anonymous:test",
                &url,
            ];
            let cert = certs.0.join(format!("{}.pem", identity.unwrap_or("unused")));
            let key = certs.0.join(format!("{}.key", identity.unwrap_or("unused")));
            if identity.is_some() {
                args.extend(["--cert", cert.to_str().unwrap(), "--key", key.to_str().unwrap()]);
            }
            let result = output("curl", &args).await;
            let success = identity == Some("trusted") || (identity.is_none() && auth == FtpsClientAuth::Request);
            assert_eq!(
                result.status.success(),
                success,
                "identity={identity:?}, auth={auth:?}\n{}",
                String::from_utf8_lossy(&result.stderr)
            );
            if success {
                assert_eq!(result.stdout, CONTENT.as_bytes());
            } else {
                // Distinguish certificate rejection from a local curl error.
                let trace = String::from_utf8_lossy(&result.stderr).to_lowercase();
                assert!(trace.contains("alert"), "{trace}");
                assert!(result.stdout.is_empty());
            }
        }
    }
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires curl, lftp and GNU wget with TLS support"]
async fn clients_reject_clear_data_when_required() {
    let server = TestServer::start_with(|b| b.passive_ports(0..=0).ftps(CERT, KEY).ftps_required(FtpsRequired::None, FtpsRequired::All)).await;
    std::fs::write(server.root.0.join("payload"), CONTENT).unwrap();
    let url = format!("ftp://{}/payload", server.addr);
    rejected(
        &output("curl", &["--disable", "--verbose", "--insecure", "--noproxy", "*", "--ftp-ssl-control", &url]).await,
        "534",
    );
    let url = format!("ftps://{}/payload", server.addr);
    rejected(
        &output(
            "wget",
            &[
                "--no-config",
                "--no-proxy",
                "--no-check-certificate",
                "--server-response",
                "--tries=1",
                "--ftps-clear-data-connection",
                "-O",
                "-",
                &url,
            ],
        )
        .await,
        "534",
    );
    let local = common::TempRoot::new();
    let script = format!(
        "set cmd:fail-exit yes; set net:max-retries 1; set net:reconnect-interval-base 1; set xfer:timeout 8; \
         set ssl:verify-certificate no; set ftp:ssl-force yes; set ftp:ssl-protect-data no; \
         open -u anonymous,test ftp://{}; get payload -o {}; bye",
        server.addr,
        local.0.join("download").display()
    );
    rejected(&output("lftp", &["--norc", "-d", "-c", &script]).await, "534");
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires lftp and GNU wget"]
async fn plain_clients_and_wget_restart() {
    let server = server(TlsFlags::default(), FtpsSessionReuse::Optional).await;
    let script = format!(
        "set cmd:fail-exit yes; set net:max-retries 1; set ftp:ssl-allow no; \
         open -u anonymous,test ftp://{}; cat payload; bye",
        server.addr
    );
    assert_eq!(run("lftp", &["--norc", "-c", &script]).await.stdout, CONTENT.as_bytes());
    let url = format!("ftp://{}/payload", server.addr);
    assert_eq!(
        run("wget", &["--no-config", "--no-proxy", "--tries=1", "-O", "-", &url]).await.stdout,
        CONTENT.as_bytes()
    );
    // Seed only a prefix: byte equality detects an ignored REST, duplicate prefix
    // or truncated resumed download. Keep client output outside the server root.
    let local = common::TempRoot::new();
    let destination = local.0.join("download");
    std::fs::write(&destination, &CONTENT.as_bytes()[..7]).unwrap();
    run(
        "wget",
        &[
            "--no-config",
            "--no-proxy",
            "--tries=1",
            "--continue",
            "-O",
            destination.to_str().unwrap(),
            &url,
        ],
    )
    .await;
    assert_eq!(std::fs::read(destination).unwrap(), CONTENT.as_bytes());
}
