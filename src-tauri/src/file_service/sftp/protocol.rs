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
    sync::watch,
};

use crate::{
    file_service::{
        listener,
        manager::SharedPassword,
        models::{FileServicePublicConfig, FileTransferEvent},
        password::passwords_equal,
        runtime::Runtime,
        transfer::{self, TransferEmitter, TransferProgress},
        FileServiceProtocol,
    },
    logging,
    state::AppState,
};

const SFTP_MAX_READ: u32 = 256 * 1024;

pub(crate) async fn start_runtime(
    app: AppHandle,
    state: &AppState,
    config: FileServicePublicConfig,
    root: PathBuf,
    bind_addr: SocketAddr,
    password: SharedPassword,
) -> Result<Runtime, String> {
    let host_keys = load_or_create_host_keys(state).await?;
    let protocol = FileServiceProtocol::Sftp;
    let listener = protocol.bind_tcp(bind_addr).await?;
    let preferred = crate::ssh_algorithms::preferred(false);
    let server_config = Arc::new(server::Config {
        inactivity_timeout: Some(Duration::from_secs(300)),
        auth_rejection_time: Duration::from_secs(1),
        auth_rejection_time_initial: Some(Duration::from_millis(100)),
        keys: host_keys,
        preferred,
        ..Default::default()
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let context = Arc::new(SftpServerContext {
        root,
        username: config.username.clone(),
        password,
        emit: transfer::emitter(app.clone()),
    });
    let worker = listener::start(
        "sftp.runtime",
        listener,
        shutdown_rx,
        move |stream, peer| {
            let config = server_config.clone();
            let handler = SshSession {
                context: context.clone(),
                peer,
                channels: HashMap::new(),
            };
            async move {
                // run_stream 只完成握手，必须继续等待后台会话才能正确计算并发数。
                let session = server::run_stream(config, stream, handler)
                    .await
                    .map_err(|e| e.to_string())?;
                session.await.map_err(|e| e.to_string())
            }
        },
    )
    .await;
    Runtime::tcp(app, config, protocol, shutdown_tx, worker).await
}

struct SftpServerContext {
    root: PathBuf,
    username: String,
    password: SharedPassword,
    emit: TransferEmitter,
}

struct SshSession {
    context: Arc<SftpServerContext>,
    peer: SocketAddr,
    channels: HashMap<ChannelId, Channel<server::Msg>>,
}

impl server::Handler for SshSession {
    type Error = russh::Error;

    async fn auth_password(
        &mut self,
        user: &str,
        password: &str,
    ) -> Result<server::Auth, Self::Error> {
        if user == self.context.username && passwords_equal(password, &self.context.password.read())
        {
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
        self.channels.insert(channel.id(), channel);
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
        let Some(channel) = self.channels.remove(&channel_id) else {
            session.channel_failure(channel_id)?;
            return Ok(());
        };
        session.channel_success(channel_id)?;
        let handler = SftpSession::new(self.context.clone(), self.peer);
        russh_sftp::server::run(channel.into_stream(), handler).await;
        Ok(())
    }

    async fn channel_close(
        &mut self,
        channel: ChannelId,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.channels.remove(&channel);
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.channels.remove(&channel);
        session.close(channel)?;
        Ok(())
    }
}

struct FileHandle {
    file: fs::File,
    position: Option<u64>,
    flags: OpenFlags,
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
        self.file
            .write_all(data)
            .await
            .map_err(|_| StatusCode::Failure)?;
        // Tokio can defer the last write error until flush.
        self.file.flush().await.map_err(|_| StatusCode::Failure)?;
        if !append {
            self.position = offset.checked_add(data.len() as u64);
        }
        Ok(())
    }
}

struct SftpSession {
    context: Arc<SftpServerContext>,
    peer: SocketAddr,
    handles: HashMap<SftpHandle, (FileHandle, TransferProgress)>,
    dirs: HashMap<SftpHandle, fs::ReadDir>,
    next_handle: u64,
}

impl SftpSession {
    fn new(context: Arc<SftpServerContext>, peer: SocketAddr) -> Self {
        Self {
            context,
            peer,
            handles: HashMap::new(),
            dirs: HashMap::new(),
            next_handle: 1,
        }
    }

    fn handle(&mut self, prefix: &str) -> SftpHandle {
        let value = format!("{prefix}-{}", self.next_handle);
        self.next_handle += 1;
        value.into()
    }

    fn resolve(&self, path: &str) -> Result<PathBuf, StatusCode> {
        let relative = path.trim_start_matches('/');
        let candidate = self.context.root.join(relative);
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
        if !canonical.starts_with(&self.context.root) {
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
        id: u32,
        filename: SftpString,
        pflags: OpenFlags,
        _attrs: FileAttributes,
    ) -> Result<Handle, Self::Error> {
        let filename = String::from_utf8_lossy(filename.as_bytes()).into_owned();
        let writable = pflags.intersects(OpenFlags::WRITE | OpenFlags::APPEND);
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
        let event = FileTransferEvent::new(
            crate::ids::new_id(),
            if writable { "write" } else { "read" },
            filename,
            self.peer.to_string(),
            metadata.as_ref().map_or(0, std::fs::Metadata::len),
        );
        let progress = TransferProgress::start(
            event,
            self.context.emit.clone(),
            "SFTP connection closed before the transfer completed",
        );
        self.handles.insert(handle.clone(), (file_handle, progress));
        Ok(Handle { id, handle })
    }

    async fn read(
        &mut self,
        id: u32,
        handle: SftpHandle,
        offset: u64,
        len: u32,
    ) -> Result<Data, Self::Error> {
        let (file_handle, progress) = self.handles.get_mut(&handle).ok_or(StatusCode::Failure)?;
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
        progress.add(size);
        Ok(Data { id, data })
    }

    async fn write(
        &mut self,
        id: u32,
        handle: SftpHandle,
        offset: u64,
        data: Vec<u8>,
    ) -> Result<Status, Self::Error> {
        let (file_handle, progress) = self.handles.get_mut(&handle).ok_or(StatusCode::Failure)?;
        file_handle.write_at(offset, &data).await?;
        progress.add(data.len());
        Ok(Self::status(id, StatusCode::Ok, "Ok"))
    }

    async fn close(&mut self, id: u32, handle: SftpHandle) -> Result<Status, Self::Error> {
        if let Some((_, progress)) = self.handles.remove(&handle) {
            progress.finish(None);
        } else {
            self.dirs.remove(&handle);
        }
        Ok(Self::status(id, StatusCode::Ok, "Ok"))
    }

    async fn fstat(&mut self, id: u32, handle: SftpHandle) -> Result<Attrs, Self::Error> {
        let (file, _) = self.handles.get(&handle).ok_or(StatusCode::Failure)?;
        let metadata = file
            .file
            .metadata()
            .await
            .map_err(|_| StatusCode::Failure)?;
        Ok(Attrs {
            id,
            attrs: Self::attrs(&metadata),
        })
    }

    async fn stat(&mut self, id: u32, path: SftpString) -> Result<Attrs, Self::Error> {
        let path = String::from_utf8_lossy(path.as_bytes());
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
        let path = String::from_utf8_lossy(path.as_bytes());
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
        let path = String::from_utf8_lossy(path.as_bytes());
        let path = self.secure_path(&path).await?;
        let entries = fs::read_dir(path).await.map_err(|_| StatusCode::Failure)?;
        let handle = self.handle("dir");
        self.dirs.insert(handle.clone(), entries);
        Ok(Handle { id, handle })
    }

    async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, Self::Error> {
        let entries = self.dirs.get_mut(&handle).ok_or(StatusCode::Failure)?;
        Self::read_page(id, entries).await
    }
}

impl SftpSession {
    async fn read_page(id: u32, entries: &mut fs::ReadDir) -> Result<Name, StatusCode> {
        let mut files = Vec::new();
        while files.len() < 64 {
            let Some(entry) = entries
                .next_entry()
                .await
                .map_err(|_| StatusCode::Failure)?
            else {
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
    // 首次生成 RSA 密钥耗时较长，解析和文件 I/O 一并放到阻塞池。
    tokio::task::spawn_blocking(move || {
        use russh::keys::ssh_key::Algorithm;
        Ok(vec![
            host_key(&data_dir.join("sftp_host_key"), Algorithm::Ed25519)?,
            host_key(
                &data_dir.join("sftp_host_key_rsa"),
                Algorithm::Rsa { hash: None },
            )?,
        ])
    })
    .await
    .map_err(|error| error.to_string())?
}

fn host_key(
    path: &std::path::Path,
    algorithm: russh::keys::ssh_key::Algorithm,
) -> Result<russh::keys::PrivateKey, String> {
    use russh::keys::{ssh_key::LineEnding, PrivateKey};
    use std::io::{ErrorKind, Write};
    match std::fs::read(path) {
        Ok(raw) => {
            return PrivateKey::from_openssh(raw).map_err(|error| {
                format!("failed to parse SFTP host key {}: {error}", path.display())
            })
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "failed to read SFTP host key {}: {error}",
                path.display()
            ))
        }
    }
    let key = PrivateKey::random(&mut rand::rng(), algorithm)
        .map_err(|error| format!("failed to generate SFTP host key: {error}"))?;
    let pem = key
        .to_openssh(LineEnding::LF)
        .map_err(|error| format!("failed to encode SFTP host key: {error}"))?;
    // 只允许新建，避免覆盖并发创建的指纹。Unix 在创建时就限制权限。
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|error| format!("failed to create SFTP host key {}: {error}", path.display()))?;
    if let Err(error) = file.write_all(pem.as_bytes()).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(format!(
            "failed to persist SFTP host key {}: {error}",
            path.display()
        ));
    }
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::{FileHandle, OpenFlags};

    #[test]
    fn host_key_is_stable_and_invalid_keys_are_preserved() {
        use russh::keys::ssh_key::Algorithm;
        let path = std::env::temp_dir().join(crate::ids::new_id());
        let first = super::host_key(&path, Algorithm::Ed25519).unwrap();
        let second = super::host_key(&path, Algorithm::Ed25519).unwrap();
        assert_eq!(first.public_key(), second.public_key());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o077,
                0
            );
        }
        std::fs::write(&path, b"invalid").unwrap();
        assert!(super::host_key(&path, Algorithm::Ed25519).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"invalid");
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn directory_pages_resume_until_eof() {
        let path = std::env::temp_dir().join(crate::ids::new_id());
        std::fs::create_dir(&path).unwrap();
        for index in 0..65 {
            std::fs::write(path.join(index.to_string()), []).unwrap();
        }
        let mut entries = tokio::fs::read_dir(&path).await.unwrap();
        for expected in [64, 1] {
            let page = super::SftpSession::read_page(1, &mut entries)
                .await
                .unwrap();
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
    async fn close_and_disconnect_finish_only_their_own_handles() {
        use super::{Handler, SftpServerContext, SftpSession};
        use std::sync::Arc;
        let root = std::env::temp_dir().join(crate::ids::new_id());
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("file"), b"abc").unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let context = Arc::new(SftpServerContext {
            root: root.canonicalize().unwrap(),
            username: String::new(),
            password: Default::default(),
            emit: Arc::new(move |event| tx.send(event.clone()).unwrap()),
        });
        let mut session = SftpSession::new(context, "127.0.0.1:1234".parse().unwrap());
        let mut handles = Vec::new();
        for id in [1, 2] {
            let opened = session
                .open(
                    id,
                    "file".to_string().into(),
                    OpenFlags::READ,
                    Default::default(),
                )
                .await
                .unwrap();
            handles.push(opened.handle);
        }
        let first = rx.try_recv().unwrap();
        let second = rx.try_recv().unwrap();
        session.read(3, handles[0].clone(), 0, 3).await.unwrap();
        session.close(4, handles[0].clone()).await.unwrap();
        drop(session);
        let terminal: Vec<_> = rx
            .into_iter()
            .filter(|event| event.done || event.error.is_some())
            .collect();
        assert_eq!(terminal.len(), 2);
        assert_eq!(terminal[0].transfer_id, first.transfer_id);
        assert!(terminal[0].done);
        assert_eq!(terminal[0].transferred, 3);
        assert_eq!(terminal[1].transfer_id, second.transfer_id);
        assert!(terminal[1].error.is_some());
        std::fs::remove_dir_all(root).unwrap();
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
}
