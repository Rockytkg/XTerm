use std::{collections::HashMap, future::Future, pin::Pin, sync::Arc, time::Duration};

use parking_lot::{Mutex, MutexGuard};
use tokio::sync::watch;

use crate::{
    file_service::FileServiceManager,
    logging,
    proxy::ProxyManager,
    storage::Store,
    terminal::{
        domain::ProtocolKind,
        internal::{trzsz::TrzszRuntime, ResolvedConnection, TerminalSession},
        runtime_registry::{MonitorTaskSlot, TerminalRuntimeRegistry},
    },
};

// 初始化和缓存共享同一个取消信号。关闭后在途初始化只能写入已失效的槽位。
#[derive(Default)]
pub(crate) struct SftpSlot {
    session: tokio::sync::OnceCell<SftpSession>,
    closed: tokio_util::sync::CancellationToken,
}

impl SftpSlot {
    pub(crate) async fn get_or_init<F, Fut>(&self, open: F) -> Result<SftpSession, String>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<russh_sftp::client::SftpSession, String>>,
    {
        let init = self.session.get_or_try_init(|| async {
            open()
                .await
                .map(|client| SftpSession::new(client, self.closed.clone()))
        });
        self.closed
            .run_until_cancelled(init)
            .await
            .ok_or_else(|| "SFTP session is closed".to_string())?
            .cloned()
    }
}

/// Serialized async handle for a cached SFTP subsystem.
#[derive(Clone)]
pub struct SftpSession {
    inner: Arc<tokio::sync::Mutex<russh_sftp::client::SftpSession>>,
    closed: tokio_util::sync::CancellationToken,
}

/// 监控任务守卫：身份（区分同一会话的先后绑定）与停止信号接收端。
/// 注册表在移除或替换绑定时发送停止信号，等待方事件驱动接收，无需轮询。
pub(crate) struct MonitorTaskGuard {
    slot: Arc<MonitorTaskSlot>,
    stop: watch::Receiver<bool>,
}

impl MonitorTaskGuard {
    /// 等待停止信号；sender 被丢弃（绑定随注册表销毁）同样视为停止。
    pub(crate) async fn stopped(&self) {
        let mut stop = self.stop.clone();
        let _ = stop.wait_for(|stopped| *stopped).await;
    }
}

impl SftpSession {
    fn new(
        sftp: russh_sftp::client::SftpSession,
        closed: tokio_util::sync::CancellationToken,
    ) -> Self {
        Self {
            inner: Arc::new(tokio::sync::Mutex::new(sftp)),
            closed,
        }
    }

    // 长传输可以占用锁，但会话关闭后排队的操作无需再等待传输结束。
    pub(crate) async fn lock_open(
        &self,
    ) -> Result<tokio::sync::MutexGuard<'_, russh_sftp::client::SftpSession>, String> {
        self.closed
            .run_until_cancelled(self.inner.lock())
            .await
            .filter(|_| !self.closed.is_cancelled())
            .ok_or_else(|| "SFTP session is closed".to_owned())
    }

    pub async fn run_with_timeout<R, F>(&self, timeout: Duration, job: F) -> Result<R, String>
    where
        R: Send + 'static,
        F: for<'a> FnOnce(
                &'a russh_sftp::client::SftpSession,
            )
                -> Pin<Box<dyn Future<Output = Result<R, String>> + Send + 'a>>
            + Send
            + 'static,
    {
        let sftp = self.lock_open().await?;
        let result = tokio::time::timeout(timeout, job(&sftp)).await;
        if !matches!(result, Ok(Ok(_))) {
            // SSH 负责保活。仅在操作失败后检查独立的 SFTP 子系统是否仍能应答。
            // 目录无权限等 STATUS 也是有效应答，不能根据包含路径的错误文案判断断线。
            use russh_sftp::client::error::Error;
            let probe = tokio::time::timeout(Duration::from_secs(10), sftp.metadata("."));
            if let Some(reply) = self.closed.run_until_cancelled(probe).await {
                if !matches!(reply, Ok(Ok(_) | Err(Error::Status(_) | Error::Limited(_)))) {
                    self.close();
                }
            }
        }
        result.map_err(|_| {
            format!(
                "SFTP operation timed out after {} seconds",
                timeout.as_secs()
            )
        })?
    }

    pub fn close(&self) {
        self.closed.cancel();
    }

    pub(crate) fn preview_token(&self) -> tokio_util::sync::CancellationToken {
        self.closed.child_token()
    }
}

