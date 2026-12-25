use std::{
    fmt::Debug,
    io,
    net::SocketAddr,
    path::{Component, Path, PathBuf},
    time::{Duration, SystemTime},
};

use async_trait::async_trait;
use tokio::{
    fs,
    io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt},
    time::timeout,
};
use unftp_core::{
    auth::DefaultUser,
    storage::{
        Error as StorageError, ErrorKind, Fileinfo, Metadata as StorageMetadata, Permissions,
        Result as StorageResult, StorageBackend, FEATURE_RESTART,
    },
};

use crate::file_service::{
    models::FileTransferEvent,
    transfer::{TransferEmitter, TransferProgress},
};

const IO_BUFFER_SIZE: usize = 64 * 1024;
// FTP 数据连接没有协议层心跳；只有字节停滞才超时，避免误杀正常长传输。
const STALL_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone)]
pub(super) struct FtpStorage {
    root: PathBuf,
    peer: String,
    emit: TransferEmitter,
}

impl std::fmt::Debug for FtpStorage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FtpStorage")
            .field("root", &self.root)
            .field("peer", &self.peer)
            .finish_non_exhaustive()
    }
}

impl FtpStorage {
    pub(super) fn new(root: &Path, peer: SocketAddr, emit: TransferEmitter) -> io::Result<Self> {
        Ok(Self {
            root: Self::validate_root(root)?,
            peer: peer.to_string(),
            emit,
        })
    }

    pub(super) fn validate_root(root: &Path) -> io::Result<PathBuf> {
        let root = std::fs::canonicalize(root)?;
        std::fs::read_dir(&root)?;
        Ok(root)
    }

    async fn resolve_existing(&self, path: &Path) -> StorageResult<PathBuf> {
        let candidate = self.root.join(lexical_relative(path));
        let canonical = fs::canonicalize(&candidate).await.map_err(io_error)?;
        if !canonical.starts_with(&self.root) {
            return Err(outside_root("path escapes FTP shared directory"));
        }
        Ok(canonical)
    }

    // 只解析并校验父目录，保留最后一级文件名本身，用于删除/重命名符号链接本身。
    async fn resolve_entry(&self, path: &Path) -> StorageResult<PathBuf> {
        let relative = lexical_relative(path);
        let name = relative
            .file_name()
            .ok_or_else(|| outside_root("operation on FTP root is not allowed"))?;
        let parent = self.resolve_existing(relative.parent().unwrap()).await?;
        Ok(parent.join(name))
    }

    async fn open_download(&self, path: &Path, offset: u64) -> StorageResult<(fs::File, u64)> {
        let canonical = self.resolve_existing(path).await?;
        let meta = fs::metadata(&canonical).await.map_err(io_error)?;
        if !meta.is_file() || offset > meta.len() {
            return Err(ErrorKind::PermanentFileNotAvailable.into());
        }
        let mut file = fs::File::open(canonical).await.map_err(io_error)?;
        if offset != 0 {
            file.seek(io::SeekFrom::Start(offset))
                .await
                .map_err(io_error)?;
        }
        Ok((file, meta.len()))
    }
}

#[async_trait]
impl StorageBackend<DefaultUser> for FtpStorage {
    type Metadata = FsMeta;

    fn supported_features(&self) -> u32 {
        FEATURE_RESTART
    }

    async fn metadata<P: AsRef<Path> + Send + Debug>(
        &self,
        _user: &DefaultUser,
        path: P,
    ) -> StorageResult<Self::Metadata> {
        let canonical = self.resolve_existing(path.as_ref()).await?;
        Ok(FsMeta {
            inner: fs::metadata(canonical).await.map_err(io_error)?,
            target: None,
        })
    }

    async fn symlink_metadata<P: AsRef<Path> + Send + Debug>(
        &self,
        _user: &DefaultUser,
        path: P,
    ) -> StorageResult<Self::Metadata> {
        let path = path.as_ref();
        let entry = if lexical_relative(path).as_os_str().is_empty() {
            self.root.clone()
        } else {
            self.resolve_entry(path).await?
        };
        let inner = fs::symlink_metadata(&entry).await.map_err(io_error)?;
        let target = if inner.is_symlink() {
            fs::read_link(entry).await.ok()
        } else {
            None
        };
        Ok(FsMeta { inner, target })
    }

    async fn list<P: AsRef<Path> + Send + Debug>(
        &self,
        _user: &DefaultUser,
        path: P,
    ) -> StorageResult<Vec<Fileinfo<PathBuf, Self::Metadata>>> {
        let canonical = self.resolve_existing(path.as_ref()).await?;
        // 在同一阻塞任务中读取目录和元数据，避免为每个目录项切换线程。
        tokio::task::spawn_blocking(move || {
            let mut result = Vec::new();
            for entry in std::fs::read_dir(canonical)? {
                let entry = entry?;
                let inner = match entry.metadata() {
                    Ok(meta) => meta,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(e),
                };
                let target = if inner.is_symlink() {
                    std::fs::read_link(entry.path()).ok()
                } else {
                    None
                };
                result.push(Fileinfo {
                    path: entry.file_name().into(),
                    metadata: FsMeta { inner, target },
                });
            }
            Ok(result)
        })
        .await
        .map_err(io::Error::other)?
        .map_err(io_error)
    }

