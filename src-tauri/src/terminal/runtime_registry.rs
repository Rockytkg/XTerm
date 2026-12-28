use std::{collections::HashMap, sync::Arc};

use parking_lot::Mutex;
use tauri::ipc::Channel;
use tokio::sync::watch;

use crate::{
    logging,
    terminal::{
        api::dto::TerminalSessionChannelPayload, events::SessionLifecycle,
        internal::TerminalSession,
    },
};

/// 进行中的监控任务绑定：注册表持有 slot，监控任务持有
/// [`crate::state::MonitorTaskGuard`] 作为停止信号接收端；移除或替换绑定时
/// 直接发送停止信号，监控任务无需轮询注册表确认绑定是否仍存活。
/// slot 的 Arc 地址即绑定身份，用于区分同一会话的先后绑定。
pub(crate) struct MonitorTaskSlot {
    pub(crate) stop: watch::Sender<bool>,
}

pub(crate) struct TerminalRuntimeRegistry {
    pub(crate) sessions: Mutex<HashMap<String, TerminalSession>>,
    pub(crate) monitor_tasks: Mutex<HashMap<String, Arc<MonitorTaskSlot>>>,
    index: Mutex<SessionIndex>,
}

#[derive(Default)]
struct SessionIndex {
    sessions: HashMap<String, SessionRuntimeState>,
    by_connection: HashMap<String, Vec<String>>,
}

struct SessionRuntimeState {
    connection_id: String,
    lifecycle: Option<SessionLifecycle>,
    active_channel_id: Option<u64>,
    next_channel_id: u64,
    next_subscription_id: u64,
    subscriptions: HashMap<u64, Channel<TerminalSessionChannelPayload>>,
    transition: Arc<tokio::sync::Mutex<()>>,
}

impl SessionRuntimeState {
    fn new(connection_id: &str) -> Self {
        Self {
            connection_id: connection_id.into(),
            lifecycle: None,
            active_channel_id: None,
            next_channel_id: 1,
            next_subscription_id: 1,
            subscriptions: HashMap::new(),
            transition: Arc::default(),
        }
    }
}

