//! Control-channel transport abstraction handling plaintext, explicit FTPS (`AUTH TLS`), and
//! Clear Command Channel (`CCC`) transitions on a single TCP connection.
//!
//! Unlike FTP data connections—which open a fresh TCP socket per transfer—the control channel
//! lives on one persistent TCP connection that can change protection layers mid-session:
//!
//! ```text
//! Plain  --(AUTH TLS / 234)-->  Tls  --(CCC / 200)-->  Downgrading  -->  Plain
//! ```
//!
//! Each wrapper in this module exists to preserve exact wire boundaries across those transitions:
//!
//! - [`PlainStream`] pairs the underlying [`TcpStream`] with a prependable read buffer so bytes
//!   already read past a transition boundary (for example, `ClientHello` bytes pipelined with
//!   `AUTH TLS`, a partial TLS record buffered at `CCC`, or the first plaintext FTP byte from a
//!   passive `CCC` client) can be replayed cleanly to the next layer.
//! - [`TlsRecordStream`] buffers complete 5-byte-framed TLS records underneath `tokio-rustls`.
//!   Because `tokio-rustls` reads ahead after decrypting a command, feeding it raw TCP chunks
//!   allows an incomplete following TLS record (such as a fragmented TLS 1.3 `KeyUpdate`) to be
//!   stranded inside `rustls`'s internal deframer when `CCC` unwraps the `TlsStream`. Framing
//!   whole records here guarantees `rustls` never holds a partial record at the `CCC` boundary
//!   and lets any partial bytes be returned to [`PlainStream`].
//! - [`DowngradingStream`] finishes TLS teardown after `CCC` without closing the TCP socket or
//!   dropping pipelined plaintext commands. It accommodates both active `CCC` clients (which send
//!   a TLS `close_notify` before switching to plaintext) and passive `CCC` clients (which switch
//!   directly to plaintext once they see the server's `close_notify`).

use crate::server::{controlchan::codecs::FtpCodec, tls::FtpsConfig};
use bytes::{Buf, BytesMut};
use rustls::ServerConnection;
use std::{
    io,
    pin::Pin,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt, ReadBuf},
    net::TcpStream,
};
use tokio_util::codec::Framed;

/// Maximum TLS ciphertext record payload size (RFC 5246 §6.2.3 / RFC 8446 §5.2: 2^14 + 2048).
const MAX_TLS_RECORD_PAYLOAD: usize = 16384 + 2048;

/// Maximum number of non-`close_notify` TLS records (such as TLS 1.3 `KeyUpdate` messages)
/// consumed while waiting for the peer's `close_notify` alert after `CCC` before treating the
/// stream as malformed.
const MAX_SHUTDOWN_TLS_RECORDS: usize = 16;

/// How long to wait after flushing the `200` reply to `CCC` for an active client (such as `lftp`
/// or `curl --ftp-ssl-ccc-mode active`) to send its TLS `close_notify` first before the server
/// sends its own `close_notify`.
///
/// Waiting briefly serves two purposes:
/// - Active clients initiate shutdown immediately upon receiving `200`, so the server responds
///   with `close_notify` right away without coalescing it into the same TCP segment as the `200`
///   reply (which triggers a known `lftp` bug where `ReceiveResp` treats an immediately following
///   TLS EOF as "Peer closed connection" before switching to `WAITING_CCC_SHUTDOWN`).
/// - Passive clients (such as `curl --ftp-ssl-ccc` in its default passive mode) do not send a
///   client `close_notify` and wait for the server's `close_notify`; once this short window
///   elapses, the server sends its `close_notify` and finishes the downgrade.
const CCC_CLIENT_CLOSE_NOTIFY_WAIT: Duration = Duration::from_millis(50);

/// Control-channel framed stream pairing [`ControlStream`] with [`FtpCodec`].
pub(super) type ControlChannel = Framed<ControlStream, FtpCodec>;

/// Plaintext TCP wrapper with a prependable read buffer.
///
/// Protocol transitions (`AUTH TLS` and `CCC`) unwrap [`Framed`] or intermediate TLS wrappers
/// after bytes beyond the command line may already have been read from the socket. Prepending
/// those bytes here ensures the next reader sees them in exact wire order before polling the
/// underlying [`TcpStream`] again.
struct PlainStream {
    io: TcpStream,
    read_buf: BytesMut,
}

