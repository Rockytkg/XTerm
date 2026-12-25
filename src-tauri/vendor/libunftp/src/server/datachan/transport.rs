//! Data-channel transport setup, TLS policy enforcement, byte-counting I/O wrappers, and stream
//! teardown.
//!
//! Each FTP data transfer runs over a fresh TCP connection. When `PROT P` is active, this module
//! performs the data-channel TLS handshake with a bounded timeout and verifies two security
//! invariants against the control connection before any storage operation runs:
//!
//! - **Session reuse** (RFC 4217 §10.2): when [`FtpsSessionReuse::Required`] is configured, the
//!   data connection must resume a TLS session established on the same control connection (even
//!   if the control connection was later cleared with `CCC`), preventing passive/active data port
//!   stealing.
//! - **Client certificate match**: when mutual TLS authenticated the control connection, the data
//!   connection must present the exact same peer certificate chain.
//!
//! All data-channel reads and writes are wrapped in [`MeasuringReader`] / [`MeasuringWriter`] so
//! Prometheus byte counters stay decoupled from the storage transfer loops.

use crate::{
    metrics,
    options::FtpsSessionReuse,
    server::{
        chancomms::ControlChanMsg,
        controlchan::{Reply, ReplyCode},
        tls::FtpsConfig,
    },
};
use rustls::HandshakeKind;
use std::{
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt, ReadBuf},
    net::TcpStream,
    sync::mpsc::Sender,
};
use tokio_rustls::TlsAcceptor;

/// Maximum time allowed for the TLS handshake on a newly connected data socket before aborting
/// with `522`.
const DATA_TLS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);

// RFC 4217 §10.2 uses 522 for data-channel TLS negotiation failures.
const TLS_NEGOTIATION_FAILED: ReplyCode = ReplyCode::UnsupportedNetworkProtocol;

/// Snapshot of the control session's TLS state needed to validate a single data connection.
#[derive(Debug)]
pub(super) struct DataTlsPolicy {
    pub(super) ftps_mode: FtpsConfig,
    pub(super) session_reuse: FtpsSessionReuse,
    pub(super) cmd_tls_established: bool,
    pub(super) control_cert_chain: Option<Vec<unftp_core::auth::ClientCert>>,
}

/// Failure modes when establishing TLS on a data connection, mapped to RFC 4217 §10.2 `522`
/// replies by [`report_tls_error`].
#[derive(Debug)]
pub(super) enum DataTlsError {
    SessionReuseRequired,
    ClientCertMismatch,
    HandshakeFailed(std::io::Error),
}

/// A TLS upload must reply to the peer's close_notify before the storage backend
/// drops its reader ([RFC 8446 section 6.1](https://www.rfc-editor.org/rfc/rfc8446#section-6.1)).
/// Python's FTP_TLS waits for this reply in SSLSocket.unwrap().
/// Keep this in the transport layer so every storage backend gets the same teardown.
struct UploadTlsReader {
    stream: tokio_rustls::server::TlsStream<TcpStream>,
    eof: bool,
}

impl AsyncRead for UploadTlsReader {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        if !this.eof {
            let before = buf.filled().len();
            match Pin::new(&mut this.stream).poll_read(cx, buf) {
                Poll::Ready(Ok(())) if buf.filled().len() == before => this.eof = true,
                result => return result,
            }
        }
        Pin::new(&mut this.stream).poll_shutdown(cx)
    }
}

/// [`AsyncWrite`] wrapper that records outgoing byte metrics per FTP command.
type Observer = Option<Arc<dyn crate::notification::TransferObserver>>;

struct MeasuringWriter<W> {
    writer: W,
    command: &'static str,
    observer: Observer,
}

/// [`AsyncRead`] wrapper that records incoming byte metrics per FTP command.
struct MeasuringReader<R> {
    reader: R,
    command: &'static str,
    observer: Observer,
}

impl<W> MeasuringWriter<W> {
    fn new(writer: W, command: &'static str, observer: Observer) -> Self {
        Self { writer, command, observer }
    }
}

impl<R> MeasuringReader<R> {
    fn new(reader: R, command: &'static str, observer: Observer) -> Self {
        Self { reader, command, observer }
    }
}