impl TerminalRuntimeRegistry {
    pub(crate) fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            monitor_tasks: Mutex::new(HashMap::new()),
            index: Mutex::default(),
        }
    }

    pub(crate) fn bind_session_connection(&self, session_id: &str, connection_id: &str) {
        let mut index = self.index.lock();
        if index.sessions.contains_key(session_id) {
            return;
        }
        index
            .sessions
            .insert(session_id.into(), SessionRuntimeState::new(connection_id));
        index
            .by_connection
            .entry(connection_id.into())
            .or_default()
            .push(session_id.into());
    }

    pub(crate) fn connection_id_for_session(&self, session_id: &str) -> Option<String> {
        Some(
            self.index
                .lock()
                .sessions
                .get(session_id)?
                .connection_id
                .clone(),
        )
    }

    pub(crate) fn unbind_session_connection(&self, session_id: &str) -> Option<String> {
        let mut index = self.index.lock();
        let session = index.sessions.remove(session_id)?;
        let connection_id = session.connection_id;
        if let Some(ids) = index.by_connection.get_mut(&connection_id) {
            ids.retain(|id| id != session_id);
            if ids.is_empty() {
                index.by_connection.remove(&connection_id);
            }
        }
        // Channel 析构会通知 WebView，不能在注册表锁内执行。
        drop(index);
        Some(connection_id)
    }

    pub(crate) fn session_ids_for_connection(&self, connection_id: &str) -> Vec<String> {
        self.index
            .lock()
            .by_connection
            .get(connection_id)
            .cloned()
            .unwrap_or_default()
    }

    pub(crate) fn update_session_lifecycle(
        &self,
        session_id: &str,
        lifecycle: SessionLifecycle,
    ) -> bool {
        let mut index = self.index.lock();
        let Some(session) = index.sessions.get_mut(session_id) else {
            return false;
        };
        session.lifecycle.replace(lifecycle) != Some(lifecycle)
    }

    pub(crate) fn active_session_channel(&self, session_id: &str) -> Option<u64> {
        self.index
            .lock()
            .sessions
            .get(session_id)?
            .active_channel_id
    }

    // 仅串行化同一会话的订阅变更，等待 worker 确认期间不能持有注册表锁。
    pub(crate) async fn lock_channel_transition(
        &self,
        session_id: &str,
    ) -> Option<tokio::sync::OwnedMutexGuard<()>> {
        let transition = self
            .index
            .lock()
            .sessions
            .get(session_id)?
            .transition
            .clone();
        Some(transition.lock_owned().await)
    }

    pub(crate) fn subscribe_terminal_output(
        &self,
        session_id: &str,
        channel: Channel<TerminalSessionChannelPayload>,
    ) -> Option<(u64, u64, bool)> {
        let mut runtime = self.index.lock();
        let entry = runtime.sessions.get_mut(session_id)?;
        let already_active = entry.active_channel_id.is_some();
        let channel_id = *entry.active_channel_id.get_or_insert_with(|| {
            let id = entry.next_channel_id;
            entry.next_channel_id += 1;
            id
        });
        let subscription_id = entry.next_subscription_id;
        entry.next_subscription_id += 1;
        entry.subscriptions.insert(subscription_id, channel);
        Some((channel_id, subscription_id, already_active))
    }

    pub(crate) fn is_last_terminal_subscription(
        &self,
        session_id: &str,
        channel_id: u64,
        subscription_id: u64,
    ) -> bool {
        self.index
            .lock()
            .sessions
            .get(session_id)
            .is_some_and(|entry| {
                entry.active_channel_id == Some(channel_id)
                    && entry.subscriptions.len() == 1
                    && entry.subscriptions.contains_key(&subscription_id)
            })
    }

    pub(crate) fn release_terminal_output_subscription(
        &self,
        session_id: &str,
        channel_id: u64,
        subscription_id: u64,
    ) {
        let mut runtime = self.index.lock();
        let Some(entry) = runtime.sessions.get_mut(session_id) else {
            return;
        };
        if entry.active_channel_id != Some(channel_id) {
            return;
        }
        let removed = entry.subscriptions.remove(&subscription_id);
        if entry.subscriptions.is_empty() {
            entry.active_channel_id = None;
        }
        drop(runtime);
        drop(removed);
    }

    pub(crate) fn send_terminal_output(
        &self,
        session_id: &str,
        payload: TerminalSessionChannelPayload,
    ) -> usize {
        let payload_channel_id = payload.channel_id();
        let targets = {
            let index = self.index.lock();
            index
                .sessions
                .get(session_id)
                .filter(|entry| {
                    entry.active_channel_id == Some(payload_channel_id)
                        && payload.session_id() == session_id
                })
                .map(|entry| {
                    entry
                        .subscriptions
                        .iter()
                        .map(|(subscription_id, subscription)| {
                            (*subscription_id, subscription.clone())
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        };
        if targets.is_empty() {
            return 0;
        }

        let mut delivered = 0_usize;
        let mut payload = Some(payload);
        let target_count = targets.len();
        for (index, (subscription_id, subscription)) in targets.into_iter().enumerate() {
            // Channel::send consumes its payload. Move the original into the
            // final subscriber and clone only for earlier fan-out targets;
            // the common single-subscriber path is therefore allocation-free
            // for the large terminal data fields.
            let outbound = if index + 1 == target_count {
                payload
                    .take()
                    .expect("terminal output payload must remain for final subscriber")
            } else {
                payload
                    .as_ref()
                    .expect("terminal output payload must remain during fan-out")
                    .clone()
            };
            match subscription.send(outbound) {
                Ok(()) => {
                    delivered = delivered.saturating_add(1);
                }
                Err(error) => {
                    logging::event(
                        "state.terminal_output",
                        "terminal_output_channel.send_failed",
                    )
                    .field("session_id", session_id)
                    .field("subscription_id", subscription_id)
                    .field("error", error.to_string())
                    .warn();
                    self.release_terminal_output_subscription(
                        session_id,
                        payload_channel_id,
                        subscription_id,
                    );
                }
            }
        }

        delivered
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::api::dto::TerminalSessionChannelPayload;

    fn terminal_text_payload(session_id: &str, channel_id: u64) -> TerminalSessionChannelPayload {
        TerminalSessionChannelPayload::Text {
            connection_id: "connection-1".to_string(),
            session_id: session_id.to_string(),
            channel_id,
            data: String::new(),
            start_offset: 0,
            end_offset: 0,
        }
    }

    #[test]
    fn subscriptions_are_scoped_to_the_live_session_and_channel() {
        let registry = TerminalRuntimeRegistry::new();
        let subscribe = || registry.subscribe_terminal_output("s", Channel::new(|_| Ok(())));
        let send = |session, channel| {
            registry.send_terminal_output("s", terminal_text_payload(session, channel))
        };
        assert!(subscribe().is_none());
        registry.bind_session_connection("s", "c");
        let (id, first, reused) = subscribe().unwrap();
        assert!(!reused);
        let (_, second, reused) = subscribe().unwrap();
        assert!(reused);
        assert_eq!(send("other", id), 0);
        assert_eq!(send("s", id + 1), 0);
        assert_eq!(send("s", id), 2);
        assert!(!registry.is_last_terminal_subscription("s", id, first));
        registry.release_terminal_output_subscription("s", id, first);
        assert!(registry.is_last_terminal_subscription("s", id, second));
        assert!(!registry.is_last_terminal_subscription("s", id, first));
        assert_eq!(send("s", id), 1);
        registry.release_terminal_output_subscription("s", id, second);
        let (next, third, reused) = subscribe().unwrap();
        assert!(!reused);
        assert_ne!(id, next);
        registry.release_terminal_output_subscription("s", id, third);
        assert_eq!(send("s", next), 1);
        registry.unbind_session_connection("s");
        assert_eq!(send("s", next), 0);
        assert!(subscribe().is_none());
    }

    #[test]
    fn lifecycle_changes_only_publish_for_live_sessions() {
        let registry = TerminalRuntimeRegistry::new();
        registry.bind_session_connection("s", "c");
        assert!(registry.update_session_lifecycle("s", SessionLifecycle::Ready));
        assert!(!registry.update_session_lifecycle("s", SessionLifecycle::Ready));
        assert!(registry.update_session_lifecycle("s", SessionLifecycle::Closed));
        registry.unbind_session_connection("s");
        assert!(!registry.update_session_lifecycle("s", SessionLifecycle::Ready));
    }

    #[test]
    fn one_connection_can_own_multiple_independent_sessions() {
        let registry = TerminalRuntimeRegistry::new();

        registry.bind_session_connection("session-1", "connection-1");
        registry.bind_session_connection("session-2", "connection-1");

        assert_eq!(
            registry.session_ids_for_connection("connection-1"),
            vec!["session-1", "session-2"]
        );
        assert_eq!(
            registry.unbind_session_connection("session-2").as_deref(),
            Some("connection-1")
        );
        assert_eq!(
            registry.session_ids_for_connection("connection-1"),
            vec!["session-1"]
        );
    }
}
