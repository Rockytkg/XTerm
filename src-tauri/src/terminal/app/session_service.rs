use std::time::Duration;

use crate::{
    logging,
    state::AppState,
    terminal::{
        api::dto::{SessionAttachResult, TerminalSessionChannelPayload},
        domain::ConnectionError,
        internal::{
            core::{SessionInput, INPUT_BUDGET},
            SessionCommand, TerminalSession,
        },
    },
};

/// Activate/Deactivate 的 oneshot 回复等待上限：worker 循环内无阻塞 await，
/// 正常为微秒级；超时意味着 worker 卡死，让调用方失败收尾而不是永久排队。
const SESSION_COMMAND_REPLY_TIMEOUT: Duration = Duration::from_secs(10);

// IPC 取消、超时和 worker 退出也必须回收订阅。最后一次 detach 要等尾输出发送后再释放。
struct SubscriptionCleanup<'a> {
    state: &'a AppState,
    session_id: &'a str,
    channel_id: u64,
    subscription_id: u64,
    armed: bool,
}

impl Drop for SubscriptionCleanup<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.state.terminal.release_terminal_output_subscription(
                self.session_id,
                self.channel_id,
                self.subscription_id,
            );
        }
    }
}

fn session(state: &AppState, session_id: &str) -> Result<TerminalSession, ConnectionError> {
    state
        .sessions()
        .get(session_id)
        .cloned()
        .ok_or_else(|| ConnectionError::invalid("session not found"))
}

fn send(
    state: &AppState,
    session_id: &str,
    command: SessionCommand,
) -> Result<(), ConnectionError> {
    session(state, session_id)?
        .tx
        .send(command)
        .map_err(|_| "backend session is no longer running".into())
}

fn channel_matches(
    state: &AppState,
    session_id: &str,
    channel_id: Option<u64>,
    require_active_channel: bool,
) -> bool {
    state.terminal.active_session_channel(session_id) == channel_id
        || (!require_active_channel && channel_id.is_none())
}

