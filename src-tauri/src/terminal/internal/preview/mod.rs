pub(crate) mod grid;
mod http;
mod page;
mod raster;

use super::{
    core::SftpReadFileRequest, sftp::resolve_remote_input_path, ssh_aux::get_or_create_sftp_session,
};
use crate::state::AppState;
use bytes::Bytes;
use parking_lot::Mutex;
use std::{
    collections::{HashMap, VecDeque},
    io::{self, SeekFrom},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncSeek, AsyncSeekExt},
    sync::{Mutex as AsyncMutex, OnceCell},
    time::timeout,
};
use tokio_util::sync::CancellationToken;
use Kind::*;

#[derive(Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Pdf,
    Audio,
    Video,
    Text,
    Csv,
    Tsv,
    Xlsx,
    Image,
    Blob,
}

// 控制同时驻留的大型输入和解码任务，避免影响交互式终端。
static PROCESSING: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
const BLOCK: u64 = 256 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);

// 每个打开的文件最多保留 4 MiB，串行填充可合并并发请求的相同块。
struct Reader<F> {
    file: F,
    next: Option<u64>,
    blocks: VecDeque<(u64, Bytes)>,
}

impl<F: AsyncRead + AsyncSeek + Unpin> Reader<F> {
    fn new(file: F) -> Self {
        Self {
            file,
            next: Some(0),
            blocks: VecDeque::new(),
        }
    }
    async fn block(&mut self, start: u64, size: u64) -> io::Result<Bytes> {
        if let Some(i) = self.blocks.iter().position(|(offset, _)| *offset == start) {
            let hit = self.blocks.remove(i).unwrap();
            self.blocks.push_front(hit);
        } else {
            // 被取消或超时后不能假定远端游标仍在原位置。
            if self.next.take() != Some(start) {
                self.file.seek(SeekFrom::Start(start)).await?;
            }
            let mut data = vec![0; (size - start).min(BLOCK) as usize];
            self.file.read_exact(&mut data).await?;
            self.next = Some(start + data.len() as u64);
            if self.blocks.len() == 16 {
                self.blocks.pop_back();
            }
            self.blocks.push_front((start, data.into()));
        }
        Ok(self.blocks[0].1.clone())
    }
}

struct Preview {
    owner: String,
    reader: AsyncMutex<Reader<russh_sftp::client::fs::File>>,
    size: u64,
    kind: Kind,
    cancel: CancellationToken,
    grid: OnceCell<grid::Grid>,
}

impl Preview {
    async fn chunk(&self, pos: u64, end: u64) -> io::Result<Bytes> {
        if end > self.size || pos >= end {
            return Err(io::Error::other("invalid preview range"));
        }
        let start = pos / BLOCK * BLOCK;
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(io::Error::other("preview closed")),
            result = timeout(TIMEOUT, async { self.reader.lock().await.block(start, self.size).await }) => {
                let block = result??;
                Ok(block.slice((pos - start) as usize..(end - start).min(BLOCK) as usize))
            }
        }
    }
    async fn read(&self, start: u64, end: u64) -> Result<Vec<u8>, String> {
        let mut data = Vec::with_capacity((end - start) as usize);
        while start + (data.len() as u64) < end {
            let chunk = self
                .chunk(start + data.len() as u64, end)
                .await
                .map_err(|e| e.to_string())?;
            data.extend_from_slice(&chunk);
        }
        Ok(data)
    }
}

#[derive(Default)]
pub(crate) struct Registry(Mutex<HashMap<String, Arc<Preview>>>);

impl Registry {
    fn get(&self, id: &str) -> Result<Arc<Preview>, String> {
        self.0
            .lock()
            .get(id)
            .filter(|p| !p.cancel.is_cancelled())
            .cloned()
            .ok_or_else(|| "Preview closed".into())
    }
    pub(crate) fn disconnect(&self, owner: &str) {
        self.0.lock().retain(|_, p| {
            if p.owner == owner {
                p.cancel.cancel();
                false
            } else {
                true
            }
        });
    }
}

#[derive(serde::Serialize)]
pub(crate) struct Handle {
    id: String,
    url: Option<String>,
}

#[tauri::command]
pub(crate) async fn preview_open(
    state: tauri::State<'_, AppState>,
    request: SftpReadFileRequest,
    kind: Kind,
    mime: String,
    size: u64,
) -> Result<Handle, String> {
    let session =
        get_or_create_sftp_session(&state, &request.connection_id, &request.session_id).await?;
    let path = request.path;
    let file = session
        .run_with_timeout(TIMEOUT, move |sftp| {
            Box::pin(async move {
                let path = resolve_remote_input_path(sftp, &path).await?;
                let file = sftp.open(&path).await.map_err(|e| e.to_string())?;
                // 部分 SFTP 服务只支持 STAT，且可能省略权限字段。
                let meta = match file.metadata().await {
                    Ok(meta) => meta,
                    Err(_) => sftp.metadata(&path).await.map_err(|e| e.to_string())?,
                };
                if (meta.permissions.is_some() && !meta.file_type().is_file())
                    || meta.size != Some(size)
                    || size > 9_007_199_254_740_991
                {
                    return Err("File changed or unavailable".into());
                }
                Ok(file)
            })
        })
        .await?;
    let preview = Arc::new(Preview {
        owner: request.session_id,
        size,
        kind,
        reader: AsyncMutex::new(Reader::new(file)),
        cancel: session.preview_token(),
        grid: OnceCell::new(),
    });
    let id = super::loopback_bridge::bridge_token();
    let server = if matches!(kind, Pdf | Audio | Video) {
        Some(http::bind(&id, &mime).await.map_err(|e| e.to_string())?)
    } else {
        None
    };
    let mut active = state.previews.0.lock();
    active.retain(|_, p| !p.cancel.is_cancelled());
    if preview.cancel.is_cancelled() || active.len() >= 16 {
        return Err("Preview unavailable".into());
    }
    active.insert(id.clone(), preview.clone());
    let url = server.map(|server| server.start(preview));
    Ok(Handle { id, url })
}

#[tauri::command]
pub(crate) fn preview_close(state: tauri::State<'_, AppState>, id: String) {
    if let Some(preview) = state.previews.0.lock().remove(&id) {
        preview.cancel.cancel();
    }
}

#[tauri::command]
pub(crate) async fn preview_page(
    state: tauri::State<'_, AppState>,
    id: String,
    index: usize,
) -> Result<page::Page, String> {
    let preview = state.previews.get(&id)?;
    page::load(preview, index).await
}

#[tauri::command]
pub(crate) async fn preview_find(
    state: tauri::State<'_, AppState>,
    id: String,
    query: String,
    index: usize,
    backward: bool,
    count: usize,
) -> Result<Option<usize>, String> {
    let p = state.previews.get(&id)?;
    page::find(p, &query, index, backward, count).await
}

pub(super) async fn bytes(state: &AppState, id: &str) -> Result<Vec<u8>, String> {
    let p = state.previews.get(id)?;
    let limit = if p.kind == Image {
        48 * 1024 * 1024
    } else {
        super::sftp::SFTP_PREVIEW_MAX_BYTES
    };
    if p.size > limit || !matches!(p.kind, Image | Blob | Xlsx) {
        return Err("tooLarge".into());
    }
    let permit = PROCESSING.acquire().await.map_err(|e| e.to_string())?;
    let data = p.read(0, p.size).await?;
    if p.kind != Image {
        return Ok(data);
    }
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if p.cancel.is_cancelled() {
            return Err("Preview closed".into());
        }
        raster::prepare(data)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests;