impl<W: AsyncWrite + Unpin> AsyncWrite for MeasuringWriter<W> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<Result<usize, std::io::Error>> {
        let this = self.get_mut();

        let result = Pin::new(&mut this.writer).poll_write(cx, buf);
        if let Poll::Ready(Ok(bytes_written)) = &result {
            metrics::inc_sent_bytes(*bytes_written, this.command);
            if let Some(observer) = &this.observer {
                if *bytes_written > 0 {
                    observer.advance(*bytes_written);
                }
            }
        }

        result
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        Pin::new(&mut this.writer).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        Pin::new(&mut this.writer).poll_shutdown(cx)
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for MeasuringReader<R> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        let result = Pin::new(&mut this.reader).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = &result {
            let bytes_read = buf.filled().len() - before;
            metrics::inc_received_bytes(bytes_read, this.command);
            if let Some(observer) = &this.observer {
                if bytes_read > 0 {
                    observer.advance(bytes_read);
                }
            }
        }
        result
    }
}

#[tracing_attributes::instrument]
async fn accept_tls(
    mut socket: TcpStream,
    tls_config: Arc<rustls::ServerConfig>,
    session_reuse: FtpsSessionReuse,
    cmd_tls_established: bool,
    control_cert_chain: Option<Vec<unftp_core::auth::ClientCert>>,
    logger: &slog::Logger,
) -> Result<tokio_rustls::server::TlsStream<TcpStream>, DataTlsError> {
    // Defense in depth (PROT P already rejects plaintext control channels under `Required`).
    // Check whether `AUTH TLS` completed on this control connection rather than whether the
    // control channel is still encrypted, because RFC 4217 §10.2 allows resuming the TLS
    // session of a control connection cleared with `CCC`.
    if session_reuse == FtpsSessionReuse::Required && !cmd_tls_established {
        slog::warn!(
            logger,
            "Rejecting data connection: control channel never negotiated TLS, so session reuse is impossible"
        );
        let _ = socket.shutdown().await;
        return Err(DataTlsError::SessionReuseRequired);
    }

    let acceptor: TlsAcceptor = tls_config.into();
    let mut tls_stream = match tokio::time::timeout(DATA_TLS_HANDSHAKE_TIMEOUT, acceptor.accept(socket)).await {
        Ok(Ok(stream)) => stream,
        Ok(Err(err)) => return Err(DataTlsError::HandshakeFailed(err)),
        Err(_) => {
            return Err(DataTlsError::HandshakeFailed(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "TLS handshake timed out on data connection",
            )));
        }
    };

    let server_conn = tls_stream.get_ref().1;

    if session_reuse == FtpsSessionReuse::Required && server_conn.handshake_kind() != Some(HandshakeKind::Resumed) {
        slog::warn!(
            logger,
            "Rejecting data connection: TLS session was not resumed from the control channel";
            "handshake_kind" => format!("{:?}", server_conn.handshake_kind())
        );
        let _ = tls_stream.shutdown().await;
        return Err(DataTlsError::SessionReuseRequired);
    }

    if let Some(ref control_certs) = control_cert_chain {
        let matches = server_conn.peer_certificates().is_some_and(|data_certs| {
            data_certs.len() == control_certs.len() && data_certs.iter().zip(control_certs.iter()).all(|(d, c)| d.as_ref() == c.0.as_slice())
        });
        if !matches {
            slog::warn!(logger, "Rejecting data connection: TLS client certificate does not match control channel");
            let _ = tls_stream.shutdown().await;
            return Err(DataTlsError::ClientCertMismatch);
        }
    }

    Ok(tls_stream)
}