fn send_channel_command(
    state: &AppState,
    session_id: &str,
    channel_id: Option<u64>,
    require_active_channel: bool,
    command: SessionCommand,
    success_log: (log::Level, &'static str),
    log_details: impl FnOnce(crate::logging::LogEvent) -> crate::logging::LogEvent,
) -> Result<(), ConnectionError> {
    if !channel_matches(state, session_id, channel_id, require_active_channel) {
        if log::log_enabled!(target: "terminal.session_service", log::Level::Debug) {
            log_details(
                logging::event("terminal.session_service", success_log.1)
                    .field("session_id", session_id)
                    .maybe_field("channel_id", channel_id),
            )
            .field("cause", "inactive_channel")
            .debug();
        }
        return Ok(());
    }
    // resize 等帧级路径：级别未启用时不构建 LogEvent 本身，只留下 send。
    if log::log_enabled!(target: "terminal.session_service", success_log.0) {
        let log = log_details(
            logging::event("terminal.session_service", success_log.1)
                .field("session_id", session_id)
                .maybe_field("channel_id", channel_id),
        );
        match success_log.0 {
            log::Level::Info => log.info(),
            log::Level::Trace => log.trace(),
            log::Level::Debug => log.debug(),
            log::Level::Warn => log.warn(),
            log::Level::Error => log.error(),
        }
    }
    send(state, session_id, command)
}

pub(crate) async fn attach(
    state: &AppState,
    session_id: &str,
    channel: tauri::ipc::Channel<TerminalSessionChannelPayload>,
) -> Result<SessionAttachResult, ConnectionError> {
    let missing = || ConnectionError::invalid("session not found");
    let _transition = state
        .terminal
        .lock_channel_transition(session_id)
        .await
        .ok_or_else(missing)?;
    let connection_id = state
        .connection_id_for_session(session_id)
        .ok_or_else(missing)?;
    // 必须先绑定订阅，worker 收到 Activate 后即可回放输出。
    let (channel_id, subscription_id, already_active) = state
        .terminal
        .subscribe_terminal_output(session_id, channel)
        .ok_or_else(missing)?;
    let mut cleanup = SubscriptionCleanup {
        state,
        session_id,
        channel_id,
        subscription_id,
        armed: true,
    };
    if !already_active {
        let (reply, rx) = tokio::sync::oneshot::channel();
        send(
            state,
            session_id,
            SessionCommand::Activate { channel_id, reply },
        )?;
        tokio::time::timeout(SESSION_COMMAND_REPLY_TIMEOUT, rx)
            .await
            .map_err(|_| ConnectionError::from("backend session activation timed out"))?
            .map_err(|_| ConnectionError::from("backend session activation reply dropped"))??;
    }
    if state.terminal.active_session_channel(session_id) != Some(channel_id) {
        return Err(missing());
    }
    cleanup.armed = false;
    Ok(SessionAttachResult {
        accepted: true,
        session_id: session_id.into(),
        connection_id,
        channel_id,
        already_active,
        subscription_id,
    })
}

pub(crate) async fn detach(
    state: &AppState,
    session_id: &str,
    channel_id: u64,
    subscription_id: u64,
) -> Result<(), ConnectionError> {
    let Some(_transition) = state.terminal.lock_channel_transition(session_id).await else {
        return Ok(());
    };
    let _cleanup = SubscriptionCleanup {
        state,
        session_id,
        channel_id,
        subscription_id,
        armed: true,
    };
    if !state
        .terminal
        .is_last_terminal_subscription(session_id, channel_id, subscription_id)
    {
        return Ok(());
    }
    let (reply, rx) = tokio::sync::oneshot::channel();
    send(
        state,
        session_id,
        SessionCommand::Deactivate { channel_id, reply },
    )?;
    tokio::time::timeout(SESSION_COMMAND_REPLY_TIMEOUT, rx)
        .await
        .map_err(|_| ConnectionError::from("backend session deactivation timed out"))?
        .map_err(|_| ConnectionError::from("backend session deactivation reply dropped"))??;
    Ok(())
}

pub(crate) async fn write(
    state: &AppState,
    session_id: &str,
    channel_id: Option<u64>,
    input_sequence: Option<u64>,
    data: SessionInput,
) -> Result<(), ConnectionError> {
    if !channel_matches(state, session_id, channel_id, false) {
        return Ok(());
    }
    let len = match &data {
        SessionInput::Text(text) => text.len(),
        SessionInput::Bytes(bytes) => bytes.len(),
    };
    if len > INPUT_BUDGET {
        return Err(ConnectionError::invalid(
            "terminal input frame exceeds 32 MiB",
        ));
    }
    let session = session(state, session_id)?;
    // 小帧也占队列空间。等待期间不持有会话表锁，worker 退出立即唤醒。
    let budget = tokio::select! {
        result = session.input_budget.acquire_many_owned(len.max(512) as u32) =>
            result.map_err(|_| ConnectionError::invalid("terminal input closed"))?,
        _ = session.tx.closed() => return Err(ConnectionError::invalid("terminal session closed")),
    };
    if !channel_matches(state, session_id, channel_id, false) {
        return Ok(());
    }
    session
        .tx
        .send(SessionCommand::Write {
            budget,
            channel_id,
            input_sequence,
            data,
        })
        .map_err(|_| ConnectionError::invalid("terminal session closed"))
}

pub(crate) fn resize(
    state: &AppState,
    session_id: &str,
    channel_id: Option<u64>,
    cols: u32,
    rows: u32,
    width_px: Option<u32>,
    height_px: Option<u32>,
) -> Result<(), ConnectionError> {
    if !session(state, session_id)?.capabilities.resize {
        logging::event("terminal.session_service", "session.resize.ignored")
            .field("session_id", session_id)
            .maybe_field("channel_id", channel_id)
            .field("cols", cols)
            .field("rows", rows)
            .field("cause", "unsupported_protocol")
            .trace();
        return Ok(());
    }
    send_channel_command(
        state,
        session_id,
        channel_id,
        true,
        SessionCommand::Resize {
            channel_id,
            cols: cols.clamp(1, 1_000),
            rows: rows.clamp(1, 1_000),
            width_px,
            height_px,
        },
        (log::Level::Trace, "session.resize"),
        |log| {
            log.field("cols", cols)
                .field("rows", rows)
                .maybe_field("width_px", width_px)
                .maybe_field("height_px", height_px)
        },
    )
}

pub(crate) fn set_encoding_detection(
    state: &AppState,
    session_id: &str,
    channel_id: Option<u64>,
    enabled: bool,
    encoding: Option<String>,
) -> Result<(), ConnectionError> {
    send_channel_command(
        state,
        session_id,
        channel_id,
        true,
        SessionCommand::SetEncodingDetection {
            channel_id,
            enabled,
            encoding,
        },
        (log::Level::Info, "session.encoding_detection"),
        |log| log.field("enabled", enabled),
    )
}

pub(crate) fn set_metrics_enabled(
    state: &AppState,
    session_id: &str,
    enabled: bool,
) -> Result<(), ConnectionError> {
    {
        let mut sessions = state.sessions();
        let session = sessions
            .get_mut(session_id)
            .ok_or_else(|| ConnectionError::invalid("session not found"))?;
        session.capabilities.metrics = enabled;
        // 与启动保持相同锁顺序，避免关闭操作误停随后重新启用的任务。
        if !enabled {
            state.remove_monitor_task(session_id);
        }
    }
    logging::event("terminal.session_service", "session.metrics_enabled")
        .field("session_id", session_id)
        .field("enabled", enabled)
        .info();
    Ok(())
}

pub(crate) fn set_raw_output(
    state: &AppState,
    session_id: &str,
    channel_id: Option<u64>,
    enabled: bool,
) -> Result<(), ConnectionError> {
    if !session(state, session_id)?.capabilities.raw_output {
        logging::event("terminal.session_service", "session.raw_output.ignored")
            .field("session_id", session_id)
            .maybe_field("channel_id", channel_id)
            .field("enabled", enabled)
            .field("cause", "unsupported_protocol")
            .debug();
        return Ok(());
    }
    send_channel_command(
        state,
        session_id,
        channel_id,
        false,
        SessionCommand::SetRawOutput {
            channel_id,
            enabled,
        },
        (log::Level::Trace, "session.raw_output"),
        |log| log.field("enabled", enabled),
    )
}

pub(crate) async fn redetect_serial_baud(
    state: &AppState,
    session_id: &str,
) -> Result<crate::terminal::internal::SerialRedetectResult, ConnectionError> {
    if !session(state, session_id)?
        .capabilities
        .serial_baud_detection
    {
        return Err(ConnectionError::unsupported(
            "serial baud redetect is not supported for this session",
        ));
    }
    logging::event("terminal.session_service", "session.redetect_serial_baud")
        .field("session_id", session_id)
        .info();
    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
    send(
        state,
        session_id,
        SessionCommand::InvokeCapability(
            crate::terminal::internal::SessionCapabilityCommand::RedetectSerialBaud {
                reply: reply_tx,
            },
        ),
    )?;
    let result = reply_rx
        .await
        .map_err(|_| ConnectionError::from("backend serial baud redetect reply dropped"))??;
    if result.confirmed {
        let device = state
            .sessions()
            .get(session_id)
            .and_then(|s| s.resources.serial.as_ref()?.device_id);
        if let Some(id) = device {
            crate::terminal::internal::remember_baud(state, id, result.baud_rate).await;
        }
    }
    Ok(result)
}

pub(crate) fn close(state: &AppState, session_id: &str) {
    logging::event("terminal.session_service", "session.close")
        .field("session_id", session_id)
        .info();
    if let Some(session) = state.sessions().get(session_id) {
        let _ = session.tx.send(SessionCommand::Close);
    }
}
