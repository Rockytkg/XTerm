use std::{collections::HashMap, net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use russh::{server, Channel, ChannelId};
use russh_sftp::{
    protocol::{
        Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, SftpHandle, SftpString, Status,
        StatusCode,
    },
    server::Handler,
};
use tauri::AppHandle;
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    net::TcpListener,
    sync::{watch, Mutex},
    task::JoinSet,
    time::Instant,
};

use crate::{
    elevated::{self, BindSpec, BoundSocket, ServiceRule},
    file_service::{
        manager::SharedPassword,
        models::{
            await_runtime_task, canonical_shared_dir, emit_file_service_config, emit_file_transfer,
            parse_bind_address, validate_service_config, FileServiceConfig, TransferRegistry,
        },
        password::passwords_equal,
    },
    logging,
    state::AppState,
};

const SFTP_MAX_READ: u32 = 256 * 1024;
const SFTP_TASK_DRAIN_TIMEOUT: Duration = Duration::from_secs(3);
/// read/write requests arrive once per client chunk (typically 32 KiB);
/// emitting a progress event per request would flood the IPC channel on large
/// transfers.  Progress events go out at most once per interval per transfer
/// — the registry still counts every byte, and close/Drop always emit the
/// terminal event, so no accounting or final state is lost.
const SFTP_PROGRESS_INTERVAL: Duration = Duration::from_millis(80);
/// A transient accept error (EMFILE/ENFILE under load) only costs a 100 ms
/// backoff, but a listener failing this many times in a row is dead — its
/// socket is gone and accept can never succeed again.  The loop then gives up
/// so the service is reported as stopped instead of retrying forever.
const SFTP_MAX_ACCEPT_FAILURES: u32 = 50;

pub(crate) struct SftpRuntimeHandle {
    shutdown_tx: watch::Sender<bool>,
    pub(crate) accept_task: tauri::async_runtime::JoinHandle<()>,
}

pub(crate) async fn start_runtime(
    app: AppHandle,
    state: &AppState,
    config: &FileServiceConfig,
    password: SharedPassword,
) -> Result<SftpRuntimeHandle, String> {
    validate_service_config("SFTP", config)?;
    let host_keys = load_or_create_host_keys(state).await?;
    let shared_dir = canonical_shared_dir("SFTP", &config.shared_dir).await?;
    let bind_addr = parse_bind_address("SFTP", &config.bind_ip, config.port)?;
    let raw_listener = elevated::bind_service_sockets(
        ServiceRule {
            prefix: "XTerm SFTP",
            action: "sftp.firewall.allow",
            protocol: crate::firewall::FirewallProtocol::Tcp,
            ports: vec![config.port],
            all_udp: false,
        },
        vec![BindSpec::tcp(bind_addr)],
        None,
    )
    .await?
    .into_iter()
    .next()
    .ok_or_else(|| "The SFTP listener was not created.".to_string())?;
    let listener = match raw_listener {
        BoundSocket::Tcp(listener) => TcpListener::from_std(listener)
            .map_err(|error| format!("failed to prepare SFTP server socket: {error}"))?,
        BoundSocket::Udp(_) => return Err("The SFTP listener protocol was invalid.".to_string()),
    };
    let preferred = crate::ssh_algorithms::preferred(false);
    let mut server_config = server::Config {
        auth_rejection_time: Duration::from_secs(1),
        auth_rejection_time_initial: Some(Duration::from_millis(100)),
        keys: host_keys,
        preferred,
        ..Default::default()
    };
    server_config.inactivity_timeout = Some(Duration::from_secs(300));

    let shared = TransferRegistry::new();
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let context = SftpServerContext {
        root: shared_dir,
        username: config.username.clone(),
        password,
        app: app.clone(),
        shared,
    };
    let task_app = app.clone();
    let stopped_config = config.clone();
    let accept_task = tauri::async_runtime::spawn(async move {
        // A failed accept loop means the listener is gone; re-emit the config
        // (emit_file_service_config forces running=false) so the UI reflects
        // that the service is no longer running.
        if accept_loop(listener, Arc::new(server_config), context, shutdown_rx).await {
            emit_file_service_config(&task_app, stopped_config);
        }
    });

    logging::event("sftp.runtime", "sftp.start.success")
        .field("bind_addr", bind_addr)
        .field("shared_dir", &config.shared_dir)
        .info();
    Ok(SftpRuntimeHandle {
        shutdown_tx,
        accept_task,
    })
}

