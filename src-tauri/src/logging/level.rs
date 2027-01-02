use std::sync::atomic::{AtomicUsize, Ordering};

use log::LevelFilter;

use crate::storage::Store;

pub(crate) const DEFAULT_LOG_LEVEL: LevelFilter = LevelFilter::Info;

/// Tauri 命令与文件 target 过滤器共享的运行时日志级别。`log::set_max_level` 在调用点拦截记录；
/// 该值额外驱动按日文件分发内的按 crate 级别钳制（插件的过滤器在启动后无法重建）。
static ACTIVE_LEVEL: AtomicUsize = AtomicUsize::new(DEFAULT_LOG_LEVEL as usize);

pub fn active_level() -> LevelFilter {
    match ACTIVE_LEVEL.load(Ordering::Relaxed) {
        0 => LevelFilter::Off,
        1 => LevelFilter::Error,
        2 => LevelFilter::Warn,
        3 => LevelFilter::Info,
        4 => LevelFilter::Debug,
        _ => LevelFilter::Trace,
    }
}

pub fn set_active_level(level: LevelFilter) {
    ACTIVE_LEVEL.store(level as usize, Ordering::Relaxed);
}

/// 解析持久化或用户传入的级别名称；接受 `warning` 作为 `warn` 的别名。
pub(crate) fn parse_log_level(value: &str) -> Result<LevelFilter, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "error" => Ok(LevelFilter::Error),
        "warn" | "warning" => Ok(LevelFilter::Warn),
        "info" => Ok(LevelFilter::Info),
        "debug" => Ok(LevelFilter::Debug),
        "trace" => Ok(LevelFilter::Trace),
        _ => Err(format!("unsupported log level '{value}'")),
    }
}

/// 用于持久化和前端的标准小写名称。
pub(crate) fn log_level_name(level: LevelFilter) -> &'static str {
    match level {
        LevelFilter::Off => "off",
        LevelFilter::Error => "error",
        LevelFilter::Warn => "warn",
        LevelFilter::Info => "info",
        LevelFilter::Debug => "debug",
        LevelFilter::Trace => "trace",
    }
}

pub fn persisted_log_level(store: &Store) -> LevelFilter {
    match store.setting_value("logLevel") {
        Ok(Some(value)) => match parse_log_level(&value) {
            Ok(level) => level,
            Err(_) => {
                log::warn!(
                    target: "logging.level",
                    "unsupported persisted log level '{value}'; falling back to {}",
                    log_level_name(DEFAULT_LOG_LEVEL)
                );
                DEFAULT_LOG_LEVEL
            }
        },
        Ok(None) => DEFAULT_LOG_LEVEL,
        Err(error) => {
            log::warn!(
                target: "logging.level",
                "failed to read persisted log level: {error}; falling back to {}",
                log_level_name(DEFAULT_LOG_LEVEL)
            );
            DEFAULT_LOG_LEVEL
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_accepts_aliases_and_rejects_unknown_levels() {
        assert_eq!(parse_log_level("warning"), Ok(LevelFilter::Warn));
        assert_eq!(parse_log_level(" trace "), Ok(LevelFilter::Trace));
        assert!(parse_log_level("verbose").is_err());
    }
}