impl PlainStream {
    fn new(io: TcpStream) -> Self {
        Self { io, read_buf: BytesMut::new() }
    }

    fn prepend_read_buf(&mut self, mut bytes: BytesMut) {
        if bytes.is_empty() {
            return;
        }
        if self.read_buf.is_empty() {
            self.read_buf = bytes;
        } else {
            bytes.extend_from_slice(&self.read_buf);
            self.read_buf = bytes;
        }
    }
}

impl AsyncRead for PlainStream {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        if !self.read_buf.is_empty() {
            let n = buf.remaining().min(self.read_buf.len());
            buf.put_slice(&self.read_buf[..n]);
            self.read_buf.advance(n);
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.io).poll_read(cx, buf)
    }
}

impl AsyncWrite for PlainStream {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(cx, buf)
    }

    fn poll_write_vectored(mut self: Pin<&mut Self>, cx: &mut Context<'_>, bufs: &[io::IoSlice<'_>]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.io).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.io.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

/// Validates a 5-byte TLS record header (content type `20..=23`, legacy version `0x03, 0x00..=0x04`,
/// and payload length `<= MAX_TLS_RECORD_PAYLOAD`) and returns the declared payload length.
fn parse_tls_record_header(header: [u8; 5], err_context: &'static str) -> io::Result<usize> {
    let content_type = header[0];
    let version_major = header[1];
    let version_minor = header[2];
    if !(20..=23).contains(&content_type) || version_major != 0x03 || version_minor > 0x04 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, err_context));
    }
    let payload_len = u16::from_be_bytes([header[3], header[4]]) as usize;
    if payload_len > MAX_TLS_RECORD_PAYLOAD {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "TLS record payload too large"));
    }
    Ok(payload_len)
}

/// Buffers complete TLS records before handing them to `tokio-rustls`.
///
/// `tokio-rustls`'s `TlsStream::poll_read` loops while the caller's read buffer still has space,
/// so after decrypting `CCC\r\n` it immediately tries to read ahead from the underlying stream.
/// If the next TLS record (for example, a TLS 1.3 `KeyUpdate`) is split across TCP segments,
/// handing partial bytes to `rustls` would leave them stranded inside `rustls`'s internal
/// deframer when `CCC` calls `TlsStream::into_inner()`, causing [`DowngradingStream`] to start
/// reading mid-record.
///
/// By buffering until all `5 + payload_len` bytes of a TLS record have arrived, any incomplete
/// record stays in `self.record[..self.filled]` and is cleanly replayed into [`PlainStream`] by
/// [`TlsRecordStream::into_plain`]. Validating the 5-byte header up front also ensures non-TLS
/// input (e.g., plaintext sent after `AUTH TLS`) fails immediately rather than stalling for
/// `payload_len` bytes.
struct TlsRecordStream {
    plain: PlainStream,
    record: Vec<u8>,
    filled: usize,
    consumed: usize,
}

impl TlsRecordStream {
    fn new(plain: PlainStream) -> Self {
        Self {
            plain,
            record: vec![0; 5],
            filled: 0,
            consumed: 0,
        }
    }

    /// Reclaims the underlying [`PlainStream`], prepending any buffered partial TLS record bytes
    /// so [`DowngradingStream`] sees the next record starting from byte 0.
    fn into_plain(mut self) -> io::Result<PlainStream> {
        // Because `tokio-rustls` drains a complete record in a tight loop while `wants_read()` is
        // true (even if the record exceeds rustls's 4096-byte `read_tls` chunk size), a valid
        // session should never reach `CCC` with a record only partially delivered to rustls.
        if self.consumed != 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "partially delivered TLS record at CCC boundary"));
        }
        self.plain.prepend_read_buf(BytesMut::from(&self.record[..self.filled]));
        Ok(self.plain)
    }
}

