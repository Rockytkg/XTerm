use super::*;
use russh_sftp::{
    client,
    protocol::{Data, FileAttributes, Handle, OpenFlags, SftpHandle, SftpString, StatusCode},
    server,
};

struct Fixture(Vec<u8>);

impl server::Handler for Fixture {
    type Error = StatusCode;
    fn unimplemented(&self) -> Self::Error {
        StatusCode::Failure
    }
    async fn open(
        &mut self,
        id: u32,
        _: SftpString,
        _: OpenFlags,
        _: FileAttributes,
    ) -> Result<Handle, StatusCode> {
        Ok(Handle {
            id,
            handle: "test".into(),
        })
    }
    async fn read(
        &mut self,
        id: u32,
        _: SftpHandle,
        offset: u64,
        len: u32,
    ) -> Result<Data, StatusCode> {
        let start = offset as usize;
        if start >= self.0.len() {
            return Err(StatusCode::Eof);
        }
        Ok(Data {
            id,
            data: self.0[start..self.0.len().min(start + len as usize)].to_vec(),
        })
    }
}

pub(super) async fn fixture(bytes: Vec<u8>) -> Arc<Preview> {
    let size = bytes.len() as u64;
    let (a, b) = tokio::io::duplex(128 * 1024);
    tokio::spawn(server::run(a, Fixture(bytes)));
    let sftp = client::SftpSession::new(b).await.unwrap();
    let file = sftp.open("test").await.unwrap();
    Arc::new(Preview {
        owner: "test".into(),
        kind: Kind::Text,
        size,
        reader: AsyncMutex::new(Reader::new(file)),
        cancel: CancellationToken::new(),
        grid: OnceCell::new(),
    })
}

#[tokio::test]
async fn stream_ranges_and_cancel() {
    let data: Vec<_> = (0..BLOCK * 3).map(|n| (n % 251) as u8).collect();
    let preview = fixture(data.clone()).await;
    let url = http::bind("test", "video/mp4")
        .await
        .unwrap()
        .start(preview.clone());
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let head = client.head(&url).send().await.unwrap();
    assert_eq!(head.headers()["content-length"], "786432");
    assert!(preview.reader.lock().await.blocks.is_empty());
    for (span, start, end) in [
        ("bytes=262140-262145", 262140, 262146),
        ("bytes=-8", 786424, 786432),
        ("bytes=0-1", 0, 2),
    ] {
        let response = client
            .get(&url)
            .header("Range", span)
            .header("Origin", "tauri://localhost")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(
            response.headers()["access-control-allow-origin"],
            "tauri://localhost"
        );
        assert_eq!(response.bytes().await.unwrap(), &data[start..end]);
    }
    assert_eq!(
        client
            .get(&url)
            .header("Range", "bytes=800000-")
            .send()
            .await
            .unwrap()
            .status(),
        416
    );
    assert_eq!(
        client
            .get(&url)
            .header("Origin", "https://example.org")
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    preview.cancel.cancel();
    assert!(preview.chunk(0, 1).await.is_err());
}

#[tokio::test]
async fn text_pages_reassemble() {
    let data = format!("{}中文\n最后一行", "a".repeat(BLOCK as usize - 1));
    let preview = fixture(data.as_bytes().to_vec()).await;
    let first = page::load(preview.clone(), 0).await.unwrap();
    let last = page::load(preview, 1).await.unwrap();
    assert_eq!(first.text + &last.text, data);
}
#[tokio::test]
async fn bounded_random_access() {
    let mut r = Reader::new(io::Cursor::new(vec![42; BLOCK as usize * 17 + 3]));
    let size = 17 * BLOCK + 3;
    for n in 0..=17 {
        r.block(n * BLOCK, size).await.unwrap();
    }
    assert_eq!(r.blocks.len(), 16);
    assert_eq!(r.block(17 * BLOCK, size).await.unwrap().len(), 3);
    assert_eq!(r.block(0, size).await.unwrap()[0], 42);
    assert_eq!(r.blocks.len(), 16);
}

#[tokio::test]
async fn find_pages_both_directions() {
    let preview =
        fixture(format!("FIRST{}\n最后一行", "x".repeat(BLOCK as usize)).into_bytes()).await;
    assert_eq!(
        page::find(preview.clone(), "最后", 0, false, 2)
            .await
            .unwrap(),
        Some(1)
    );
    assert_eq!(
        page::find(preview, "first", 1, true, 2).await.unwrap(),
        Some(0)
    );
}
