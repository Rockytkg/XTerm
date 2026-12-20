use super::{
    listener,
    models::{emit_file_service_config, FileServicePublicConfig},
    FileServiceProtocol,
};
use crate::logging;
use tauri::AppHandle;
use tokio::sync::{oneshot, watch};

pub(super) struct Runtime {
    protocol: FileServiceProtocol,
    port: u16,
    shutdown: watch::Sender<bool>,
    task: tauri::async_runtime::JoinHandle<()>,
    cleanup: oneshot::Receiver<Result<(), String>>,
}

impl Runtime {
    pub(super) async fn tcp(
        app: AppHandle,
        config: FileServicePublicConfig,
        protocol: FileServiceProtocol,
        shutdown: watch::Sender<bool>,
        worker: Result<listener::Worker, String>,
    ) -> Result<Self, String> {
        let worker = match worker {
            Ok(worker) => worker,
            Err(error) => return Err(protocol.rollback(config.port, error).await),
        };
        Ok(Self::monitor(app, config, protocol, shutdown, async move {
            worker.await.map_err(|error| error.to_string())?
        }))
    }

    pub(super) fn monitor(
        app: AppHandle,
        config: FileServicePublicConfig,
        protocol: FileServiceProtocol,
        shutdown: watch::Sender<bool>,
        worker: impl std::future::Future<Output = Result<(), String>> + Send + 'static,
    ) -> Self {
        let port = config.port;
        let observer = shutdown.subscribe();
        let (report, cleanup) = oneshot::channel();
        let task = tauri::async_runtime::spawn(async move {
            if let Err(error) = worker.await {
                logging::event("file_service.runtime", "file_service.task.failed")
                    .field("protocol", protocol)
                    .field("error", error)
                    .warn();
                if *observer.borrow() {
                    return;
                }
                // 授权可能比监听器停机耗时更长。重启等待同一次清理，避免旧任务误删新规则。
                tauri::async_runtime::spawn(async move {
                    let result = protocol.remove_rule(port).await;
                    if let Err(error) = &result {
                        logging::event(
                            "file_service.runtime",
                            "file_service.firewall.cleanup_failed",
                        )
                        .field("protocol", protocol)
                        .field("error", error)
                        .warn();
                    }
                    let _ = report.send(result);
                });
                emit_file_service_config(&app, config);
            }
        });
        Self {
            protocol,
            port,
            shutdown,
            task,
            cleanup,
        }
    }

    pub(super) fn is_running(&self) -> bool {
        !self.task.inner().is_finished()
    }

    pub(super) async fn stop(self) -> Result<(), String> {
        let _ = self.shutdown.send(true);
        use crate::runtime_task::{await_runtime_task, RuntimeTaskOutcome};
        let protocol = self.protocol;
        let task = match await_runtime_task(self.task, listener::DRAIN_TIMEOUT).await {
            RuntimeTaskOutcome::Completed => Ok(()),
            RuntimeTaskOutcome::JoinFailed(error) => {
                Err(format!("{protocol} server task failed: {error}"))
            }
            RuntimeTaskOutcome::TimedOut => Err(format!(
                "timed out stopping {protocol} server; the server task was aborted"
            )),
        };
        // 正常停服时在调用方的重启上下文清理，便于合并下一次授权。
        let cleanup = match self.cleanup.await {
            Ok(result) => result,
            Err(_) => self.protocol.remove_rule(self.port).await,
        };
        match (task, cleanup) {
            (Err(task), Err(cleanup)) => Err(format!("{task}; {cleanup}")),
            (result, Ok(())) | (Ok(()), result) => result,
        }
    }
}
