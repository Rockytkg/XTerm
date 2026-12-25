#![allow(missing_docs)]

pub mod common;

use common::{read_from_server, send_to_server};
use libunftp::ServerBuilder;
use std::path::PathBuf;
use tokio::net::{TcpListener, TcpStream};
use unftp_sbe_fs::Filesystem;

struct TempRoot(PathBuf);

impl TempRoot {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("{prefix}_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}

impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn size_returns_length_for_files_and_550_for_directories() {
    let root = TempRoot::new("libunftp_size_test");
    std::fs::write(root.0.join("hello.txt"), b"hello world").unwrap();
    std::fs::write(root.0.join("empty.txt"), b"").unwrap();
    std::fs::create_dir(root.0.join("subdir")).unwrap();
    std::fs::write(root.0.join("subdir").join("nested.bin"), b"123456").unwrap();

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("hello.txt", root.0.join("link_to_file")).unwrap();
        std::os::unix::fs::symlink("subdir", root.0.join("link_to_dir")).unwrap();
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let root_path = root.0.clone();
    let server = ServerBuilder::new(Box::new(move || Filesystem::new(root_path.clone()).unwrap()))
        .build()
        .unwrap();
    let task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        server.service(stream).await.unwrap();
    });

    let control = TcpStream::connect(addr).await.unwrap();
    let mut reply = [0_u8; 1024];

    assert!(read_from_server(&mut reply, &control).await.starts_with("220 "));
    send_to_server("USER anonymous\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("331 "));
    send_to_server("PASS anonymous\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("230 "));

    // Regular files return 213 <length>.
    send_to_server("SIZE hello.txt\r\n", &control).await;
    assert_eq!(read_from_server(&mut reply, &control).await, "213 11\r\n");

    send_to_server("SIZE empty.txt\r\n", &control).await;
    assert_eq!(read_from_server(&mut reply, &control).await, "213 0\r\n");

    // Directories return 550 (RFC 3659 section 4.2), allowing clients such as VLC to fall back to CWD.
    send_to_server("SIZE subdir\r\n", &control).await;
    assert_eq!(read_from_server(&mut reply, &control).await, "550 Not a plain file\r\n");

    send_to_server("SIZE /\r\n", &control).await;
    assert_eq!(read_from_server(&mut reply, &control).await, "550 Not a plain file\r\n");

    send_to_server("SIZE .\r\n", &control).await;
    assert_eq!(read_from_server(&mut reply, &control).await, "550 Not a plain file\r\n");

    // SIZE follows links inside the root and reports the octets RETR would send.
    #[cfg(unix)]
    {
        send_to_server("SIZE link_to_file\r\n", &control).await;
        assert_eq!(read_from_server(&mut reply, &control).await, "213 11\r\n");

        send_to_server("SIZE link_to_dir\r\n", &control).await;
        assert_eq!(read_from_server(&mut reply, &control).await, "550 Not a plain file\r\n");
    }

    // Missing paths still return 550 File not found.
    send_to_server("SIZE does_not_exist.txt\r\n", &control).await;
    assert_eq!(read_from_server(&mut reply, &control).await, "550 File not found\r\n");

    // After SIZE rejects the directory, CWD into it and SIZE on a nested file succeed.
    send_to_server("CWD subdir\r\n", &control).await;
    assert!(read_from_server(&mut reply, &control).await.starts_with("250 "));

    send_to_server("SIZE nested.bin\r\n", &control).await;
    assert_eq!(read_from_server(&mut reply, &control).await, "213 6\r\n");

    task.abort();
}
