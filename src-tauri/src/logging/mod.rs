//! 应用日志系统。
//!
//! 架构：
//! - **级别**：持久化在设置存储（`logLevel`）中，启动时通过 [`persisted_log_level`] 加载一次到
//!   共享运行时级别（[`set_active_level`] / [`active_level`]）。`log::set_max_level` 在调用点拦截记录；
//!   运行时级别额外驱动按日文件分发内的按 crate 钳制，因此通过 `log_level_set` 修改级别立即生效——
//!   包括调高输出级别（插件静态的 `level_for` 做不到这一点）。
//! - **输出目标**：单个按日轮转的日志文件（`<log_dir>/YYYYMMDD.log`，由 [`daily_log_target`] 构建）。
//!   写入不做缓冲并逐条 flush，崩溃时不会丢失近期日志。
//! - **保留策略**：超过 7 天（或超出 14 个文件上限）的按日日志在启动和午夜轮转时清理；
//!   `panic.log` / `startup-error.log` 在每次追加前截尾至 4 MiB 以内。
//! - **约定**：结构化事件通过 [`event`] 发送，使用点分逻辑作用域（`terminal.connection_service`，
//!   对应前端日志作用域 `frontend.*`）；普通消息使用带显式 `target:` 作用域的 `log::<level>!`。
//!   不带 target 的裸宏仅保留在 panic/启动应急路径中，这些路径不得依赖本模块。

pub(crate) mod commands;
mod event;
mod level;
mod panic;
mod retention;
mod writer;

pub(crate) use event::{event, LogEvent};
pub use level::{active_level, persisted_log_level, set_active_level};
pub use panic::{
    append_emergency_line, install_panic_hook, set_panic_log_dir, STARTUP_ERROR_LOG_FILE,
};
pub use writer::daily_log_target;

#[cfg(test)]
pub(crate) mod test_support {
    use std::{
        fs,
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
    };

    static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

    /// 每个测试使用独立的临时目录，避免用例间共享状态。
    pub(crate) fn temp_test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "xterm-logging-test-{}-{}-{}",
            name,
            std::process::id(),
            TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).expect("failed to create test directory");
        dir
    }
}
