use std::pin::Pin;

use futures::task::*;
use log::trace;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};

use crate::Error;

const SSH_ID_BUF_SIZE: usize = 256;
const SSH_ID_MAX_LINE_LEN: usize = 255;
// PATCH(xterm): some appliances send a multi-line legal notice before the ID.
// Bound the entire notice, including line terminators, without buffering it.
const SSH_ID_MAX_PRE_BANNER_LINES: usize = 1024;
const SSH_ID_MAX_PRE_BANNER_BYTES: usize = 64 * 1024;

/// The buffer to read the identification string (first line in the
/// protocol).  Not sensitive data — just protocol version exchange.
struct ReadSshIdBuffer {
    pub buf: Box<[u8; SSH_ID_BUF_SIZE]>,
    pub total: usize,
    pub bytes_read: usize,
    pub id_end: usize,
    pub start: usize,
}

impl ReadSshIdBuffer {
    pub fn id(&self) -> &[u8] {
        #[allow(clippy::indexing_slicing)] // length checked
        &self.buf[self.start..self.id_end]
    }

    pub fn new() -> ReadSshIdBuffer {
        ReadSshIdBuffer {
            buf: Box::new([0; SSH_ID_BUF_SIZE]),
            id_end: 0,
            bytes_read: 0,
            total: 0,
            start: 0,
        }
    }
}

impl std::fmt::Debug for ReadSshIdBuffer {
    fn fmt(&self, fmt: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(fmt, "ReadSshId {:?}", self.id())
    }
}

/// SshRead<R> is the same as R, plus a small buffer in the beginning to
/// read the identification string. After the first line in the
/// connection, the `id` parameter is never used again.
pub struct SshRead<R> {
    id: Option<ReadSshIdBuffer>,
    pub r: R,
}

impl<R: AsyncRead + AsyncWrite> SshRead<R> {
    pub fn split(self) -> (SshRead<tokio::io::ReadHalf<R>>, tokio::io::WriteHalf<R>) {
        let (r, w) = tokio::io::split(self.r);
        (SshRead { id: self.id, r }, w)
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for SshRead<R> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context,
        buf: &mut ReadBuf,
    ) -> Poll<Result<(), std::io::Error>> {
        if let Some(mut id) = self.id.take() {
            trace!("id {:?} {:?}", id.total, id.bytes_read);
            if id.total > id.bytes_read {
                let total = id.total.min(id.bytes_read + buf.remaining());
                #[allow(clippy::indexing_slicing)] // length checked
                buf.put_slice(&id.buf[id.bytes_read..total]);
                id.bytes_read += total - id.bytes_read;
                self.id = Some(id);
                return Poll::Ready(Ok(()));
            }
        }
        AsyncRead::poll_read(Pin::new(&mut self.get_mut().r), cx, buf)
    }
}

impl<R: std::io::Write> std::io::Write for SshRead<R> {
    fn write(&mut self, buf: &[u8]) -> Result<usize, std::io::Error> {
        self.r.write(buf)
    }
    fn flush(&mut self) -> Result<(), std::io::Error> {
        self.r.flush()
    }
}

impl<R: AsyncWrite + Unpin> AsyncWrite for SshRead<R> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context,
        buf: &[u8],
    ) -> Poll<Result<usize, std::io::Error>> {
        AsyncWrite::poll_write(Pin::new(&mut self.r), cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context) -> Poll<Result<(), std::io::Error>> {
        AsyncWrite::poll_flush(Pin::new(&mut self.r), cx)
    }

    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        cx: &mut Context,
    ) -> Poll<Result<(), std::io::Error>> {
        AsyncWrite::poll_shutdown(Pin::new(&mut self.r), cx)
    }
}

impl<R: AsyncRead + Unpin> SshRead<R> {
    pub fn new(r: R) -> Self {
        SshRead {
            id: Some(ReadSshIdBuffer::new()),
            r,
        }
    }

    pub async fn read_ssh_id(&mut self) -> Result<&[u8], Error> {
        self.read_ssh_id_inner(true).await
    }

    pub async fn read_client_ssh_id(&mut self) -> Result<&[u8], Error> {
        self.read_ssh_id_inner(false).await
    }

