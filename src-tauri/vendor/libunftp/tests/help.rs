#![allow(missing_docs)]

pub mod common;

use libunftp::ServerBuilder;
use std::net::SocketAddr;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use unftp_sbe_fs::Filesystem;

/// The reply to HELP, every line of it, once logged in
async fn help_reply(addr: SocketAddr) -> Vec<String> {
    reply_to(addr, "HELP\r\n").await
}

/// The reply to `command`, every line of it, once logged in anonymously
async fn reply_to(addr: SocketAddr, command: &str) -> Vec<String> {
    let mut stream = BufReader::new(TcpStream::connect(addr).await.unwrap());
    let mut line = String::new();

    async fn send(stream: &mut BufReader<TcpStream>, line: &mut String, command: &str, expected: &str) {
        stream.get_mut().write_all(command.as_bytes()).await.unwrap();
        line.clear();
        stream.read_line(line).await.unwrap();
        assert!(line.starts_with(expected), "{command:?}: {line:?}");
    }
    stream.read_line(&mut line).await.unwrap();
    assert_eq!(line, "220 Welcome test\r\n");
    send(&mut stream, &mut line, "USER anonymous\r\n", "331").await;
    send(&mut stream, &mut line, "PASS anonymous\r\n", "230").await;

    stream.get_mut().write_all(command.as_bytes()).await.unwrap();
    let mut reply = Vec::new();
    loop {
        line.clear();
        stream.read_line(&mut line).await.unwrap();
        reply.push(line.trim_end_matches("\r\n").to_string());
        // The last line has the code followed by a space
        if line.starts_with("214 ") {
            return reply;
        }
        assert!(reply.len() < 20, "no end to the reply: {reply:?}");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn help_text_default_is_unchanged() {
    let server = common::TestServer::start_with(|builder| builder.greeting("Welcome test")).await;
    let reply = help_reply(server.addr).await;
    assert_eq!(reply[0], "214-Help:");
    assert!(reply.iter().any(|l| l.starts_with("Powered by libunftp: ")), "{reply:?}");
}

#[tokio::test(flavor = "current_thread")]
async fn help_text_replaces_the_reply() {
    let server = common::TestServer::start_with(|builder| {
        builder
            .greeting("Welcome test")
            .help_text(["The following commands are recognized.", " ABOR CWD LIST", "Help OK."])
    })
    .await;
    let reply = help_reply(server.addr).await;
    assert_eq!(reply, ["214-The following commands are recognized.", " ABOR CWD LIST", "214 Help OK."]);
}

#[tokio::test(flavor = "current_thread")]
async fn help_text_applies_to_other_topics_but_not_help_site() {
    let server = common::TestServer::start_with(|builder| builder.greeting("Welcome test").help_text(["Custom help."])).await;

    assert_eq!(reply_to(server.addr, "HELP RETR\r\n").await, ["214 Custom help."]);
    assert_eq!(
        reply_to(server.addr, "HELP SITE\r\n").await,
        [
            "214-The following SITE commands are recognized:",
            " HELP  Show help for SITE commands",
            "214 Use HELP SITE <NAME> for details"
        ]
    );
}

#[tokio::test(flavor = "current_thread")]
async fn help_site_omits_md5_for_anonymous_users_by_default() {
    let server = common::TestServer::start_with(|builder| builder.greeting("Welcome test")).await;

    let reply = reply_to(server.addr, "HELP SITE\r\n").await;
    assert!(!reply.iter().any(|line| line.contains("MD5")), "{reply:?}");
}

#[test]
fn help_text_rejects_embedded_crlf() {
    // An embedded reply terminator could end the 214 response early and leave
    // forged reply lines for the next command.
    let root = std::env::temp_dir();
    let builder = ServerBuilder::new(Box::new(move || Filesystem::new(root.clone()).unwrap())).help_text(["Start\r\n214 End\r\n220 Forged", "Last"]);

    assert!(builder.build().is_err(), "HELP text must contain one protocol line per item");
}

#[test]
fn help_text_rejects_lone_lf() {
    // Many clients end a reply line on LF alone.
    let root = std::env::temp_dir();
    let builder = ServerBuilder::new(Box::new(move || Filesystem::new(root.clone()).unwrap())).help_text(["Start\n214 End", "Last"]);

    assert!(builder.build().is_err(), "HELP text must not contain a line feed");
}

#[test]
fn help_text_rejects_lone_cr() {
    // A CR not followed by LF is not valid in a Telnet line.
    let root = std::env::temp_dir();
    let builder = ServerBuilder::new(Box::new(move || Filesystem::new(root.clone()).unwrap())).help_text(["Start\r214 End", "Last"]);

    assert!(builder.build().is_err(), "HELP text must not contain a carriage return");
}
