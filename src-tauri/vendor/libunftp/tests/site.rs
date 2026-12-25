#![allow(missing_docs)]
pub mod common;

use async_trait::async_trait;
use common::TestAuthenticator;
use libunftp::options::{Reply, ReplyCode, SiteCommandContext, SiteCommandHandler, SiteCommandHelp, SiteMd5};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio::net::TcpStream;
use unftp_core::{
    auth::{DefaultUser, UserDetail},
    storage::{Metadata, StorageBackend},
};
use unftp_sbe_fs::Filesystem;

use common::{read_from_server, send_to_server};

const SITE_CWD_DIR: &str = "libunftp-site-cwd-test";

#[derive(Debug)]
struct EchoHandler;

#[async_trait]
impl<Storage, User> SiteCommandHandler<Storage, User> for EchoHandler
where
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: Metadata,
    User: UserDetail + 'static,
{
    async fn handle(&self, ctx: &SiteCommandContext<Storage, User>) -> Reply {
        Reply::new(ReplyCode::CommandOkay, ctx.arguments())
    }

    fn help(&self) -> SiteCommandHelp {
        SiteCommandHelp::new("Reply with the arguments")
            .with_usage("<text>")
            .with_description("Useful for testing.\r\n\n200 is the reply code.\n")
    }
}

#[derive(Debug)]
struct WhoAmIHandler;

#[async_trait]
impl<Storage, User> SiteCommandHandler<Storage, User> for WhoAmIHandler
where
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: Metadata,
    User: UserDetail + 'static,
{
    async fn handle(&self, ctx: &SiteCommandContext<Storage, User>) -> Reply {
        assert!(ctx.user().is_some(), "server dispatch must supply authenticated user details");
        Reply::new(ReplyCode::CommandOkay, ctx.username().unwrap_or("<none>"))
    }

    fn help(&self) -> SiteCommandHelp {
        SiteCommandHelp::new("")
    }
}

#[derive(Debug)]
struct WhereAmIHandler;

#[async_trait]
impl<Storage, User> SiteCommandHandler<Storage, User> for WhereAmIHandler
where
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: Metadata,
    User: UserDetail + 'static,
{
    async fn handle(&self, ctx: &SiteCommandContext<Storage, User>) -> Reply {
        Reply::new(ReplyCode::CommandOkay, ctx.cwd().to_string_lossy())
    }

    fn help(&self) -> SiteCommandHelp {
        SiteCommandHelp::new("Show the working directory")
    }
}

#[derive(Debug)]
struct ConnectionHandler;

#[async_trait]
impl<Storage, User> SiteCommandHandler<Storage, User> for ConnectionHandler
where
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: Metadata,
    User: UserDetail + 'static,
{
    async fn handle(&self, ctx: &SiteCommandContext<Storage, User>) -> Reply {
        Reply::new(ReplyCode::CommandOkay, format!("{} {}", ctx.source_ip(), ctx.trace_id()))
    }

    fn help(&self) -> SiteCommandHelp {
        SiteCommandHelp::new("Show the client address and trace ID")
    }
}

async fn site_server() -> common::TestServer {
    let server = common::TestServer::start_with(|builder| {
        builder
            .authenticator(Arc::new(TestAuthenticator {}))
            .greeting("Welcome test")
            .site_command("ECHO", EchoHandler)
            .site_command("WHOAMI", WhoAmIHandler)
            .site_command("WHEREAMI", WhereAmIHandler)
            .site_command("CONNECTION", ConnectionHandler)
    })
    .await;
    std::fs::create_dir(server.root.0.join(SITE_CWD_DIR)).unwrap();
    server
}

async fn login(stream: &TcpStream, buffer: &mut [u8]) {
    assert_eq!(read_from_server(buffer, stream).await, "220 Welcome test\r\n");
    send_to_server("USER test\r\n", stream).await;
    assert_eq!(read_from_server(buffer, stream).await, "331 Password Required\r\n");
    send_to_server("PASS test\r\n", stream).await;
    assert_eq!(read_from_server(buffer, stream).await, "230 User logged in, proceed\r\n");
}

