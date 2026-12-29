//! A single TFTP transfer session: after `server` accepts an RRQ/WRQ, the
//! session owns a dedicated transfer socket (its TID, RFC 1350) and drives
//! the send/receive state machine to completion.

use std::{
    fs, io,
    net::{IpAddr, SocketAddr},
    path::{Component, Path, PathBuf},
    time::Duration,
};

use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader},
    net::UdpSocket,
    sync::watch,
    time::{timeout_at, Instant},
};

use crate::{
    file_service::{
        models::FileTransferEvent,
        transfer::{TransferEmitter, TransferProgress},
    },
    logging,
};

use super::{
    error::{io_transfer_error, TransferError},
    packet::{
        ack_packet, decode_netascii_into, decode_transfer_packet, encode_netascii, negotiate,
        oack_packet, request_tsize, Negotiated, Opcode, Request, TransferMode, TransferPacket,
        MAX_PACKET_SIZE,
    },
};

const TFTP_MAX_RETRIES: usize = 5;
#[derive(Clone)]
pub(super) struct SessionContext {
    pub(super) emitter: TransferEmitter,
    pub(super) root: PathBuf,
    pub(super) local_ip: IpAddr,
}

struct ResolvedTransfer {
    request: Request,
    path: PathBuf,
    name: String,
    id: String,
}

/// Buffers an upload under a hidden temporary name and only replaces the
/// target on success, so a failed transfer never corrupts the existing file.
struct PendingUpload {
    path: PathBuf,
    committed: bool,
}

fn target_file_name(target: &Path) -> &str {
    target
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("upload")
}

impl PendingUpload {
    fn new(target: &Path, transfer_id: &str) -> Self {
        Self {
            path: target
                .with_file_name(format!(".{}.{transfer_id}.part", target_file_name(target))),
            committed: false,
        }
    }

    fn commit(mut self, target: &Path) -> Result<(), String> {
        let backup = target.with_file_name(format!(
            ".{}.{}.backup",
            target_file_name(target),
            crate::ids::new_id()
        ));
        let had_target = target.exists();
        if had_target {
            fs::rename(target, &backup).map_err(|error| {
                format!(
                    "failed to preserve existing '{}': {error}",
                    target.display()
                )
            })?;
        }
        if let Err(error) = fs::rename(&self.path, target) {
            if had_target {
                // 回滚失败意味着原文件只存在于 backup 副本中，必须暴露出来。
                if let Err(rollback_error) = fs::rename(&backup, target) {
                    logging::event("tftp.runtime", "tftp.upload.rollback_failed")
                        .field("path", target.display().to_string())
                        .field("error", rollback_error.to_string())
                        .error();
                }
            }
            return Err(format!(
                "failed to commit uploaded file '{}': {error}",
                target.display()
            ));
        }
        self.committed = true;
        if had_target {
            let _ = fs::remove_file(backup);
        }
        Ok(())
    }
}