/// Reports a data-channel TLS failure back to the control channel as an RFC 4217 §10.2 `522`
/// reply.
pub(super) async fn report_tls_error(logger: &slog::Logger, tx: &Sender<ControlChanMsg>, err: DataTlsError) {
    // RFC 4217 §10.2: if the server rejects or fails TLS negotiation on the data connection,
    // close the data port and follow `150` with a `522` reply.
    let reply = match err {
        DataTlsError::SessionReuseRequired => Reply::new(TLS_NEGOTIATION_FAILED, "TLS session reuse required on data connection"),
        DataTlsError::ClientCertMismatch => Reply::new(TLS_NEGOTIATION_FAILED, "TLS client certificate does not match control connection"),
        DataTlsError::HandshakeFailed(io_err) => {
            slog::warn!(logger, "TLS handshake failed on data connection: {:?}", io_err);
            Reply::new(TLS_NEGOTIATION_FAILED, "TLS handshake failed on data connection")
        }
    };
    if let Err(send_err) = tx.send(ControlChanMsg::CommandChannelReply(reply)).await {
        slog::warn!(logger, "Could not notify control channel of data TLS failure: {:?}", send_err);
    }
}

/// Wraps `socket` for server-to-client transfers (`RETR`, `LIST`, `NLST`, `MLSD`), upgrading to
/// TLS according to `policy` and instrumenting outgoing byte counts.
#[tracing_attributes::instrument(skip(observer))]
pub(super) async fn writer(
    socket: TcpStream,
    policy: DataTlsPolicy,
    logger: &slog::Logger,
    command: &'static str,
    observer: Observer,
) -> Result<Box<dyn AsyncWrite + Send + Unpin + Sync>, DataTlsError> {
    match policy.ftps_mode {
        FtpsConfig::Off => Ok(Box::new(MeasuringWriter::new(socket, command, observer)) as Box<dyn AsyncWrite + Send + Unpin + Sync>),
        FtpsConfig::Building { .. } => panic!("Illegal state"),
        FtpsConfig::On { tls_config } => {
            let tls_stream = accept_tls(
                socket,
                tls_config,
                policy.session_reuse,
                policy.cmd_tls_established,
                policy.control_cert_chain,
                logger,
            )
            .await?;
            Ok(Box::new(MeasuringWriter::new(tls_stream, command, observer)) as Box<dyn AsyncWrite + Send + Unpin + Sync>)
        }
    }
}

/// Wraps `socket` for client-to-server transfers (`STOR`, `APPE`), upgrading to TLS according to
/// `policy` and instrumenting incoming byte counts.
#[tracing_attributes::instrument(skip(observer))]
pub(super) async fn reader(
    socket: TcpStream,
    policy: DataTlsPolicy,
    logger: &slog::Logger,
    command: &'static str,
    observer: Observer,
) -> Result<Box<dyn AsyncRead + Send + Unpin + Sync>, DataTlsError> {
    match policy.ftps_mode {
        FtpsConfig::Off => Ok(Box::new(MeasuringReader::new(socket, command, observer)) as Box<dyn AsyncRead + Send + Unpin + Sync>),
        FtpsConfig::Building { .. } => panic!("Illegal state"),
        FtpsConfig::On { tls_config } => {
            let tls_stream = accept_tls(
                socket,
                tls_config,
                policy.session_reuse,
                policy.cmd_tls_established,
                policy.control_cert_chain,
                logger,
            )
            .await?;
            Ok(Box::new(MeasuringReader::new(
                UploadTlsReader {
                    stream: tls_stream,
                    eof: false,
                },
                command,
                observer,
            )) as Box<dyn AsyncRead + Send + Unpin + Sync>)
        }
    }
}

/// Shuts down an outgoing data stream after a transfer, downgrading expected peer-closed errors
/// (`BrokenPipe`, `NotConnected`) to `DEBUG` while warning on unexpected shutdown failures.
pub(super) async fn shutdown_writer(output: &mut (dyn AsyncWrite + Send + Unpin + Sync), logger: &slog::Logger, command: &str) {
    if let Err(err) = output.shutdown().await {
        match err.kind() {
            std::io::ErrorKind::BrokenPipe => {
                slog::debug!(logger, "Output stream was already closed by peer after {}: {:?}", command, err);
            }
            std::io::ErrorKind::NotConnected => {
                slog::debug!(logger, "Output stream was already closed after {}: {:?}", command, err);
            }
            _ => slog::warn!(logger, "Could not shutdown output stream after {}: {:?}", command, err),
        }
    }
}
