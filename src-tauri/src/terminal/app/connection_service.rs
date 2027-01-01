use tauri::AppHandle;

use crate::{
    logging,
    state::{AppState, ConnectionOpenScope},
    terminal::{
        api::dto::{
            ConnectionAuthenticateCommand, ConnectionHostKeyChallengePayload,
            ConnectionOpenRequest, ConnectionOpenResponse,
        },
        app::session_service,
        domain::{ConnectionError, ProtocolKind},
        events::emit_connection_host_key_challenge,
        internal::{
            resolve_connection_request, ConnectionOpenResult, ResolvedConnection,
            SshRuntimeMetricsRequest,
        },
        protocol::{protocol_driver, start_ssh_metrics, stop_ssh_metrics},
    },
};

// 作用域覆盖校验、异步连接和事件发布。只有等待主机密钥确认时才跨 IPC 保留。
struct OpenAttempt<'a> {
    state: &'a AppState,
    id: &'a str,
    scope: &'a ConnectionOpenScope,
    awaiting_confirmation: bool,
}

impl Drop for OpenAttempt<'_> {
    fn drop(&mut self) {
        if !self.awaiting_confirmation {
            self.state.finish_connection_open(self.id, self.scope);
        }
    }
}

pub(crate) async fn open(
    app: AppHandle,
    state: &AppState,
    request: ConnectionOpenRequest,
) -> Result<ConnectionOpenResponse, ConnectionError> {
    let log = logging::event("terminal.connection_service", "connection.open")
        .field("connection_id", &request.connection_id)
        .maybe_field("open_request_id", request.open_request_id.clone())
        .maybe_field("cols", request.cols)
        .maybe_field("rows", request.rows)
        .maybe_field("terminal_type", request.terminal_type.clone());
    log.clone().info();

    let resolved = resolve_connection_request(state, request)?;
    let open_request_id = resolved.open_request_id.as_deref().unwrap_or(&resolved.id);
    let open_scope = state.begin_connection_open(open_request_id, &resolved.id);
    let resolved = resolved.with_open_scope(open_scope);
    connect(app, state, resolved, log).await
}

/// 统一连接执行：拿到 `ResolvedConnection` 后（来自存储查询或直接构造），协议分发、
/// 状态发送、适配器调用与结果处理完全一致，与连接发起方式无关。
async fn connect(
    app: AppHandle,
    state: &AppState,
    resolved: ResolvedConnection,
    log: crate::logging::LogEvent,
) -> Result<ConnectionOpenResponse, ConnectionError> {
    let scope = resolved
        .open_scope
        .as_ref()
        .ok_or_else(|| ConnectionError::invalid("missing open scope"))?;
    let open_request_id = resolved.open_request_id.as_deref().unwrap_or(&resolved.id);
    let mut attempt = OpenAttempt {
        state,
        id: open_request_id,
        scope,
        awaiting_confirmation: false,
    };
    let protocol = resolved.protocol;
    let driver = protocol_driver(protocol);
    driver.validate(&resolved)?;
    let log = log
        .field("protocol", protocol.as_str())
        .maybe_field("host", resolved.host.clone())
        .maybe_field("port", resolved.port)
        .maybe_field("user", resolved.user.clone());

    if !state.connection_open_matches(open_request_id, scope) {
        return Err(ConnectionError::invalid("connection open was superseded"));
    }
    match driver.open(app.clone(), state, resolved.clone()).await {
        Ok(ConnectionOpenResult::Connected {
            session_id,
            capabilities,
            serial_port,
            baud_rate,
            vnc_bridge,
            rdp_bridge,
        }) => {
            if !state.connection_open_matches(open_request_id, scope) {
                session_service::close(state, &session_id);
                log.clone()
                    .field("session_id", &session_id)
                    .field("result", "stale_connected_discarded")
                    .warn();
                return Err(ConnectionError::invalid("connection open was superseded"));
            }
            log.clone()
                .field("session_id", &session_id)
                .maybe_field("serial_port", serial_port.clone())
                .maybe_field("baud_rate", baud_rate)
                .info();
            if !state.session_ids_for_connection(&resolved.id).is_empty() {
                state.set_connection_protocol(&resolved.id, protocol);
            }
            Ok(ConnectionOpenResponse::Connected {
                connection_id: resolved.id.clone(),
                session_id,
                protocol,
                capabilities,
                serial_port,
                baud_rate,
                vnc_bridge,
                rdp_bridge,
            })
        }
        Ok(ConnectionOpenResult::HostKeyPrompt {
            host,
            port,
            algorithm,
            fingerprint,
        }) => {
            if !state.connection_open_matches(open_request_id, scope) {
                log.clone()
                    .field("host", &host)
                    .field("port", port)
                    .field("result", "stale_host_key_prompt_discarded")
                    .warn();
                return Err(ConnectionError::invalid("connection open was superseded"));
            }
            log.clone()
                .field("host", &host)
                .field("port", port)
                .field("algorithm", &algorithm)
                .warn();
            if let Err(error) = emit_connection_host_key_challenge(
                &app,
                ConnectionHostKeyChallengePayload {
                    connection_id: resolved.id.clone(),
                    session_id: open_request_id.to_string(),
                    host,
                    port,
                    algorithm,
                    fingerprint,
                },
            ) {
                // 前端未收到质询就无法应答或恢复该打开尝试：按已取消打开清理，避免泄漏 open scope。
                log.clone()
                    .field("result", "host_key_challenge_emit_failed")
                    .field("error", &error)
                    .error();
                return Err(error.into());
            }
            attempt.awaiting_confirmation = true;
            Ok(ConnectionOpenResponse::HostKeyChallenge {
                awaiting: "hostKeyChallenge",
                connection_id: resolved.id.clone(),
                protocol,
            })
        }
        Err(error) => {
            if error.is_cancelled() {
                log.clone()
                    .field("error_code", error.code)
                    .field("result", "cancelled_open_ignored")
                    .debug();
                return Err(ConnectionError::invalid("connection open was cancelled"));
            }
            if !state.connection_open_matches(open_request_id, scope) {
                log.clone()
                    .field("error_code", error.code)
                    .field("result", "stale_error_ignored")
                    .warn();
                return Err(ConnectionError::invalid("connection open was superseded"));
            }
            log.clone()
                .field("recoverable", error.retryable)
                .field("error_code", error.code)
                .field("detail", error.detail.clone())
                .error();
            Err(error)
        }
    }
}

