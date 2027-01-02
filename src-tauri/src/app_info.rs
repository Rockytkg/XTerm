use serde::Serialize;

const PROJECT_REPOSITORY_URL: &str = "https://github.com/Rockytkg/xterm";
const PROJECT_ISSUES_URL: &str = "https://github.com/Rockytkg/xterm/issues";
const PROJECT_AUTHOR_URL: &str = "https://github.com/Rockytkg";
const PROJECT_LICENSE_URL: &str = "https://github.com/Rockytkg/xterm/blob/main/LICENSE";
const PROJECT_LICENSE: &str = "MIT";
const PROJECT_AUTHOR: &str = "Rockytkg";

#[derive(Serialize)]
pub struct AppMetadata {
    version: &'static str,
    author: &'static str,
    author_url: &'static str,
    license: &'static str,
    license_url: &'static str,
    repository_url: &'static str,
    issues_url: &'static str,
}

#[tauri::command]
pub fn app_metadata() -> AppMetadata {
    AppMetadata {
        version: env!("CARGO_PKG_VERSION"),
        author: PROJECT_AUTHOR,
        author_url: PROJECT_AUTHOR_URL,
        license: PROJECT_LICENSE,
        license_url: PROJECT_LICENSE_URL,
        repository_url: PROJECT_REPOSITORY_URL,
        issues_url: PROJECT_ISSUES_URL,
    }
}

/// 重启应用，使仅在启动时生效的设置变更生效。
#[tauri::command]
pub fn app_restart(app: tauri::AppHandle) {
    log::info!(target: "app.update", "restarting application by user request");
    app.restart();
}
