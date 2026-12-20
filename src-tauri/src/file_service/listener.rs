use crate::logging;
use std::{
    net::{SocketAddr, TcpListener as StdListener},
    time::Duration,
};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{oneshot, watch},
    task::JoinSet,
};

// 与 TFTP 的并发上限一致，达到上限时由内核监听队列暂存后续连接。
const MAX_SESSIONS: usize = 64;
const MAX_ACCEPT_FAILURES: u32 = 50;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) const DRAIN_TIMEOUT: Duration = Duration::from_secs(SHUTDOWN_TIMEOUT.as_secs() + 2);
pub(super) type Worker = oneshot::Receiver<Result<(), String>>;

// libunftp 和 russh 会自行派生任务，取消握手不能停止会话。服务独占一个
// 运行时，退出时回收所有子任务。长期运行的线程不占用应用阻塞池。
pub(super) async fn start<F, Fut>(
    scope: &'static str,
    listener: StdListener,
    mut shutdown: watch::Receiver<bool>,
    serve: F,
) -> Result<Worker, String>
where
    F: Fn(TcpStream, SocketAddr) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = Result<(), String>> + Send + 'static,
{
    let (ready, started) = oneshot::channel();
    let (done, worker) = oneshot::channel();
    let accept = async move {
        let listener = TcpListener::from_std(listener).map_err(|error| error.to_string())?;

        if ready.send(()).is_err() {
            return Ok(());
        }
        let mut sessions = JoinSet::new();
        let mut failures = 0;
        loop {
            tokio::select! {
                biased;
                _ = shutdown.changed() => return Ok(()),
                completed = sessions.join_next(), if !sessions.is_empty() => {
                    if let Some(Err(error)) = completed {
                        logging::event(scope, "listener.session.task_failed")
                            .field("error", error).warn();
                    }
                }
                accepted = listener.accept(), if sessions.len() < MAX_SESSIONS => {
                    let (stream, peer) = match accepted {
                        Ok(pair) => pair,
                        Err(error) => {
                            // 临时系统资源不足时退避，持续失败才停止服务。
                            failures += 1;
                            if failures >= MAX_ACCEPT_FAILURES {
                                return Err(format!("{scope} accept failed: {error}"));
                            }
                            if failures == 1 {
                                logging::event(scope, "listener.accept.failed")
                                    .field("error", error).warn();
                            }
                            tokio::select! {
                                _ = shutdown.changed() => return Ok(()),
                                _ = tokio::time::sleep(Duration::from_millis(100)) => {}
                            }
                            continue;
                        }
                    };
                    failures = 0;
                    let session = serve(stream, peer);
                    sessions.spawn(async move {
                        if let Err(error) = session.await {
                            logging::event(scope, "listener.session.failed")
                                .field("peer", peer)
                                .field("error", error)
                                .warn();
                        }
                    });
                }
            }
        }
    };
    std::thread::Builder::new()
        .name(scope.into())
        .spawn(move || {
            let result = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|error| error.to_string())
                .and_then(|runtime| {
                    let result = runtime.block_on(accept);
                    runtime.shutdown_timeout(SHUTDOWN_TIMEOUT);
                    result
                });
            let _ = done.send(result);
        })
        .map_err(|error| error.to_string())?;
    if started.await.is_err() {
        return match worker.await {
            Ok(Err(error)) => Err(error),
            Err(error) => Err(error.to_string()),
            Ok(Ok(())) => Err("TCP listener stopped during startup".into()),
        };
    }
    Ok(worker)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;
    use tokio::time::timeout;

    #[tokio::test]
    async fn stop_drops_detached_protocol_tasks() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = StdListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let (shutdown, rx) = watch::channel(false);
        let worker = start("test.runtime", listener, rx, |mut stream, _| async move {
            tokio::spawn(async move {
                stream.write_all(b"x").await.unwrap();
                let _ = stream.read_u8().await;
            });
            Ok(())
        })
        .await
        .unwrap();
        timeout(Duration::from_secs(3), async {
            let mut client = TcpStream::connect(address).await.unwrap();
            assert_eq!(client.read_u8().await.unwrap(), b'x');
            drop(shutdown);
            worker.await.unwrap().unwrap();
            assert_eq!(client.read(&mut [0; 1]).await.unwrap(), 0);
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn saturated_listener_resumes_after_session_finishes() {
        let listener = StdListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let (shutdown, rx) = watch::channel(false);
        let (tx, mut accepted) = tokio::sync::mpsc::unbounded_channel();
        let worker = start("test.runtime", listener, rx, move |stream, _| {
            let (release, wait) = oneshot::channel();
            tx.send(release).unwrap();
            async move {
                let _ = wait.await;
                drop(stream);
                Ok(())
            }
        })
        .await
        .unwrap();
        let mut clients = Vec::new();
        let mut releases = Vec::new();
        for _ in 0..MAX_SESSIONS {
            clients.push(TcpStream::connect(address).await.unwrap());
            releases.push(
                timeout(Duration::from_secs(3), accepted.recv())
                    .await
                    .unwrap()
                    .unwrap(),
            );
        }
        clients.push(TcpStream::connect(address).await.unwrap());
        assert!(timeout(Duration::from_millis(100), accepted.recv())
            .await
            .is_err());
        releases.pop().unwrap().send(()).unwrap();
        let _last = timeout(Duration::from_secs(3), accepted.recv())
            .await
            .unwrap()
            .unwrap();
        shutdown.send(true).unwrap();
        timeout(Duration::from_secs(3), worker)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}