impl AsyncRead for TlsRecordStream {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        loop {
            while this.filled < this.record.len() {
                let mut incoming = ReadBuf::new(&mut this.record[this.filled..]);
                match Pin::new(&mut this.plain).poll_read(cx, &mut incoming) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Err(err)) => return Poll::Ready(Err(err)),
                    Poll::Ready(Ok(())) => {}
                }
                let n = incoming.filled().len();
                if n == 0 {
                    return if this.filled == 0 {
                        Poll::Ready(Ok(()))
                    } else {
                        Poll::Ready(Err(io::Error::new(io::ErrorKind::UnexpectedEof, "incomplete TLS record")))
                    };
                }
                this.filled += n;
            }
            if this.record.len() == 5 {
                let header = [this.record[0], this.record[1], this.record[2], this.record[3], this.record[4]];
                let payload_len = match parse_tls_record_header(header, "invalid TLS record header") {
                    Ok(len) => len,
                    Err(err) => return Poll::Ready(Err(err)),
                };
                if payload_len > 0 {
                    this.record.resize(5 + payload_len, 0);
                    continue;
                }
            }
            break;
        }
        let n = buf.remaining().min(this.filled - this.consumed);
        buf.put_slice(&this.record[this.consumed..this.consumed + n]);
        this.consumed += n;
        if this.consumed == this.filled {
            this.record.truncate(5);
            this.filled = 0;
            this.consumed = 0;
        }
        Poll::Ready(Ok(()))
    }
}

impl AsyncWrite for TlsRecordStream {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.plain).poll_write(cx, buf)
    }

    fn poll_write_vectored(mut self: Pin<&mut Self>, cx: &mut Context<'_>, bufs: &[io::IoSlice<'_>]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.plain).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.plain.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.plain).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.plain).poll_shutdown(cx)
    }
}

enum DowngradeReadState {
    InspectNext,
    ReadingHeader { header: [u8; 5], filled: usize },
    ReadingRecord { record: Vec<u8>, filled: usize },
    Plaintext,
}

/// Control stream wrapper used right after `CCC` once the server has sent `200` and its TLS
/// `close_notify` alert.
///
/// Clients differ in how they finish `CCC` TLS shutdown:
/// - Active shutdown (`lftp`, `curl --ftp-ssl-ccc-mode active`, RFC 4217 §12.3): the client sends
///   its own TLS `close_notify` alert and then plaintext FTP commands (possibly pipelined together).
/// - Passive shutdown (`curl --ftp-ssl-ccc` default): the client waits for the server's
///   `close_notify` and switches straight to plaintext without sending its own `close_notify`.
///
/// This stream inspects the next incoming byte: if it starts a TLS record (content types 20..=23,
/// which never begin an ASCII FTP command), it reads exactly that TLS record by its 5-byte length
/// header and feeds it to `rustls` until `close_notify` is received, leaving any immediately
/// following plaintext FTP command bytes untouched in `plain`. Otherwise it switches immediately
/// to plaintext and delivers that byte to [`FtpCodec`].
struct DowngradingStream {
    plain: PlainStream,
    conn: Option<ServerConnection>,
    state: DowngradeReadState,
    records_consumed: usize,
}

impl DowngradingStream {
    fn new(plain: PlainStream, conn: ServerConnection) -> Self {
        Self {
            plain,
            conn: Some(conn),
            state: DowngradeReadState::InspectNext,
            records_consumed: 0,
        }
    }

    /// Drives the TLS-shutdown read state machine until either:
    /// - the peer's `close_notify` has been consumed (`Ok(PeerShutdown::TlsClosed)`),
    /// - the peer closed the TCP connection cleanly (`Ok(PeerShutdown::Eof)`), or
    /// - a non-TLS plaintext byte arrived (`Ok(PeerShutdown::Plaintext)`), which is preserved in
    ///   `self.plain.read_buf` for [`FtpCodec`].
    async fn wait_for_peer_shutdown(&mut self) -> io::Result<PeerShutdown> {
        std::future::poll_fn(|cx| self.poll_shutdown_step(cx)).await
    }

