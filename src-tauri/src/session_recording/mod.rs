use sanitise_file_name::{sanitize_with_options, Options as SanitizeFileNameOptions};
use std::{
    collections::{HashMap, HashSet},
    fs::{File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use serde::Deserialize;
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

/// Maximum size of a single session recording file. When an append would
/// exceed this, the current file is rotated to `<name>.1` (replacing any
/// previous rotation) and recording continues in a fresh file.
const MAX_RECORDING_BYTES: u64 = 256 * 1024 * 1024;

/// Writers idle for longer than this are closed so a finished recording never
/// keeps its file locked.
const WRITER_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const WRITER_SWEEP_INTERVAL: Duration = Duration::from_secs(10);
/// 仅允许写入原生保存对话框选出的路径，并限制授权表规模。
const MAX_AUTHORIZED_PATHS: usize = 128;

pub(crate) fn dialog_label(value: &Option<String>, fallback: &str) -> String {
    let label = value.as_deref().unwrap_or(fallback).trim();
    if label.is_empty() {
        fallback.to_string()
    } else {
        label.replace('|', " ")
    }
}

pub(crate) fn dialog_file_name(value: &str, fallback: &str) -> String {
    let trimmed = value.trim();
    let file_name = if trimmed.is_empty() {
        fallback
    } else {
        trimmed
    };
    // 与 terminal internal util 的 normalize_terminal_transfer_name 同一套选项：
    // sanitise-file-name 还覆盖 Windows 保留名、控制字符、尾随点/空格与长度上限，
    // 手写的九字符替换列表覆盖不到这些；替换字符同为 '_'，常规名称结果一致。
    let options = SanitizeFileNameOptions {
        normalise_whitespace: false,
        trim_more_punctuation: false,
        six_measures_of_barley: "",
        ..SanitizeFileNameOptions::DEFAULT
    };
    let name = sanitize_with_options(file_name, &options);
    if name.is_empty() {
        fallback.to_string()
    } else {
        name
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecordingFileRequest {
    default_file_name: String,
    title: Option<String>,
    text_files_label: Option<String>,
    all_files_label: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecordingAppendRequest {
    path: String,
    data: String,
}

/// Opens a native save-file dialog and returns the transcript path selected by
/// the user. Recording is user-initiated, so the frontend provides only a
/// suggested file name; the final writable path always comes from the dialog.
#[tauri::command]
pub async fn session_recording_choose_file(
    app: AppHandle,
    request: SessionRecordingFileRequest,
) -> Result<Option<String>, String> {
    choose_recording_file(&app, &request).await
}

/// Appends one rendered terminal transcript chunk to the selected session log
/// file. The frontend reduces terminal control sequences before calling this
/// command so the file follows the text visible in xterm instead of raw PTY IO.
/// Parent directories must already exist because they come from the native save
/// dialog.
///
/// Files are written through a small pool of cached `File` handles: opening the
/// file on every 120 ms chunk was the previous bottleneck. Writes go straight
/// to the OS with no intermediate buffer — a `BufWriter` here previously
/// swallowed recordings smaller than its 8 KiB buffer because `static` state
/// never runs destructors, so nothing ever flushed them. The frontend already
/// batches output into 120 ms / 32 KiB chunks, so each append is a single
/// zero-copy `write_all` of the request bytes. A file that grows past
/// [`MAX_RECORDING_BYTES`] is rotated to `<name>.1` before the append.
/// Disk I/O runs on the blocking pool so slow mounts cannot stall async workers.
#[tauri::command]
pub async fn session_recording_append(
    request: SessionRecordingAppendRequest,
) -> Result<(), String> {
    let path = PathBuf::from(request.path.trim());
    if path.as_os_str().is_empty() {
        return Err("recording path is empty".to_string());
    }
    if !is_recording_path_authorized(&path) {
        return Err("recording path was not selected by the save dialog".to_string());
    }

    let data = request.data.into_bytes();
    let result =
        tokio::task::spawn_blocking(move || append_recording(&path, &data, MAX_RECORDING_BYTES))
            .await
            .map_err(|error| format!("session recording task failed: {error}"))?;
    if result.is_ok() {
        ensure_writer_sweeper();
    }
    result.map_err(|error| {
        let msg = format!("failed to append session recording: {error}");
        log::warn!(target: "session_recording", "{msg}");
        msg
    })
}

struct RecordingWriter {
    file: File,
    /// Size of the file as tracked by this writer (starts at the on-disk
    /// length when the file is opened in append mode).
    size: u64,
    last_used: Instant,
}

#[derive(Default)]
struct RecordingWriterPool {
    writers: HashMap<PathBuf, RecordingWriter>,
    sweeper_running: bool,
}

static RECORDING_WRITERS: parking_lot::Mutex<Option<RecordingWriterPool>> =
    parking_lot::Mutex::new(None);
static AUTHORIZED_PATHS: parking_lot::Mutex<Option<HashSet<PathBuf>>> =
    parking_lot::Mutex::new(None);

fn authorize_recording_path(path: &Path) {
    // 持锁顺序固定为 RECORDING_WRITERS -> AUTHORIZED_PATHS；其它函数只单独持其中一把锁。
    let writers = RECORDING_WRITERS.lock();
    let mut guard = AUTHORIZED_PATHS.lock();
    let paths = guard.get_or_insert_with(HashSet::new);
    if paths.len() >= MAX_AUTHORIZED_PATHS && !paths.contains(path) {
        // 只淘汰没有活跃写入句柄的旧授权，正在录制的路径不会被挤掉。
        paths.retain(|candidate| {
            writers
                .as_ref()
                .is_some_and(|pool| pool.writers.contains_key(candidate))
        });
    }
    paths.insert(path.to_path_buf());
}

fn is_recording_path_authorized(path: &Path) -> bool {
    AUTHORIZED_PATHS
        .lock()
        .as_ref()
        .is_some_and(|paths| paths.contains(path))
}

fn ensure_writer_sweeper() {
    let mut guard = RECORDING_WRITERS.lock();
    let pool = guard.get_or_insert_with(RecordingWriterPool::default);
    if pool.sweeper_running {
        return;
    }
    pool.sweeper_running = true;
    tauri::async_runtime::spawn(run_writer_sweeper());
}

// 录制停止后不会再触发 append，必须由周期清扫器关闭闲置句柄；全部关闭后任务自行退出。
async fn run_writer_sweeper() {
    loop {
        tokio::time::sleep(WRITER_SWEEP_INTERVAL).await;
        let mut guard = RECORDING_WRITERS.lock();
        let Some(pool) = guard.as_mut() else {
            return;
        };
        prune_idle_writers_at(&mut pool.writers, Instant::now());
        if pool.writers.is_empty() {
            pool.sweeper_running = false;
            return;
        }
    }
}

fn prune_idle_writers_at(writers: &mut HashMap<PathBuf, RecordingWriter>, now: Instant) {
    writers.retain(|_path, entry| {
        now.saturating_duration_since(entry.last_used) < WRITER_IDLE_TIMEOUT
    });
}

fn append_recording(path: &Path, data: &[u8], max_bytes: u64) -> std::io::Result<()> {
    let mut guard = RECORDING_WRITERS.lock();
    let writers = &mut guard
        .get_or_insert_with(RecordingWriterPool::default)
        .writers;

    if !writers.contains_key(path) {
        let file = OpenOptions::new().create(true).append(true).open(path)?;
        let size = file.metadata()?.len();
        writers.insert(
            path.to_path_buf(),
            RecordingWriter {
                file,
                size,
                last_used: Instant::now(),
            },
        );
    }
    let entry = writers
        .get_mut(path)
        .expect("recording writer was just inserted");
    entry.last_used = Instant::now();

    if entry.size.saturating_add(data.len() as u64) > max_bytes {
        rotate_recording(path, entry)?;
    }

    entry.file.write_all(data)?;
    entry.size = entry.size.saturating_add(data.len() as u64);
    Ok(())
}

/// Renames the current file to `<name>.1` (overwriting any older rotation) and
/// opens a fresh file so recording continues seamlessly. Writes go straight to
/// the OS, so there is nothing to flush before the rename; Rust opens files
/// with `FILE_SHARE_DELETE` on Windows, so renaming the still-open handle is
/// safe and avoids a close/open race with concurrent appends.
fn rotate_recording(path: &Path, entry: &mut RecordingWriter) -> std::io::Result<()> {
    let rotated = rotated_path(path);
    // Remove the previous rotation first: `rename` does not overwrite an
    // existing file on every platform (notably older Windows semantics).
    match std::fs::remove_file(&rotated) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    std::fs::rename(path, &rotated)?;
    entry.file = OpenOptions::new().create(true).append(true).open(path)?;
    entry.size = 0;
    Ok(())
}

fn rotated_path(path: &Path) -> PathBuf {
    let file_name = path
        .file_name()
        .map(|name| format!("{}.1", name.to_string_lossy()))
        .unwrap_or_else(|| "recording.1".to_string());
    path.with_file_name(file_name)
}

async fn choose_recording_file(
    app: &AppHandle,
    request: &SessionRecordingFileRequest,
) -> Result<Option<String>, String> {
    let safe_default = normalize_recording_file_name(&request.default_file_name);
    let title = dialog_label(&request.title, "Save session recording");
    let text_files_label = dialog_label(&request.text_files_label, "Text files");
    let all_files_label = dialog_label(&request.all_files_label, "All files");

    // Use Tauri's dialog plugin instead of a detached PowerShell/WinForms
    // process so the save panel belongs to this app and inherits native
    // window integration such as icon, modality, and OS localization.
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title(title)
        .set_file_name(safe_default)
        .add_filter(text_files_label, &["txt"])
        .add_filter(all_files_label, &["*"])
        .save_file(move |path| {
            let _ = sender.send(path);
        });

    receiver
        .await
        .map_err(|_| "session recording save dialog closed before returning a result".to_string())?
        .map(|path| {
            let path = path
                .into_path()
                .map_err(|error| format!("failed to resolve save path: {error}"))?;
            let path = ensure_txt_extension(&path);
            authorize_recording_path(&path);
            Ok(path.to_string_lossy().to_string())
        })
        .transpose()
}

fn normalize_recording_file_name(value: &str) -> String {
    let sanitized = dialog_file_name(value, "session-recording.txt");
    if sanitized.to_ascii_lowercase().ends_with(".txt") {
        sanitized
    } else {
        format!("{sanitized}.txt")
    }
}

fn ensure_txt_extension(path: &Path) -> PathBuf {
    if path.extension().is_some() {
        path.to_path_buf()
    } else {
        path.with_extension("txt")
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::{
        append_recording, authorize_recording_path, is_recording_path_authorized,
        prune_idle_writers_at, rotated_path, session_recording_append, OpenOptions,
        RecordingWriter, SessionRecordingAppendRequest, WRITER_IDLE_TIMEOUT,
    };
    use crate::logging::test_support::temp_test_dir;
    use std::collections::HashMap;
    use std::time::{Duration, Instant};

    #[tokio::test]
    async fn unselected_path_is_rejected_without_creating_file() {
        let dir = temp_test_dir("unselected");
        let path = dir.join("never-authorized.txt");

        let result = session_recording_append(SessionRecordingAppendRequest {
            path: path.to_string_lossy().into_owned(),
            data: "payload".to_string(),
        })
        .await;

        assert!(result.is_err());
        assert!(!path.exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn selected_dialog_path_is_authorized() {
        let dir = temp_test_dir("selected");
        let selected = dir.join("selected.txt");
        authorize_recording_path(&selected);
        assert!(is_recording_path_authorized(&selected));
        assert!(!is_recording_path_authorized(&dir.join("other.txt")));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn idle_writers_expire_by_instant_without_waiting_for_next_append() {
        let dir = temp_test_dir("idle-writers");
        let stale_path = dir.join("stale.txt");
        let fresh_path = dir.join("fresh.txt");
        let mut writers = HashMap::new();
        let base = Instant::now();
        for path in [&stale_path, &fresh_path] {
            let file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .unwrap();
            writers.insert(
                path.clone(),
                RecordingWriter {
                    file,
                    size: 0,
                    last_used: base,
                },
            );
        }
        // fresh 在 stale 过期前刷新过使用时间。
        writers.get_mut(&fresh_path).unwrap().last_used = base + Duration::from_secs(20);

        prune_idle_writers_at(
            &mut writers,
            base + WRITER_IDLE_TIMEOUT + Duration::from_secs(1),
        );

        assert!(!writers.contains_key(&stale_path));
        assert!(writers.contains_key(&fresh_path));
        fs::remove_dir_all(&dir).ok();
    }

    /// Regression: appends must be visible on disk immediately, without any
    /// flush or close. The old `BufWriter` pool kept chunks smaller than 8 KiB
    /// in memory forever (static state has no destructor), so recordings
    /// appeared as empty files.
    #[test]
    fn appended_content_is_on_disk_without_flush_or_close() {
        let dir = temp_test_dir("immediate");
        let path = dir.join("session.txt");

        append_recording(&path, b"tiny chunk", 1024).unwrap();

        assert_eq!(fs::read(&path).unwrap(), b"tiny chunk");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rotation_moves_previous_content_to_dot_1_and_continues_in_a_fresh_file() {
        let dir = temp_test_dir("rotate");
        let path = dir.join("session.txt");
        let max = 10;

        append_recording(&path, b"aaaa", max).unwrap();
        append_recording(&path, b"bbbbbb", max).unwrap();
        // 4 + 6 == 10, not over the limit yet.
        assert!(!rotated_path(&path).exists());

        append_recording(&path, b"cc", max).unwrap();
        let rotated = fs::read(rotated_path(&path)).unwrap();
        assert_eq!(rotated, b"aaaabbbbbb");

        // The fresh file receives the new chunk.
        append_recording(&path, &[b'x'; 16 * 1024], u64::MAX).unwrap();
        let current = fs::read(&path).unwrap();
        assert!(current.starts_with(b"cc"));
        assert_eq!(current.len(), 2 + 16 * 1024);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn second_rotation_replaces_the_previous_dot_1_file() {
        let dir = temp_test_dir("rotate-twice");
        let path = dir.join("session.txt");
        let max = 4;

        append_recording(&path, b"aaaa", max).unwrap();
        append_recording(&path, b"bbbb", max).unwrap();
        append_recording(&path, b"cccc", max).unwrap();

        assert_eq!(fs::read(rotated_path(&path)).unwrap(), b"bbbb");

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn existing_file_size_counts_toward_the_rotation_limit() {
        let dir = temp_test_dir("existing");
        let path = dir.join("session.txt");
        fs::write(&path, b"0123456789").unwrap();

        append_recording(&path, b"ab", 10).unwrap();

        assert_eq!(fs::read(rotated_path(&path)).unwrap(), b"0123456789");

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn append_creates_missing_file() {
        let dir = temp_test_dir("create");
        let path = dir.join("new.txt");

        append_recording(&path, b"hello", 1024).unwrap();

        assert!(path.exists());
        fs::remove_dir_all(&dir).ok();
    }
}
