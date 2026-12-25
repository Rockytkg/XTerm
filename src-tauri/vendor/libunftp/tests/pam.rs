//! Native PAM interoperability through an actual FTP client.
//! See `tests/real_clients/README.md` for the disposable Linux fixture.
#![cfg(target_family = "unix")]

mod common;

use common::TestServer;

const CONTENT: &str = "real FTP client interoperability\n";

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires Python 3 and a configured PAM test account; see tests/real_clients/README.md"]
async fn python_pam_authentication() {
    let service = std::env::var("UNFTP_PAM_SERVICE").expect("set UNFTP_PAM_SERVICE to a configured PAM service");
    // Require credentials explicitly; never fall back to a real host account.
    std::env::var("UNFTP_PAM_USERNAME").expect("set UNFTP_PAM_USERNAME to a disposable PAM test account");
    std::env::var("UNFTP_PAM_PASSWORD").expect("set UNFTP_PAM_PASSWORD to its password");
    for mode in ["plain", "tls"] {
        let server = TestServer::start_with(|builder| {
            builder
                .passive_ports(0..=0)
                .ftps("tests/resources/ftps/server.pem", "tests/resources/ftps/server.key")
                .ftps_session_reuse(libunftp::options::FtpsSessionReuse::Optional)
                .authenticator(std::sync::Arc::new(unftp_auth_pam::PamAuthenticator::new(service.clone())))
        })
        .await;
        std::fs::write(server.root.0.join("payload"), CONTENT).unwrap();
        let script = include_str!("real_clients/pam.py");
        let python = std::env::var("UNFTP_INTEROP_PYTHON3").unwrap_or_else(|_| "python3".to_owned());
        let output = tokio::time::timeout(
            std::time::Duration::from_secs(60),
            tokio::process::Command::new(python)
                .args(["-I", "-c", script, &server.addr.port().to_string(), mode])
                .kill_on_drop(true)
                .output(),
        )
        .await
        .expect("PAM FTP client timed out")
        .expect("install Python 3 for the PAM FTP test");
        assert!(output.status.success(), "PAM {mode} client failed: {}", String::from_utf8_lossy(&output.stderr));
        eprintln!("{}", String::from_utf8_lossy(&output.stdout));
    }
}
