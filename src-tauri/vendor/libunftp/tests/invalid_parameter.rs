#![allow(missing_docs)]

pub mod common;

use common::{read_from_server, send_to_server};

#[tokio::test(flavor = "current_thread")]
async fn session_survives_invalid_parameter() {
    let server = common::TestServer::start().await;

    let stream = server.connect().await;
    let mut buffer = vec![0_u8; 1024];
    assert_eq!(read_from_server(&mut buffer, &stream).await, "220 Welcome test\r\n");

    send_to_server("REST abc\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "501 Invalid Parameter\r\n");

    send_to_server("NOOP\r\n", &stream).await;
    assert_eq!(read_from_server(&mut buffer, &stream).await, "200 Successfully did nothing\r\n");
}
