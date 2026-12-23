pub(crate) mod jump;
use super::ssh_host_keys::*;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, OnceLock,
    },
    time::Duration,
};

use parking_lot::Mutex;
use tauri::AppHandle;

use crate::{
    credentials::credential_secret_by_id,
    state::AppState,
    terminal::{
        domain::{ConnectionCapabilities, ProtocolKind},
        internal::{
            core::{
                ConnectionError, ConnectionOpenResult, ConnectionResult, ResolvedConnection,
                TerminalSessionResources, TerminalSize, CONNECT_TIMEOUT_MS,
            },
            ssh_auth::{auth_from_secret, resolve_ssh_auth, SshAuth},
            ssh_client::{RusshClient, SharedSshSession, SshSessionTransport, SshShellTransport},
            telnet::normalize_terminal_type,
            terminal::{spawn_bound_session, BoundSessionOptions},
            util::{cancelable_open, ensure_open_current, ensure_open_not_cancelled, required},
        },
    },
    workspace::{workspace_connection_by_id, ConnectionProfile, JumpHostHop},
};

static PENDING_SSH_HOST_KEY_CONNECTIONS: OnceLock<Mutex<HashMap<String, SshHostKeyPending>>> =
    OnceLock::new();
static PENDING_HOST_KEY_TOKEN: AtomicU64 = AtomicU64::new(0);

/// 挂起的 host key 确认无人应答时，已完成握手的连接不能无限期挂起：
/// 超时后由清理任务断开并从表中移除。
const PENDING_HOST_KEY_TIMEOUT: Duration = Duration::from_secs(120);

struct ResolvedJumpHop {
    host: String,
    port: u16,
    username: String,
    auth: jump::Credential,
    allow_legacy_algorithms: bool,
}

struct SshHostKeyPending {
    /// 身份令牌：超时清理任务凭它只移除"同一个"pending，避免误删
    /// 应答后被取代的新条目。
    token: u64,
    session: russh::client::Handle<RusshClient>,
    chain_sessions: Vec<SharedSshSession>,
    host: String,
    port: u16,
    fingerprint: String,
    allow_legacy_algorithms: bool,
}

struct SshConnected {
    session: russh::client::Handle<RusshClient>,
    channel: russh::Channel<russh::client::Msg>,
    early_data: Vec<u8>,
    chain_sessions: Vec<SharedSshSession>,
    host: String,
    port: u16,
    fingerprint: String,
}

enum SshConnectOutcome {
    Connected(SshConnected),
    HostKeyPrompt {
        pending: SshHostKeyPending,
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
    },
}

enum SshOpenResolution {
    Connected(SshConnected),
    HostKeyPrompt(ConnectionOpenResult),
}

struct SshConnectParams {
    host: String,
    port: u16,
    username: String,
    auth: SshAuth,
    term: String,
    cols: u32,
    rows: u32,
    trusted_fingerprint: Option<String>,
    trust_host_key: bool,
    accept_host_key_once: bool,
    allow_legacy_algorithms: bool,
}

fn pending_ssh_connections() -> &'static Mutex<HashMap<String, SshHostKeyPending>> {
    PENDING_SSH_HOST_KEY_CONNECTIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn ssh_client_config(allow_legacy_algorithms: bool) -> russh::client::Config {
    russh::client::Config {
        preferred: crate::ssh_algorithms::preferred(allow_legacy_algorithms),
        // 仅为旧设备放宽 GEX 下限；安全模式沿用 russh 的 3072 bit 最小群长。
        gex: if allow_legacy_algorithms {
            russh::client::GexParams::new(2048, 8192, 8192).expect("valid gex params")
        } else {
            russh::client::GexParams::default()
        },
        inactivity_timeout: None,
        // 旧设备可能在收到 OpenSSH 扩展全局请求时直接断开。
        keepalive_interval: (!allow_legacy_algorithms).then_some(Duration::from_secs(30)),
        keepalive_max: 3,
        nodelay: true,
        ..Default::default()
    }
}

fn filtered_jump_value(value: Option<&str>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn resolve_jump_hops(
    state: &AppState,
    request: &ResolvedConnection,
) -> Result<Vec<ResolvedJumpHop>, ConnectionError> {
    let mut stack = vec![request.id.clone()];
    let mut hops = Vec::new();
    let allow_legacy_algorithms = request.ssh_allow_legacy_algorithms.unwrap_or(false);

    if let Some(items) = request.jump_hosts.as_ref() {
        for hop in items {
            hops.extend(resolve_jump_hop_chain(
                state,
                hop,
                &mut stack,
                allow_legacy_algorithms,
            )?);
        }
    }

    Ok(hops)
}

fn resolve_jump_hop_chain(
    state: &AppState,
    hop: &JumpHostHop,
    stack: &mut Vec<String>,
    inherited_allow_legacy: bool,
) -> Result<Vec<ResolvedJumpHop>, ConnectionError> {
    if let Some(connection_id) = hop
        .connection_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return resolve_connection_jump_chain(state, connection_id, stack);
    }

    Ok(vec![resolve_manual_jump_hop(
        state,
        hop,
        inherited_allow_legacy,
    )?])
}