pub(crate) async fn stop_runtime(runtime: SftpRuntimeHandle, port: u16) -> Result<(), String> {
    let _ = runtime.shutdown_tx.send(true);
    let task_result =
        await_runtime_task("SFTP", SFTP_TASK_DRAIN_TIMEOUT, runtime.accept_task).await;
    let firewall_result = crate::firewall::remove_service_port_rule(
        "XTerm SFTP",
        "sftp.firewall.remove",
        port,
        crate::firewall::FirewallProtocol::Tcp,
    )
    .await
    .map_err(|error| error.user_message.clone());
    task_result?;
    firewall_result?;
    logging::event("sftp.runtime", "sftp.stop.success")
        .field("port", port)
        .info();
    Ok(())
}

#[derive(Clone)]
struct SftpServerContext {
    root: PathBuf,
    username: String,
    password: SharedPassword,
    app: AppHandle,
    shared: Arc<TransferRegistry>,
}

/// Returns true when the loop ended because the listener kept failing
/// (as opposed to a requested shutdown).
async fn accept_loop(
    listener: TcpListener,
    config: Arc<server::Config>,
    context: SftpServerContext,
    mut shutdown_rx: watch::Receiver<bool>,
) -> bool {
    let mut connections = JoinSet::new();
    let mut failed = false;
    let mut consecutive_failures = 0u32;
    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() { break; }
            }
            accepted = listener.accept() => {
                let (stream, peer) = match accepted {
                    Ok(connection) => connection,
                    Err(error) => {
                        logging::event("sftp.runtime", "sftp.accept.failed")
                            .field("error", error.to_string())
                            .warn();
                        consecutive_failures += 1;
                        if consecutive_failures >= SFTP_MAX_ACCEPT_FAILURES {
                            // The listener has failed continuously across the
                            // whole backoff window; it cannot recover, so stop
                            // instead of spinning at the retry interval forever.
                            failed = true;
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                };
                consecutive_failures = 0;
                let handler = SshSession::new(
                    context.root.clone(),
                    context.username.clone(),
                    context.password.clone(),
                    context.app.clone(),
                    context.shared.clone(),
                    peer,
                );
                let config = config.clone();
                connections.spawn(async move {
                    if let Err(error) = server::run_stream(config, stream, handler).await {
                        logging::event("sftp.runtime", "sftp.connection.failed")
                            .field("peer", peer)
                            .field("error", error.to_string())
                        .debug();
                    }
                });
            }
            completed = connections.join_next(), if !connections.is_empty() => {
                if let Some(Err(error)) = completed {
                    logging::event("sftp.runtime", "sftp.connection.task_failed")
                        .field("error", error.to_string())
                        .warn();
                }
            }
        }
    }
    connections.abort_all();
    while connections.join_next().await.is_some() {}
    failed
}

#[derive(Clone)]
struct SshSession {
    root: PathBuf,
    username: String,
    password: SharedPassword,
    app: AppHandle,
    shared: Arc<TransferRegistry>,
    peer: SocketAddr,
    channels: Arc<Mutex<HashMap<ChannelId, Channel<server::Msg>>>>,
}

