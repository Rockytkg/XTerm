use std::{
    fs,
    path::{Path, PathBuf},
};

use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use super::{
    level::{log_level_name, parse_log_level, persisted_log_level, set_active_level},
    retention::clear_old_daily_logs,
};
use crate::state::AppState;

const DEFAULT_TAIL_BYTES: u64 = 64 * 1024;
const MAX_TAIL_BYTES: u64 = 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogFileInfo {
    name: String,
    size_bytes: u64,
    /// 本地时间戳 `YYYY-MM-DD HH:MM:SS`；修改时间不可读时为 `None`。
    modified_at: Option<String>,
}

fn log_dir(state: &AppState) -> PathBuf {
    // 文件日志器在重启前始终写入启动时的日志目录，因此列表与尾部读取必须读同一目录，
    // 而不是热替换后已指向下次启动位置的 `paths()`。
    state.startup_paths().log_dir().to_path_buf()
}

/// 将用户提供的文件名解析为 `dir` 内的路径，拒绝任何非纯 `*.log` 文件名
/// （`log_file_tail` 的路径穿越防护）。
fn validated_log_path(dir: &Path, name: &str) -> Result<PathBuf, String> {
    let valid = !name.is_empty()
        && name.ends_with(".log")
        && !name.contains(['/', '\\'])
        && !name.contains("..");
    if !valid {
        return Err(format!("invalid log file name '{name}'"));
    }
    let path = dir.join(name);
    if !path.is_file() {
        return Err(format!("log file '{name}' does not exist"));
    }
    Ok(path)
}

fn read_tail(path: &Path, max_bytes: u64) -> Result<String, String> {
    let buffer = super::retention::read_file_tail(path, max_bytes)
        .map_err(|error| format!("failed to read log file: {error}"))?;
    Ok(String::from_utf8_lossy(&buffer).into_owned())
}

#[tauri::command]
pub async fn log_level_get(state: State<'_, AppState>) -> Result<String, String> {
    state
        .inner()
        .run_store_blocking(|store| Ok(log_level_name(persisted_log_level(store)).to_string()))
        .await
}

#[tauri::command]
pub async fn log_level_set(state: State<'_, AppState>, level: String) -> Result<String, String> {
    let parsed = parse_log_level(&level)?;
    let normalized = log_level_name(parsed).to_string();
    // 同时更新调用点门槛（`log::set_max_level`，由 `log` 宏检查）和共享运行时级别
    //（由按日文件分发中的按 crate 钳制读取），然后持久化。
    log::set_max_level(parsed);
    set_active_level(parsed);
    let persisted = normalized.clone();
    state
        .inner()
        .run_store_blocking(move |store| store.set_setting("logLevel", &persisted))
        .await?;
    super::event("logging.level", "log-level.update")
        .field("level", &normalized)
        .info();
    Ok(normalized)
}

#[tauri::command]
pub fn log_files_list(state: State<'_, AppState>) -> Result<Vec<LogFileInfo>, String> {
    let dir = log_dir(&state);
    let entries =
        fs::read_dir(&dir).map_err(|error| format!("failed to read log directory: {error}"))?;
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".log") {
            continue;
        }
        let metadata = entry.metadata().ok();
        let size_bytes = metadata.as_ref().map(|meta| meta.len()).unwrap_or(0);
        let modified_at = metadata.and_then(|meta| meta.modified().ok()).map(|time| {
            let datetime: chrono::DateTime<chrono::Local> = time.into();
            datetime.format("%Y-%m-%d %H:%M:%S").to_string()
        });
        files.push(LogFileInfo {
            name,
            size_bytes,
            modified_at,
        });
    }
    files.sort_by(|a, b| b.name.cmp(&a.name));
    Ok(files)
}

#[tauri::command]
pub fn log_file_tail(
    state: State<'_, AppState>,
    name: String,
    max_bytes: Option<u64>,
) -> Result<String, String> {
    let dir = log_dir(&state);
    let path = validated_log_path(&dir, &name)?;
    let max_bytes = max_bytes
        .unwrap_or(DEFAULT_TAIL_BYTES)
        .clamp(1024, MAX_TAIL_BYTES);
    read_tail(&path, max_bytes)
}

#[tauri::command]
pub async fn log_files_prune(state: State<'_, AppState>) -> Result<usize, String> {
    let dir = log_dir(&state);
    let removed = tauri::async_runtime::spawn_blocking(move || clear_old_daily_logs(&dir))
        .await
        .map_err(|error| error.to_string())??;
    super::event("logging.retention", "log-files.prune")
        .field("removed", removed)
        .info();
    Ok(removed)
}

#[tauri::command]
pub fn log_dir_open(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let dir = log_dir(&state);
    app.opener()
        .open_path(dir.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|error| format!("failed to open log directory: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validated_log_path_rejects_traversal() {
        let dir = Path::new("logs");
        for name in ["../x.log", "..\\x.log", "a/b.log", "x.txt", "", ".log/.."] {
            assert!(validated_log_path(dir, name).is_err(), "accepted {name}");
        }
    }

    #[test]
    fn read_tail_skips_partial_first_line() {
        let dir = crate::logging::test_support::temp_test_dir("tail");
        let path = dir.join("20260821.log");
        fs::write(&path, b"line one\nline two\nline three\n").unwrap();

        let full = read_tail(&path, 1024).unwrap();
        assert_eq!(full, "line one\nline two\nline three\n");

        let tail = read_tail(&path, 20).unwrap();
        assert!(tail.starts_with("line two") || tail.starts_with("line three"));
        assert!(!tail.contains("one"));

        fs::remove_dir_all(&dir).ok();
    }
}