fn resolve_connection_jump_chain(
    state: &AppState,
    connection_id: &str,
    stack: &mut Vec<String>,
) -> Result<Vec<ResolvedJumpHop>, ConnectionError> {
    if stack.iter().any(|id| id == connection_id) {
        let chain = stack.join(" -> ");
        return Err(ConnectionError::with_args(
            "jump_host_reference_loop",
            format!("jump host connection reference loop detected: {chain} -> {connection_id}"),
            serde_json::json!({ "chain": chain, "connectionId": connection_id }),
            false,
        ));
    }

    let profile = workspace_connection_by_id(state, connection_id)
        .map_err(|error| {
            ConnectionError::with_args(
                "jump_host_lookup_failed",
                error.clone(),
                serde_json::json!({ "detail": error }),
                false,
            )
        })?
        .ok_or_else(|| {
            ConnectionError::with_args(
                "jump_host_not_found",
                format!("jump host connection '{connection_id}' was not found"),
                serde_json::json!({ "connectionId": connection_id }),
                false,
            )
        })?;
    let name = profile.name.clone();
    let protocol = ProtocolKind::from_str(&profile.protocol).ok_or_else(|| {
        ConnectionError::with_args(
            "jump_host_protocol_invalid",
            format!("jump host connection '{name}' has an unsupported protocol"),
            serde_json::json!({ "name": name.clone() }),
            false,
        )
    })?;
    if protocol != ProtocolKind::Ssh {
        return Err(ConnectionError::with_args(
            "jump_host_not_ssh",
            format!("jump host connection '{name}' is not an SSH profile"),
            serde_json::json!({ "name": name }),
            false,
        ));
    }

    stack.push(connection_id.to_string());
    let result = resolve_profile_as_jump_chain(state, &profile, stack);
    stack.pop();
    result
}

fn resolve_profile_as_jump_chain(
    state: &AppState,
    profile: &ConnectionProfile,
    stack: &mut Vec<String>,
) -> Result<Vec<ResolvedJumpHop>, ConnectionError> {
    let mut hops = Vec::new();
    let allow_legacy_algorithms = profile.options.ssh_allow_legacy_algorithms.unwrap_or(false);

    if let Some(items) = profile.jump_hosts() {
        for hop in items {
            hops.extend(resolve_jump_hop_chain(
                state,
                hop,
                stack,
                allow_legacy_algorithms,
            )?);
        }
    }

    let name = profile.name.clone();
    let host = profile.host.trim().to_string();
    if host.is_empty() {
        return Err(ConnectionError::with_args(
            "jump_host_missing_host",
            format!("jump host connection '{name}' is missing a host"),
            serde_json::json!({ "name": name.clone() }),
            false,
        ));
    }
    let hop = JumpHostHop {
        connection_id: None,
        host,
        port: profile.port.clone(),
        user: Some(profile.user.clone()),
        auth_method: profile.auth_method().map(str::to_string),
        saved_credential_id: profile.saved_credential_id().map(str::to_string),
        password: profile.password().map(str::to_string),
        private_key: None,
        key_passphrase: None,
    };
    hops.push(resolve_manual_jump_hop(
        state,
        &hop,
        allow_legacy_algorithms,
    )?);
    Ok(hops)
}

fn resolve_manual_jump_hop(
    state: &AppState,
    hop: &JumpHostHop,
    allow_legacy_algorithms: bool,
) -> Result<ResolvedJumpHop, ConnectionError> {
    let host = filtered_jump_value(Some(&hop.host)).ok_or_else(|| {
        ConnectionError::with_args(
            "jump_host_missing_host",
            "missing jump host",
            serde_json::json!({"name":"SSH"}),
            false,
        )
    })?;
    let port = filtered_jump_value(hop.port.as_deref())
        .as_deref()
        .unwrap_or("22")
        .parse::<u16>()
        .ok()
        .filter(|p| *p > 0)
        .ok_or_else(|| {
            ConnectionError::with_args(
                "jump_port_invalid",
                "invalid jump port",
                serde_json::json!({"host":host}),
                false,
            )
        })?;
    let auth = resolve_jump_auth(state, hop)?;
    let username = resolve_jump_username(hop, &host)?;
    Ok(ResolvedJumpHop {
        host,
        port,
        username,
        auth,
        allow_legacy_algorithms,
    })
}

fn resolve_jump_username(hop: &JumpHostHop, host: &str) -> Result<String, ConnectionError> {
    if let Some(user) = hop
        .user
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Ok(user.to_string());
    }

    Err(ConnectionError::with_args(
        "jump_host_missing_username",
        format!("jump host '{host}' is missing a username"),
        serde_json::json!({ "host": host }),
        false,
    ))
}

