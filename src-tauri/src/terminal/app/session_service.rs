use std::time::Duration;

use crate::{
    logging,
    state::AppState,
    terminal::{
        domain::{ConnectionCapabilities, TerminalApiError},
        internal::{
            core::{SessionInput, INPUT_BUDGET},
            SessionCommand, TerminalSession,
        },
    },
};

/// Activate/Deactivate 的 oneshot 回复等待上限：worker 循环内无阻塞 await，
/// 正常为微秒级；超时意味着 worker 卡死，让调用方失败收尾而不是永久排队。
const SESSION_COMMAND_REPLY_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Default)]
pub(crate) struct SessionApplicationService;

pub(crate) struct TerminalChannelLease {
    pub(crate) connection_id: String,
    pub(crate) channel_id: u64,
    pub(crate) already_active: bool,
}

pub(crate) struct SessionResizeRequest {
    pub channel_id: Option<u64>,
    pub cols: u32,
    pub rows: u32,
    pub width_px: Option<u32>,
    pub height_px: Option<u32>,
}

struct SessionCommandBus<'a> {
    state: &'a AppState,
}

#[derive(Clone, Copy)]
enum ChannelRequirement {
    Active,
    CurrentWhenPresent,
}

#[derive(Clone, Copy)]
enum SuccessLogLevel {
    Info,
    Trace,
}

impl SuccessLogLevel {
    fn level(self) -> log::Level {
        match self {
            Self::Info => log::Level::Info,
            Self::Trace => log::Level::Trace,
        }
    }
}

struct ChannelCommand<'a> {
    session_id: &'a str,
    channel_id: Option<u64>,
    requirement: ChannelRequirement,
    event_name: &'static str,
    success_level: SuccessLogLevel,
    command: SessionCommand,
}

impl<'a> SessionCommandBus<'a> {
    fn new(state: &'a AppState) -> Self {
        Self { state }
    }

    fn session(&self, session_id: &str) -> Result<TerminalSession, TerminalApiError> {
        self.state
            .sessions()
            .get(session_id)
            .cloned()
            .ok_or_else(|| TerminalApiError::invalid("session not found"))
    }

    fn capabilities(&self, session_id: &str) -> Result<ConnectionCapabilities, TerminalApiError> {
        Ok(self.session(session_id)?.capabilities)
    }

    fn active_channel(&self, session_id: &str) -> Option<u64> {
        self.state
            .session_runtime(session_id)
            .and_then(|runtime| runtime.active_channel_id)
    }

    fn channel_is_active(&self, session_id: &str, channel_id: Option<u64>) -> bool {
        self.active_channel(session_id) == channel_id
    }

    fn channel_is_current_when_present(&self, session_id: &str, channel_id: Option<u64>) -> bool {
        channel_id.is_none() || self.channel_is_active(session_id, channel_id)
    }

    fn channel_matches(
        &self,
        session_id: &str,
        channel_id: Option<u64>,
        requirement: ChannelRequirement,
    ) -> bool {
        match requirement {
            ChannelRequirement::Active => self.channel_is_active(session_id, channel_id),
            ChannelRequirement::CurrentWhenPresent => {
                self.channel_is_current_when_present(session_id, channel_id)
            }
        }
    }

    fn supports(
        &self,
        session_id: &str,
        capability: impl FnOnce(ConnectionCapabilities) -> bool,
    ) -> Result<bool, TerminalApiError> {
        Ok(capability(self.capabilities(session_id)?))
    }

    fn send(&self, session_id: &str, command: SessionCommand) -> Result<(), TerminalApiError> {
        let session = self.session(session_id)?;
        session
            .tx
            .send(command)
            .map_err(|_| TerminalApiError::from("backend session is no longer running".to_string()))
    }