pub(crate) async fn authenticate(
    app: AppHandle,
    state: &AppState,
    request: ConnectionAuthenticateCommand,
) -> Result<ConnectionOpenResponse, ConnectionError> {
    let log = logging::event("terminal.connection_service", "connection.authenticate")
        .field("connection_id", &request.connection_id)
        .field("trust_host_key", request.trust_host_key.unwrap_or(false))
        .field(
            "accept_host_key_once",
            request.accept_host_key_once.unwrap_or(false),
        );
    log.clone().info();

    if request.trust_host_key.unwrap_or(false) == request.accept_host_key_once.unwrap_or(false) {
        return Err(ConnectionError::invalid(
            "expected one SSH host key decision",
        ));
    }
    let id = request
        .open_request_id
        .clone()
        .unwrap_or_else(|| request.connection_id.clone());
    let open_scope = state
        .claim_ssh_challenge(&id, &request.connection_id)
        .ok_or_else(|| ConnectionError::invalid("SSH host key challenge expired"))?;
    let open_request = request.into_open_request();
    let resolved = resolve_connection_request(state, open_request)
        .inspect_err(|_| state.finish_connection_open(&id, &open_scope))?;
    if resolved.protocol != ProtocolKind::Ssh {
        state.finish_connection_open(&id, &open_scope);
        return Err(ConnectionError::invalid("SSH target changed"));
    }
    connect(app, state, resolved.with_open_scope(open_scope), log).await
}

pub(crate) async fn start_metrics(
    app: AppHandle,
    state: &AppState,
    request: SshRuntimeMetricsRequest,
) -> Result<(), ConnectionError> {
    logging::event("terminal.connection_service", "metrics.start")
        .field("connection_id", &request.connection_id)
        .field("session_id", &request.session_id)
        .info();
    let protocol = state
        .connection_protocol(&request.connection_id)
        .ok_or_else(|| ConnectionError::connection_not_active("connection is not active"))?;
    if protocol != ProtocolKind::Ssh {
        return Err("metrics are not supported for this protocol".into());
    }
    start_ssh_metrics(app, state, request).await?;
    Ok(())
}

pub(crate) fn stop_metrics(
    state: &AppState,
    request: SshRuntimeMetricsRequest,
) -> Result<(), ConnectionError> {
    logging::event("terminal.connection_service", "metrics.stop")
        .field("connection_id", &request.connection_id)
        .field("session_id", &request.session_id)
        .info();
    let Some(protocol) = state.connection_protocol(&request.connection_id) else {
        state.remove_monitor_task(&request.session_id);
        return Ok(());
    };
    if protocol != ProtocolKind::Ssh {
        return Err("metrics are not supported for this protocol".into());
    }
    stop_ssh_metrics(state, request)?;
    Ok(())
}