fn resolve_jump_auth(state: &AppState, hop: &JumpHostHop) -> ConnectionResult<jump::Credential> {
    use jump::Credential;
    let method = hop.auth_method.as_deref().unwrap_or("password");
    if let Some(credential_id) = hop
        .saved_credential_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let secret = credential_secret_by_id(state, credential_id).map_err(|error| {
            ConnectionError::with_args(
                "jump_host_credential_lookup_failed",
                format!("jump host credential lookup failed: {error}"),
                serde_json::json!({ "detail": error.to_string() }),
                false,
            )
        })?;
        let Some(secret) = secret else {
            return Ok(Credential::Missing(if method == "key" {
                "key"
            } else {
                "password"
            }));
        };
        return auth_from_secret(secret)
            .map(Credential::Ready)
            .map_err(|error| {
                ConnectionError::with_args(
                    "jump_host_auth_invalid",
                    error.to_string(),
                    serde_json::json!({ "detail": error.to_string() }),
                    false,
                )
            });
    }
    match method {
        "password" => Ok(Credential::Ready(SshAuth::Password(
            hop.password.clone().unwrap_or_default(),
        ))),
        "key" => match hop
            .private_key
            .as_ref()
            .filter(|key| !key.trim().is_empty())
        {
            Some(key) => Ok(Credential::Ready(SshAuth::Key {
                private_key: key.clone(),
                passphrase: hop.key_passphrase.clone().filter(|p| !p.is_empty()),
            })),
            None => Ok(Credential::Missing("key")),
        },
        _ => Err(ConnectionError::new(
            "jump_host_auth_invalid",
            "unknown auth method",
            false,
        )),
    }
}

fn store_pending_ssh_connection(connection_id: &str, pending: SshHostKeyPending) {
    let token = pending.token;
    let mut pending_connections = pending_ssh_connections().lock();
    if let Some(previous) = pending_connections.insert(connection_id.to_string(), pending) {
        disconnect_pending_ssh_connection(previous, "host key prompt superseded");
    }
    drop(pending_connections);
    // 用户可能把确认对话框晾在一边：超时后仅当条目仍是同一 pending
    // （未被应答/取代/取消）才断开并移除。
    let connection_id = connection_id.to_string();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(PENDING_HOST_KEY_TIMEOUT).await;
        let expired = {
            let mut pending_connections = pending_ssh_connections().lock();
            match pending_connections.get(&connection_id) {
                Some(current) if current.token == token => {
                    pending_connections.remove(&connection_id)
                }
                _ => None,
            }
        };
        if let Some(expired) = expired {
            log::info!(target: "ssh.connect", "ssh host key prompt for {connection_id} expired unanswered");
            disconnect_pending_ssh_connection(expired, "host key prompt timed out");
        }
    });
}

fn take_pending_ssh_connection(connection_id: &str) -> Option<SshHostKeyPending> {
    pending_ssh_connections().lock().remove(connection_id)
}

fn disconnect_pending_ssh_connection(pending: SshHostKeyPending, reason: &'static str) {
    tauri::async_runtime::spawn(async move {
        let _ = pending
            .session
            .disconnect(russh::Disconnect::ByApplication, reason, "")
            .await;
        for session in pending.chain_sessions {
            let _ = session
                .lock()
                .await
                .disconnect(russh::Disconnect::ByApplication, reason, "")
                .await;
        }
    });
}

pub(crate) fn discard_pending_ssh_connection(connection_id: &str) {
    if let Some(pending) = pending_ssh_connections().lock().remove(connection_id) {
        disconnect_pending_ssh_connection(pending, "connection closed");
    }
}

async fn connect_ssh_tcp(
    config: Arc<russh::client::Config>,
    address: (&str, u16),
    client: RusshClient,
) -> Result<russh::client::Handle<RusshClient>, russh::Error> {
    let stream = tokio::net::TcpStream::connect(address).await?;
    if let Err(error) = stream.set_nodelay(config.nodelay) {
        log::warn!(target: "ssh.transport", "TCP_NODELAY failed: {error}");
    }
    // 未启用 SSH 全局保活请求时，仅由内核探测空闲链路。重试间隔
    // 独立于首次探测时间，避免短暂丢包导致过早断开。
    if config.keepalive_interval.is_none() {
        let probes = socket2::TcpKeepalive::new()
            .with_time(Duration::from_secs(5))
            .with_interval(Duration::from_secs(30));
        if let Err(error) = socket2::SockRef::from(&stream).set_tcp_keepalive(&probes) {
            log::warn!(target: "ssh.transport", "TCP keepalive failed: {error}");
        }
    }
    russh::client::connect_stream(config, stream, client).await
}