    fn send_channel_command(
        &self,
        request: ChannelCommand<'_>,
        log_details: impl FnOnce(crate::logging::LogEvent) -> crate::logging::LogEvent,
    ) -> Result<(), TerminalApiError> {
        if !self.channel_matches(request.session_id, request.channel_id, request.requirement) {
            if log::log_enabled!(target: "terminal.session_service", log::Level::Debug) {
                log_details(
                    logging::event("terminal.session_service", request.event_name)
                        .field("session_id", request.session_id)
                        .maybe_field("channel_id", request.channel_id),
                )
                .field("cause", "inactive_channel")
                .debug();
            }
            return Ok(());
        }
        // resize 等帧级路径：级别未启用时不构建 LogEvent 本身，只留下 send。
        if log::log_enabled!(
            target: "terminal.session_service",
            request.success_level.level()
        ) {
            let log = logging::event("terminal.session_service", request.event_name)
                .field("session_id", request.session_id)
                .maybe_field("channel_id", request.channel_id);
            match request.success_level {
                SuccessLogLevel::Info => log_details(log).info(),
                SuccessLogLevel::Trace => log_details(log).trace(),
            }
        }
        self.send(request.session_id, request.command)
    }
}

impl SessionApplicationService {
    pub(crate) fn new() -> Self {
        Self
    }

    pub(crate) async fn activate_with_reserved_subscription(
        &self,
        state: &AppState,
        session_id: &str,
        subscription_id: Option<u64>,
    ) -> Result<TerminalChannelLease, TerminalApiError> {
        let request_log = logging::event("terminal.session_service", "session.activate")
            .field("session_id", session_id);
        let connection_id = state
            .connection_id_for_session(session_id)
            .ok_or_else(|| TerminalApiError::invalid("session not found"))?;
        let bus = SessionCommandBus::new(state);
        if let Some(channel_id) = bus.active_channel(session_id) {
            if let Some(subscription_id) = subscription_id {
                // The output subscription must own the channel before any flush/replay can run.
                if !state.bind_terminal_output_lease(session_id, subscription_id, channel_id) {
                    return Err(TerminalApiError::from(
                        "terminal output subscription was removed before activation completed"
                            .to_string(),
                    ));
                }
            }
            request_log
                .field("connection_id", &connection_id)
                .field("channel_id", channel_id)
                .field("result", "already_active")
                .debug();
            return Ok(TerminalChannelLease {
                connection_id,
                channel_id,
                already_active: true,
            });
        }
        let (channel_id, _already_active) = state.activate_session_channel(session_id);
        if let Some(subscription_id) = subscription_id {
            // Bind before notifying the worker; Activate may be followed by immediate replay.
            if !state.bind_terminal_output_lease(session_id, subscription_id, channel_id) {
                let _ = state.deactivate_session_channel(session_id, Some(channel_id));
                return Err(TerminalApiError::from(
                    "terminal output subscription was removed before activation completed"
                        .to_string(),
                ));
            }
        }
        request_log
            .clone()
            .field("connection_id", &connection_id)
            .field("channel_id", channel_id)
            .info();
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        bus.send(
            session_id,
            SessionCommand::Activate {
                channel_id,
                reply: reply_tx,
            },
        )
        .inspect_err(|_| {
            let _ = state.deactivate_session_channel(session_id, Some(channel_id));
        })?;
        tokio::time::timeout(SESSION_COMMAND_REPLY_TIMEOUT, reply_rx)
            .await
            .map_err(|_| {
                let _ = state.deactivate_session_channel(session_id, Some(channel_id));
                TerminalApiError::from("backend session activation timed out".to_string())
            })?
            .map_err(|_| {
                TerminalApiError::from("backend session activation reply dropped".to_string())
            })?
            .map_err(|error| {
                let _ = state.deactivate_session_channel(session_id, Some(channel_id));
                TerminalApiError::from(error)
            })?;
        request_log
            .field("connection_id", &connection_id)
            .field("channel_id", channel_id)
            .debug();
        Ok(TerminalChannelLease {
            connection_id,
            channel_id,
            already_active: false,
        })
    }