    fn poll_shutdown_step(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<PeerShutdown>> {
        loop {
            match &mut self.state {
                DowngradeReadState::Plaintext => {
                    return Poll::Ready(Ok(PeerShutdown::TlsClosed));
                }
                DowngradeReadState::InspectNext => {
                    let mut byte = [0u8; 1];
                    let mut one = ReadBuf::new(&mut byte);
                    match Pin::new(&mut self.plain).poll_read(cx, &mut one) {
                        Poll::Pending => return Poll::Pending,
                        Poll::Ready(Err(err)) => return Poll::Ready(Err(err)),
                        Poll::Ready(Ok(())) => {
                            if one.filled().is_empty() {
                                self.conn = None;
                                self.state = DowngradeReadState::Plaintext;
                                return Poll::Ready(Ok(PeerShutdown::Eof));
                            }
                            let first = byte[0];
                            // TLS record content types: ChangeCipherSpec(20), Alert(21),
                            // Handshake(22), ApplicationData(23).
                            if (20..=23).contains(&first) {
                                let mut header = [0u8; 5];
                                header[0] = first;
                                self.state = DowngradeReadState::ReadingHeader { header, filled: 1 };
                            } else {
                                self.conn = None;
                                self.state = DowngradeReadState::Plaintext;
                                self.plain.prepend_read_buf(BytesMut::from(&[first][..]));
                                return Poll::Ready(Ok(PeerShutdown::Plaintext));
                            }
                        }
                    }
                }
                DowngradeReadState::ReadingHeader { header, filled } => {
                    while *filled < 5 {
                        let mut slice_buf = ReadBuf::new(&mut header[*filled..5]);
                        match Pin::new(&mut self.plain).poll_read(cx, &mut slice_buf) {
                            Poll::Pending => return Poll::Pending,
                            Poll::Ready(Err(err)) => return Poll::Ready(Err(err)),
                            Poll::Ready(Ok(())) => {
                                let n = slice_buf.filled().len();
                                if n == 0 {
                                    return Poll::Ready(Err(io::Error::new(
                                        io::ErrorKind::UnexpectedEof,
                                        "unexpected EOF reading TLS record header during CCC shutdown",
                                    )));
                                }
                                *filled += n;
                            }
                        }
                    }
                    let payload_len = match parse_tls_record_header(*header, "invalid TLS record header during CCC shutdown") {
                        Ok(len) => len,
                        Err(err) => return Poll::Ready(Err(err)),
                    };
                    let mut record = vec![0u8; 5 + payload_len];
                    record[..5].copy_from_slice(header);
                    self.state = DowngradeReadState::ReadingRecord { record, filled: 5 };
                }
                DowngradeReadState::ReadingRecord { record, filled } => {
                    while *filled < record.len() {
                        let mut slice_buf = ReadBuf::new(&mut record[*filled..]);
                        match Pin::new(&mut self.plain).poll_read(cx, &mut slice_buf) {
                            Poll::Pending => return Poll::Pending,
                            Poll::Ready(Err(err)) => return Poll::Ready(Err(err)),
                            Poll::Ready(Ok(())) => {
                                let n = slice_buf.filled().len();
                                if n == 0 {
                                    return Poll::Ready(Err(io::Error::new(
                                        io::ErrorKind::UnexpectedEof,
                                        "unexpected EOF reading TLS record payload during CCC shutdown",
                                    )));
                                }
                                *filled += n;
                            }
                        }
                    }

                    let conn = self.conn.as_mut().expect("TLS connection must exist while downgrading");
                    // Feed only this single TLS record so any plaintext FTP command bytes that
                    // arrived immediately after close_notify remain untouched in `plain`.
                    let mut cursor = record.as_slice();
                    while !cursor.is_empty() {
                        match conn.read_tls(&mut cursor) {
                            Ok(0) => break,
                            Ok(_) => {}
                            Err(err) => return Poll::Ready(Err(err)),
                        }
                    }
                    let io_state = match conn.process_new_packets() {
                        Ok(state) => state,
                        Err(err) => return Poll::Ready(Err(io::Error::new(io::ErrorKind::InvalidData, err))),
                    };
                    if io_state.plaintext_bytes_to_read() > 0 {
                        return Poll::Ready(Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "unexpected TLS application data received after CCC",
                        )));
                    }
                    if io_state.peer_has_closed() {
                        self.state = DowngradeReadState::Plaintext;
                        return Poll::Ready(Ok(PeerShutdown::TlsClosed));
                    } else {
                        self.records_consumed += 1;
                        if self.records_consumed >= MAX_SHUTDOWN_TLS_RECORDS {
                            return Poll::Ready(Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "too many TLS records without close_notify during CCC shutdown",
                            )));
                        }
                        self.state = DowngradeReadState::InspectNext;
                    }
                }
            }
        }
    }

    async fn send_server_close_notify(&mut self) -> io::Result<()> {
        if let Some(conn) = self.conn.as_mut() {
            conn.send_close_notify();
            while conn.wants_write() {
                let mut out = Vec::new();
                conn.write_tls(&mut out)?;
                self.plain.write_all(&out).await?;
            }
            self.plain.flush().await?;
        }
        Ok(())
    }
}