async fn connect_ssh_async(params: SshConnectParams) -> ConnectionResult<SshConnectOutcome> {
    let SshConnectParams {
        host,
        port,
        username,
        auth,
        term,
        cols,
        rows,
        trusted_fingerprint,
        trust_host_key,
        accept_host_key_once,
        allow_legacy_algorithms,
    } = params;

    let host_key_state = Arc::new(Mutex::new(None));
    let config = Arc::new(ssh_client_config(allow_legacy_algorithms));
    let mut session = tokio::time::timeout(
        Duration::from_millis(CONNECT_TIMEOUT_MS),
        connect_ssh_tcp(
            config,
            (host.as_str(), port),
            RusshClient::new(host_key_state.clone()),
        ),
    )
    .await
    .map_err(|_| {
        ConnectionError::with_args(
            "ssh_connect_timeout",
            format!("target={host}:{port}; connect timeout"),
            serde_json::json!({ "host": host, "port": port }),
            true,
        )
    })?
    .map_err(|error| {
        ConnectionError::with_args(
            "ssh_connect_failed",
            error.to_string(),
            serde_json::json!({ "host": host, "port": port, "detail": error.to_string() }),
            false,
        )
    })?;

    let host_key = host_key_state.lock().clone().ok_or_else(|| {
        ConnectionError::new(
            "ssh_host_key_missing",
            "server did not provide a host key",
            false,
        )
    })?;
    log::info!(
        target: "ssh.connect",
        "ssh host key received for {host}:{port}: algorithm={}, fingerprint={}",
        host_key.algorithm,
        host_key.fingerprint
    );

    let key_trusted = trusted_fingerprint.as_deref() == Some(&host_key.fingerprint);
    if !key_trusted {
        log::warn!(target: "ssh.connect", "ssh host key is not trusted for {host}:{port}");
        if !trust_host_key && !accept_host_key_once {
            return Ok(SshConnectOutcome::HostKeyPrompt {
                pending: SshHostKeyPending {
                    token: PENDING_HOST_KEY_TOKEN.fetch_add(1, Ordering::Relaxed),
                    session,
                    chain_sessions: Vec::new(),
                    host: host.clone(),
                    port,
                    fingerprint: host_key.fingerprint.clone(),
                    allow_legacy_algorithms,
                },
                host,
                port,
                algorithm: host_key.algorithm,
                fingerprint: host_key.fingerprint,
            });
        }
        log::info!(target: "ssh.connect", "accepting ssh host key for {host}:{port}");
    }

    authenticate_russh_session(&mut session, &username, auth, allow_legacy_algorithms).await?;
    let (channel, early_data) =
        open_authenticated_shell_channel(&mut session, &term, cols, rows).await?;

    Ok(SshConnectOutcome::Connected(SshConnected {
        session,
        channel,
        early_data,
        chain_sessions: Vec::new(),
        host,
        port,
        fingerprint: host_key.fingerprint,
    }))
}

async fn jump_tunnel(
    upstream: &SharedSshSession,
    host: &str,
    port: u16,
) -> ConnectionResult<russh::ChannelStream<russh::client::Msg>> {
    tokio::time::timeout(Duration::from_millis(CONNECT_TIMEOUT_MS), async {
        upstream
            .lock()
            .await
            .channel_open_direct_tcpip(host, u32::from(port), "127.0.0.1", 0u32)
            .await
    })
    .await
    .map_err(|_| jump_timeout(host, port))?
    .map(|channel| channel.into_stream())
    .map_err(|error| {
        ConnectionError::with_args(
            "ssh_jump_tunnel_failed",
            error.to_string(),
            serde_json::json!({"host":host,"port":port}),
            false,
        )
    })
}

fn jump_timeout(host: &str, port: u16) -> ConnectionError {
    ConnectionError::with_args(
        "ssh_connect_timeout",
        format!("jump_host={host}:{port}; timeout"),
        serde_json::json!({"host":host,"port":port}),
        true,
    )
}

async fn connect_jump_chain(
    app: &AppHandle,
    state: &AppState,
    id: &str,
    hops: Vec<ResolvedJumpHop>,
) -> ConnectionResult<Vec<SharedSshSession>> {
    let mut sessions = Vec::with_capacity(hops.len());
    for (index, hop) in hops.into_iter().enumerate() {
        let ResolvedJumpHop {
            host,
            port,
            username,
            auth,
            allow_legacy_algorithms,
        } = hop;
        let config = Arc::new(ssh_client_config(allow_legacy_algorithms));
        let key = Arc::new(Mutex::new(None));
        let client = RusshClient::new(key.clone());
        let timeout = Duration::from_millis(CONNECT_TIMEOUT_MS);
        let result = if let Some(upstream) = sessions.last() {
            let stream = jump_tunnel(upstream, &host, port).await?;
            tokio::time::timeout(
                timeout,
                russh::client::connect_stream(config, stream, client),
            )
            .await
        } else {
            tokio::time::timeout(
                timeout,
                connect_ssh_tcp(config, (host.as_str(), port), client),
            )
            .await
        };
        let mut session = result
            .map_err(|_| jump_timeout(&host, port))?
            .map_err(|error| {
                ConnectionError::with_args(
                    "ssh_jump_host_connect_failed",
                    error.to_string(),
                    serde_json::json!({"host":host,"port":port}),
                    false,
                )
            })?;
        let key = key.lock().clone().ok_or_else(|| {
            ConnectionError::new("ssh_host_key_missing", "missing jump host key", false)
        })?;
        let context = jump::Context {
            app,
            state,
            id,
            host: &host,
            port,
            index: index + 1,
        };
        context.verify(&key.algorithm, &key.fingerprint).await?;
        context
            .authenticate(&mut session, username, auth, allow_legacy_algorithms)
            .await?;
        sessions.push(Arc::new(tokio::sync::Mutex::new(session)));
    }
    Ok(sessions)
}

