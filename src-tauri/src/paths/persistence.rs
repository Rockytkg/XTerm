use std::path::{Path, PathBuf};

use super::{PersistedPathSettings, DATA_DIR_NAME};

pub(super) fn read_path_settings(install_dir: &Path) -> Result<PersistedPathSettings, String> {
    let path = path_settings_file(install_dir);
    if !path.exists() {
        return Ok(empty_path_settings());
    }
    let raw = std::fs::read_to_string(path)
        .map_err(|error| format!("failed to read path settings: {error}"))?;
    // 文件写入不完整或被手工改坏不能导致启动失败：记录告警并回退默认目录，视同文件不存在。
    Ok(serde_json::from_str(&raw).unwrap_or_else(|error| {
        crate::logging::event("paths.persistence", "paths.settings.parse_failed")
            .field("error", error.to_string())
            .warn();
        empty_path_settings()
    }))
}

pub(super) async fn write_path_settings_async(
    install_dir: &Path,
    settings: &PersistedPathSettings,
) -> Result<(), String> {
    let path = path_settings_file(install_dir);
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| format!("failed to create path settings directory: {error}"))?;
    }
    let raw = serde_json::to_string_pretty(settings)
        .map_err(|error| format!("failed to serialize path settings: {error}"))?;
    // 先写临时文件再重命名，避免写入中途崩溃留下截断文件导致旧版本无法启动。
    let temporary = path.with_extension("json.tmp");
    tokio::fs::write(&temporary, raw)
        .await
        .map_err(|error| format!("failed to write path settings: {error}"))?;
    tokio::fs::rename(&temporary, &path)
        .await
        .map_err(|error| format!("failed to replace path settings: {error}"))
}

fn path_settings_file(install_dir: &Path) -> PathBuf {
    install_dir.join(DATA_DIR_NAME).join("paths.json")
}

fn empty_path_settings() -> PersistedPathSettings {
    PersistedPathSettings {
        data_dir: None,
        log_dir: None,
    }
}