enum PeerShutdown {
    TlsClosed,
    Plaintext,
    Eof,
}

impl AsyncRead for DowngradingStream {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }

        if !matches!(this.state, DowngradeReadState::Plaintext) {
            match this.poll_shutdown_step(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(err)) => return Poll::Ready(Err(err)),
                Poll::Ready(Ok(PeerShutdown::Eof)) => return Poll::Ready(Ok(())),
                Poll::Ready(Ok(PeerShutdown::TlsClosed | PeerShutdown::Plaintext)) => {
                    this.conn = None;
                }
            }
        }

        Pin::new(&mut this.plain).poll_read(cx, buf)
    }
}

impl AsyncWrite for DowngradingStream {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.plain).poll_write(cx, buf)
    }

    fn poll_write_vectored(mut self: Pin<&mut Self>, cx: &mut Context<'_>, bufs: &[io::IoSlice<'_>]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.plain).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.plain.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.plain).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.plain).poll_shutdown(cx)
    }
}

/// Concrete transport for the FTP control channel across plaintext, TLS, and post-`CCC` downgrade
/// states.
///
/// Using an internal enum instead of a boxed `AsyncRead + AsyncWrite` trait object lets
/// [`accept_tls`] and [`downgrade_tls`] unwrap the inner transport directly without downcasting
/// or extra indirection, while keeping the internal stream wrappers private to this module.
pub(super) struct ControlStream(ControlStreamInner);

enum ControlStreamInner {
    Plain(PlainStream),
    Tls(Box<tokio_rustls::server::TlsStream<TlsRecordStream>>),
    Downgrading(Box<DowngradingStream>),
}

impl ControlStream {
    /// Creates a new plaintext control stream wrapping `tcp_stream`.
    pub(super) fn plain(tcp_stream: TcpStream) -> Self {
        Self(ControlStreamInner::Plain(PlainStream::new(tcp_stream)))
    }
}

impl AsyncRead for ControlStream {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        match &mut self.0 {
            ControlStreamInner::Plain(stream) => Pin::new(stream).poll_read(cx, buf),
            ControlStreamInner::Tls(stream) => Pin::new(stream.as_mut()).poll_read(cx, buf),
            ControlStreamInner::Downgrading(stream) => Pin::new(stream.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for ControlStream {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        match &mut self.0 {
            ControlStreamInner::Plain(stream) => Pin::new(stream).poll_write(cx, buf),
            ControlStreamInner::Tls(stream) => Pin::new(stream.as_mut()).poll_write(cx, buf),
            ControlStreamInner::Downgrading(stream) => Pin::new(stream.as_mut()).poll_write(cx, buf),
        }
    }

    fn poll_write_vectored(mut self: Pin<&mut Self>, cx: &mut Context<'_>, bufs: &[io::IoSlice<'_>]) -> Poll<io::Result<usize>> {
        match &mut self.0 {
            ControlStreamInner::Plain(stream) => Pin::new(stream).poll_write_vectored(cx, bufs),
            ControlStreamInner::Tls(stream) => Pin::new(stream.as_mut()).poll_write_vectored(cx, bufs),
            ControlStreamInner::Downgrading(stream) => Pin::new(stream.as_mut()).poll_write_vectored(cx, bufs),
        }
    }