async fn connect_via_jump_chain(
    app: &AppHandle,
    state: &AppState,
    id: &str,
    jump_hops: Vec<ResolvedJumpHop>,
    params: SshConnectParams,
) -> ConnectionResult<SshConnectOutcome> {
    let SshConnectParams {
        host,
        port,
        username,
        auth,
        term,
        cols,
        rows,
        trusted_fingerprint,
        trust_host_key,
        accept_host_key_once,
        allow_legacy_algorithms,
    } = params;

    let chain_label = jump_hops
        .iter()
        .map(|hop| format!("{}:{}", hop.host, hop.port))
        .collect::<Vec<_>>()
        .join(" -> ");
    let chain_sessions = connect_jump_chain(app, state, id, jump_hops).await?;

    let host_key_state = Arc::new(Mutex::new(None));
    let config = Arc::new(ssh_client_config(allow_legacy_algorithms));
    let session = chain_sessions
        .last()
        .ok_or_else(|| ConnectionError::new("jump_host_required", "empty jump chain", false))?;
    let tunnel_channel = jump_tunnel(session, &host, port).await?;
    let mut session = tokio::time::timeout(
        Duration::from_millis(CONNECT_TIMEOUT_MS),
        russh::client::connect_stream(
            config,
            tunnel_channel,
            RusshClient::new(host_key_state.clone()),
        ),
    )
    .await
    .map_err(|_| {
        ConnectionError::with_args(
            "ssh_connect_timeout",
            format!("target={host}:{port}; jump_chain={chain_label}; connect timeout"),
            serde_json::json!({ "host": host, "port": port, "chainLabel": chain_label }),
            true,
        )
    })?
    .map_err(|error| ConnectionError::with_args(
        "ssh_connect_failed",
        format!("target={host}:{port}; jump_chain={chain_label}; {error}"),
        serde_json::json!({ "host": host, "port": port, "chainLabel": chain_label, "detail": error.to_string() }),
        false,
    ))?;

    let host_key = host_key_state.lock().clone().ok_or_else(|| {
        ConnectionError::new(
            "ssh_host_key_missing",
            "target server did not provide a host key",
            false,
        )
    })?;

    let key_trusted = trusted_fingerprint.as_deref() == Some(&host_key.fingerprint);
    if !key_trusted && !trust_host_key && !accept_host_key_once {
        return Ok(SshConnectOutcome::HostKeyPrompt {
            pending: SshHostKeyPending {
                token: PENDING_HOST_KEY_TOKEN.fetch_add(1, Ordering::Relaxed),
                session,
                chain_sessions,
                host: host.clone(),
                port,
                fingerprint: host_key.fingerprint.clone(),
                allow_legacy_algorithms,
            },
            host,
            port,
            algorithm: host_key.algorithm,
            fingerprint: host_key.fingerprint,
        });
    }

    authenticate_russh_session(&mut session, &username, auth, allow_legacy_algorithms).await?;
    let (channel, early_data) =
        open_authenticated_shell_channel(&mut session, &term, cols, rows).await?;

    Ok(SshConnectOutcome::Connected(SshConnected {
        session,
        channel,
        early_data,
        chain_sessions,
        host,
        port,
        fingerprint: host_key.fingerprint,
    }))
}

type ShellChannel = russh::Channel<russh::client::Msg>;

async fn await_shell_reply(
    channel: &mut ShellChannel,
    early_data: &mut Vec<u8>,
    code: &'static str,
) -> ConnectionResult<()> {
    use russh::ChannelMsg;
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Success) => return Ok(()),
            Some(ChannelMsg::Failure) => {
                return Err(ConnectionError::new(code, "SSH request rejected", false))
            }
            Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }) => {
                if early_data.len() + data.len() > 1024 * 1024 {
                    return Err(ConnectionError::new(
                        code,
                        "SSH startup output exceeded 1 MiB",
                        false,
                    ));
                }
                early_data.extend_from_slice(&data);
            }
            Some(
                ChannelMsg::Eof
                | ChannelMsg::Close
                | ChannelMsg::ExitStatus { .. }
                | ChannelMsg::ExitSignal { .. },
            )
            | None => {
                return Err(ConnectionError::new(
                    code,
                    "SSH channel closed during startup",
                    true,
                ))
            }
            Some(_) => {}
        }
    }
}