pub struct AppState {
    store: Arc<Mutex<Store>>,
    paths: Mutex<crate::paths::AppPaths>,
    /// Immutable copy of the paths resolved at startup. `path_settings_set`
    /// hot-replaces `paths` so new values persist and display immediately, but
    /// the running store and file logger still write to the startup locations
    /// until restart — runtime consumers (log viewer, SFTP host key) must
    /// read this snapshot to stay consistent with them.
    startup_paths: crate::paths::AppPaths,
    proxy: Mutex<ProxyManager>,
    proxy_operation_lock: Arc<tokio::sync::Mutex<()>>,
    file_service: Mutex<FileServiceManager>,
    file_service_operation_lock: Arc<tokio::sync::Mutex<()>>,
    pub(crate) terminal: TerminalRuntimeRegistry,
    transient_connections: Mutex<HashMap<String, ResolvedConnection>>,
    connection_protocols: Mutex<HashMap<String, ProtocolKind>>,
    connection_open_scopes: Mutex<HashMap<String, ConnectionOpenState>>,
    temporary_host_keys: Mutex<HashMap<String, TemporaryHostKeyTrust>>,
    pub(crate) previews: crate::terminal::internal::preview::Registry,
    sftp_sessions: Mutex<HashMap<String, Arc<SftpSlot>>>,
    trzsz_runtime: Mutex<TrzszRuntime>,
}

struct ConnectionOpenState {
    connection_id: String,
    pending_ssh: Option<Box<crate::terminal::internal::SshHostKeyPending>>,
    authenticating: bool,
    guard: Arc<()>,
    cancel: watch::Sender<bool>,
}

impl Drop for ConnectionOpenState {
    fn drop(&mut self) {
        if let Some(pending) = self.pending_ssh.take() {
            pending.disconnect("host key confirmation ended");
        }
    }
}

#[derive(Clone, Debug)]
pub struct ConnectionOpenScope {
    guard: Arc<()>,
    cancel: watch::Receiver<bool>,
}

impl ConnectionOpenScope {
    pub fn is_cancelled(&self) -> bool {
        *self.cancel.borrow()
    }

    fn matches(&self, guard: &Arc<()>) -> bool {
        Arc::ptr_eq(&self.guard, guard)
    }

    pub async fn cancelled(&mut self) {
        while !*self.cancel.borrow_and_update() {
            if self.cancel.changed().await.is_err() {
                break;
            }
        }
    }
}

#[derive(Clone, Debug)]
struct TemporaryHostKeyTrust {
    host: String,
    port: u16,
    fingerprint: String,
}

impl AppState {
    pub fn new(store: Store, paths: crate::paths::AppPaths) -> Self {
        let proxy = ProxyManager::from_store(&store);
        let file_service = FileServiceManager::from_store(&store);
        Self {
            store: Arc::new(Mutex::new(store)),
            startup_paths: paths.clone(),
            paths: Mutex::new(paths),
            proxy: Mutex::new(proxy),
            proxy_operation_lock: Arc::new(tokio::sync::Mutex::new(())),
            file_service: Mutex::new(file_service),
            file_service_operation_lock: Arc::new(tokio::sync::Mutex::new(())),
            terminal: TerminalRuntimeRegistry::new(),
            transient_connections: Mutex::new(HashMap::new()),
            connection_protocols: Mutex::new(HashMap::new()),
            connection_open_scopes: Mutex::new(HashMap::new()),
            temporary_host_keys: Mutex::new(HashMap::new()),
            previews: Default::default(),
            sftp_sessions: Mutex::new(HashMap::new()),
            trzsz_runtime: Mutex::new(TrzszRuntime::default()),
        }
    }