    fn is_write_vectored(&self) -> bool {
        match &self.0 {
            ControlStreamInner::Plain(stream) => stream.is_write_vectored(),
            ControlStreamInner::Tls(stream) => stream.is_write_vectored(),
            ControlStreamInner::Downgrading(stream) => stream.is_write_vectored(),
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match &mut self.0 {
            ControlStreamInner::Plain(stream) => Pin::new(stream).poll_flush(cx),
            ControlStreamInner::Tls(stream) => Pin::new(stream.as_mut()).poll_flush(cx),
            ControlStreamInner::Downgrading(stream) => Pin::new(stream.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match &mut self.0 {
            ControlStreamInner::Plain(stream) => Pin::new(stream).poll_shutdown(cx),
            ControlStreamInner::Tls(stream) => Pin::new(stream.as_mut()).poll_shutdown(cx),
            ControlStreamInner::Downgrading(stream) => Pin::new(stream.as_mut()).poll_shutdown(cx),
        }
    }
}

/// Runs the server side of the TLS handshake on the control connection after the `234` reply to
/// `AUTH TLS`. Returns the secured control stream and the client's certificate chain, if it sent
/// one.
///
/// Any bytes the client sent after the `AUTH TLS` line that [`FtpCodec`] has already read (such as
/// a pipelined `ClientHello`) are prepended back onto [`PlainStream`] so the TLS acceptor sees
/// them without loss.
pub(super) async fn accept_tls(channel: ControlChannel, ftps_config: &FtpsConfig) -> io::Result<(ControlStream, Option<Vec<unftp_core::auth::ClientCert>>)> {
    let acceptor: tokio_rustls::TlsAcceptor = match ftps_config {
        FtpsConfig::On { tls_config } => tls_config.clone().into(),
        _ => panic!("Could not create TLS acceptor. Illegal program state"),
    };
    let parts = channel.into_parts();
    let mut plain = match parts.io.0 {
        ControlStreamInner::Plain(plain) => plain,
        ControlStreamInner::Tls(_) | ControlStreamInner::Downgrading(_) => {
            return Err(io::Error::other("control channel is already using or leaving TLS"));
        }
    };
    plain.prepend_read_buf(parts.read_buf);
    let stream = acceptor.accept(TlsRecordStream::new(plain)).await?;
    let connection: &ServerConnection = stream.get_ref().1;
    let cert_chain = connection
        .peer_certificates()
        .map(|certs| certs.iter().map(|c| unftp_core::auth::ClientCert(c.as_ref().to_vec())).collect());
    Ok((ControlStream(ControlStreamInner::Tls(Box::new(stream))), cert_chain))
}

/// Shuts down TLS on the control connection after the `200` reply to `CCC` has been flushed,
/// leaving the underlying TCP socket open for plaintext FTP commands (RFC 4217 §5 & §12.3).
///
/// Unwraps `TlsStream::into_inner()` rather than calling `AsyncWriteExt::shutdown()` (which would
/// close the TCP write half), replays any incomplete TLS record buffered in [`TlsRecordStream`],
/// waits briefly ([`CCC_CLIENT_CLOSE_NOTIFY_WAIT`]) for active clients to send `close_notify`
/// first, and then sends the server's `close_notify`. If the peer has not finished shutting down
/// TLS within that window, returns a downgrading [`ControlStream`] so the control loop stays
/// responsive to idle timeouts and server shutdown while draining any trailing `close_notify`.
pub(super) async fn downgrade_tls(channel: ControlChannel) -> io::Result<ControlStream> {
    let parts = channel.into_parts();
    if !parts.read_buf.is_empty() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "unexpected buffered TLS data after CCC command"));
    }
    let tls_stream = match parts.io.0 {
        ControlStreamInner::Tls(stream) => stream,
        ControlStreamInner::Plain(_) | ControlStreamInner::Downgrading(_) => {
            return Err(io::Error::other("cannot downgrade plaintext control channel"));
        }
    };
    let (record_stream, mut conn) = tls_stream.into_inner();
    let plain = record_stream.into_plain()?;
    let io_state = conn.process_new_packets().map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    if io_state.plaintext_bytes_to_read() > 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unexpected buffered TLS plaintext after CCC command",
        ));
    }

    let mut downgrading = DowngradingStream::new(plain, conn);
    if io_state.peer_has_closed() {
        downgrading.send_server_close_notify().await?;
        return Ok(ControlStream(ControlStreamInner::Plain(downgrading.plain)));
    }

    match tokio::time::timeout(CCC_CLIENT_CLOSE_NOTIFY_WAIT, downgrading.wait_for_peer_shutdown()).await {
        Ok(Ok(PeerShutdown::TlsClosed)) => {
            downgrading.send_server_close_notify().await?;
            Ok(ControlStream(ControlStreamInner::Plain(downgrading.plain)))
        }
        Ok(Ok(PeerShutdown::Plaintext | PeerShutdown::Eof)) => Ok(ControlStream(ControlStreamInner::Plain(downgrading.plain))),
        Ok(Err(err)) => Err(err),
        Err(_) => {
            // Peer did not initiate TLS shutdown first (e.g. passive CCC mode or server-first
            // shutdown): send our close_notify now without shutting down the TCP socket, and let
            // DowngradingStream consume any client close_notify that follows.
            downgrading.send_server_close_notify().await?;
            Ok(ControlStream(ControlStreamInner::Downgrading(Box::new(downgrading))))
        }
    }
}