    async fn get<P: AsRef<Path> + Send + Debug>(
        &self,
        _user: &DefaultUser,
        path: P,
        start_pos: u64,
    ) -> StorageResult<Box<dyn AsyncRead + Send + Sync + Unpin>> {
        let (file, _) = self.open_download(path.as_ref(), start_pos).await?;
        Ok(Box::new(file))
    }

    async fn get_into<'a, P, W: ?Sized>(
        &self,
        _user: &DefaultUser,
        path: P,
        start_pos: u64,
        output: &'a mut W,
    ) -> StorageResult<u64>
    where
        W: AsyncWrite + Unpin + Sync + Send,
        P: AsRef<Path> + Send + Debug,
    {
        let event = FileTransferEvent::new(
            crate::ids::new_id(),
            "read",
            display_name(path.as_ref()),
            self.peer.clone(),
            0,
        );
        let mut progress = TransferProgress::start(
            event,
            self.emit.clone(),
            "FTP download interrupted before completion",
        );
        let path = path.as_ref();
        let result = async {
            let (mut file, len) = self.open_download(path, start_pos).await?;
            progress.set_progress(start_pos, len);
            pump(&mut file, output, &mut progress)
                .await
                .map_err(io_error)
        }
        .await;
        finish_transfer(progress, result)
    }

    async fn put<P: AsRef<Path> + Send + Debug, R>(
        &self,
        _user: &DefaultUser,
        mut input: R,
        path: P,
        start_pos: u64,
    ) -> StorageResult<u64>
    where
        R: AsyncRead + Send + Sync + 'static + Unpin,
    {
        let path = path.as_ref();
        let transfer_id = crate::ids::new_id();
        let event = FileTransferEvent::new(
            transfer_id.clone(),
            "write",
            display_name(path),
            self.peer.clone(),
            0,
        );
        let mut progress = TransferProgress::start(
            event,
            self.emit.clone(),
            "FTP upload interrupted before completion",
        );

        // 上传大小由客户端决定、协议 STOR 本身不携带总长度；total=0 时前端展示实时速率与字节数。
        let result = async {
            let target = self.resolve_entry(path).await?;
            if fs::symlink_metadata(&target)
                .await
                .is_ok_and(|meta| meta.is_dir())
            {
                return Err(ErrorKind::PermanentFileNotAvailable.into());
            }
            let seed = if start_pos > 0 {
                let (file, len) = self.open_download(path, 0).await?;
                if len < start_pos {
                    return Err(ErrorKind::PermanentFileNotAvailable.into());
                }
                Some(file)
            } else {
                None
            };
            let temp = target.with_file_name(format!(".xterm-upload-{transfer_id}.part"));
            // 创建成功后才接管清理职责，即使等待创建时被取消也会释放临时文件。
            let (mut cleanup, mut file) = tokio::task::spawn_blocking(move || {
                let file = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&temp)?;
                Ok::<_, io::Error>((
                    TempUpload {
                        path: temp,
                        committed: false,
                    },
                    fs::File::from_std(file),
                ))
            })
            .await
            .map_err(io::Error::other)?
            .map_err(io_error)?;
            if let Some(reader) = seed {
                let mut prefix =
                    tokio::io::BufReader::with_capacity(IO_BUFFER_SIZE, reader.take(start_pos));
                if tokio::io::copy_buf(&mut prefix, &mut file)
                    .await
                    .map_err(io_error)?
                    != start_pos
                {
                    return Err(ErrorKind::PermanentFileNotAvailable.into());
                }
            }
            let bytes = pump(&mut input, &mut file, &mut progress)
                .await
                .map_err(io_error)?;
            drop(file);
            // 同目录原子替换失败时保留原文件，避免备份和回滚之间被取消。
            fs::rename(&cleanup.path, target).await.map_err(io_error)?;
            cleanup.committed = true;
            Ok(bytes)
        }
        .await;
        finish_transfer(progress, result)
    }

    async fn del<P: AsRef<Path> + Send + Debug>(
        &self,
        _user: &DefaultUser,
        path: P,
    ) -> StorageResult<()> {
        let target = self.resolve_entry(path.as_ref()).await?;
        let meta = fs::symlink_metadata(&target).await.map_err(io_error)?;
        if meta.is_dir() {
            return Err(StorageError::from(ErrorKind::PermissionDenied));
        }
        fs::remove_file(&target).await.map_err(io_error)
    }

    async fn mkd<P: AsRef<Path> + Send + Debug>(
        &self,
        _user: &DefaultUser,
        path: P,
    ) -> StorageResult<()> {
        let target = self.resolve_entry(path.as_ref()).await?;
        fs::create_dir(&target).await.map_err(io_error)
    }

    async fn rename<P: AsRef<Path> + Send + Debug>(
        &self,
        _user: &DefaultUser,
        from: P,
        to: P,
    ) -> StorageResult<()> {
        let from_target = self.resolve_entry(from.as_ref()).await?;
        let to_target = self.resolve_entry(to.as_ref()).await?;
        fs::rename(&from_target, &to_target).await.map_err(io_error)
    }

    async fn rmd<P: AsRef<Path> + Send + Debug>(
        &self,
        _user: &DefaultUser,
        path: P,
    ) -> StorageResult<()> {
        let target = self.resolve_entry(path.as_ref()).await?;
        fs::remove_dir(target).await.map_err(io_error)
    }

    async fn cwd<P: AsRef<Path> + Send + Debug>(
        &self,
        _user: &DefaultUser,
        path: P,
    ) -> StorageResult<()> {
        let canonical = self.resolve_existing(path.as_ref()).await?;
        let meta = fs::metadata(&canonical).await.map_err(io_error)?;
        if !meta.is_dir() {
            return Err(StorageError::from(
                ErrorKind::PermanentDirectoryNotAvailable,
            ));
        }
        Ok(())
    }
}

