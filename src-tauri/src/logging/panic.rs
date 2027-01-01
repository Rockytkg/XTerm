use std::{
    fs::OpenOptions,
    io::Write,
    path::{Path, PathBuf},
};

use chrono::Local;

use super::retention::{cap_emergency_file, EMERGENCY_FILE_MAX_BYTES};

/// panic 详情追加到此文件，绕过常规日志管线（fern 管线可能已损坏或尚未 flush），
/// 确保崩溃一定在磁盘留下记录。
pub const PANIC_LOG_FILE: &str = "panic.log";
/// 日志 target 建立之前发生的启动失败写入此文件。
pub const STARTUP_ERROR_LOG_FILE: &str = "startup-error.log";

/// 日志目录只有在 `AppPaths::initialize` 成功后才能确定；panic 钩子安装得更早，
/// 目录设置好后从这里读取。
static PANIC_LOG_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// 尽早且仅一次安装进程 panic 钩子。钩子用普通 `fs` 追加把 panic 信息写入 `<log_dir>/panic.log`，
/// 刻意绕过 fern 日志管线（panic 可能正是它引发的）；日志锁可能被持有时绝不能重入日志器。
pub fn install_panic_hook() {
    static HOOK_ONCE: std::sync::Once = std::sync::Once::new();
    HOOK_ONCE.call_once(|| {
        std::panic::set_hook(Box::new(move |info| {
            let message = format!("panic: {info}");
            if let Some(log_dir) = PANIC_LOG_DIR.get() {
                append_emergency_line(log_dir, PANIC_LOG_FILE, &message);
            }
            let _ = writeln!(std::io::stderr(), "{message}");
        }));
    });
}

pub fn set_panic_log_dir(log_dir: PathBuf) {
    let _ = PANIC_LOG_DIR.set(log_dir);
}

/// 尽力向日志文件追加一行，即使常规日志管线不可用（启动失败、panic）也必须能工作。
/// 追加前先截尾，防止反复崩溃导致文件无限增长。所有错误均有意忽略：调用方本已处于失败路径。
pub fn append_emergency_line(dir: &Path, file_name: &str, line: &str) {
    let path = dir.join(file_name);
    cap_emergency_file(&path, EMERGENCY_FILE_MAX_BYTES);
    let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) else {
        return;
    };
    let timestamp = Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
    let _ = writeln!(file, "[{timestamp}] {line}");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emergency_log_appends_without_a_logger() {
        let dir = crate::logging::test_support::temp_test_dir("emergency");
        append_emergency_line(&dir, PANIC_LOG_FILE, "first");
        append_emergency_line(&dir, PANIC_LOG_FILE, "second");
        let text = std::fs::read_to_string(dir.join(PANIC_LOG_FILE)).unwrap();
        let mut lines = text.lines();
        assert!(lines.next().unwrap().ends_with("first"));
        assert!(lines.next().unwrap().ends_with("second"));
    }
}