    pub fn store(&self) -> MutexGuard<'_, Store> {
        self.store.lock()
    }

    pub async fn run_store_blocking<R, F>(&self, operation: F) -> Result<R, String>
    where
        R: Send + 'static,
        F: FnOnce(&mut Store) -> Result<R, String> + Send + 'static,
    {
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || {
            let mut store = store.lock();
            operation(&mut store)
        })
        .await
        .map_err(|error| format!("store operation task failed: {error}"))?
    }

    pub fn paths(&self) -> MutexGuard<'_, crate::paths::AppPaths> {
        self.paths.lock()
    }

    /// The paths the store and file logger actually opened at startup. Use
    /// this (not `paths()`) for anything that must agree with those running
    /// consumers; `paths()` may already point at next-launch directories.
    pub fn startup_paths(&self) -> &crate::paths::AppPaths {
        &self.startup_paths
    }

    pub fn proxy(&self) -> MutexGuard<'_, ProxyManager> {
        self.proxy.lock()
    }

    pub fn proxy_operation_lock(&self) -> Arc<tokio::sync::Mutex<()>> {
        self.proxy_operation_lock.clone()
    }

    pub fn file_service(&self) -> MutexGuard<'_, FileServiceManager> {
        self.file_service.lock()
    }

    pub fn file_service_operation_lock(&self) -> Arc<tokio::sync::Mutex<()>> {
        self.file_service_operation_lock.clone()
    }

    pub fn sessions(&self) -> MutexGuard<'_, HashMap<String, TerminalSession>> {
        self.terminal.sessions.lock()
    }

    pub fn remember_transient_connection(&self, connection: ResolvedConnection) {
        logging::event(
            "state.transient_connections",
            "transient_connection.remember",
        )
        .field("connection_id", &connection.id)
        .field("protocol", connection.protocol)
        .maybe_field("host", connection.host.clone())
        .maybe_field("port", connection.port)
        .maybe_field("user", connection.user.clone())
        .debug();
        self.transient_connections
            .lock()
            .insert(connection.id.clone(), connection);
    }

    pub fn transient_connection(&self, connection_id: &str) -> Option<ResolvedConnection> {
        self.transient_connections
            .lock()
            .get(connection_id)
            .cloned()
    }

    pub fn forget_transient_connection(&self, connection_id: &str) {
        if self
            .transient_connections
            .lock()
            .remove(connection_id)
            .is_some()
        {
            logging::event("state.transient_connections", "transient_connection.forget")
                .field("connection_id", connection_id)
                .debug();
        }
    }

    pub fn try_bind_monitor_task(&self, session_id: &str) -> Option<MonitorTaskGuard> {
        let mut tasks = self.terminal.monitor_tasks.lock();
        if tasks.contains_key(session_id) {
            return None;
        }
        let (stop, stop_receiver) = watch::channel(false);
        let slot = Arc::new(MonitorTaskSlot { stop });
        tasks.insert(session_id.to_owned(), slot.clone());
        Some(MonitorTaskGuard {
            slot,
            stop: stop_receiver,
        })
    }

    // 旧任务可能在停止、重新启动之后才退出，不能按会话 ID 删除新任务。
    pub fn finish_monitor_task(&self, session_id: &str, guard: &MonitorTaskGuard) {
        let mut tasks = self.terminal.monitor_tasks.lock();
        if tasks
            .get(session_id)
            .is_some_and(|slot| Arc::ptr_eq(slot, &guard.slot))
        {
            tasks.remove(session_id);
        }
    }

    pub fn remove_monitor_task(&self, session_id: &str) {
        if let Some(slot) = self.terminal.monitor_tasks.lock().remove(session_id) {
            let _ = slot.stop.send(true);
            logging::event("state.monitor_tasks", "monitor_task.remove")
                .field("session_id", session_id)
                .debug();
        }
    }

    pub fn bind_session_connection(&self, session_id: &str, connection_id: &str) {
        self.terminal
            .bind_session_connection(session_id, connection_id);
        logging::event("state.session_binding", "session_connection.bind")
            .field("session_id", session_id)
            .field("connection_id", connection_id)
            .debug();
    }

    pub fn connection_id_for_session(&self, session_id: &str) -> Option<String> {
        self.terminal.connection_id_for_session(session_id)
    }

    fn unbind_session_connection(&self, session_id: &str) {
        if let Some(connection_id) = self.terminal.unbind_session_connection(session_id) {
            logging::event("state.session_binding", "session_connection.unbind")
                .field("session_id", session_id)
                .field("connection_id", connection_id)
                .debug();
        }
    }

    pub(crate) fn release_session_resources(&self, session_id: &str) {
        let removed = self.sessions().remove(session_id);
        if let Some(session) = removed {
            session.resources.dispose();
        }
        self.remove_monitor_task(session_id);
        crate::terminal::internal::cancel_sftp_transfers_for_session(session_id);
        self.remove_sftp_session(session_id);
        self.unbind_session_connection(session_id);
    }

    pub(crate) fn set_connection_protocol(&self, connection_id: &str, protocol: ProtocolKind) {
        self.connection_protocols
            .lock()
            .insert(connection_id.to_string(), protocol);
    }

    // Deep-link (transient) connections have no persisted profile; once their
    // last session and open attempt end, drop resolved copies that may hold
    // inline passwords, along with connection-scoped temporary host-key trust.
    pub(crate) fn cleanup_idle_connection(&self, connection_id: &str) {
        if connection_id.is_empty()
            || !self.session_ids_for_connection(connection_id).is_empty()
            || self.has_connection_open(connection_id)
        {
            return;
        }
        self.forget_transient_connection(connection_id);
        self.remove_temporary_host_key_for_connection(connection_id);
        self.connection_protocols.lock().remove(connection_id);
    }

    pub fn begin_connection_open(
        &self,
        request_id: &str,
        connection_id: &str,
    ) -> ConnectionOpenScope {
        let (cancel, receiver) = watch::channel(false);
        let guard = Arc::new(());
        let previous = self.connection_open_scopes.lock().insert(
            request_id.to_string(),
            ConnectionOpenState {
                connection_id: connection_id.into(),
                guard: guard.clone(),
                cancel,
                pending_ssh: None,
                authenticating: false,
            },
        );
        if let Some(previous) = previous {
            previous.cancel.send_replace(true);
        }
        ConnectionOpenScope {
            guard,
            cancel: receiver,
        }
    }

    pub fn has_connection_open(&self, connection_id: &str) -> bool {
        self.connection_open_scopes
            .lock()
            .values()
            .any(|entry| entry.connection_id == connection_id)
    }

    pub(crate) fn park_ssh_challenge(
        &self,
        request_id: &str,
        scope: &ConnectionOpenScope,
        pending: crate::terminal::internal::SshHostKeyPending,
    ) -> bool {
        let mut opens = self.connection_open_scopes.lock();
        if let Some(entry) = opens.get_mut(request_id).filter(|entry| {
            scope.matches(&entry.guard) && entry.pending_ssh.is_none() && !entry.authenticating
        }) {
            entry.pending_ssh = Some(Box::new(pending));
            return true;
        }
        drop(opens);
        pending.disconnect("connection superseded");
        false
    }

    pub(crate) fn take_ssh_challenge(
        &self,
        request_id: &str,
        scope: &ConnectionOpenScope,
    ) -> Option<Box<crate::terminal::internal::SshHostKeyPending>> {
        self.connection_open_scopes
            .lock()
            .get_mut(request_id)
            .filter(|entry| entry.authenticating && scope.matches(&entry.guard))?
            .pending_ssh
            .take()
    }

    pub(crate) fn expire_ssh_challenge(&self, request_id: &str, scope: &ConnectionOpenScope) {
        let mut opens = self.connection_open_scopes.lock();
        if opens.get(request_id).is_some_and(|entry| {
            scope.matches(&entry.guard) && !entry.authenticating && entry.pending_ssh.is_some()
        }) {
            let expired = opens.remove(request_id);
            drop(opens);
            drop(expired);
        }
    }

    pub fn monitor_task_matches(&self, session_id: &str, guard: &MonitorTaskGuard) -> bool {
        self.terminal
            .monitor_tasks
            .lock()
            .get(session_id)
            .is_some_and(|current| Arc::ptr_eq(current, &guard.slot))
    }

    pub fn connection_open_matches(&self, request_id: &str, scope: &ConnectionOpenScope) -> bool {
        self.connection_open_scopes
            .lock()
            .get(request_id)
            .is_some_and(|current| !*current.cancel.borrow() && scope.matches(&current.guard))
    }

    pub fn claim_ssh_challenge(
        &self,
        request_id: &str,
        connection_id: &str,
    ) -> Option<ConnectionOpenScope> {
        let mut opens = self.connection_open_scopes.lock();
        let entry = opens.get_mut(request_id)?;
        if entry.connection_id != connection_id
            || entry.authenticating
            || entry.pending_ssh.is_none()
        {
            return None;
        }
        entry.authenticating = true;
        Some(ConnectionOpenScope {
            guard: entry.guard.clone(),
            cancel: entry.cancel.subscribe(),
        })
    }

    pub fn finish_connection_open(&self, request_id: &str, scope: &ConnectionOpenScope) {
        let mut opens = self.connection_open_scopes.lock();
        if opens
            .get(request_id)
            .is_some_and(|entry| scope.matches(&entry.guard))
        {
            let finished = opens.remove(request_id);
            drop(opens);
            drop(finished);
        }
    }

    pub fn cancel_connection_open(&self, request_id: &str, connection_id: &str) {
        let mut opens = self.connection_open_scopes.lock();
        if opens
            .get(request_id)
            .is_some_and(|entry| entry.connection_id == connection_id)
        {
            let previous = opens.remove(request_id);
            drop(opens);
            if let Some(previous) = previous {
                previous.cancel.send_replace(true);
            }
        }
    }

    pub(crate) fn connection_protocol(&self, connection_id: &str) -> Option<ProtocolKind> {
        self.connection_protocols.lock().get(connection_id).copied()
    }

    pub(crate) fn session_ids_for_connection(&self, connection_id: &str) -> Vec<String> {
        self.terminal.session_ids_for_connection(connection_id)
    }

    pub fn serial_sessions_for_ports(&self, ports: &[String]) -> Vec<(String, TerminalSession)> {
        let normalized_ports: Vec<String> = ports
            .iter()
            .map(|port| port.trim().to_ascii_lowercase())
            .filter(|port| !port.is_empty())
            .collect();
        if normalized_ports.is_empty() {
            return Vec::new();
        }

        let sessions = self.terminal.sessions.lock();
        sessions
            .iter()
            .filter(|(_session_id, session)| {
                session
                    .resources
                    .serial_port()
                    .map(|port| {
                        normalized_ports
                            .iter()
                            .any(|candidate| candidate == &port.to_ascii_lowercase())
                    })
                    .unwrap_or(false)
            })
            .map(|(session_id, session)| (session_id.clone(), session.clone()))
            .collect()
    }

    pub fn trust_host_key_once_for_connection(
        &self,
        connection_id: &str,
        host: &str,
        port: u16,
        fingerprint: &str,
    ) {
        self.temporary_host_keys.lock().insert(
            connection_id.to_string(),
            TemporaryHostKeyTrust {
                host: host.to_string(),
                port,
                fingerprint: fingerprint.to_string(),
            },
        );
    }

    pub fn has_host_key_trusted_once_for_connection(
        &self,
        connection_id: &str,
        host: &str,
        port: u16,
    ) -> bool {
        self.temporary_host_keys
            .lock()
            .get(connection_id)
            .is_some_and(|stored| stored.host == host && stored.port == port)
    }

    pub fn trusted_once_fingerprint_for_connection(
        &self,
        connection_id: &str,
        host: &str,
        port: u16,
    ) -> Option<String> {
        self.temporary_host_keys
            .lock()
            .get(connection_id)
            .filter(|stored| stored.host == host && stored.port == port)
            .map(|stored| stored.fingerprint.clone())
    }

    pub fn remove_temporary_host_key_for_connection(&self, connection_id: &str) {
        self.temporary_host_keys.lock().remove(connection_id);
    }

    pub(crate) fn sftp_slot(&self, session_id: &str) -> Result<Arc<SftpSlot>, String> {
        // 与终端移除互斥，避免结束后重新注册孤立的 SFTP 初始化任务。
        let sessions = self.sessions();
        if !sessions
            .get(session_id)
            .is_some_and(|session| session.capabilities.sftp)
        {
            return Err("SFTP session is closed".into());
        }
        let mut slots = self.sftp_sessions.lock();
        let slot = slots.entry(session_id.into()).or_default();
        if slot.closed.is_cancelled() {
            self.previews.disconnect(session_id);
            *slot = Arc::default();
        }
        Ok(slot.clone())
    }

    pub fn remove_sftp_session(&self, session_id: &str) {
        let mut slots = self.sftp_sessions.lock();
        if let Some(slot) = slots.remove(session_id) {
            slot.closed.cancel();
            self.previews.disconnect(session_id);
        }
    }

    pub fn trzsz_runtime(&self) -> MutexGuard<'_, TrzszRuntime> {
        self.trzsz_runtime.lock()
    }
}