    pub(crate) async fn deactivate(
        &self,
        state: &AppState,
        session_id: &str,
        channel_id: Option<u64>,
    ) -> Result<Option<String>, TerminalApiError> {
        let request_log = logging::event("terminal.session_service", "session.deactivate")
            .field("session_id", session_id)
            .maybe_field("channel_id", channel_id);
        let connection_id = state.connection_id_for_session(session_id);
        let bus = SessionCommandBus::new(state);
        if bus.session(session_id).is_err() {
            let _ = state.deactivate_session_channel(session_id, channel_id);
            request_log
                .clone()
                .field("result", "session_missing_runtime_only")
                .warn();
            return Ok(connection_id);
        }
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        bus.send(
            session_id,
            SessionCommand::Deactivate {
                channel_id,
                reply: reply_tx,
            },
        )?;
        tokio::time::timeout(SESSION_COMMAND_REPLY_TIMEOUT, reply_rx)
            .await
            .map_err(|_| {
                TerminalApiError::from("backend session deactivation timed out".to_string())
            })?
            .map_err(|_| {
                TerminalApiError::from("backend session deactivation reply dropped".to_string())
            })?
            .map_err(TerminalApiError::from)?;
        let _ = state.deactivate_session_channel(session_id, channel_id);
        request_log
            .field("connection_id", connection_id.clone().unwrap_or_default())
            .debug();
        Ok(connection_id)
    }