async fn pump<R, W>(
    reader: &mut R,
    writer: &mut W,
    progress: &mut TransferProgress,
) -> io::Result<u64>
where
    R: AsyncRead + Unpin + ?Sized,
    W: AsyncWrite + Unpin + ?Sized,
{
    let mut buf = vec![0u8; IO_BUFFER_SIZE];
    let mut total = 0u64;
    loop {
        let read = timeout(STALL_TIMEOUT, reader.read(&mut buf))
            .await
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::TimedOut,
                    "FTP transfer timed out with no data flowing",
                )
            })??;
        if read == 0 {
            break;
        }
        let mut pending = &buf[..read];
        while !pending.is_empty() {
            let written = timeout(STALL_TIMEOUT, writer.write(pending))
                .await
                .map_err(|_| io::ErrorKind::TimedOut)??;
            if written == 0 {
                return Err(io::ErrorKind::WriteZero.into());
            }
            progress.add(written);
            total += written as u64;
            pending = &pending[written..];
        }
    }
    timeout(STALL_TIMEOUT, writer.flush())
        .await
        .map_err(|_| io::ErrorKind::TimedOut)??;
    Ok(total)
}

struct TempUpload {
    path: PathBuf,
    committed: bool,
}

impl Drop for TempUpload {
    fn drop(&mut self) {
        if !self.committed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

fn lexical_relative(path: &Path) -> PathBuf {
    let mut relative = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                relative.pop();
            }
            Component::Normal(name) => relative.push(name),
            _ => {}
        }
    }
    relative
}

fn display_name(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn outside_root(message: &str) -> StorageError {
    StorageError::new(ErrorKind::PermissionDenied, message.to_string())
}

fn finish_transfer(progress: TransferProgress, result: StorageResult<u64>) -> StorageResult<u64> {
    progress.finish(result.as_ref().err().map(ToString::to_string));
    result
}

fn io_error(err: io::Error) -> StorageError {
    match err.kind() {
        io::ErrorKind::DirectoryNotEmpty => {
            StorageError::new(ErrorKind::PermanentDirectoryNotEmpty, err)
        }
        io::ErrorKind::StorageFull => {
            StorageError::new(ErrorKind::InsufficientStorageSpaceError, err)
        }
        io::ErrorKind::InvalidFilename => {
            StorageError::new(ErrorKind::FileNameNotAllowedError, err)
        }
        io::ErrorKind::TimedOut => StorageError::new(ErrorKind::ConnectionClosed, err),
        _ => StorageError::from(err),
    }
}

#[derive(Debug)]
pub(super) struct FsMeta {
    inner: std::fs::Metadata,
    target: Option<PathBuf>,
}

impl StorageMetadata for FsMeta {
    fn len(&self) -> u64 {
        self.inner.len()
    }

    fn is_dir(&self) -> bool {
        self.inner.is_dir()
    }

    fn is_file(&self) -> bool {
        self.inner.is_file()
    }

    fn is_symlink(&self) -> bool {
        self.inner.file_type().is_symlink()
    }

    fn modified(&self) -> StorageResult<SystemTime> {
        self.inner.modified().map_err(StorageError::from)
    }

    fn gid(&self) -> u32 {
        #[cfg(unix)]
        {
            std::os::unix::fs::MetadataExt::gid(&self.inner)
        }
        #[cfg(not(unix))]
        {
            0
        }
    }

    fn uid(&self) -> u32 {
        #[cfg(unix)]
        {
            std::os::unix::fs::MetadataExt::uid(&self.inner)
        }
        #[cfg(not(unix))]
        {
            0
        }
    }

    fn links(&self) -> u64 {
        #[cfg(unix)]
        {
            std::os::unix::fs::MetadataExt::nlink(&self.inner)
        }
        #[cfg(not(unix))]
        {
            1
        }
    }

    fn permissions(&self) -> Permissions {
        #[cfg(unix)]
        {
            Permissions(std::os::unix::fs::PermissionsExt::mode(
                &self.inner.permissions(),
            ))
        }
        #[cfg(not(unix))]
        {
            Permissions(0o7755)
        }
    }

    fn readlink(&self) -> Option<&Path> {
        self.target.as_deref()
    }
}
