#![allow(missing_docs)]

pub mod common;

use common::{read_from_server, send_to_server};
use tokio::{io::AsyncReadExt, net::TcpListener};

#[tokio::test(flavor = "current_thread")]
async fn eprt_opens_active_data_connection() {
    let server = common::TestServer::start().await;
    let control = server.connect().await;
    let mut reply = [0_u8; 1024];
    assert!(read_from_server(&mut reply, &control).await.starts_with("220 "));
    send_to_server("USER test\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("331 "));
    send_to_server("PASS test\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("230 "));

    send_to_server("FEAT\r\n", &control).await;
    let mut features = String::new();
    while !features.contains("211 END\r\n") {
        features.push_str(read_from_server(&mut reply, &control).await);
    }
    assert!(features.contains(" EPRT\r\n"), "FEAT response: {features}");

    send_to_server("EPRT |1|127.0.0.1|0|\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("501 "));
    send_to_server("EPRT |3|127.0.0.1|49152|\r\n", &control).await;
    assert_eq!(
        read_from_server(&mut reply, &control).await,
        "522 Network protocol not supported, use (1,2)\r\n"
    );
    send_to_server("EPRT |1|127.0.0.2|49152|\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("501 "));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    send_to_server(&format!("EPRT |1|127.0.0.1|{port}|\r\n"), &control).await;
    let (mut data, _) = listener.accept().await.unwrap();
    assert_eq!(read_from_server(&mut reply, &control).await, "200 EPRT command successful\r\n");

    send_to_server("NLST\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("150 "));
    let mut listing = Vec::new();
    data.read_to_end(&mut listing).await.unwrap();
    assert!(read_from_server(&mut reply, &control).await.starts_with("226 "));
}

#[tokio::test(flavor = "current_thread")]
async fn eprt_works_over_ipv6() {
    use libunftp::{ServerBuilder, options::ActivePassiveMode};
    use unftp_sbe_fs::Filesystem;

    let control_listener = match TcpListener::bind("[::1]:0").await {
        Ok(listener) => listener,
        Err(err) if err.kind() == std::io::ErrorKind::AddrNotAvailable => return,
        Err(err) => panic!("IPv6 control listener: {err}"),
    };
    let control_addr = control_listener.local_addr().unwrap();
    let data_listener = TcpListener::bind("[::1]:0").await.unwrap();
    let data_port = data_listener.local_addr().unwrap().port();
    let root = common::TempRoot::new();
    let storage_root = root.0.clone();
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(storage_root.clone()).unwrap()))
        .active_passive_mode(ActivePassiveMode::ActiveAndPassive)
        .build()
        .unwrap();
    let task = tokio::spawn(async move {
        let (stream, _) = control_listener.accept().await.unwrap();
        server.service(stream).await.unwrap();
    });
    let control = tokio::net::TcpStream::connect(control_addr).await.unwrap();
    let mut reply = [0_u8; 1024];
    assert!(read_from_server(&mut reply, &control).await.starts_with("220 "));
    send_to_server("USER anonymous\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("331 "));
    send_to_server("PASS anonymous\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("230 "));
    send_to_server(&format!("EPRT |2|::1|{data_port}|\r\n"), &control).await;
    let (mut data, _) = data_listener.accept().await.unwrap();
    assert!(read_from_server(&mut reply, &control).await.starts_with("200 "));
    send_to_server("NLST\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("150 "));
    let mut listing = Vec::new();
    data.read_to_end(&mut listing).await.unwrap();
    assert!(read_from_server(&mut reply, &control).await.starts_with("226 "));
    task.abort();
}

#[tokio::test(flavor = "current_thread")]
async fn feat_omits_eprt_when_active_mode_is_disabled() {
    use libunftp::ServerBuilder;
    use unftp_sbe_fs::Filesystem;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let root = common::TempRoot::new();
    let storage_root = root.0.clone();
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(storage_root.clone()).unwrap()))
        .build()
        .unwrap();
    let task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        server.service(stream).await.unwrap();
    });
    let control = tokio::net::TcpStream::connect(addr).await.unwrap();
    let mut reply = [0_u8; 1024];
    assert!(read_from_server(&mut reply, &control).await.starts_with("220 "));
    send_to_server("FEAT\r\n", &control).await;
    let mut features = String::new();
    while !features.contains("211 END\r\n") {
        features.push_str(read_from_server(&mut reply, &control).await);
    }
    assert!(!features.contains(" EPRT\r\n"), "FEAT response: {features}");

    send_to_server("USER anonymous\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("331 "));
    send_to_server("PASS anonymous\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("230 "));
    for command in ["PORT 127,0,0,1,200,1\r\n", "EPRT |1|127.0.0.1|51201|\r\n"] {
        send_to_server(command, &control).await;
        assert_eq!(read_from_server(&mut reply, &control).await, "502 Active mode not enabled.\r\n");
    }
    task.abort();
}