    pub(crate) async fn write(
        &self,
        state: &AppState,
        session_id: &str,
        channel_id: Option<u64>,
        input_sequence: Option<u64>,
        data: SessionInput,
    ) -> Result<(), TerminalApiError> {
        let bus = SessionCommandBus::new(state);
        if !bus.channel_is_current_when_present(session_id, channel_id) {
            return Ok(());
        }
        let len = match &data {
            SessionInput::Text(text) => text.len(),
            SessionInput::Bytes(bytes) => bytes.len(),
        };
        if len > INPUT_BUDGET {
            return Err(TerminalApiError::invalid(
                "terminal input frame exceeds 32 MiB",
            ));
        }
        let session = bus.session(session_id)?;
        // 小帧也占队列空间。等待期间不持有会话表锁，worker 退出立即唤醒。
        let budget = tokio::select! {
            result = session.input_budget.acquire_many_owned(len.max(512) as u32) =>
                result.map_err(|_| TerminalApiError::invalid("terminal input closed"))?,
            _ = session.tx.closed() => return Err(TerminalApiError::invalid("terminal session closed")),
        };
        if !bus.channel_is_current_when_present(session_id, channel_id) {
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
            .map_err(|_| TerminalApiError::invalid("terminal session closed"))
    }

    pub(crate) fn flush_output(
        &self,
        state: &AppState,
        session_id: &str,
    ) -> Result<(), TerminalApiError> {
        SessionCommandBus::new(state).send(session_id, SessionCommand::FlushOutput)
    }

    pub(crate) fn resize(
        &self,
        state: &AppState,
        session_id: &str,
        request: SessionResizeRequest,
    ) -> Result<(), TerminalApiError> {
        let bus = SessionCommandBus::new(state);
        if !bus.supports(session_id, |capabilities| capabilities.resize)? {
            logging::event("terminal.session_service", "session.resize.ignored")
                .field("session_id", session_id)
                .maybe_field("channel_id", request.channel_id)
                .field("cols", request.cols)
                .field("rows", request.rows)
                .field("cause", "unsupported_protocol")
                .trace();
            return Ok(());
        }
        bus.send_channel_command(
            ChannelCommand {
                session_id,
                channel_id: request.channel_id,
                requirement: ChannelRequirement::Active,
                event_name: "session.resize",
                success_level: SuccessLogLevel::Trace,
                command: SessionCommand::Resize {
                    channel_id: request.channel_id,
                    cols: request.cols.clamp(1, 1_000),
                    rows: request.rows.clamp(1, 1_000),
                    width_px: request.width_px,
                    height_px: request.height_px,
                },
            },
            |log| {
                log.field("cols", request.cols)
                    .field("rows", request.rows)
                    .maybe_field("width_px", request.width_px)
                    .maybe_field("height_px", request.height_px)
            },
        )
    }

    pub(crate) fn set_encoding_detection(
        &self,
        state: &AppState,
        session_id: &str,
        channel_id: Option<u64>,
        enabled: bool,
        encoding: Option<String>,
    ) -> Result<(), TerminalApiError> {
        let bus = SessionCommandBus::new(state);
        bus.send_channel_command(
            ChannelCommand {
                session_id,
                channel_id,
                requirement: ChannelRequirement::Active,
                event_name: "session.encoding_detection",
                success_level: SuccessLogLevel::Info,
                command: SessionCommand::SetEncodingDetection {
                    channel_id,
                    enabled,
                    encoding,
                },
            },
            |log| log.field("enabled", enabled),
        )
    }

    pub(crate) fn set_metrics_enabled(
        &self,
        state: &AppState,
        session_id: &str,
        enabled: bool,
    ) -> Result<(), TerminalApiError> {
        {
            let mut sessions = state.sessions();
            let session = sessions
                .get_mut(session_id)
                .ok_or_else(|| TerminalApiError::invalid("session not found"))?;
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
        &self,
        state: &AppState,
        session_id: &str,
        channel_id: Option<u64>,
        enabled: bool,
    ) -> Result<(), TerminalApiError> {
        let bus = SessionCommandBus::new(state);
        if !bus.supports(session_id, |capabilities| capabilities.raw_output)? {
            logging::event("terminal.session_service", "session.raw_output.ignored")
                .field("session_id", session_id)
                .maybe_field("channel_id", channel_id)
                .field("enabled", enabled)
                .field("cause", "unsupported_protocol")
                .debug();
            return Ok(());
        }
        bus.send_channel_command(
            ChannelCommand {
                session_id,
                channel_id,
                requirement: ChannelRequirement::CurrentWhenPresent,
                event_name: "session.raw_output",
                success_level: SuccessLogLevel::Trace,
                command: SessionCommand::SetRawOutput {
                    channel_id,
                    enabled,
                },
            },
            |log| log.field("enabled", enabled),
        )
    }

    pub(crate) async fn redetect_serial_baud(
        &self,
        state: &AppState,
        session_id: &str,
    ) -> Result<crate::terminal::internal::SerialRedetectResult, TerminalApiError> {
        let bus = SessionCommandBus::new(state);
        if !bus.supports(session_id, |capabilities| {
            capabilities.serial_baud_detection
        })? {
            return Err(TerminalApiError::unsupported(
                "serial baud redetect is not supported for this session",
            ));
        }
        logging::event("terminal.session_service", "session.redetect_serial_baud")
            .field("session_id", session_id)
            .info();
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        bus.send(
            session_id,
            SessionCommand::InvokeCapability(
                crate::terminal::internal::SessionCapabilityCommand::RedetectSerialBaud {
                    reply: reply_tx,
                },
            ),
        )?;
        let result = reply_rx
            .await
            .map_err(|_| {
                TerminalApiError::from("backend serial baud redetect reply dropped".to_string())
            })?
            .map_err(TerminalApiError::from)?;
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

    pub(crate) fn close(
        &self,
        state: &AppState,
        session_id: &str,
    ) -> Result<Option<String>, TerminalApiError> {
        logging::event("terminal.session_service", "session.close")
            .field("session_id", session_id)
            .info();
        let connection_id = state.connection_id_for_session(session_id);
        if let Some(session) = state.sessions().get(session_id) {
            let _ = session.tx.send(SessionCommand::Close);
        }
        Ok(connection_id)
    }
}