#[cfg(test)]
mod tests {
    use super::AppState;
    use crate::terminal::{domain::ProtocolKind, internal::ResolvedConnection};
    use std::path::PathBuf;

    fn temp_app_state() -> (AppState, PathBuf) {
        let dir = std::env::temp_dir().join(format!("xterm-state-test-{}", crate::ids::new_id()));
        std::fs::create_dir_all(&dir).expect("temp dir should be created");
        let store = crate::storage::Store::open(&dir).expect("temp store should open");
        let state = AppState::new(store, crate::paths::AppPaths::for_tests(dir.clone()));
        (state, dir)
    }

    #[test]
    fn open_requests_are_scoped_to_their_tab_and_generation() {
        let (state, dir) = temp_app_state();
        let old = state.begin_connection_open("tab-a", "profile");
        let other = state.begin_connection_open("tab-b", "profile");
        let new = state.begin_connection_open("tab-a", "profile");
        assert!(old.is_cancelled());
        state.finish_connection_open("tab-a", &old);
        state.cancel_connection_open("tab-a", "other-profile");
        assert!(state.connection_open_matches("tab-a", &new));
        state.cancel_connection_open("tab-a", "profile");
        assert!(new.is_cancelled());
        assert!(state.connection_open_matches("tab-b", &other));
        assert!(state.has_connection_open("profile"));
        state.finish_connection_open("tab-b", &other);
        assert!(!state.has_connection_open("profile"));
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sftp_permission_denied_preserves_session_and_close_unblocks_waiters() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (client, mut peer) = tokio::io::duplex(128);
        let handshake = async {
            let mut init = [0; 9];
            peer.read_exact(&mut init).await.unwrap();
            assert_eq!(init[4], 1);
            peer.write_all(&[0, 0, 0, 5, 2, 0, 0, 0, 3]).await.unwrap();
        };
        let (client, ()) = tokio::join!(russh_sftp::client::SftpSession::new(client), handshake);
        let session = super::SftpSession::new(client.unwrap(), Default::default());
        // 模拟受限账号，连当前目录的 STAT 都会被拒绝。
        let denied = async {
            let len = peer.read_u32().await.unwrap();
            let mut packet = vec![0; len as usize];
            peer.read_exact(&mut packet).await.unwrap();
            assert_eq!(packet[0], 17);
            peer.write_u32(17).await.unwrap();
            peer.write_u8(101).await.unwrap();
            peer.write_all(&packet[1..5]).await.unwrap();
            peer.write_u32(3).await.unwrap();
            peer.write_u64(0).await.unwrap();
        };
        let operation = session.run_with_timeout(std::time::Duration::from_secs(1), |_| {
            Box::pin(async { Err::<(), _>("permission denied: protocol.log".into()) })
        });
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            tokio::join!(operation, denied)
        })
        .await
        .unwrap();
        assert_eq!(result.unwrap_err(), "permission denied: protocol.log");
        let transfer = session.lock_open().await.unwrap();
        let waiter = session.lock_open();
        tokio::pin!(waiter);
        assert!(futures_util::poll!(&mut waiter).is_pending());
        session.close();
        assert!(matches!(
            futures_util::poll!(&mut waiter),
            std::task::Poll::Ready(Err(_))
        ));
        drop(transfer);
        assert!(session.lock_open().await.is_err());
    }

    #[tokio::test]
    async fn terminal_attach_cancellation_and_dropped_replies_release_the_channel() {
        use crate::terminal::{
            domain::ConnectionCapabilities,
            internal::{SessionCommand, TerminalSession},
            session_service,
        };
        let (state, dir) = temp_app_state();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        state.bind_session_connection("s", "c");
        state.sessions().insert(
            "s".into(),
            TerminalSession {
                tx,
                input_budget: std::sync::Arc::new(tokio::sync::Semaphore::new(1)),
                capabilities: ConnectionCapabilities::ssh(),
                resources: Default::default(),
                worker: std::sync::Arc::new(tokio::spawn(async {})),
            },
        );
        let old = state.sftp_slot("s").unwrap();
        let mut init = Box::pin(old.get_or_init(std::future::pending));
        tokio::select! { biased; _ = &mut init => panic!("unexpected completion"), _ = tokio::task::yield_now() => {} }
        state.remove_sftp_session("s");
        assert!(init.await.is_err());
        assert!(old.closed.is_cancelled());
        let next = state.sftp_slot("s").unwrap();
        old.closed.cancel();
        assert!(!next.closed.is_cancelled());
        let service = session_service();
        let attach = || service.attach(&state, "s", tauri::ipc::Channel::new(|_| Ok(())));
        let mut first = Box::pin(attach());
        let command =
            tokio::select! { result = &mut first => panic!("{result:?}"), cmd = rx.recv() => cmd };
        let Some(SessionCommand::Activate { reply, .. }) = command else {
            panic!()
        };
        let mut second = Box::pin(attach());
        tokio::select! { biased; result = &mut second => panic!("{result:?}"), _ = tokio::task::yield_now() => {} }
        assert!(rx.try_recv().is_err());
        drop(first);
        assert!(reply.send(Ok(())).is_err());
        let worker = async {
            let Some(SessionCommand::Activate { reply, .. }) = rx.recv().await else {
                panic!()
            };
            drop(reply);
        };
        let (result, ()) = tokio::join!(second, worker);
        assert!(result.is_err());
        assert_eq!(state.terminal.active_session_channel("s"), None);
        let (lease, ()) = tokio::join!(attach(), async {
            let Some(SessionCommand::Activate { reply, .. }) = rx.recv().await else {
                panic!()
            };
            reply.send(Ok(())).unwrap();
        });
        let lease = lease.unwrap();
        let sibling = attach().await.unwrap();
        assert!(sibling.already_active);
        let detach = |id| service.detach(&state, "s", lease.channel_id, id);
        detach(lease.subscription_id).await.unwrap();
        detach(lease.subscription_id).await.unwrap();
        assert!(rx.try_recv().is_err());
        let (result, ()) = tokio::join!(detach(sibling.subscription_id), async {
            let Some(SessionCommand::Deactivate { reply, .. }) = rx.recv().await else {
                panic!()
            };
            drop(reply);
        });
        assert!(result.is_err());
        assert_eq!(state.terminal.active_session_channel("s"), None);
        state.release_session_resources("s");
        assert!(next.closed.is_cancelled());
        assert!(state.sftp_slot("s").is_err());
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn monitor_registration_and_cleanup_are_generation_safe() {
        let (state, dir) = temp_app_state();
        let first = {
            let barrier = std::sync::Barrier::new(2);
            std::thread::scope(|workers| {
                let start = || {
                    barrier.wait();
                    state.try_bind_monitor_task("s")
                };
                let other = workers.spawn(start);
                let guards = [start(), other.join().unwrap()];
                assert_eq!(guards.iter().flatten().count(), 1);
                guards.into_iter().flatten().next().unwrap()
            })
        };
        assert!(state.try_bind_monitor_task("s").is_none());
        state.remove_monitor_task("s");
        let second = state.try_bind_monitor_task("s").unwrap();
        state.finish_monitor_task("s", &first);
        assert!(state.monitor_task_matches("s", &second));
        state.finish_monitor_task("s", &second);
        assert!(!state.monitor_task_matches("s", &second));
        drop(state);
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn transient_connection(id: &str) -> ResolvedConnection {
        ResolvedConnection {
            id: id.to_string(),
            open_request_id: None,
            open_scope: None,
            protocol: ProtocolKind::Ssh,
            host: Some("example.test".to_string()),
            port: Some(22),
            user: Some("root".to_string()),
            serial_port: None,
            baud_rate: None,
            serial_quick_auto_baud: None,
            data_bits: None,
            flow_control: None,
            parity: None,
            stop_bits: None,
            encoding: None,
            realtime_encoding_detection: None,
            auth_method: None,
            saved_credential_id: None,
            inline_password: None,
            inline_private_key: None,
            inline_private_key_passphrase: None,
            trust_host_key: None,
            accept_host_key_once: None,
            terminal_type: None,
            runtime_metrics: None,
            ssh_allow_legacy_algorithms: None,
            telnet_enter_sends: None,
            cols: None,
            rows: None,
            jump_hosts: None,
            vnc_shared: None,
            rdp_domain: None,
            rdp_scale_mode: None,
            rdp_clipboard_sync: None,
            rdp_resize_session: None,
        }
    }

    #[test]
    fn transient_connection_is_forgotten_once_its_last_session_is_gone() {
        let (state, dir) = temp_app_state();
        state.remember_transient_connection(transient_connection("conn-t"));
        assert!(state.transient_connection("conn-t").is_some());

        // The session-end hook relies on session_ids_for_connection to decide
        // whether the connection still has live sessions.
        state.bind_session_connection("session-1", "conn-t");
        state.bind_session_connection("session-2", "conn-t");
        assert_eq!(state.session_ids_for_connection("conn-t").len(), 2);

        state.unbind_session_connection("session-2");
        assert_eq!(state.session_ids_for_connection("conn-t").len(), 1);
        state.unbind_session_connection("session-1");
        assert!(state.session_ids_for_connection("conn-t").is_empty());

        state.forget_transient_connection("conn-t");
        assert!(state.transient_connection("conn-t").is_none());

        // Forgetting an unknown (e.g. workspace profile) id is a no-op.
        state.forget_transient_connection("conn-t");
        state.forget_transient_connection("profile-connection");

        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn connection_scoped_state_lasts_until_last_session_and_open_end() {
        let (state, dir) = temp_app_state();
        state.set_connection_protocol("conn-c", ProtocolKind::Ssh);
        state.trust_host_key_once_for_connection("conn-c", "example.test", 22, "SHA256:x");
        state.bind_session_connection("s1", "conn-c");
        state.bind_session_connection("s2", "conn-c");

        state.cleanup_idle_connection("conn-c");
        assert_eq!(state.connection_protocol("conn-c"), Some(ProtocolKind::Ssh));

        state.unbind_session_connection("s1");
        let scope = state.begin_connection_open("open-2", "conn-c");
        state.cleanup_idle_connection("conn-c");
        assert!(state.has_host_key_trusted_once_for_connection("conn-c", "example.test", 22));
        state.finish_connection_open("open-2", &scope);
        state.unbind_session_connection("s2");
        assert_eq!(state.connection_protocol("conn-c"), Some(ProtocolKind::Ssh));

        state.cleanup_idle_connection("conn-c");
        assert_eq!(state.connection_protocol("conn-c"), None);
        assert!(!state.has_host_key_trusted_once_for_connection("conn-c", "example.test", 22));
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn release_session_resources_cleans_monitor_even_without_metrics_capability() {
        let (state, dir) = temp_app_state();
        state.bind_session_connection("s-no-metrics", "c");
        let guard = state.try_bind_monitor_task("s-no-metrics").unwrap();
        assert!(state.monitor_task_matches("s-no-metrics", &guard));
        state.release_session_resources("s-no-metrics");
        assert!(!state.monitor_task_matches("s-no-metrics", &guard));
        assert_eq!(state.connection_id_for_session("s-no-metrics"), None);
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }
}