async fn open_authenticated_shell_channel(
    session: &mut russh::client::Handle<RusshClient>,
    term: &str,
    cols: u32,
    rows: u32,
) -> ConnectionResult<(ShellChannel, Vec<u8>)> {
    let mut early_data = Vec::new();
    let mut channel = ssh_stage(async {
        session
            .channel_open_session()
            .await
            .map_err(|e| ConnectionError::new("ssh_channel_open_failed", e.to_string(), false))
    })
    .await?;
    ssh_stage(async {
        channel
            .request_pty(true, term, cols, rows, 0, 0, &[])
            .await
            .map_err(|e| ConnectionError::new("ssh_pty_request_failed", e.to_string(), false))?;
        await_shell_reply(&mut channel, &mut early_data, "ssh_pty_request_failed").await
    })
    .await?;
    ssh_stage(async {
        channel
            .request_shell(true)
            .await
            .map_err(|e| ConnectionError::new("ssh_shell_request_failed", e.to_string(), false))?;
        await_shell_reply(&mut channel, &mut early_data, "ssh_shell_request_failed").await
    })
    .await?;
    Ok((channel, early_data))
}

async fn ssh_stage<T>(
    stage: impl std::future::Future<Output = ConnectionResult<T>>,
) -> ConnectionResult<T> {
    tokio::time::timeout(Duration::from_secs(20), stage)
        .await
        .map_err(|_| ConnectionError::new("ssh_setup_timeout", "SSH operation timed out", true))?
}

async fn connect_pending_ssh_async(
    mut pending: SshHostKeyPending,
    username: &str,
    auth: SshAuth,
    term: &str,
    cols: u32,
    rows: u32,
) -> ConnectionResult<SshConnected> {
    authenticate_russh_session(
        &mut pending.session,
        username,
        auth,
        pending.allow_legacy_algorithms,
    )
    .await?;
    let (channel, early_data) =
        open_authenticated_shell_channel(&mut pending.session, term, cols, rows).await?;
    Ok(SshConnected {
        session: pending.session,
        channel,
        early_data,
        chain_sessions: pending.chain_sessions,
        host: pending.host,
        port: pending.port,
        fingerprint: pending.fingerprint,
    })
}

async fn connect_new_ssh_session(
    app: &AppHandle,
    state: &AppState,
    request: &ResolvedConnection,
    params: SshConnectParams,
) -> ConnectionResult<SshOpenResolution> {
    let hops = resolve_jump_hops(state, request)?;
    let outcome = if hops.is_empty() {
        connect_ssh_async(params).await?
    } else {
        connect_via_jump_chain(app, state, &request.id, hops, params).await?
    };
    Ok(match outcome {
        SshConnectOutcome::Connected(connected) => SshOpenResolution::Connected(connected),
        SshConnectOutcome::HostKeyPrompt {
            pending,
            host,
            port,
            algorithm,
            fingerprint,
        } => {
            ensure_open_not_cancelled(request)?;
            store_pending_ssh_connection(&request.id, pending);
            SshOpenResolution::HostKeyPrompt(ConnectionOpenResult::HostKeyPrompt {
                host,
                port,
                algorithm,
                fingerprint,
            })
        }
    })
}

pub(crate) async fn authenticate_russh_session(
    session: &mut russh::client::Handle<RusshClient>,
    username: &str,
    auth: SshAuth,
    allow_legacy_algorithms: bool,
) -> ConnectionResult<()> {
    ssh_stage(authenticate_inner(
        session,
        username,
        auth,
        allow_legacy_algorithms,
    ))
    .await
}

async fn authenticate_inner(
    session: &mut russh::client::Handle<RusshClient>,
    username: &str,
    auth: SshAuth,
    allow_legacy_algorithms: bool,
) -> ConnectionResult<()> {
    let result = match auth {
        SshAuth::Password(password) => session
            .authenticate_password(username, password)
            .await
            .map_err(|error| {
                ConnectionError::with_args(
                    "ssh_password_auth_failed",
                    error.to_string(),
                    serde_json::json!({ "detail": error.to_string() }),
                    false,
                )
            })?,
        SshAuth::Key {
            private_key,
            passphrase,
        } => {
            let key = tokio::task::spawn_blocking(move || {
                russh::keys::decode_secret_key(&private_key, passphrase.as_deref())
            })
            .await
            .map_err(|e| ConnectionError::new("ssh_key_decode_failed", e.to_string(), false))?
            .map_err(|e| ConnectionError::new("ssh_key_decode_failed", e.to_string(), false))?;
            let hash_alg = if key.algorithm().is_rsa() {
                let server_hash = session.best_supported_rsa_hash().await.map_err(|error| {
                    ConnectionError::with_args(
                        "ssh_key_algorithm_failed",
                        error.to_string(),
                        serde_json::json!({ "detail": error.to_string() }),
                        false,
                    )
                })?;
                crate::ssh_algorithms::rsa_authentication_hash(server_hash, allow_legacy_algorithms)
                    .map_err(|detail| {
                        ConnectionError::new("ssh_key_algorithm_failed", detail, false)
                    })?
            } else {
                None
            };
            session
                .authenticate_publickey(
                    username,
                    russh::keys::PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg),
                )
                .await
                .map_err(|error| {
                    ConnectionError::with_args(
                        "ssh_key_auth_failed",
                        error.to_string(),
                        serde_json::json!({ "detail": error.to_string() }),
                        false,
                    )
                })?
        }
    };

    if result.success() {
        return Ok(());
    }

    Err(ConnectionError::new(
        "ssh_auth_rejected",
        "server rejected credential",
        false,
    ))
}