impl Drop for PendingUpload {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub(super) async fn serve_session(
    context: SessionContext,
    peer: SocketAddr,
    request: Request,
    mut shutdown_rx: watch::Receiver<bool>,
) -> Result<(), TransferError> {
    let transfer_ip = if context.local_ip.is_unspecified() {
        discover_local_ip(peer).map_err(|error| {
            TransferError::undefined(format!("failed to select TFTP interface: {error}"))
        })?
    } else {
        context.local_ip
    };
    let socket = UdpSocket::bind(SocketAddr::new(transfer_ip, 0))
        .await
        .map_err(|error| {
            TransferError::undefined(format!("failed to bind TFTP transfer socket: {error}"))
        })?;
    logging::event("tftp.runtime", "tftp.session.open")
        .field("peer", peer)
        .maybe_field("transfer_addr", socket.local_addr().ok())
        .info();

    let result = serve_transfer(&context, &socket, peer, request, &mut shutdown_rx).await;
    if let Err(TransferError::Send(code, _)) = &result {
        let _ = send_error(&socket, peer, *code).await;
    }
    result
}

async fn serve_transfer(
    context: &SessionContext,
    socket: &UdpSocket,
    peer: SocketAddr,
    request: Request,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<(), TransferError> {
    let path =
        secure_transfer_path(&context.root, Path::new(&request.filename), request.opcode).await?;
    let name = Path::new(&request.filename)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(&request.filename)
        .to_string();
    let transfer = ResolvedTransfer {
        request,
        path,
        name,
        id: crate::ids::new_id(),
    };
    match transfer.request.opcode {
        Opcode::Read => serve_read(context, socket, peer, transfer, shutdown_rx).await,
        Opcode::Write => serve_write(context, socket, peer, transfer, shutdown_rx).await,
    }
}

async fn serve_read(
    context: &SessionContext,
    socket: &UdpSocket,
    peer: SocketAddr,
    transfer: ResolvedTransfer,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<(), TransferError> {
    let ResolvedTransfer {
        request,
        path,
        name,
        id,
    } = transfer;
    let mut file = File::open(&path)
        .await
        .map_err(|error| path_error("open", &path, error))?;
    let metadata = file
        .metadata()
        .await
        .map_err(|error| io_transfer_error("stat", &path, error))?;
    if !metadata.is_file() {
        return Err(TransferError::access_violation(
            "TFTP requires a regular file",
        ));
    }
    let transfer_size = if request.mode == TransferMode::Octet {
        metadata.len()
    } else if request.options.iter().any(|(key, _)| key == "tsize") {
        // RFC 2349 需要转换后的字节数，仅客户端明确请求时才预扫描。
        tokio::select! {
            _ = shutdown_rx.changed() => return Err(TransferError::Shutdown),
            size = netascii_size(&mut file) => size.map_err(|e| io_transfer_error("read", &path, e))?,
        }
    } else {
        0
    };
    let source = Download::new(file, request.mode);
    let negotiated = negotiate(&request, transfer_size, true);
    let event = FileTransferEvent::new(id, "read", name, peer.to_string(), transfer_size);
    let mut progress = TransferProgress::start(
        event,
        context.emitter.clone(),
        "TFTP transfer task ended before completion",
    );
    let result = match send_oack(socket, peer, &negotiated, shutdown_rx).await {
        Ok(()) => send_file(socket, peer, source, negotiated, &mut progress, shutdown_rx).await,
        Err(error) => Err(error),
    };
    progress.finish(result.as_ref().err().map(ToString::to_string));
    result
}

async fn serve_write(
    context: &SessionContext,
    socket: &UdpSocket,
    peer: SocketAddr,
    transfer: ResolvedTransfer,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<(), TransferError> {
    let ResolvedTransfer {
        request,
        path,
        name,
        id,
    } = transfer;
    let transfer_size = request_tsize(&request);
    let negotiated = negotiate(&request, transfer_size, false);
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|error| {
            TransferError::access_violation(format!(
                "failed to create '{}': {error}",
                parent.display()
            ))
        })?;
    }
    let pending_upload = PendingUpload::new(&path, &id);
    let mut file = File::create(&pending_upload.path).await.map_err(|error| {
        TransferError::access_violation(format!(
            "failed to create temporary upload '{}': {error}",
            pending_upload.path.display()
        ))
    })?;
    let event = FileTransferEvent::new(id, "write", name, peer.to_string(), transfer_size);
    let mut progress = TransferProgress::start(
        event,
        context.emitter.clone(),
        "TFTP transfer task ended before completion",
    );
    // The final ACK promises that the upload succeeded. Delay it until
    // both buffered writes and the rename have completed.
    let result = async {
        let mut target = UploadTarget {
            file: &mut file,
            path: &pending_upload.path,
            mode: request.mode,
        };
        let last_block = receive_file(
            socket,
            peer,
            &mut target,
            negotiated,
            &mut progress,
            shutdown_rx,
        )
        .await?;
        file.flush()
            .await
            .map_err(|error| io_transfer_error("flush", &path, error))?;
        drop(file);
        tokio::task::spawn_blocking(move || pending_upload.commit(&path))
            .await
            .map_err(|error| {
                TransferError::undefined(format!("failed to commit upload task: {error}"))
            })?
            .map_err(TransferError::access_violation)?;
        send_packet(socket, peer, &ack_packet(last_block)).await
    }
    .await;
    progress.finish(result.as_ref().err().map(ToString::to_string));
    result
}

/// One RFC 7440 window of a download: the `source` byte range it covers plus
/// the range of block numbers.  Metadata only — DATA packets are rebuilt
/// from `source` into a reused scratch buffer on every (re)transmission, so
/// the send path performs no per-packet heap allocation.
#[derive(Clone, Copy)]
struct Window {
    offset: usize,
    end: usize,
    first: u16,
    last: u16,
    is_final: bool,
}

impl Window {
    /// Plans the window starting at `offset`/`first`.  A window always holds
    /// at least one block: at end-of-data that block is the short/empty DATA
    /// packet that terminates the transfer (RFC 1350), which also covers
    /// empty files and exact block-size multiples.
    fn plan(
        source_len: usize,
        offset: usize,
        first: u16,
        block_size: usize,
        window_size: usize,
    ) -> Self {
        let available = source_len - offset;
        let capacity = block_size * window_size;
        let end = offset + available.min(capacity);
        let is_final = available < capacity;
        // 文件长度整除分块大小时，还需一个空 DATA 包。
        let count = if is_final {
            available / block_size + 1
        } else {
            window_size
        };
        Self {
            offset,
            end,
            first,
            last: first.wrapping_add(count as u16 - 1),
            is_final,
        }
    }
}

const READ_CHUNK: usize = 32 * 1024;

async fn netascii_size(file: &mut File) -> io::Result<u64> {
    let mut buffer = vec![0; READ_CHUNK];
    let mut size = 0;
    loop {
        let read = file.read(&mut buffer).await?;
        if read == 0 {
            break;
        }
        size += (read + memchr::memchr2_iter(b'\r', b'\n', &buffer[..read]).count()) as u64;
    }
    file.rewind().await?;
    Ok(size)
}

// 只保留当前窗口与少量预读数据。ACK 到达前不读下一个窗口，重发使用相同字节。
struct Download {
    file: BufReader<File>,
    data: Vec<u8>,
    mode: TransferMode,
}

impl Download {
    fn new(file: File, mode: TransferMode) -> Self {
        Self {
            file: BufReader::with_capacity(READ_CHUNK, file),
            data: Vec::new(),
            mode,
        }
    }

    async fn window(
        &mut self,
        previous: Option<Window>,
        options: &Negotiated,
    ) -> io::Result<Window> {
        use tokio::io::AsyncBufReadExt;
        let mut offset = previous.map_or(0, |window| window.end);
        let capacity = options.block_size * options.window_size;
        while self.data.len() - offset < capacity {
            let bytes = self.file.fill_buf().await?;
            if bytes.is_empty() {
                break;
            }
            self.data.drain(..offset);
            offset = 0;
            match self.mode {
                TransferMode::Octet => self.data.extend_from_slice(bytes),
                TransferMode::Netascii => encode_netascii(bytes, &mut self.data),
            }
            let len = bytes.len();
            self.file.consume(len);
        }
        let first = previous.map_or(1, |window| window.last.wrapping_add(1));
        Ok(Window::plan(
            self.data.len(),
            offset,
            first,
            options.block_size,
            options.window_size,
        ))
    }
}

async fn send_file(
    socket: &UdpSocket,
    peer: SocketAddr,
    mut source: Download,
    negotiated: Negotiated,
    progress: &mut TransferProgress,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<(), TransferError> {
    let mut scratch = Vec::with_capacity(4 + negotiated.block_size);
    let mut retries = 0;
    let mut previous = None;
    loop {
        let window = tokio::select! {
            biased;
            _ = shutdown_rx.changed() => return Err(TransferError::Shutdown),
            result = source.window(previous, &negotiated) => result.map_err(|e| {
                TransferError::undefined(format!("failed to read TFTP file: {e}"))
            })?,
        };
        loop {
            send_window(
                socket,
                peer,
                &source.data,
                window,
                negotiated.block_size,
                &mut scratch,
            )
            .await?;
            match wait_for_ack(socket, peer, window.last, negotiated.timeout, shutdown_rx).await? {
                AckOutcome::Acked => {
                    retries = 0;
                    progress.add(window.end - window.offset);
                    if window.is_final {
                        return Ok(());
                    }
                    previous = Some(window);
                    break;
                }
                AckOutcome::Resend => {
                    retries += 1;
                    if retries > TFTP_MAX_RETRIES {
                        return Err(TransferError::Timeout(format!(
                            "timed out waiting for ACK {}",
                            window.last
                        )));
                    }
                }
            }
        }
    }
}

struct UploadTarget<'a> {
    file: &'a mut File,
    path: &'a Path,
    mode: TransferMode,
}

impl UploadTarget<'_> {
    async fn write(&mut self, data: &[u8]) -> Result<(), TransferError> {
        self.file
            .write_all(data)
            .await
            .map_err(|error| io_transfer_error("write", self.path, error))
    }
}

async fn receive_file(
    socket: &UdpSocket,
    peer: SocketAddr,
    target: &mut UploadTarget<'_>,
    negotiated: Negotiated,
    progress: &mut TransferProgress,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<u16, TransferError> {
    // For WRQ an OACK is acknowledged by DATA(1), per RFC 2347 §5.
    let initial = initial_write_packet(&negotiated);
    send_packet(socket, peer, &initial).await?;
    let mut expected = 1u16;
    // Until the first DATA block arrives this is the OACK (or ACK(0) when no
    // options were negotiated); afterwards it becomes the ACK of the last
    // correctly received block, used for retransmits per RFC 1350/7440.
    let mut retry_packet = initial;
    let mut packet = [0u8; MAX_PACKET_SIZE];
    // Netascii blocks decode into this reused buffer; octet blocks are
    // written straight from the receive buffer with no intermediate copy.
    let mut netascii = Vec::new();
    let mut retries = 0;
    let mut in_window = 0usize;
    let mut pending_cr = false;
    loop {
        let Some(size) =
            recv_packet(socket, peer, &mut packet, negotiated.timeout, shutdown_rx).await?
        else {
            retries += 1;
            if retries > TFTP_MAX_RETRIES {
                return Err(TransferError::Timeout(format!(
                    "timed out waiting for DATA {expected}"
                )));
            }
            send_packet(socket, peer, &retry_packet).await?;
            in_window = 0;
            continue;
        };
        let (block, data) = match decode_transfer_packet(&packet[..size]) {
            Ok(TransferPacket::Data { block, payload })
                if payload.len() <= negotiated.block_size =>
            {
                (block, payload)
            }
            Ok(TransferPacket::Error { code, message }) => {
                return Err(TransferError::Peer(format!(
                    "peer sent ERROR {code}: {message}"
                )))
            }
            // Stray ACKs, retransmitted WRQs, undecodable or oversized
            // packets: re-acknowledge the last good state instead of
            // aborting the transfer — the same answer RFC 7440 gives for
            // sequence errors, and what keeps sloppy boot-ROM clients alive.
            _ => {
                send_packet(socket, peer, &retry_packet).await?;
                in_window = 0;
                continue;
            }
        };
        if block == expected {
            retries = 0;
            let raw_len = data.len();
            match target.mode {
                TransferMode::Octet => target.write(data).await?,
                TransferMode::Netascii => {
                    netascii.clear();
                    decode_netascii_into(data, &mut pending_cr, &mut netascii);
                    target.write(&netascii).await?;
                }
            }
            retry_packet.clear();
            retry_packet.extend_from_slice(&ack_packet(block));
            in_window += 1;
            let final_data = raw_len < negotiated.block_size;
            if !final_data && in_window == negotiated.window_size {
                send_packet(socket, peer, &retry_packet).await?;
                in_window = 0;
            }
            progress.add(raw_len);
            if final_data {
                if pending_cr {
                    target.write(b"\r").await?;
                }
                return Ok(block);
            }
            expected = expected.wrapping_add(1);
        } else {
            // RFC 7440: re-acknowledge the last correctly received block for
            // any sequence error.  Before DATA(1) this retransmits the OACK
            // (RFC 2347 §5), not a bare ACK(0).
            send_packet(socket, peer, &retry_packet).await?;
            in_window = 0;
        }
    }
}

/// For RRQ with options the server answers with an OACK and waits for ACK(0)
/// before sending DATA(1) (RFC 2347 §5); without options it starts directly.
async fn send_oack(
    socket: &UdpSocket,
    peer: SocketAddr,
    negotiated: &Negotiated,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<(), TransferError> {
    if negotiated.oack.is_empty() {
        return Ok(());
    }
    let packet = oack_packet(&negotiated.oack);
    let mut retries = 0;
    loop {
        send_packet(socket, peer, &packet).await?;
        match wait_for_ack(socket, peer, 0, negotiated.timeout, shutdown_rx).await? {
            AckOutcome::Acked => return Ok(()),
            AckOutcome::Resend => {
                retries += 1;
                if retries > TFTP_MAX_RETRIES {
                    return Err(TransferError::Timeout(
                        "timed out waiting for OACK acknowledgement".to_string(),
                    ));
                }
            }
        }
    }
}

fn initial_write_packet(negotiated: &Negotiated) -> Vec<u8> {
    if negotiated.oack.is_empty() {
        ack_packet(0).to_vec()
    } else {
        oack_packet(&negotiated.oack)
    }
}

/// (Re)sends every DATA packet of `window`.  UDP `send_to` needs one
/// contiguous buffer per datagram, so each packet is assembled in the reused
/// `scratch` — the single copy the socket API requires, and zero allocation
/// in the steady state.
async fn send_window(
    socket: &UdpSocket,
    peer: SocketAddr,
    source: &[u8],
    window: Window,
    block_size: usize,
    scratch: &mut Vec<u8>,
) -> Result<(), TransferError> {
    let mut offset = window.offset;
    let mut block = window.first;
    loop {
        let take = (window.end - offset).min(block_size);
        scratch.clear();
        scratch.extend_from_slice(&[0, 3]);
        scratch.extend_from_slice(&block.to_be_bytes());
        scratch.extend_from_slice(&source[offset..offset + take]);
        send_packet(socket, peer, scratch).await?;
        if block == window.last {
            return Ok(());
        }
        offset += take;
        block = block.wrapping_add(1);
    }
}

/// The result of waiting for the ACK that completes a window (or the OACK).
enum AckOutcome {
    /// The expected ACK arrived; advance to the next window.
    Acked,
    /// Timeout, a stale ACK, or an unexpected packet: retransmit the window.
    /// Boot-ROM clients are sloppy (some answer an OACK by resending the RRQ
    /// to the new TID), so anything unexpected triggers a resend rather than
    /// aborting the transfer.
    Resend,
}

async fn wait_for_ack(
    socket: &UdpSocket,
    peer: SocketAddr,
    expected: u16,
    timeout_duration: Duration,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<AckOutcome, TransferError> {
    let mut packet = [0u8; MAX_PACKET_SIZE];
    let Some(size) = recv_packet(socket, peer, &mut packet, timeout_duration, shutdown_rx).await?
    else {
        return Ok(AckOutcome::Resend);
    };
    match decode_transfer_packet(&packet[..size]) {
        Ok(TransferPacket::Ack(block)) if block == expected => Ok(AckOutcome::Acked),
        Ok(TransferPacket::Error { code, message }) => Err(TransferError::Peer(format!(
            "peer sent ERROR {code}: {message}"
        ))),
        _ => Ok(AckOutcome::Resend),
    }
}

/// Receives the next packet from the transfer's peer.  Returns `Ok(None)` on
/// timeout so callers can apply their own retransmit policy.  Packets from
/// any other source get ERROR 5 (Unknown transfer ID) per RFC 1350.
async fn recv_packet(
    socket: &UdpSocket,
    peer: SocketAddr,
    packet: &mut [u8],
    timeout_duration: Duration,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<Option<usize>, TransferError> {
    let deadline = Instant::now() + timeout_duration;
    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                debug_assert!(changed.is_err() || *shutdown_rx.borrow());
                return Err(TransferError::Shutdown);
            }
            result = timeout_at(deadline, socket.recv_from(packet)) => match result {
                Ok(Ok((size, sender))) if sender == peer => return Ok(Some(size)),
                Ok(Ok((_, sender))) => { let _ = send_error(socket, sender, 5).await; }
                Ok(Err(error)) => {
                    return Err(TransferError::undefined(format!("socket receive failed: {error}")))
                }
                Err(_) => return Ok(None),
            }
        }
    }
}

async fn send_packet(
    socket: &UdpSocket,
    peer: SocketAddr,
    packet: &[u8],
) -> Result<(), TransferError> {
    socket
        .send_to(packet, peer)
        .await
        .map(|_| ())
        .map_err(|error| TransferError::undefined(format!("failed to send TFTP packet: {error}")))
}

/// Fire-and-forget ERROR packet; failures are irrelevant because the transfer
/// is already terminating.
pub(super) async fn send_error(
    socket: &UdpSocket,
    peer: SocketAddr,
    code: u16,
) -> Result<usize, io::Error> {
    socket
        .send_to(&super::packet::error_packet(code), peer)
        .await
}

fn path_error(action: &str, path: &Path, error: io::Error) -> TransferError {
    let detail = format!("failed to {action} '{}': {error}", path.display());
    match error.kind() {
        io::ErrorKind::NotFound => TransferError::not_found(detail),
        io::ErrorKind::PermissionDenied => TransferError::access_violation(detail),
        io::ErrorKind::InvalidInput | io::ErrorKind::NotADirectory => {
            TransferError::illegal(detail)
        }
        #[cfg(windows)]
        _ if error.raw_os_error() == Some(123) => TransferError::illegal(detail),
        _ => TransferError::undefined(detail),
    }
}

/// Maps a client-supplied filename onto the shared root, rejecting any
/// traversal outside it with RFC 1350 error 2 (Access violation).
///
/// When the target does not exist yet (a write into a new subdirectory), the
/// longest *existing* ancestor prefix is canonicalized instead: only the
/// existing prefix can contain symlinks, so validating it against the root
/// keeps the escape guard intact while still allowing `create_dir_all` in
/// `serve_write` to materialize the remaining components.
async fn secure_transfer_path(
    root: &Path,
    requested: &Path,
    opcode: Opcode,
) -> Result<PathBuf, TransferError> {
    let candidate = root.join(secure_transfer_path_components(requested)?);
    let mut existing = candidate.as_path();
    let mut pending = Vec::new();
    let mut canonical = loop {
        match tokio::fs::canonicalize(existing).await {
            Ok(path) => break path,
            Err(error)
                if opcode == Opcode::Write
                    && error.kind() == io::ErrorKind::NotFound
                    && existing != root =>
            {
                let (Some(name), Some(parent)) = (existing.file_name(), existing.parent()) else {
                    return Err(path_error("resolve", existing, error));
                };
                pending.push(name);
                existing = parent;
            }
            Err(error) => return Err(path_error("resolve", existing, error)),
        }
    };
    canonical.extend(pending.into_iter().rev());
    if canonical.starts_with(root) {
        Ok(canonical)
    } else {
        Err(TransferError::access_violation("Access violation"))
    }
}

fn secure_transfer_path_components(requested: &Path) -> Result<PathBuf, TransferError> {
    let relative = requested
        .strip_prefix("/")
        .or_else(|_| requested.strip_prefix("./"))
        .unwrap_or(requested);
    let mut clean = PathBuf::new();
    for component in relative.components() {
        match component {
            Component::Normal(value) => clean.push(value),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(TransferError::access_violation("Access violation"))
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(TransferError::access_violation("Access violation"));
    }
    Ok(clean)
}

/// Picks the local interface address facing the peer when the server socket
/// is bound to an unspecified address.  Uses a connected probe socket; no
/// traffic is actually sent.
fn discover_local_ip(peer: SocketAddr) -> io::Result<IpAddr> {
    let probe = std::net::UdpSocket::bind(SocketAddr::new(
        match peer.ip() {
            IpAddr::V4(_) => IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED),
            IpAddr::V6(_) => IpAddr::V6(std::net::Ipv6Addr::UNSPECIFIED),
        },
        0,
    ))?;
    probe.connect(peer)?;
    Ok(probe.local_addr()?.ip())
}

#[cfg(test)]
mod tests {
    use std::{fs, path::Path, sync::Arc, time::Duration};

    use tokio::{net::UdpSocket, sync::watch, time::timeout};

    use super::{
        recv_packet, secure_transfer_path, send_window, wait_for_ack, AckOutcome, PendingUpload,
        Window,
    };

    #[cfg(windows)]
    #[test]
    fn invalid_windows_name_is_a_request_error() {
        let error = super::path_error(
            "resolve",
            Path::new("bad?.img"),
            std::io::Error::from_raw_os_error(123),
        );
        assert!(matches!(error, super::TransferError::Send(4, _)));
    }

    #[tokio::test]
    async fn streamed_download_preserves_bytes_and_bounds_read_ahead() {
        use super::{Download, File, Negotiated, TransferMode, READ_CHUNK};
        let path = std::env::temp_dir().join(crate::ids::new_id());
        let raw = b"abc\n\r".repeat(READ_CHUNK * 3);
        fs::write(&path, &raw).unwrap();
        let options = Negotiated {
            block_size: 1468,
            window_size: 7,
            timeout: Duration::from_secs(1),
            oack: vec![],
        };
        for mode in [TransferMode::Octet, TransferMode::Netascii] {
            let mut file = File::open(&path).await.unwrap();
            let expected = if mode == TransferMode::Octet {
                raw.clone()
            } else {
                let encoded = b"abc\r\n\r\0".repeat(READ_CHUNK * 3);
                assert_eq!(
                    super::netascii_size(&mut file).await.unwrap(),
                    encoded.len() as u64
                );
                encoded
            };
            let mut download = Download::new(file, mode);
            let mut previous = None;
            let mut offset = 0;
            let mut first = 1;
            loop {
                let window = download.window(previous, &options).await.unwrap();
                assert_eq!(window.first, first);
                let bytes = &download.data[window.offset..window.end];
                assert_eq!(bytes, &expected[offset..offset + bytes.len()]);
                assert!(
                    download.data.len()
                        <= options.block_size * options.window_size + 2 * READ_CHUNK
                );
                offset += bytes.len();
                if window.is_final {
                    break;
                }
                first = window.last.wrapping_add(1);
                previous = Some(window);
            }
            assert_eq!(offset, expected.len());
        }
        fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn final_ack_waits_for_upload_commit() {
        let server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let peer = client.local_addr().unwrap();
        let (_tx, mut shutdown) = watch::channel(false);
        let path = std::env::temp_dir().join(crate::ids::new_id());
        let mut file = super::File::create(&path).await.unwrap();
        let mut target = super::UploadTarget {
            file: &mut file,
            path: &path,
            mode: super::TransferMode::Octet,
        };
        let event = super::FileTransferEvent::new(
            crate::ids::new_id(),
            "write",
            "test".into(),
            peer.to_string(),
            0,
        );
        let mut progress = super::TransferProgress::start(event, Arc::new(|_| {}), "cancelled");
        let negotiated = super::Negotiated {
            block_size: 512,
            window_size: 1,
            timeout: Duration::from_secs(1),
            oack: Vec::new(),
        };
        client
            .send_to(&[0, 3, 0, 1, 42], server.local_addr().unwrap())
            .await
            .unwrap();
        let block = super::receive_file(
            &server,
            peer,
            &mut target,
            negotiated,
            &mut progress,
            &mut shutdown,
        )
        .await
        .unwrap();
        assert_eq!(block, 1);
        let mut packet = [0; 8];
        let (size, _) = client.recv_from(&mut packet).await.unwrap();
        assert_eq!(&packet[..size], &[0, 4, 0, 0]);
        assert!(
            timeout(Duration::from_millis(50), client.recv_from(&mut packet))
                .await
                .is_err()
        );
        progress.finish(None);
        tokio::io::AsyncWriteExt::flush(&mut file).await.unwrap();
        drop(file);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn window_boundaries_include_empty_final_blocks_and_wrap() {
        for (size, offset, first, end, last, final_block) in [
            (0, 0, 1, 0, 1, true),
            (512, 0, 1, 512, 2, true),
            (1024, 0, u16::MAX, 1024, 0, false),
            (1024, 1024, 3, 1024, 3, true),
            (1124, 1024, 3, 1124, 3, true),
        ] {
            let window = Window::plan(size, offset, first, 512, 2);
            assert_eq!(
                (window.end, window.last, window.is_final),
                (end, last, final_block)
            );
        }
    }

    #[test]
    fn pending_upload_commits_atomically_and_cleans_abandoned_data() {
        let directory = std::env::temp_dir().join(format!("xterm-tftp-{}", crate::ids::new_id()));
        fs::create_dir(&directory).unwrap();
        let target = directory.join("firmware.bin");
        fs::write(&target, b"old").unwrap();

        let committed = PendingUpload::new(&target, "committed");
        fs::write(&committed.path, b"new").unwrap();
        committed.commit(&target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");

        let abandoned_path = {
            let abandoned = PendingUpload::new(&target, "abandoned");
            fs::write(&abandoned.path, b"partial").unwrap();
            abandoned.path.clone()
        };
        assert!(!abandoned_path.exists());

        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn transfer_path_allows_nested_new_directories_inside_root() {
        // Regression: only the immediate parent was canonicalized, so a WRQ
        // into a not-yet-existing subdirectory failed with Access violation
        // before serve_write could create it.
        let root_raw =
            std::env::temp_dir().join(format!("xterm-tftp-path-{}", crate::ids::new_id()));
        fs::create_dir(&root_raw).unwrap();
        // The runtime stores a canonicalized root; mirror that (on Windows
        // canonicalize returns verbatim \\?\ paths).
        let root = fs::canonicalize(&root_raw).unwrap();

        let resolved =
            secure_transfer_path(&root, Path::new("sub/dir/upload.bin"), super::Opcode::Write)
                .await
                .expect("a new nested target inside the root must be accepted");
        assert_eq!(resolved, root.join("sub").join("dir").join("upload.bin"));

        // An existing single-level file keeps resolving to itself.
        let existing_dir = root.join("plain");
        fs::create_dir(&existing_dir).unwrap();
        fs::write(existing_dir.join("file.bin"), b"x").unwrap();
        let resolved =
            secure_transfer_path(&root, Path::new("plain/file.bin"), super::Opcode::Write)
                .await
                .unwrap();
        assert_eq!(resolved, existing_dir.join("file.bin"));

        fs::remove_dir_all(&root_raw).unwrap();
    }

    #[tokio::test]
    async fn transfer_path_rejects_symlink_escape_from_existing_prefix() {
        let root_raw =
            std::env::temp_dir().join(format!("xterm-tftp-link-{}", crate::ids::new_id()));
        let outside_raw =
            std::env::temp_dir().join(format!("xterm-tftp-outside-{}", crate::ids::new_id()));
        fs::create_dir(&root_raw).unwrap();
        fs::create_dir(&outside_raw).unwrap();
        let root = fs::canonicalize(&root_raw).unwrap();

        #[cfg(unix)]
        let link_result = std::os::unix::fs::symlink(&outside_raw, root.join("link"));
        #[cfg(windows)]
        let link_result = std::os::windows::fs::symlink_dir(&outside_raw, root.join("link"));
        if link_result.is_err() {
            // Symlink creation needs elevation/developer mode on Windows.
            fs::remove_dir_all(&root_raw).unwrap();
            fs::remove_dir_all(&outside_raw).unwrap();
            return;
        }

        let result =
            secure_transfer_path(&root, Path::new("link/evil.bin"), super::Opcode::Write).await;
        assert!(
            result.is_err(),
            "a symlink escaping the root must be rejected"
        );

        fs::remove_dir_all(&root_raw).unwrap();
        fs::remove_dir_all(&outside_raw).unwrap();
    }

    #[tokio::test]
    async fn window_sender_sends_all_blocks_and_waits_for_the_last_ack() {
        let server = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let client_addr = client.local_addr().unwrap();
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let sender = server.clone();
        let task = tokio::spawn(async move {
            let window = Window::plan(2, 0, 1, 1, 2);
            let mut scratch = Vec::new();
            send_window(&sender, client_addr, b"ab", window, 1, &mut scratch)
                .await
                .unwrap();
            wait_for_ack(
                &sender,
                client_addr,
                window.last,
                Duration::from_secs(1),
                &mut shutdown_rx,
            )
            .await
        });
        let mut packet = [0u8; 516];
        let (_, source) = timeout(Duration::from_secs(1), client.recv_from(&mut packet))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&packet[..5], &[0, 3, 0, 1, b'a']);
        let (size, _) = timeout(Duration::from_secs(1), client.recv_from(&mut packet))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&packet[..size], &[0, 3, 0, 2, b'b']);
        client.send_to(&[0, 4, 0, 2], source).await.unwrap();
        assert!(matches!(task.await.unwrap().unwrap(), AckOutcome::Acked));
        drop(shutdown_tx);
    }

    #[tokio::test]
    async fn stale_ack_and_unexpected_packets_request_retransmission() {
        let server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let server_addr = server.local_addr().unwrap();
        let (_shutdown_tx, mut shutdown_rx) = watch::channel(false);
        // A stale ACK (not the expected block 2) must not complete the window.
        client.send_to(&[0, 4, 0, 1], server_addr).await.unwrap();
        assert!(matches!(
            wait_for_ack(
                &server,
                client.local_addr().unwrap(),
                2,
                Duration::from_secs(1),
                &mut shutdown_rx,
            )
            .await
            .unwrap(),
            AckOutcome::Resend
        ));
        // Neither does a retransmitted RRQ delivered to the transfer TID
        // (some boot ROMs answer an OACK this way).
        client
            .send_to(
                &[0, 1, b'f', 0, b'o', b'c', b't', b'e', b't', 0],
                server_addr,
            )
            .await
            .unwrap();
        assert!(matches!(
            wait_for_ack(
                &server,
                client.local_addr().unwrap(),
                2,
                Duration::from_secs(1),
                &mut shutdown_rx,
            )
            .await
            .unwrap(),
            AckOutcome::Resend
        ));
    }

    #[tokio::test]
    async fn unknown_transfer_id_receives_error_five() {
        let server = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let intruder = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let server_addr = server.local_addr().unwrap();
        let client_addr = client.local_addr().unwrap();
        let (_shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let receiver = server.clone();
        let task = tokio::spawn(async move {
            let mut packet = [0u8; 516];
            recv_packet(
                &receiver,
                client_addr,
                &mut packet,
                Duration::from_secs(1),
                &mut shutdown_rx,
            )
            .await
        });
        intruder.send_to(&[0, 4, 0, 1], server_addr).await.unwrap();
        let mut error = [0u8; 516];
        let (size, _) = timeout(Duration::from_secs(1), intruder.recv_from(&mut error))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&error[..4], &[0, 5, 0, 5]);
        client.send_to(&[0, 4, 0, 1], server_addr).await.unwrap();
        assert_eq!(task.await.unwrap().unwrap(), Some(4));
        assert!(size >= 5);
    }
}