    #[allow(clippy::indexing_slicing)] // start <= scan <= total <= buf.len()
    async fn read_ssh_id_inner(&mut self, allow_pre_banner_lines: bool) -> Result<&[u8], Error> {
        let ssh_id = self.id.as_mut().ok_or(Error::Inconsistent)?;
        let mut lines = 0;
        let mut discarded = 0;
        let mut skipping = false;
        let mut scan = 0;
        loop {
            if let Some(offset) = ssh_id.buf[scan..ssh_id.total]
                .iter()
                .position(|&b| b == b'\n')
            {
                let end = scan + offset;
                let raw = &ssh_id.buf[ssh_id.start..end];
                let line = raw.strip_suffix(b"\r").unwrap_or(raw);
                // The version is a byte string in the exchange hash. Never transcode
                // a vendor comment or consume the packet following the terminator.
                if !skipping && line.starts_with(b"SSH-") {
                    if raw.len() + 1 > SSH_ID_MAX_LINE_LEN
                        || !(line.starts_with(b"SSH-2.0-") || line.starts_with(b"SSH-1.99-"))
                        || line.contains(&0)
                        || (!allow_pre_banner_lines && std::str::from_utf8(line).is_err())
                    {
                        return Err(Error::Version);
                    }
                    ssh_id.id_end = ssh_id.start + line.len();
                    ssh_id.bytes_read = end + 1;
                    return Ok(ssh_id.id());
                }
                lines += 1;
                discarded += raw.len() + 1;
                if !allow_pre_banner_lines
                    || lines > SSH_ID_MAX_PRE_BANNER_LINES
                    || discarded > SSH_ID_MAX_PRE_BANNER_BYTES
                {
                    return Err(Error::Version);
                }
                skipping = false;
                ssh_id.start = end + 1;
                scan = ssh_id.start;
                continue;
            }

            let pending = ssh_id.total - ssh_id.start;
            if pending >= SSH_ID_MAX_LINE_LEN {
                if !allow_pre_banner_lines
                    || (!skipping && ssh_id.buf[ssh_id.start..ssh_id.total].starts_with(b"SSH-"))
                {
                    return Err(Error::Version);
                }
                skipping = true;
            }
            if skipping {
                discarded += pending;
                if discarded > SSH_ID_MAX_PRE_BANNER_BYTES {
                    return Err(Error::Version);
                }
                ssh_id.total = 0;
            } else if ssh_id.start != 0 {
                ssh_id.buf.copy_within(ssh_id.start..ssh_id.total, 0);
                ssh_id.total = pending;
            }
            ssh_id.start = 0;
            scan = ssh_id.total;
            let n = self.r.read(&mut ssh_id.buf[scan..]).await?;
            if n == 0 {
                return Err(Error::Disconnect);
            }
            ssh_id.total += n;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::iter;

    #[tokio::test]
    async fn legacy_banner_keeps_raw_id_and_read_ahead() {
        let mut wire = vec![b'\n'; 30];
        wire.extend_from_slice(&[b'x'; 512]);
        wire.extend_from_slice(
            b"SSH-2.0-still-not-an-id\nSSH-1.99-OS \xd6\xd0\xce\xc4\r\n\x00\xff",
        );
        let mut read = SshRead::new(wire.as_slice());
        assert_eq!(
            read.read_ssh_id().await.unwrap(),
            b"SSH-1.99-OS \xd6\xd0\xce\xc4"
        );
        let mut tail = [0; 2];
        read.read_exact(&mut tail).await.unwrap();
        assert_eq!(tail, [0, 255]);
    }

    #[tokio::test]
    async fn banner_limits_and_invalid_id_are_not_bypassed() {
        for data in [
            vec![b'x'; SSH_ID_MAX_PRE_BANNER_BYTES + SSH_ID_BUF_SIZE],
            b"SSH-1.5-old\nSSH-2.0-new\n".to_vec(),
            b"SSH-2.0-bad\0suffix\n".to_vec(),
        ] {
            assert!(matches!(
                SshRead::new(data.as_slice()).read_ssh_id().await,
                Err(Error::Version)
            ));
        }
    }

    #[tokio::test]
    async fn fragmented_banner_and_identification_keep_packet_boundaries() {
        let banner = b"\nnotice\r\nSSH-2.0-router \xd6\xd0\xce\xc4\r\n";
        for split in 0..=banner.len() {
            let mut wire = banner.to_vec();
            wire.extend_from_slice(b"\0\x01");
            let (a, b) = wire.split_at(split);
            let mut reader = SshRead::new(a.chain(b));
            assert_eq!(
                reader.read_ssh_id().await.unwrap(),
                b"SSH-2.0-router \xd6\xd0\xce\xc4"
            );
            let mut tail = [0; 2];
            reader.read_exact(&mut tail).await.unwrap();
            assert_eq!(tail, [0, 1]);
        }
    }

    #[tokio::test]
    async fn test_ssh_id_openssh() {
        let data = "SSH-2.0-OpenSSH_10.2\r\n";
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await.unwrap();
        assert_eq!(received, b"SSH-2.0-OpenSSH_10.2");
    }

    #[tokio::test]
    async fn test_ssh_id_openssh_7_4() {
        let data = "SSH-2.0-OpenSSH_7.4\n";
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await.unwrap();
        assert_eq!(received, b"SSH-2.0-OpenSSH_7.4");
    }

    #[tokio::test]
    async fn test_ssh_id_too_long() {
        let data = String::from_iter(iter::once("SSH-2.0-").chain(iter::repeat("A").take(500)));
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await;
        assert!(matches!(received.err(), Some(Error::Version)));
    }

    #[tokio::test]
    async fn test_ssh_id_accepts_maximum_line_length() {
        let data = format!("SSH-2.0-{}\r\n", "A".repeat(245));
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await.unwrap();
        assert_eq!(received.len(), SSH_ID_MAX_LINE_LEN - 2);
    }

    #[tokio::test]
    async fn test_ssh_id_rejects_oversized_line_with_terminator() {
        let data = format!("SSH-2.0-{}\r\n", "A".repeat(246));
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await;
        assert!(matches!(received.err(), Some(Error::Version)));
    }

    #[tokio::test]
    async fn test_ssh_id_rejects_too_many_pre_banner_lines() {
        let data = format!(
            "{}SSH-2.0-OpenSSH_10.2\r\n",
            "debug\r\n".repeat(SSH_ID_MAX_PRE_BANNER_LINES + 1)
        );
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await;
        assert!(matches!(received.err(), Some(Error::Version)));
    }

    #[tokio::test]
    async fn test_server_ssh_id_rejects_pre_banner_line() {
        let data = "debug\r\nSSH-2.0-OpenSSH_10.2\r\n";
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_client_ssh_id().await;
        assert!(matches!(received.err(), Some(Error::Version)));
    }

    #[tokio::test]
    async fn test_ssh_id_empty() {
        let data = "";
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await;
        assert!(matches!(received.err(), Some(Error::Disconnect)));
    }

    #[tokio::test]
    async fn test_ssh_id_almost_empty_cr_nl() {
        let data = "SSH-2.0-\n";
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await.unwrap();
        assert_eq!(received, b"SSH-2.0-");
    }

    #[tokio::test]
    async fn test_ssh_id_almost_empty_nl() {
        let data = "SSH-2.0-\n";
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await.unwrap();
        assert_eq!(received, b"SSH-2.0-");
    }

    #[tokio::test]
    async fn test_ssh_id_newline() {
        let data = "\n";
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await;
        assert!(matches!(received.err(), Some(Error::Disconnect)));
    }

    #[tokio::test]
    async fn test_ssh_id_contains_cr() {
        // A \r that isn't followed by \n has no special meaning
        let data = "SSH-2.0-OpenSSH\r10.2\n";
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await.unwrap();
        assert_eq!(received, b"SSH-2.0-OpenSSH\r10.2");
    }

    #[tokio::test]
    async fn test_ssh_id_trailing_cr() {
        // Verify this doesn't cause an out-of-bounds access when testing for \r\n
        let data = "SSH-2.0-OpenSSH_10.2\r";
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await;
        assert!(matches!(received.err(), Some(Error::Disconnect)));
    }

    #[tokio::test]
    async fn test_ssh_id_nl_cr() {
        // Like \r\n but backwards
        let data = "SSH-2.0-OpenSSH_10.2\n\r";
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await.unwrap();
        assert_eq!(received, b"SSH-2.0-OpenSSH_10.2");
    }

    #[tokio::test]
    async fn test_ssh_id_nl_cr_nl() {
        // Like \r\n but backwards, but also part of \r\n
        let data = "SSH-2.0-OpenSSH_10.2\n\r\n";
        let mut read = SshRead::new(data.as_bytes());

        let received = read.read_ssh_id().await.unwrap();
        assert_eq!(received, b"SSH-2.0-OpenSSH_10.2");
    }
}