async fn feat(stream: &TcpStream, buffer: &mut [u8]) -> String {
    send_to_server("FEAT\r\n", stream).await;
    let mut features = String::new();
    while !features.ends_with("211 END\r\n") {
        features.push_str(read_from_server(buffer, stream).await);
    }
    features
}

#[tokio::test(flavor = "current_thread")]
async fn test_feat_advertises_custom_site_commands() {
    let server = site_server().await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    assert_eq!(read_from_server(&mut buffer, &stream).await, "220 Welcome test\r\n");

    assert_eq!(
        feat(&stream, &mut buffer).await,
        "211-Extensions supported:\r\n \
         EPSV\r\n \
         MDTM\r\n \
         MLSD\r\n \
         MLST\r\n \
         REST STREAM\r\n \
         SITE CONNECTION\r\n \
         SITE ECHO\r\n \
         SITE MD5\r\n \
         SITE WHEREAMI\r\n \
         SITE WHOAMI\r\n \
         SIZE\r\n \
         UTF8\r\n\
         211 END\r\n"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn test_feat_without_custom_site_commands() {
    let server = common::TestServer::start_with(|builder| builder.greeting("Welcome test")).await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    assert_eq!(read_from_server(&mut buffer, &stream).await, "220 Welcome test\r\n");

    assert_eq!(
        feat(&stream, &mut buffer).await,
        "211-Extensions supported:\r\n \
         EPSV\r\n \
         MDTM\r\n \
         MLSD\r\n \
         MLST\r\n \
         REST STREAM\r\n \
         SITE MD5\r\n \
         SIZE\r\n \
         UTF8\r\n\
         211 END\r\n"
    );
}

/// Reads a complete reply, single or multiline.
async fn reply(stream: &TcpStream, buffer: &mut [u8]) -> String {
    let mut reply = String::new();
    loop {
        reply.push_str(read_from_server(buffer, stream).await);
        let last = reply.strip_suffix("\r\n").and_then(|reply| reply.rsplit("\r\n").next());
        if let Some(last) = last.map(str::as_bytes)
            && last.len() >= 4
            && last[..3].iter().all(u8::is_ascii_digit)
            && last[3] == b' '
        {
            return reply;
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn test_help_site_requires_login() {
    let server = site_server().await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    assert_eq!(read_from_server(&mut buffer, &stream).await, "220 Welcome test\r\n");

    for command in ["HELP SITE\r\n", "HELP SITE ECHO\r\n", "SITE HELP\r\n"] {
        send_to_server(command, &stream).await;
        assert_eq!(read_from_server(&mut buffer, &stream).await, "530 Please authenticate\r\n", "{command:?}");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn test_help_site_lists_site_commands() {
    let server = site_server().await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    login(&stream, &mut buffer).await;

    let expected = "214-The following SITE commands are recognized:\r\n \
                    CONNECTION  Show the client address and trace ID\r\n \
                    ECHO        Reply with the arguments\r\n \
                    HELP        Show help for SITE commands\r\n \
                    MD5         Show the MD5 hash of a file\r\n \
                    WHEREAMI    Show the working directory\r\n \
                    WHOAMI\r\n\
                    214 Use HELP SITE <NAME> for details\r\n";
    send_to_server("HELP SITE\r\n", &stream).await;
    assert_eq!(reply(&stream, &mut buffer).await, expected);
    send_to_server("site help\r\n", &stream).await;
    assert_eq!(reply(&stream, &mut buffer).await, expected);
}

#[tokio::test(flavor = "current_thread")]
async fn test_help_site_describes_one_command() {
    let server = site_server().await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    login(&stream, &mut buffer).await;

    let expected = "214-SITE ECHO: Reply with the arguments\r\n \
                    Usage: SITE ECHO <text>\r\n \
                    Useful for testing.\r\n \
                    \r\n \
                    200 is the reply code.\r\n\
                    214 End\r\n";
    for command in ["HELP SITE ECHO\r\n", "help site echo\r\n", "SITE HELP ECHO\r\n"] {
        send_to_server(command, &stream).await;
        assert_eq!(reply(&stream, &mut buffer).await, expected, "{command:?}");
    }

    send_to_server("HELP SITE HELP\r\n", &stream).await;
    assert_eq!(
        reply(&stream, &mut buffer).await,
        "214-SITE HELP: Show help for SITE commands\r\n Usage: SITE HELP [<name>]\r\n214 End\r\n"
    );

    send_to_server("HELP SITE MD5\r\n", &stream).await;
    assert_eq!(
        reply(&stream, &mut buffer).await,
        "214-SITE MD5: Show the MD5 hash of a file\r\n Usage: SITE MD5 <path>\r\n214 End\r\n"
    );

    send_to_server("HELP SITE WHOAMI\r\n", &stream).await;
    assert_eq!(reply(&stream, &mut buffer).await, "214-SITE WHOAMI\r\n214 End\r\n");
}

#[tokio::test(flavor = "current_thread")]
async fn test_help_site_rejects_unknown_command() {
    let server = site_server().await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    login(&stream, &mut buffer).await;

    for command in ["HELP SITE BOGUS\r\n", "SITE HELP BOGUS\r\n"] {
        send_to_server(command, &stream).await;
        assert_eq!(read_from_server(&mut buffer, &stream).await, "502 Unknown SITE command\r\n", "{command:?}");
    }

    send_to_server("HELP SITE ECHO extra\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "501 Invalid Parameter\r\n");
}

#[tokio::test(flavor = "current_thread")]
async fn test_help_site_omits_md5_when_disabled() {
    let server = common::TestServer::start_with(|builder| {
        builder
            .authenticator(Arc::new(TestAuthenticator {}))
            .greeting("Welcome test")
            .sitemd5(SiteMd5::None)
    })
    .await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    login(&stream, &mut buffer).await;

    send_to_server("HELP SITE\r\n", &stream).await;
    assert_eq!(
        reply(&stream, &mut buffer).await,
        "214-The following SITE commands are recognized:\r\n HELP  Show help for SITE commands\r\n214 Use HELP SITE <NAME> for details\r\n"
    );
    send_to_server("HELP SITE MD5\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "502 Unknown SITE command\r\n");
}

/// Numbers its help text by how often `help` has been called.
#[derive(Debug)]
struct CountingHelpHandler(Arc<AtomicUsize>);

#[async_trait]
impl<Storage, User> SiteCommandHandler<Storage, User> for CountingHelpHandler
where
    Storage: StorageBackend<User> + 'static,
    Storage::Metadata: Metadata,
    User: UserDetail + 'static,
{
    async fn handle(&self, _ctx: &SiteCommandContext<Storage, User>) -> Reply {
        Reply::new(ReplyCode::CommandOkay, "OK")
    }

    fn help(&self) -> SiteCommandHelp {
        let call = self.0.fetch_add(1, Ordering::SeqCst) + 1;
        SiteCommandHelp::new(format!("Help from call {call}"))
    }
}

#[tokio::test(flavor = "current_thread")]
async fn test_help_site_serves_help_from_registration() {
    let calls = Arc::new(AtomicUsize::new(0));
    let handler = CountingHelpHandler(calls.clone());
    let server = common::TestServer::start_with(move |builder| {
        builder
            .authenticator(Arc::new(TestAuthenticator {}))
            .greeting("Welcome test")
            .site_command("COUNT", handler)
    })
    .await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    login(&stream, &mut buffer).await;

    for _ in 0..2 {
        send_to_server("HELP SITE COUNT\r\n", &stream).await;
        assert_eq!(reply(&stream, &mut buffer).await, "214-SITE COUNT: Help from call 1\r\n214 End\r\n");
    }
    send_to_server("HELP SITE\r\n", &stream).await;
    assert!(reply(&stream, &mut buffer).await.contains(" COUNT  Help from call 1\r\n"));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "current_thread")]
async fn test_custom_site_command_is_dispatched() {
    let server = site_server().await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    login(&stream, &mut buffer).await;

    send_to_server("SITE ECHO hello world\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "200 hello world\r\n");
}

#[tokio::test(flavor = "current_thread")]
async fn test_custom_site_command_is_case_insensitive() {
    let server = site_server().await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    login(&stream, &mut buffer).await;

    send_to_server("site echo lower case\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "200 lower case\r\n");
}

#[tokio::test(flavor = "current_thread")]
async fn test_custom_site_command_receives_session_context() {
    let server = site_server().await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    login(&stream, &mut buffer).await;

    send_to_server("SITE WHOAMI\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "200 test\r\n");
}

#[tokio::test(flavor = "current_thread")]
async fn test_custom_site_command_receives_cwd() {
    let server = site_server().await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    login(&stream, &mut buffer).await;

    send_to_server("SITE WHEREAMI\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "200 /\r\n");

    send_to_server(&format!("CWD {SITE_CWD_DIR}\r\n"), &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "250 Successfully changed working directory\r\n");
    send_to_server("SITE WHEREAMI\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, format!("200 /{SITE_CWD_DIR}\r\n"));

    send_to_server("CDUP\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "250 OK\r\n");
    send_to_server("SITE WHEREAMI\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "200 /\r\n");
}

#[tokio::test(flavor = "current_thread")]
async fn test_custom_site_command_receives_connection_details() {
    let server = site_server().await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    login(&stream, &mut buffer).await;

    send_to_server("SITE CONNECTION\r\n", &stream).await;
    let reply = read_from_server(&mut buffer, &stream).await;
    let (source_ip, trace_id) = reply
        .strip_prefix("200 ")
        .and_then(|rest| rest.strip_suffix("\r\n"))
        .and_then(|rest| rest.split_once(' '))
        .unwrap_or_else(|| panic!("unexpected reply {reply:?}"));
    assert_eq!(source_ip, "127.0.0.1");
    assert!(trace_id.starts_with("0x"), "unexpected trace ID {trace_id:?}");
}

#[tokio::test(flavor = "current_thread")]
async fn test_unregistered_site_command_returns_502() {
    let server = site_server().await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    login(&stream, &mut buffer).await;

    send_to_server("SITE BOGUS\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "502 Unknown SITE command\r\n");
}

#[test]
fn synthetic_context_supports_optional_user_and_borrowed_access() {
    let storage = Arc::new(Filesystem::new(std::env::temp_dir()).unwrap());
    let context = SiteCommandContext::<_, DefaultUser>::new("echo", " file.txt ", storage.clone());
    assert_eq!(context.command(), "ECHO");
    assert_eq!(context.arguments(), " file.txt ");
    assert!(context.user().is_none());
    assert!(context.username().is_none());
    assert_eq!(context.cwd(), std::path::Path::new("/"));
    assert!(std::ptr::eq(context.storage(), storage.as_ref()));
    let context = context
        .with_username("alice")
        .with_user(Some(DefaultUser))
        .with_cwd("/orders")
        .with_source_ip("127.0.0.2".parse().unwrap())
        .with_trace_id("test-session");
    assert!(context.user().is_some());
    assert_eq!(context.username(), Some("alice"));
    assert_eq!(context.cwd(), std::path::Path::new("/orders"));
    assert_eq!(context.source_ip().to_string(), "127.0.0.2");
    assert_eq!(context.trace_id(), "test-session");
    let context = context.with_user(None);
    assert!(context.user().is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn cloned_context_outlives_original_in_spawned_task() {
    let storage = Arc::new(Filesystem::new(std::env::temp_dir()).unwrap());
    let context = SiteCommandContext::<_, DefaultUser>::new("echo", "hello", storage.clone())
        .with_user(Some(DefaultUser))
        .with_username("alice")
        .with_cwd("/orders")
        .with_source_ip("127.0.0.2".parse().unwrap())
        .with_trace_id("retained-session");
    let snapshot = context.clone();
    assert!(std::ptr::eq(context.user().unwrap(), snapshot.user().unwrap()));
    drop(context);
    tokio::spawn(async move {
        assert!(std::ptr::eq(snapshot.storage(), storage.as_ref()));
        assert!(snapshot.user().is_some());
        assert_eq!(snapshot.command(), "ECHO");
        assert_eq!(snapshot.arguments(), "hello");
        assert_eq!(snapshot.username(), Some("alice"));
        assert_eq!(snapshot.cwd(), std::path::Path::new("/orders"));
        assert_eq!(snapshot.source_ip().to_string(), "127.0.0.2");
        assert_eq!(snapshot.trace_id(), "retained-session");
    })
    .await
    .unwrap();
}
