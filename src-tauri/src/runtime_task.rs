//! 长驻服务运行时任务的统一关停收尾。

use std::time::Duration;

/// 发出关停信号后等待服务任务退出的结果。各服务对结果的记录与上报方式不同
/// （结构化 warn、静默或硬错误），交由调用方决定。
pub(crate) enum RuntimeTaskOutcome {
    Completed,
    JoinFailed(tauri::Error),
    TimedOut,
}

/// 发出关停信号后等待服务任务完成；超过 `drain_timeout` 则中止任务，
/// 避免卡死的任务永远挂住停止流程。
pub(crate) async fn await_runtime_task(
    mut task: tauri::async_runtime::JoinHandle<()>,
    drain_timeout: Duration,
) -> RuntimeTaskOutcome {
    tokio::select! {
        result = &mut task => match result {
            Ok(()) => RuntimeTaskOutcome::Completed,
            Err(error) => RuntimeTaskOutcome::JoinFailed(error),
        },
        _ = tokio::time::sleep(drain_timeout) => {
            task.abort();
            let _ = task.await;
            RuntimeTaskOutcome::TimedOut
        }
    }
}