pub(crate) struct SshConnectionFactory;

impl SshConnectionFactory {
    pub(crate) async fn open(
        &self,
        app: AppHandle,
        state: &AppState,
        request: ResolvedConnection,
    ) -> ConnectionResult<ConnectionOpenResult> {
        let host = required(request.host.as_deref(), "host")
            .map_err(|error| {
                ConnectionError::with_args(
                    "ssh_host_required",
                    error.clone(),
                    serde_json::json!({ "detail": error }),
                    false,
                )
            })?
            .to_string();
        let port = request.port.unwrap_or(22);
        log::info!(target: "ssh.connect", "opening async ssh connection to {host}:{port}");

        let username = request
            .user
            .as_deref()
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| {
                ConnectionError::new("ssh_user_required", "SSH user is required", false)
            })?
            .to_string();
        if request.auth_method.as_deref() == Some("key")
            && !request
                .inline_private_key
                .as_deref()
                .is_some_and(|key| !key.is_empty())
            && !request
                .saved_credential_id
                .as_deref()
                .is_some_and(|id| !id.trim().is_empty())
        {
            return Err(ConnectionError::new(
                "ssh_credential_required",
                "SSH key authentication requires a private key",
                false,
            ));
        }
        let auth = resolve_ssh_auth(state, &request)?;
        let trusted_fingerprint = state.store().host_key(&request.id).ok().flatten();
        let accept_once_trusted =
            state.has_host_key_trusted_once_for_connection(&request.id, &host, port);
        let trusted_fp_for_task = if accept_once_trusted {
            state
                .trusted_once_fingerprint_for_connection(&request.id, &host, port)
                .or(trusted_fingerprint)
        } else {
            trusted_fingerprint
        };

        let trust_host_key = request.trust_host_key.unwrap_or(false);
        let accept_host_key_once = request.accept_host_key_once.unwrap_or(false);
        let term = normalize_terminal_type(request.terminal_type.as_deref());
        let cols = request.cols.unwrap_or(80).clamp(1, 1_000);
        let rows = request.rows.unwrap_or(24).clamp(1, 1_000);

        let pending = if trust_host_key || accept_host_key_once {
            take_pending_ssh_connection(&request.id).and_then(|pending| {
                if pending.host == host && pending.port == port {
                    Some(pending)
                } else {
                    disconnect_pending_ssh_connection(pending, "host key decision did not match");
                    None
                }
            })
        } else {
            if let Some(pending) = take_pending_ssh_connection(&request.id) {
                disconnect_pending_ssh_connection(pending, "host key prompt restarted");
            }
            None
        };

        let connected = if let Some(pending) = pending {
            cancelable_open(
                &request,
                connect_pending_ssh_async(pending, &username, auth, &term, cols, rows),
            )
            .await?
        } else {
            let allow_legacy_algorithms = request.ssh_allow_legacy_algorithms.unwrap_or(false);
            match cancelable_open(
                &request,
                connect_new_ssh_session(
                    &app,
                    state,
                    &request,
                    SshConnectParams {
                        host,
                        port,
                        username,
                        auth,
                        term,
                        cols,
                        rows,
                        trusted_fingerprint: trusted_fp_for_task,
                        trust_host_key,
                        accept_host_key_once,
                        allow_legacy_algorithms,
                    },
                ),
            )
            .await?
            {
                SshOpenResolution::Connected(connected) => connected,
                SshOpenResolution::HostKeyPrompt(prompt) => return Ok(prompt),
            }
        };

        if trust_host_key {
            if let Err(error) = save_host_key(state, &request.id, &connected.fingerprint) {
                log::error!(
                    target: "ssh.connect",
                    "failed to persist trusted SSH host key for connection {}: {error}",
                    request.id
                );
            }
        } else if accept_host_key_once {
            state.trust_host_key_once_for_connection(
                &request.id,
                &connected.host,
                connected.port,
                &connected.fingerprint,
            );
        }