impl SshSession {
    fn new(
        root: PathBuf,
        username: String,
        password: SharedPassword,
        app: AppHandle,
        shared: Arc<TransferRegistry>,
        peer: SocketAddr,
    ) -> Self {
        Self {
            root,
            username,
            password,
            app,
            shared,
            peer,
            channels: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

impl server::Server for SshSession {
    type Handler = Self;

    fn new_client(&mut self, _: Option<SocketAddr>) -> Self::Handler {
        self.clone()
    }
}

impl server::Handler for SshSession {
    type Error = anyhow::Error;

    async fn auth_password(
        &mut self,
        user: &str,
        password: &str,
    ) -> Result<server::Auth, Self::Error> {
        let expected = self.password.read().clone();
        if user == self.username && passwords_equal(password, &expected) {
            Ok(server::Auth::Accept)
        } else {
            // 审计拒绝事件：只记用户名与来源地址，绝不记口令。
            logging::event("sftp.runtime", "sftp.auth.rejected")
                .field("username", user)
                .field("peer", self.peer.to_string())
                .info();
            Ok(server::Auth::Reject {
                proceed_with_methods: None,
                partial_success: false,
            })
        }
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.channels.lock().await.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }

    async fn subsystem_request(
        &mut self,
        channel_id: ChannelId,
        name: &str,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if name != "sftp" {
            session.channel_failure(channel_id)?;
            return Ok(());
        }
        let channel = self
            .channels
            .lock()
            .await
            .remove(&channel_id)
            .ok_or_else(|| anyhow::anyhow!("SFTP channel not found"))?;
        session.channel_success(channel_id)?;
        let handler = SftpSession::new(
            self.root.clone(),
            self.app.clone(),
            self.shared.clone(),
            self.peer,
        );
        russh_sftp::server::run(channel.into_stream(), handler).await;
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        session.close(channel)?;
        Ok(())
    }
}

struct FileHandle {
    file: fs::File,
    position: Option<u64>,
    flags: OpenFlags,
    transfer_id: String,
    last_progress_emit: Instant,
}

impl FileHandle {
    async fn open(path: &std::path::Path, flags: OpenFlags) -> Result<Self, StatusCode> {
        let options = std::fs::OpenOptions::from(flags);
        let file = fs::OpenOptions::from(options)
            .open(path)
            .await
            .map_err(|error| match error.kind() {
                std::io::ErrorKind::NotFound => StatusCode::NoSuchFile,
                std::io::ErrorKind::PermissionDenied => StatusCode::PermissionDenied,
                _ => StatusCode::Failure,
            })?;
        Ok(Self {
            file,
            position: Some(0),
            flags,
            transfer_id: crate::ids::new_id(),
            last_progress_emit: Instant::now(),
        })
    }

    async fn seek_to(&mut self, offset: u64) -> Result<(), StatusCode> {
        // Leave position unknown on I/O failure or append.
        if self.position.take() != Some(offset) {
            self.file
                .seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(|_| StatusCode::Failure)?;
        }
        Ok(())
    }

    async fn write_at(&mut self, offset: u64, data: &[u8]) -> Result<(), StatusCode> {
        if !self.flags.intersects(OpenFlags::WRITE | OpenFlags::APPEND) {
            return Err(StatusCode::PermissionDenied);
        }
        let append = self.flags.contains(OpenFlags::APPEND);
        if append {
            self.position = None;
        } else {
            self.seek_to(offset).await?;
        }
        self.file.write_all(data).await.map_err(|_| StatusCode::Failure)?;
        // Tokio can defer the last write error until flush.
        self.file.flush().await.map_err(|_| StatusCode::Failure)?;
        if !append {
            self.position = offset.checked_add(data.len() as u64);
        }
        Ok(())
    }


    /// Progress events are throttled to one per interval per transfer; byte
    /// accounting happens in the registry regardless, and the terminal event
    /// (close/Drop) bypasses this gate entirely.
    fn progress_emit_due(&mut self) -> bool {
        if self.last_progress_emit.elapsed() < SFTP_PROGRESS_INTERVAL {
            return false;
        }
        self.last_progress_emit = Instant::now();
        true
    }
}

struct SftpSession {
    root: PathBuf,
    app: AppHandle,
    shared: Arc<TransferRegistry>,
    peer: SocketAddr,
    handles: HashMap<String, FileHandle>,
    dirs: HashMap<String, fs::ReadDir>,
    next_handle: u64,
}

impl Drop for SftpSession {
    fn drop(&mut self) {
        for file_handle in self.handles.values() {
            if let Some(event) = self.shared.finish_transfer(
                &file_handle.transfer_id,
                Some("SFTP connection closed before the transfer completed".to_string()),
            ) {
                emit_file_transfer(&self.app, event);
            }
        }
    }
}

impl SftpSession {
    fn new(root: PathBuf, app: AppHandle, shared: Arc<TransferRegistry>, peer: SocketAddr) -> Self {
        Self {
            root,
            app,
            shared,
            peer,
            handles: HashMap::new(),
            dirs: HashMap::new(),
            next_handle: 1,
        }
    }

    fn handle(&mut self, prefix: &str) -> String {
        let value = format!("{prefix}-{}", self.next_handle);
        self.next_handle += 1;
        value
    }

    fn resolve(&self, path: &str) -> Result<PathBuf, StatusCode> {
        let relative = path.trim_start_matches('/');
        let candidate = self.root.join(relative);
        if relative.split('/').any(|part| part == "..") {
            return Err(StatusCode::PermissionDenied);
        }
        Ok(candidate)
    }

    async fn secure_path(&self, path: &str) -> Result<PathBuf, StatusCode> {
        let candidate = self.resolve(path)?;
        let canonical = match fs::canonicalize(&candidate).await {
            Ok(path) => path,
            Err(_) => {
                let parent = candidate.parent().ok_or(StatusCode::PermissionDenied)?;
                let parent = fs::canonicalize(parent)
                    .await
                    .map_err(|_| StatusCode::PermissionDenied)?;
                parent.join(candidate.file_name().ok_or(StatusCode::PermissionDenied)?)
            }
        };
        if !canonical.starts_with(&self.root) {
            return Err(StatusCode::PermissionDenied);
        }
        Ok(canonical)
    }

    fn attrs(metadata: &std::fs::Metadata) -> FileAttributes {
        // russh-sftp 3.0 起 Default 改为全省略，dummy() 才是原先的缺省填充值。
        let mut attrs = FileAttributes {
            size: Some(metadata.len()),
            ..FileAttributes::dummy()
        };
        attrs.set_dir(metadata.is_dir());
        attrs.set_regular(metadata.is_file());
        attrs
    }

    fn status(id: u32, code: StatusCode, message: &str) -> Status {
        Status {
            id,
            status_code: code,
            error_message: message.to_string(),
            language_tag: "en-US".to_string(),
        }
    }
}

impl Handler for SftpSession {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn open(
        &mut self,
        _id: u32,
        filename: SftpString,
        pflags: OpenFlags,
        _attrs: FileAttributes,
    ) -> Result<Handle, Self::Error> {
        let filename = String::from_utf8_lossy(filename.as_bytes()).into_owned();
        let writable = pflags.contains(OpenFlags::WRITE) || pflags.contains(OpenFlags::APPEND);
        let path = self.secure_path(&filename).await?;
        let metadata = fs::metadata(&path).await.ok();
        if !writable && !metadata.as_ref().is_some_and(|value| value.is_file()) {
            return Err(StatusCode::NoSuchFile);
        }
        if writable && metadata.as_ref().is_some_and(|value| value.is_dir()) {
            return Err(StatusCode::Failure);
        }
        let file_handle = FileHandle::open(&path, pflags).await?;
        let handle = self.handle("file");
        let transfer_id = &file_handle.transfer_id;
        self.shared.start_transfer(
            transfer_id,
            if writable { "write" } else { "read" },
            &filename,
            &self.peer.to_string(),
            metadata.as_ref().map_or(0, std::fs::Metadata::len),
        );
        if let Some(event) = self.shared.transfer_event(transfer_id, false, None) {
            emit_file_transfer(&self.app, event);
        }
        self.handles.insert(handle.clone(), file_handle);
        Ok(Handle {
            id: _id,
            handle: handle.into(),
        })
    }

    async fn read(
        &mut self,
        id: u32,
        handle: SftpHandle,
        offset: u64,
        len: u32,
    ) -> Result<Data, Self::Error> {
        let handle = String::from_utf8_lossy(handle.as_bytes()).into_owned();
        let file_handle = self.handles.get_mut(&handle).ok_or(StatusCode::Failure)?;
        if !file_handle.flags.contains(OpenFlags::READ) {
            return Err(StatusCode::PermissionDenied);
        }
        file_handle.seek_to(offset).await?;
        let mut data = vec![0; len.min(SFTP_MAX_READ) as usize];
        let size = file_handle
            .file
            .read(&mut data)
            .await
            .map_err(|_| StatusCode::Failure)?;
        file_handle.position = offset.checked_add(size as u64);
        data.truncate(size);
        if size == 0 {
            return Err(StatusCode::Eof);
        }
        if let Some(event) = self
            .shared
            .record_progress(&file_handle.transfer_id, size as u64)
        {
            if file_handle.progress_emit_due() {
                emit_file_transfer(&self.app, event);
            }
        }
        Ok(Data { id, data })
    }

    async fn write(
        &mut self,
        id: u32,
        handle: SftpHandle,
        offset: u64,
        data: Vec<u8>,
    ) -> Result<Status, Self::Error> {
        let handle = String::from_utf8_lossy(handle.as_bytes()).into_owned();
        let file_handle = self.handles.get_mut(&handle).ok_or(StatusCode::Failure)?;
        file_handle.write_at(offset, &data).await?;
        if let Some(event) = self
            .shared
            .record_progress(&file_handle.transfer_id, data.len() as u64)
        {
            if file_handle.progress_emit_due() {
                emit_file_transfer(&self.app, event);
            }
        }
        Ok(Self::status(id, StatusCode::Ok, "Ok"))
    }

    async fn close(&mut self, id: u32, handle: SftpHandle) -> Result<Status, Self::Error> {
        let handle = String::from_utf8_lossy(handle.as_bytes()).into_owned();
        if let Some(file_handle) = self.handles.remove(&handle) {
            if let Some(event) = self.shared.finish_transfer(&file_handle.transfer_id, None) {
                emit_file_transfer(&self.app, event);
            }
        }
        self.dirs.remove(&handle);
        Ok(Self::status(id, StatusCode::Ok, "Ok"))
    }

    async fn fstat(&mut self, id: u32, handle: SftpHandle) -> Result<Attrs, Self::Error> {
        let handle = String::from_utf8_lossy(handle.as_bytes());
        let file = self.handles.get(handle.as_ref()).ok_or(StatusCode::Failure)?;
        let metadata = file.file.metadata().await.map_err(|_| StatusCode::Failure)?;
        Ok(Attrs {
            id,
            attrs: Self::attrs(&metadata),
        })
    }

    async fn stat(&mut self, id: u32, path: SftpString) -> Result<Attrs, Self::Error> {
        let path = String::from_utf8_lossy(path.as_bytes()).into_owned();
        let path = self.secure_path(&path).await?;
        let metadata = fs::metadata(path)
            .await
            .map_err(|_| StatusCode::NoSuchFile)?;
        Ok(Attrs {
            id,
            attrs: Self::attrs(&metadata),
        })
    }

    async fn lstat(&mut self, id: u32, path: SftpString) -> Result<Attrs, Self::Error> {
        self.stat(id, path).await
    }

    async fn realpath(&mut self, id: u32, path: SftpString) -> Result<Name, Self::Error> {
        let path = String::from_utf8_lossy(path.as_bytes()).into_owned();
        let normalized = if path.trim().is_empty() {
            "/".to_string()
        } else {
            format!("/{}", path.trim_start_matches('/'))
        };
        Ok(Name {
            id,
            files: vec![File::dummy(normalized)],
        })
    }

    async fn opendir(&mut self, id: u32, path: SftpString) -> Result<Handle, Self::Error> {
        let path = String::from_utf8_lossy(path.as_bytes()).into_owned();
        let path = self.secure_path(&path).await?;
        let entries = fs::read_dir(path).await.map_err(|_| StatusCode::Failure)?;
        let handle = self.handle("dir");
        self.dirs.insert(handle.clone(), entries);
        Ok(Handle {
            id,
            handle: handle.into(),
        })
    }

    async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, Self::Error> {
        let handle = String::from_utf8_lossy(handle.as_bytes()).into_owned();
        let entries = self.dirs.get_mut(&handle).ok_or(StatusCode::Failure)?;
        Self::read_page(id, entries).await
    }
}

impl SftpSession {
    async fn read_page(id: u32, entries: &mut fs::ReadDir) -> Result<Name, StatusCode> {
        let mut files = Vec::new();
        while files.len() < 64 {
            let Some(entry) = entries.next_entry().await.map_err(|_| StatusCode::Failure)? else {
                break;
            };
            let metadata = entry.metadata().await.map_err(|_| StatusCode::Failure)?;
            files.push(File::new(
                entry.file_name().to_string_lossy().into_owned(),
                Self::attrs(&metadata),
            ));
        }
        if files.is_empty() {
            return Err(StatusCode::Eof);
        }
        Ok(Name { id, files })
    }
}

async fn load_or_create_host_keys(
    state: &AppState,
) -> Result<Vec<russh::keys::PrivateKey>, String> {
    // Host keys are the server's stable device fingerprint: keep them in the
    // startup data dir so hot-replaced path settings do not silently
    // regenerate them (changing the fingerprint) before restart.
    let data_dir = state.startup_paths().data_dir().to_path_buf();
    let path = data_dir.join("sftp_host_key");
    let rsa_path = data_dir.join("sftp_host_key_rsa");
    let mut keys = Vec::new();
    if let Ok(raw) = fs::read(&path).await {
        keys.push(
            russh::keys::PrivateKey::from_openssh(raw)
                .map_err(|error| format!("failed to parse persisted SFTP host key: {error}"))?,
        );
    } else {
        let key = russh::keys::PrivateKey::random(
            &mut rand::rng(),
            russh::keys::ssh_key::Algorithm::Ed25519,
        )
        .map_err(|error| format!("failed to generate SFTP host key: {error}"))?;
        let pem = key
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .map_err(|error| format!("failed to encode SFTP host key: {error}"))?;
        fs::write(&path, pem.as_bytes())
            .await
            .map_err(|error| format!("failed to persist SFTP host key: {error}"))?;
        restrict_key_permissions(&path).await;
        keys.push(key);
    }
    if let Ok(raw) = fs::read(&rsa_path).await {
        keys.push(
            russh::keys::PrivateKey::from_openssh(raw)
                .map_err(|error| format!("failed to parse persisted RSA host key: {error}"))?,
        );
    } else {
        let key = russh::keys::PrivateKey::random(
            &mut rand::rng(),
            russh::keys::ssh_key::Algorithm::Rsa { hash: None },
        )
        .map_err(|error| format!("failed to generate RSA host key: {error}"))?;
        let pem = key
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .map_err(|error| format!("failed to encode RSA host key: {error}"))?;
        fs::write(&rsa_path, pem.as_bytes())
            .await
            .map_err(|error| format!("failed to persist RSA host key: {error}"))?;
        restrict_key_permissions(&rsa_path).await;
        keys.push(key);
    }
    Ok(keys)
}

/// Host keys are private key material: on Unix they must not be readable by
/// other users (`fs::write` creates them 0644). Failure is only logged —
/// refusing to start over chmod would break hosts whose filesystem does not
/// support Unix permissions.
#[cfg(unix)]
async fn restrict_key_permissions(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;

    if let Err(error) = fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await {
        logging::event("sftp.runtime", "sftp.host_key.permissions_failed")
            .field("path", path.display().to_string())
            .field("error", error.to_string())
            .warn();
    }
}

#[cfg(not(unix))]
async fn restrict_key_permissions(_path: &std::path::Path) {}

#[cfg(test)]
mod tests {
    use super::{FileHandle, Instant, OpenFlags, SFTP_PROGRESS_INTERVAL};

    #[tokio::test]
    async fn directory_pages_resume_until_eof() {
        let path = std::env::temp_dir().join(crate::ids::new_id());
        std::fs::create_dir(&path).unwrap();
        for index in 0..65 {
            std::fs::write(path.join(index.to_string()), []).unwrap();
        }
        let mut entries = tokio::fs::read_dir(&path).await.unwrap();
        for expected in [64, 1] {
            let page = super::SftpSession::read_page(1, &mut entries).await.unwrap();
            assert_eq!(page.files.len(), expected);
        }
        assert!(matches!(
            super::SftpSession::read_page(1, &mut entries).await,
            Err(super::StatusCode::Eof)
        ));
        drop(entries);
        std::fs::remove_dir_all(path).unwrap();
    }

    #[tokio::test]
    async fn create_append_and_exclusive_open() {
        let path = std::env::temp_dir().join(crate::ids::new_id());
        let flags = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE;
        let mut handle = FileHandle::open(&path, flags).await.unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
        assert!(FileHandle::open(&path, flags).await.is_err());
        handle.write_at(0, b"abc").await.unwrap();
        handle.write_at(1, b"B").await.unwrap();
        drop(handle);
        let mut handle = FileHandle::open(&path, OpenFlags::APPEND).await.unwrap();
        handle.write_at(0, b"d").await.unwrap();
        drop(handle);
        assert_eq!(std::fs::read(&path).unwrap(), b"aBcd");
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn progress_events_are_throttled_per_transfer() {
        let mut handle = FileHandle::open(&std::env::current_exe().unwrap(), OpenFlags::READ)
            .await
            .unwrap();
        handle.last_progress_emit = Instant::now();
        // The start event is emitted by `open`, so the first chunk inside the
        // interval must not emit again.
        assert!(!handle.progress_emit_due());
        handle.last_progress_emit = Instant::now() - SFTP_PROGRESS_INTERVAL;
        assert!(handle.progress_emit_due());
        // Firing re-arms the gate: the next chunk is throttled again.
        assert!(!handle.progress_emit_due());
    }
}