        let open_context = request.session_open_context();
        ensure_open_current(state, &request)?;
        // 运行时指标默认开启；会话选项可关闭——仅支持单通道 shell 的设备
        //（部分交换机）会在 exec 探测时被远端断开整个会话。
        let mut capabilities = ConnectionCapabilities::ssh();
        capabilities.metrics = request.runtime_metrics.unwrap_or(true);
        let shared_session = Arc::new(tokio::sync::Mutex::new(connected.session));
        let session_id = spawn_bound_session(
            app.clone(),
            state,
            BoundSessionOptions {
                session_prefix: "ssh",
                connection_id: open_context.connection_id,
                transport: Box::new(SshSessionTransport {
                    transport: SshShellTransport {
                        session: shared_session.clone(),
                        channel: connected.channel,
                        early_data: connected.early_data,
                    },
                    initial_size: TerminalSize { cols, rows },
                }),
                capabilities,
                codec: open_context.codec,
                initial_data: None,
                startup_auth: None,
                resources: TerminalSessionResources::ssh(shared_session, connected.chain_sessions),
            },
        );
        log::info!(
            target: "ssh.connect",
            "validated async SSH connection '{}' to {}:{}",
            session_id,
            connected.host,
            connected.port
        );
        Ok(ConnectionOpenResult::connected_shell(
            session_id,
            ProtocolKind::Ssh,
            open_context.encoding_label,
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use super::{authenticate_russh_session, open_authenticated_shell_channel, ssh_client_config};
    use crate::terminal::internal::{ssh_auth::SshAuth, ssh_client::RusshClient};
    use parking_lot::Mutex;
    use russh::{server, Channel, ChannelId, Pty};

    #[test]
    fn legacy_sessions_avoid_unsolicited_keepalives() {
        assert_eq!(ssh_client_config(true).keepalive_interval, None);
        assert_eq!(
            ssh_client_config(false).keepalive_interval,
            Some(Duration::from_secs(30))
        );
    }

    #[derive(Default)]
    struct TestServer {
        channel: Option<Channel<server::Msg>>,
        reject_shell: bool,
    }

    impl server::Handler for TestServer {
        type Error = russh::Error;

        async fn auth_password(&mut self, _: &str, _: &str) -> Result<server::Auth, Self::Error> {
            Ok(server::Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            channel: Channel<server::Msg>,
            reply: server::ChannelOpenHandle,
            _: &mut server::Session,
        ) -> Result<(), Self::Error> {
            self.channel = Some(channel);
            reply.accept().await;
            Ok(())
        }

        async fn pty_request(
            &mut self,
            id: ChannelId,
            term: &str,
            _: u32,
            _: u32,
            _: u32,
            _: u32,
            _: &[(Pty, u32)],
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            if term == "reject" {
                return session.channel_failure(id);
            }
            session.data(id, &b"welcome"[..])?;
            session.channel_success(id)
        }

        async fn shell_request(
            &mut self,
            id: ChannelId,
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            if self.reject_shell {
                return session.channel_failure(id);
            }
            session.data(id, &b"> "[..])?;
            session.channel_success(id)
        }
    }

    async fn connect_test_client(reject_shell: bool) -> russh::client::Handle<RusshClient> {
        let mut config = server::Config {
            auth_rejection_time: Duration::from_millis(100),
            ..Default::default()
        };
        config.keys.push(
            russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519)
                .expect("generate ed25519 host key"),
        );
        let (client, server) = tokio::io::duplex(65536);
        tokio::spawn(async move {
            let handler = TestServer {
                reject_shell,
                ..Default::default()
            };
            server::run_stream(Arc::new(config), server, handler)
                .await
                .unwrap()
                .await
                .unwrap();
        });
        russh::client::connect_stream(
            Arc::new(ssh_client_config(false)),
            client,
            RusshClient::new(Arc::new(Mutex::new(None))),
        )
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn empty_password_authenticates_against_permissive_server() {
        let mut session = connect_test_client(false).await;

        // Servers/devices with PermitEmptyPasswords must receive the empty
        // password as-is; filtering it client-side would always fail here.
        authenticate_russh_session(
            &mut session,
            "root",
            SshAuth::Password(String::new()),
            false,
        )
        .await
        .expect("empty password must reach the server");
        let (_, data) = open_authenticated_shell_channel(&mut session, "xterm", 80, 24)
            .await
            .unwrap();
        assert_eq!(data, b"welcome> ");
    }

    #[tokio::test]
    async fn rejected_pty_or_shell_never_becomes_ready() {
        for (term, expected) in [
            ("reject", "ssh_pty_request_failed"),
            ("xterm", "ssh_shell_request_failed"),
        ] {
            let mut session = connect_test_client(true).await;
            authenticate_russh_session(
                &mut session,
                "root",
                SshAuth::Password("secret".into()),
                false,
            )
            .await
            .unwrap();
            let error = open_authenticated_shell_channel(&mut session, term, 80, 24)
                .await
                .err()
                .unwrap();
            assert_eq!(error.code, expected);
        }
    }
}
