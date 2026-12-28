use std::collections::HashSet;
use std::io::ErrorKind;
use std::time::{Duration, Instant};

use encoding_rs::Encoding;
use tauri::AppHandle;
use tokio_serial::SerialPort;

use crate::{
    state::AppState,
    terminal::internal::{
        codec::{analyze_serial_sample, SerialPromptKind},
        core::{
            compare_serial_port_names, open_serial_port, wait_serial_port_release, ConnectionError,
            ConnectionOpenResult, ConnectionResult, ResolvedConnection, SerialLineSettings,
            SerialRedetectResult, SessionCommand, SessionTransportRuntime, SessionWorkerEvent,
            TerminalSession, TerminalSessionResources, TerminalSize, TransportCommand,
            BAUD_CANDIDATES, SERIAL_BARE_PROMPT_OBSERVATIONS, SERIAL_CONFIRMED_PROMPT_CONFIDENCE,
            SERIAL_DEEP_PASSIVE_BAUD_SAMPLE_MS, SERIAL_DEEP_SLEEP_SAMPLE_MS,
            SERIAL_EARLY_ACCEPT_BAUD_SCORE, SERIAL_FALLBACK_BAUD_RATE, SERIAL_FAST_BAUD_SAMPLE_MS,
            SERIAL_MIN_DETECT_BYTES, SERIAL_PASSIVE_BAUD_SAMPLE_MS,
            SERIAL_PROBE_INTER_BYTE_TIMEOUT_MS, SERIAL_PROBE_MAX_SAMPLE_MS, SERIAL_PROBE_SETTLE_MS,
            SERIAL_QUICK_AUTO_BAUD_CANDIDATES, SERIAL_RELIABLE_BAUD_SCORE, SERIAL_SAMPLE_MAX_BYTES,
            SERIAL_WAKE_INTER_BYTE_TIMEOUT_MS, SERIAL_WAKE_SEQUENCE,
        },
        serial_transport::spawn_serial_transport_actor,
        startup_auth::{resolve_startup_password_auth, StartupPasswordAuth},
        terminal::{spawn_bound_session, BoundSessionOptions},
        util::{cancelable_open, ensure_open_current, ensure_open_not_cancelled},
    },
};

/// A serial port candidate for auto detection. `usb` marks USB-to-serial
/// converters, which are probed first: onboard/PCI ports are frequently
/// openable but have no device attached, and scanning them wastes seconds.
#[derive(Clone)]
pub(crate) struct SerialPortCandidate {
    pub(crate) name: String,
    pub(crate) usb: bool,
    identity: Option<DeviceId>,
}

struct SerialOpenSelection {
    identity: Option<DeviceId>,
    port_name: String,
    baud_rate: u32,
    initial_sample: Vec<u8>,
    port: tokio_serial::SerialStream,
}

pub(super) struct SerialSessionTransport {
    pub(super) port: tokio_serial::SerialStream,
    pub(super) port_name: String,
    /// 传输 actor 退出并释放串口 fd 后置位;重开端口前必须等到它。
    pub(super) port_release: std::sync::Arc<tokio::sync::watch::Sender<bool>>,
}

impl SessionTransportRuntime for SerialSessionTransport {
    fn initial_size(&self) -> Option<TerminalSize> {
        None
    }

    fn spawn(
        self: Box<Self>,
        session_id: String,
        rx: tokio::sync::mpsc::UnboundedReceiver<TransportCommand>,
        event_tx: tokio::sync::mpsc::Sender<SessionWorkerEvent>,
    ) {
        spawn_serial_transport_actor(
            session_id,
            self.port,
            self.port_name,
            rx,
            event_tx,
            self.port_release,
        );
    }
}

#[derive(Clone)]
struct SerialProbeScore {
    port_name: String,
    baud_rate: u32,
    score: f32,
    bytes_read: usize,
    can_open: bool,
    sample: Vec<u8>,
    strong_evidence: bool,
    /// Prompt evidence carried by the sample. `Bare` (`>`, `#`) is weak on its
    /// own and needs repeated wake-up confirmation; `Named` (`P>`, `login:`)
    /// is strong by itself.
    prompt: SerialPromptKind,
    /// The sample came from the device's own output, without a wake-up CR.
    /// Such a sample is real console text at the right baud, so it can be
    /// accepted without a confirmation round.
    passive: bool,
}

/// 探测日志条目:只保留诊断摘要渲染所需的字段。样本数据不进日志——每轮
/// 探测最多 SERIAL_SAMPLE_MAX_BYTES 字节,而日志只有汇总输出会读。
#[derive(Clone)]
struct SerialProbeLogEntry {
    port_name: String,
    baud_rate: u32,
    score: f32,
    bytes_read: usize,
    can_open: bool,
}

impl From<&SerialProbeScore> for SerialProbeLogEntry {
    fn from(score: &SerialProbeScore) -> Self {
        Self {
            port_name: score.port_name.clone(),
            baud_rate: score.baud_rate,
            score: score.score,
            bytes_read: score.bytes_read,
            can_open: score.can_open,
        }
    }
}

struct SerialDetection {
    confirmed: Option<SerialProbeScore>,
    last_error: Option<ConnectionError>,
}

#[derive(Clone, Copy, Debug)]
enum SerialProbePhase {
    Fast,
    DeepSleep,
}

impl SerialProbePhase {
    fn passive_sample_for(self) -> Duration {
        match self {
            Self::Fast => Duration::from_millis(SERIAL_PASSIVE_BAUD_SAMPLE_MS),
            Self::DeepSleep => Duration::from_millis(SERIAL_DEEP_PASSIVE_BAUD_SAMPLE_MS),
        }
    }

    fn wake_sample_for(self) -> Duration {
        match self {
            Self::Fast => Duration::from_millis(SERIAL_FAST_BAUD_SAMPLE_MS),
            Self::DeepSleep => Duration::from_millis(SERIAL_DEEP_SLEEP_SAMPLE_MS),
        }
    }
}

pub(crate) struct SerialConnectionFactory;

impl SerialConnectionFactory {
    pub(crate) async fn open(
        &self,
        app: AppHandle,
        state: &AppState,
        request: ResolvedConnection,
    ) -> ConnectionResult<ConnectionOpenResult> {
        let requested_port = request
            .serial_port
            .as_deref()
            .or(request.host.as_deref())
            .ok_or_else(|| {
                ConnectionError::new("serial_port_required", "serial port is required", false)
            })?
            .to_string();
        let auto_baud = request.baud_rate.is_none();
        let auto_port = requested_port.eq_ignore_ascii_case("auto");
        let port_candidates = cancelable_open(
            &request,
            resolve_serial_candidates_for_open(state, &requested_port, auto_baud, &request.id),
        )
        .await?;
        let serial_settings = SerialLineSettings::from_open_request(&request)?;
        let open_context = request.session_open_context();
        let startup_encoding = request.encoding.clone();
        let quick_auto_baud = request.serial_quick_auto_baud.unwrap_or(true);

        let result = cancelable_open(&request, async {
            match request.baud_rate {
                Some(rate) => {
                    resolve_fixed_baud(&requested_port, port_candidates, rate, serial_settings)
                        .await
                }
                None => {
                    resolve_auto_baud(
                        state,
                        &requested_port,
                        port_candidates,
                        quick_auto_baud,
                        request.encoding.as_deref(),
                        serial_settings,
                    )
                    .await
                }
            }
        })
        .await?;

        let SerialOpenSelection {
            identity,
            port_name,
            baud_rate,
            initial_sample,
            port,
        } = result;
        let startup_auth =
            resolve_startup_password_auth(state, &request, "serial_startup_auth_failed")?;
        // 固定波特率直接交给会话持续读取，避免等待首包或截断跨包字符。
        let initial_data =
            decode_serial_startup_sample(&initial_sample, startup_encoding.as_deref());
        let initial_data = (!initial_data.is_empty()).then_some(initial_data);
        log::info!(
            target: "terminal.serial",
            "opening async serial session on {port_name} at {baud_rate} baud auto_port={auto_port} auto_baud={auto_baud}"
        );
        ensure_open_not_cancelled(&request)?;
        ensure_open_current(state, &request)?;
        let (port_release_tx, _) = tokio::sync::watch::channel(false);
        let port_release = std::sync::Arc::new(port_release_tx);
        let capabilities = crate::terminal::domain::ConnectionCapabilities::serial();
        let session_id = spawn_bound_session(
            app.clone(),
            state,
            BoundSessionOptions {
                session_prefix: "serial",
                connection_id: open_context.connection_id,
                transport: Box::new(SerialSessionTransport {
                    port,
                    port_name: port_name.clone(),
                    port_release: port_release.clone(),
                }),
                capabilities: capabilities.clone(),
                codec: open_context.codec,
                initial_data,
                startup_auth,
                resources: TerminalSessionResources::serial(
                    port_name.clone(),
                    identity,
                    port_release,
                ),
            },
        );

        Ok(ConnectionOpenResult::connected_serial(
            session_id,
            port_name,
            baud_rate,
            capabilities,
        ))
    }
}

// 认证结束即丢弃明文。只在重检确认后重新读取，配置已删除或改指其他设备时跳过。
pub(super) fn redetect_auth(
    state: &AppState,
    connection_id: &str,
    port: &str,
) -> Option<StartupPasswordAuth> {
    let request = super::core::resolve_connection_request(
        state,
        super::core::ConnectionOpenRequest {
            connection_id: connection_id.to_owned(),
            ..Default::default()
        },
    )
    .ok()?;
    let target = request.serial_port.as_deref().or(request.host.as_deref())?;
    if request.protocol != crate::terminal::domain::ProtocolKind::Serial
        || !(target.eq_ignore_ascii_case("auto")
            || target == port
            || (cfg!(windows) && target.eq_ignore_ascii_case(port)))
    {
        return None;
    }
    resolve_startup_password_auth(state, &request, "serial_startup_auth_failed").unwrap_or_else(
        |_| {
            log::warn!(target: "terminal.serial", "serial.redetect.auth_unavailable");
            None
        },
    )
}

pub(crate) async fn redetect_serial_baud_on_open_port(
    port_name: &str,
    port: &mut tokio_serial::SerialStream,
    encoding: Option<&str>,
) -> ConnectionResult<SerialRedetectResult> {
    let original_baud_rate = port.baud_rate().map_err(|error| {
        ConnectionError::with_args(
            "serial_baud_read_failed",
            format!("port={port_name}; failed to read current baud rate: {error}"),
            serde_json::json!({ "portName": port_name, "detail": error.to_string() }),
            false,
        )
    })?;
    let mut scores = Vec::new();
    // 先用短窗口扫当前/常用速率，再对同一候选集进行一次深睡眠窗口重试；
    // 只有仍未确认时才扩展到完整列表。这样深睡眠设备不会因候选顺序漏检，
    // 普通设备也不会为每个波特率付出长等待。
    let quick_candidates = redetect_quick_baud_candidates(original_baud_rate);
    let mut selection = detect_serial_baud_with_escalation(
        port,
        port_name,
        &quick_candidates,
        encoding,
        &mut scores,
        true,
    )
    .await
    .confirmed;
    if selection
        .as_ref()
        .is_none_or(|candidate| !is_decisive_serial_probe(candidate))
    {
        let additional = additional_serial_baud_candidates(&quick_candidates, BAUD_CANDIDATES);
        // 重检作用于用户已选定并打开的端口，静默只可能是设备休眠（不存在
        // auto 端口发现中"空原生端口"的顾虑），直接扫完整候选列表。
        if !additional.is_empty() {
            let additional = detect_serial_baud(
                port,
                port_name,
                &additional,
                encoding,
                &mut scores,
                SerialProbePhase::DeepSleep,
            )
            .await;
            selection = choose_better_serial_probe(selection, additional.confirmed);
        }
    }

    let (baud_rate, confirmed, initial_sample) = if let Some(selection) = selection {
        match ensure_selected_serial_baud(port, port_name, selection.baud_rate).await {
            Ok(()) => (selection.baud_rate, true, selection.sample),
            Err(error) => {
                restore_serial_probe_port(port, port_name, original_baud_rate).await;
                return Err(error);
            }
        }
    } else {
        set_serial_probe_baud(port, port_name, original_baud_rate)?;
        prepare_serial_probe_port(port).await;
        (original_baud_rate, false, Vec::new())
    };

    Ok(SerialRedetectResult {
        serial_port: port_name.to_string(),
        baud_rate,
        confirmed,
        initial_sample,
    })
}

/// Redetection quick round: the current baud, then the common quick rates.
/// Most redetects confirm within these; otherwise the full candidate list is
/// probed unconditionally (see `redetect_serial_baud_on_open_port`).
fn redetect_quick_baud_candidates(current_baud_rate: u32) -> Vec<u32> {
    let mut candidates = vec![current_baud_rate];
    for baud_rate in SERIAL_QUICK_AUTO_BAUD_CANDIDATES {
        if !candidates.contains(baud_rate) {
            candidates.push(*baud_rate);
        }
    }
    candidates
}

async fn resolve_serial_candidates_for_open(
    state: &AppState,
    requested_port: &str,
    auto_baud: bool,
    connection_id: &str,
) -> ConnectionResult<Vec<SerialPortCandidate>> {
    let auto_port = requested_port.eq_ignore_ascii_case("auto");
    let port_candidates = if auto_port {
        scan_serial_ports().await?
    } else {
        // 手动指定端口始终可直接打开，枚举失败或别名未命中时只放弃设备历史。
        let identity = if auto_baud {
            scan_serial_ports().await.ok().and_then(|ports| {
                ports
                    .into_iter()
                    .find(|port| {
                        normalized_serial_port_name(&port.name)
                            == normalized_serial_port_name(requested_port)
                    })
                    .and_then(|port| port.identity)
            })
        } else {
            None
        };
        vec![SerialPortCandidate {
            name: requested_port.to_string(),
            usb: false,
            identity,
        }]
    };
    close_serial_sessions(
        state,
        serial_sessions_for_connection(state, connection_id),
        "reopening the same serial connection",
    )
    .await?;
    if auto_port {
        return resolve_auto_serial_candidates(state, port_candidates, connection_id).await;
    }

    close_conflicting_serial_sessions(state, &port_candidates, connection_id).await?;
    Ok(port_candidates)
}

/// 自动选口优先避开工作区内已占用的端口;仅当候选端口全部被占用时,才按探测
/// 优先级挑出一个端口,断开占用它的会话后接管——此时没有可避开的空闲端口,
/// 后打开者应能复用该端口,而不是直接报"端口不可用"。
async fn resolve_auto_serial_candidates(
    state: &AppState,
    port_candidates: Vec<SerialPortCandidate>,
    connection_id: &str,
) -> ConnectionResult<Vec<SerialPortCandidate>> {
    let candidate_names: Vec<String> = port_candidates
        .iter()
        .map(|candidate| candidate.name.clone())
        .collect();
    let conflicting_sessions = state.serial_sessions_for_ports(&candidate_names);
    if conflicting_sessions.is_empty() {
        return Ok(port_candidates);
    }

    let occupied_ports: HashSet<String> = conflicting_sessions
        .iter()
        .filter_map(|(_, session)| session.resources.serial_port())
        .map(normalized_serial_port_name)
        .collect();
    let available: Vec<SerialPortCandidate> = port_candidates
        .iter()
        .filter(|candidate| !occupied_ports.contains(&normalized_serial_port_name(&candidate.name)))
        .cloned()
        .collect();
    if !available.is_empty() {
        log::info!(
            target: "terminal.serial",
            "serial auto port skipped {} active workspace port(s)",
            occupied_ports.len()
        );
        return Ok(available);
    }

    // 只驱逐探测顺序最靠前(USB 优先)的一个端口,而不是断开全部占用者:接管
    // 一个端口已足够本次打开,其余会话不受影响。驱逐失败(关闭超时)会以可重试
    // 的 serial_session_close_timeout 报错,不会留下半开状态。
    let target = sorted_serial_port_candidates(port_candidates)
        .into_iter()
        .next()
        .ok_or_else(|| {
            ConnectionError::serial_port_not_found("auto", "no serial ports were found".to_string())
        })?;
    let occupying_sessions = state.serial_sessions_for_ports(std::slice::from_ref(&target.name));
    close_serial_sessions(
        state,
        occupying_sessions,
        &format!("auto selection found no free serial port for connection '{connection_id}'"),
    )
    .await?;
    Ok(vec![target])
}

fn normalized_serial_port_name(port: &str) -> String {
    port.trim().to_ascii_lowercase()
}

fn is_reliable_serial_probe(score: &SerialProbeScore) -> bool {
    score.can_open
        && score.strong_evidence
        // Prompt evidence can legitimately ride on a one-byte sample (`>`,
        // `#`) after repeated wake-up rounds confirmed it; a merged pair also
        // carries the stronger round's prompt kind while keeping the second
        // round's byte count. Single-round probes cannot abuse the exemption:
        // one byte never produces strong evidence on its own.
        && (score.bytes_read >= 2 || score.prompt != SerialPromptKind::None)
        && score.score >= SERIAL_RELIABLE_BAUD_SCORE
}

async fn close_conflicting_serial_sessions(
    state: &AppState,
    port_candidates: &[SerialPortCandidate],
    connection_id: &str,
) -> ConnectionResult<()> {
    let candidate_names: Vec<String> = port_candidates
        .iter()
        .map(|candidate| candidate.name.clone())
        .collect();
    let conflicting_sessions = state.serial_sessions_for_ports(&candidate_names);
    close_serial_sessions(
        state,
        conflicting_sessions,
        &format!("reusing a physical port for connection '{connection_id}'"),
    )
    .await
}

fn serial_sessions_for_connection(
    state: &AppState,
    connection_id: &str,
) -> Vec<(String, TerminalSession)> {
    let session_ids = state.session_ids_for_connection(connection_id);
    let sessions = state.sessions();
    session_ids
        .into_iter()
        .filter_map(|session_id| {
            sessions.get(&session_id).and_then(|session| {
                session
                    .resources
                    .serial_port()
                    .map(|_| (session_id, session.clone()))
            })
        })
        .collect()
}

async fn close_serial_sessions(
    state: &AppState,
    conflicting_sessions: Vec<(String, TerminalSession)>,
    reason: &str,
) -> ConnectionResult<()> {
    if conflicting_sessions.is_empty() {
        return Ok(());
    }

    let port_names: Vec<String> = conflicting_sessions
        .iter()
        .filter_map(|(_, session)| session.resources.serial_port().map(str::to_string))
        .collect();
    // 串口 fd 由传输 actor 持有;worker 退出(会话从状态移除)不代表端口已释放。
    // 取出每个会话的释放信号,后面等 actor 真正 drop 端口后再放行重开。
    // 显式关闭命令(terminal_session_close)可能并发等待同一信号,因此这里
    // 订阅而非独占——oneshot 先到先得会让后到的路径(典型为重开前的清理)
    // 在 fd 仍被持有时就去重开同一端口(Windows 下表现为 Access denied)。
    let port_releases: Vec<tokio::sync::watch::Receiver<bool>> = conflicting_sessions
        .iter()
        .filter_map(|(_, session)| session.resources.subscribe_serial_port_release())
        .collect();

    for (session_id, session) in &conflicting_sessions {
        log::info!(target: "terminal.serial", "closing serial session '{session_id}' before {reason}");
        let _ = session.tx.send(SessionCommand::Close);
    }

    // 关闭是异步的:worker 需要先排空缓冲输出/重放,再退出并移除会话,随后传输
    // actor 释放串口 fd。给足余量避免在重连时偶发超时;3 秒对正常关闭绰绰有余,
    // 仅在 worker/actor 卡死时触发。
    let deadline = Instant::now() + Duration::from_millis(3_000);
    loop {
        let remaining: Vec<String> = {
            let sessions = state.sessions();
            conflicting_sessions
                .iter()
                .filter(|(session_id, _)| sessions.contains_key(session_id))
                .map(|(session_id, _)| session_id.clone())
                .collect()
        };
        if remaining.is_empty() {
            break;
        }
        if Instant::now() >= deadline {
            return Err(serial_close_timeout_error(&port_names, reason, &remaining));
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // 等 actor 退出:POSIX 下 fd 持有 TIOCEXCL + 独占 flock,不等到这里,
    // 紧接着重开同一端口会得到 EBUSY(表现为"串口被占用")。
    for port_release in port_releases {
        let remaining = deadline.saturating_duration_since(Instant::now());
        // 置位由 actor 在 drop 端口之后发出;迟迟不置位只可能是 actor 卡死。
        if remaining.is_zero()
            || tokio::time::timeout(remaining, wait_serial_port_release(port_release))
                .await
                .is_err()
        {
            log::warn!(
                target: "terminal.serial",
                "serial transport actor still holds the port after close timeout before {reason}"
            );
            return Err(serial_close_timeout_error(&port_names, reason, &[]));
        }
    }
    Ok(())
}

fn serial_close_timeout_error(
    port_names: &[String],
    reason: &str,
    remaining_sessions: &[String],
) -> ConnectionError {
    if !remaining_sessions.is_empty() {
        log::warn!(
            target: "terminal.serial",
            "serial sessions still open after close timeout before {reason}: {remaining_sessions:?}"
        );
    }
    // 用户可见的错误用端口名而非内部会话 ID,并提供可重试的错误码。
    let port_label = if port_names.is_empty() {
        "the serial port".to_string()
    } else {
        port_names.join(", ")
    };
    ConnectionError::with_args(
        "serial_session_close_timeout",
        format!("port={port_label}; timed out waiting for the previous serial session to close"),
        serde_json::json!({ "portName": port_label }),
        true,
    )
}

async fn scan_serial_ports() -> ConnectionResult<Vec<SerialPortCandidate>> {
    let ports = tokio::task::spawn_blocking(tokio_serial::available_ports)
        .await
        .map_err(|error| error.to_string())
        .and_then(|ports| ports.map_err(|error| error.to_string()))
        .map_err(|detail| {
            ConnectionError::with_args(
                "serial_port_scan_failed",
                detail.clone(),
                serde_json::json!({ "detail": detail }),
                true,
            )
        })?;
    let mut candidates: Vec<SerialPortCandidate> = ports
        .into_iter()
        .map(|port| {
            let usb = matches!(port.port_type, tokio_serial::SerialPortType::UsbPort(_));
            let identity = match port.port_type {
                tokio_serial::SerialPortType::UsbPort(info) => info
                    .serial_number
                    .filter(|name| !name.trim().is_empty())
                    .map(|name| device_id(info.vid, info.pid, &name)),
                _ => None,
            };
            SerialPortCandidate {
                name: port.port_name,
                usb,
                identity,
            }
        })
        .collect();
    // 多口转换器或出厂序列号重复的设备不能共享探测历史。
    let mut seen = HashSet::new();
    let duplicates: HashSet<_> = candidates
        .iter()
        .filter_map(|c| c.identity)
        .filter(|id| !seen.insert(*id))
        .collect();
    for candidate in &mut candidates {
        candidate.identity = candidate.identity.filter(|id| !duplicates.contains(id));
    }
    if candidates.is_empty() {
        return Err(ConnectionError::serial_port_not_found(
            "auto",
            "no serial ports were found".to_string(),
        ));
    }
    Ok(candidates)
}

fn open_baud_plan(quick: bool, auto_port: bool, usb: bool) -> (&'static [u32], bool) {
    // 快速模式只跑两档短探测。慢设备可使用完整检测或连接后手动重检。
    if quick {
        (SERIAL_QUICK_AUTO_BAUD_CANDIDATES, false)
    } else {
        (BAUD_CANDIDATES, !auto_port || usb)
    }
}

// 不保存 USB 序列号和端口名。摘要仅用于本地匹配，不是身份认证。
type DeviceId = [u8; 16];
type BaudHistory = Vec<(DeviceId, u32)>;
const HISTORY_KEY: &str = "serialBaudHistory";

fn device_id(vid: u16, pid: u16, serial: &str) -> DeviceId {
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    hash.update(&vid.to_le_bytes());
    hash.update(&pid.to_le_bytes());
    hash.update(serial.as_bytes());
    let mut id = [0; 16];
    id.copy_from_slice(&hash.finish().as_ref()[..16]);
    id
}

fn load_history(store: &crate::storage::Store) -> Result<BaudHistory, String> {
    let raw = store.setting_value(HISTORY_KEY)?;
    Ok(raw
        .as_deref()
        .and_then(|value| serde_json::from_str(value).ok())
        .unwrap_or_default())
}

fn update_history(history: &mut BaudHistory, id: DeviceId, rate: u32) {
    history.retain(|(key, _)| *key != id);
    history.insert(0, (id, rate));
    history.truncate(64);
}

pub(crate) async fn remember_baud(state: &AppState, id: DeviceId, rate: u32) {
    let result = state
        .run_store_blocking(move |store| {
            let mut history = load_history(store)?;
            if history.first() == Some(&(id, rate)) {
                return Ok(());
            }
            update_history(&mut history, id, rate);
            store.set_setting(
                HISTORY_KEY,
                &serde_json::to_string(&history).map_err(|e| e.to_string())?,
            )
        })
        .await;
    if let Err(error) = result {
        log::warn!(target: "terminal.serial", "failed to update baud history: {error}");
    }
}

fn prioritize_baud(rates: &mut [u32], preferred: u32) {
    if let Some(index) = rates.iter().position(|&rate| rate == preferred) {
        rates[..=index].rotate_right(1);
    }
}

async fn resolve_auto_baud(
    state: &AppState,
    requested_port: &str,
    port_candidates: Vec<SerialPortCandidate>,
    quick: bool,
    encoding: Option<&str>,
    settings: SerialLineSettings,
) -> ConnectionResult<SerialOpenSelection> {
    let mut scores = Vec::new();
    let mut last_error = None;
    let mut fallback_selection = None;

    let history = if port_candidates.iter().any(|port| port.identity.is_some()) {
        state
            .run_store_blocking(|store| load_history(store))
            .await
            .unwrap_or_else(|error| {
                log::warn!(target: "terminal.serial", "failed to read baud history: {error}");
                Vec::new()
            })
    } else {
        Vec::new()
    };
    for candidate in sorted_serial_port_candidates(port_candidates) {
        let port_name = candidate.name;
        let (baud_candidates, allow_deep_sleep) = open_baud_plan(
            quick,
            requested_port.eq_ignore_ascii_case("auto"),
            candidate.usb,
        );
        let mut rates = std::borrow::Cow::Borrowed(baud_candidates);
        let preferred = candidate.identity.and_then(|id| {
            history
                .iter()
                .find(|(key, rate)| *key == id && baud_candidates.contains(rate))
                .map(|(_, rate)| *rate)
        });
        if let Some(rate) = preferred {
            prioritize_baud(rates.to_mut(), rate);
        }
        let baud_candidates = rates.as_ref();
        let initial_baud = baud_candidates
            .first()
            .copied()
            .unwrap_or(SERIAL_FALLBACK_BAUD_RATE);
        let mut port = match open_serial_probe_handle(&port_name, initial_baud, &settings).await {
            Ok(port) => port,
            Err(error) => {
                last_error = Some(error);
                record_failed_serial_probe_scores(&mut scores, &port_name, baud_candidates, false);
                continue;
            }
        };

        let first_score = scores.len();
        let detection = detect_serial_baud_with_escalation(
            &mut port,
            &port_name,
            baud_candidates,
            encoding,
            &mut scores,
            allow_deep_sleep,
        )
        .await;
        last_error = detection.last_error.or(last_error);

        if let Some(best) = detection.confirmed {
            match ensure_selected_serial_baud(&mut port, &port_name, best.baud_rate).await {
                Ok(()) => {
                    if is_decisive_serial_probe(&best) {
                        if let Some(id) = candidate.identity {
                            remember_baud(state, id, best.baud_rate).await;
                        }
                    }
                    log::info!(
                        target: "terminal.serial",
                        "serial auto baud selected best confirmation requested='{requested_port}' selected='{}@{}' usb={} confidence={:.3} scores=[{}]",
                        best.port_name,
                        best.baud_rate,
                        candidate.usb,
                        best.score,
                        serial_probe_score_summary(&scores)
                    );
                    return Ok(SerialOpenSelection {
                        identity: candidate.identity,
                        port_name: best.port_name,
                        baud_rate: best.baud_rate,
                        initial_sample: best.sample,
                        port,
                    });
                }
                Err(error) => last_error = Some(error),
            }
        }

        if fallback_selection.is_none() {
            // 仅在本轮完全静默时参考历史。噪声可能意味着转换器已换接其它设备。
            let silent = scores[first_score..]
                .iter()
                .all(|sample| sample.bytes_read == 0);
            let rate = preferred
                .filter(|_| silent)
                .unwrap_or(SERIAL_FALLBACK_BAUD_RATE);
            match set_serial_probe_baud(&mut port, &port_name, rate) {
                Ok(()) => {
                    fallback_selection = Some(SerialOpenSelection {
                        identity: candidate.identity,
                        port_name,
                        baud_rate: rate,
                        initial_sample: Vec::new(),
                        port,
                    });
                }
                Err(error) => {
                    last_error = Some(error);
                }
            }
        }
    }

    let summary = serial_probe_score_summary(&scores);
    if let Some(mut fallback) = fallback_selection {
        prepare_serial_probe_port(&mut fallback.port).await;
        log::info!(target: "terminal.serial", "serial auto baud unconfirmed, using {}@{} scores=[{summary}]", fallback.port_name, fallback.baud_rate);
        return Ok(fallback);
    }

    log::warn!(
        target: "terminal.serial",
        "serial auto baud detection failed requested='{requested_port}' no openable port scores=[{summary}]"
    );
    Err(last_error.unwrap_or_else(|| {
        ConnectionError::serial_port_not_found(
            requested_port,
            "no serial ports were found or could be opened".to_string(),
        )
    }))
}

/// Probe `baud_candidates` on an already open port and retain the strongest
/// independent evidence instead of accepting the first printable sample.
async fn detect_serial_baud(
    port: &mut tokio_serial::SerialStream,
    port_name: &str,
    baud_candidates: &[u32],
    encoding: Option<&str>,
    scores: &mut Vec<SerialProbeLogEntry>,
    phase: SerialProbePhase,
) -> SerialDetection {
    let mut last_error = None;
    let mut best = None;
    for baud_rate in baud_candidates {
        let probe = match probe_open_serial_port(port, port_name, *baud_rate, encoding, phase).await
        {
            Ok(probe) => probe,
            Err(error) => {
                last_error = Some(error);
                scores.push(SerialProbeLogEntry::failed(port_name, *baud_rate, true));
                continue;
            }
        };
        scores.push((&probe).into());
        let candidate = if probe.passive {
            Some(probe)
        } else if is_reliable_serial_probe(&probe) || probe.prompt == SerialPromptKind::Named {
            // A named prompt earns a second round even when noise keeps the
            // first sample just below the reliability threshold; two prompt
            // responses are conclusive on their own.
            let confirmation =
                confirm_serial_baud(port, port_name, *baud_rate, encoding, phase).await;
            let merged = merge_serial_probe_confirmation(&probe, &confirmation);
            scores.push((&confirmation).into());
            merged
        } else if probe.prompt == SerialPromptKind::Bare {
            confirm_bare_serial_prompt(port, port_name, *baud_rate, encoding, phase, probe, scores)
                .await
        } else {
            None
        };
        best = choose_better_serial_probe(best, candidate);
        if best.as_ref().is_some_and(is_decisive_serial_probe) {
            break;
        }
    }
    SerialDetection {
        confirmed: best,
        last_error,
    }
}

async fn detect_serial_baud_with_escalation(
    port: &mut tokio_serial::SerialStream,
    port_name: &str,
    baud_candidates: &[u32],
    encoding: Option<&str>,
    scores: &mut Vec<SerialProbeLogEntry>,
    allow_deep_sleep: bool,
) -> SerialDetection {
    let mut detection = detect_serial_baud(
        port,
        port_name,
        baud_candidates,
        encoding,
        scores,
        SerialProbePhase::Fast,
    )
    .await;
    if detection
        .confirmed
        .as_ref()
        .is_some_and(is_decisive_serial_probe)
    {
        return detection;
    }
    // 快速阶段的弱候选只影响复测顺序，不能单独决定最终波特率。
    let tentative = detection.confirmed.take();
    if !allow_deep_sleep {
        return detection;
    }
    let mut rates = baud_candidates.to_vec();
    if let Some(probe) = tentative {
        prioritize_baud(&mut rates, probe.baud_rate);
    }
    let mut deep = detect_serial_baud(
        port,
        port_name,
        &rates,
        encoding,
        scores,
        SerialProbePhase::DeepSleep,
    )
    .await;
    deep.last_error = deep.last_error.or(detection.last_error);
    deep
}

/// Restore the original baud and drain probe noise after a redetect round
/// failed, so the port returns to the caller in its previous line state.
async fn restore_serial_probe_port(
    port: &mut tokio_serial::SerialStream,
    port_name: &str,
    baud_rate: u32,
) {
    let _ = set_serial_probe_baud(port, port_name, baud_rate);
    prepare_serial_probe_port(port).await;
}

/// 探测循环只在决定性命中时提前结束；非决定性确认（深睡眠阶段接受次优
/// 候选）意味着循环跑完了全部候选，端口停留在最后探测的波特率上，与胜选
/// 候选不一致。交付前把线路切到所选速率并排空跨速率噪声，否则会话会以
/// 错误波特率运行——上报值与实际线路状态不符，输出必然乱码。
async fn ensure_selected_serial_baud(
    port: &mut tokio_serial::SerialStream,
    port_name: &str,
    baud_rate: u32,
) -> ConnectionResult<()> {
    if port.baud_rate().ok() == Some(baud_rate) {
        return Ok(());
    }
    set_serial_probe_baud(port, port_name, baud_rate)?;
    prepare_serial_probe_port(port).await;
    Ok(())
}

fn merge_serial_probe_confirmation(
    probe: &SerialProbeScore,
    confirmation: &SerialProbeScore,
) -> Option<SerialProbeScore> {
    // A prompt in both rounds means the wake-up CR was understood twice. The
    // second prompt may be a bare marker that is unreliable on its own (for
    // example a banner-style first response followed by `>`), so give the pair
    // a confidence floor instead of demanding two independently reliable
    // samples.
    let prompt_pair =
        probe.prompt != SerialPromptKind::None && confirmation.prompt != SerialPromptKind::None;
    if !prompt_pair && !is_reliable_serial_probe(confirmation) {
        return None;
    }
    let mut merged = confirmation.clone();
    let weighted = (probe.score * 0.35 + confirmation.score * 0.65).clamp(0.0, 1.0);
    merged.score = if prompt_pair {
        weighted.max(SERIAL_CONFIRMED_PROMPT_CONFIDENCE)
    } else {
        weighted
    };
    merged.strong_evidence = prompt_pair || (probe.strong_evidence && confirmation.strong_evidence);
    merged.prompt = probe.prompt.max(confirmation.prompt);
    is_reliable_serial_probe(&merged).then_some(merged)
}

fn is_decisive_serial_probe(score: &SerialProbeScore) -> bool {
    score.passive || score.score >= SERIAL_EARLY_ACCEPT_BAUD_SCORE
}

fn is_better_serial_probe(candidate: &SerialProbeScore, current: &SerialProbeScore) -> bool {
    is_decisive_serial_probe(candidate)
        .cmp(&is_decisive_serial_probe(current))
        .then_with(|| candidate.score.total_cmp(&current.score))
        // Scores saturate at 1.0 for clean prompts; a prompt-shaped sample is
        // stronger evidence than equally-scored generic text.
        .then_with(|| candidate.prompt.cmp(&current.prompt))
        .then_with(|| candidate.bytes_read.cmp(&current.bytes_read))
        .is_gt()
}

fn choose_better_serial_probe(
    current: Option<SerialProbeScore>,
    candidate: Option<SerialProbeScore>,
) -> Option<SerialProbeScore> {
    match (current, candidate) {
        (Some(current), Some(candidate)) => {
            if is_better_serial_probe(&candidate, &current) {
                Some(candidate)
            } else {
                Some(current)
            }
        }
        (current, candidate) => current.or(candidate),
    }
}

fn additional_serial_baud_candidates(
    existing_candidates: &[u32],
    full_candidates: &[u32],
) -> Vec<u32> {
    full_candidates
        .iter()
        .copied()
        .filter(|baud_rate| !existing_candidates.contains(baud_rate))
        .collect()
}

async fn resolve_fixed_baud(
    requested_port: &str,
    port_candidates: Vec<SerialPortCandidate>,
    baud_rate: u32,
    settings: SerialLineSettings,
) -> ConnectionResult<SerialOpenSelection> {
    let mut last_error = None;
    for candidate in sorted_serial_port_candidates(port_candidates) {
        match open_serial_selection(candidate.name, baud_rate, &settings).await {
            Ok(mut selection) => {
                selection.identity = candidate.identity;
                return Ok(selection);
            }
            Err(error) => {
                last_error = Some(error);
            }
        }
    }

    Err(last_error.unwrap_or_else(|| {
        ConnectionError::serial_port_not_found(
            requested_port,
            "no serial ports were found or could be opened".to_string(),
        )
    }))
}

async fn probe_open_serial_port(
    port: &mut tokio_serial::SerialStream,
    port_name: &str,
    baud_rate: u32,
    encoding: Option<&str>,
    phase: SerialProbePhase,
) -> ConnectionResult<SerialProbeScore> {
    let started_at = Instant::now();
    set_serial_probe_baud(port, port_name, baud_rate)?;
    prepare_serial_probe_port(port).await;
    // Prefer natural console output. Silent devices (common for network equipment)
    // receive one controlled CR for this candidate instead of repeated wakeups.
    let passive_sample = read_serial_sample_async(port, phase.passive_sample_for()).await;
    let passive_quality = analyze_serial_sample(&passive_sample, encoding);
    // A hostname prompt is structural evidence even at two bytes (`P>`), so it
    // does not need the minimum length that guards unstructured printable
    // noise. A bare marker never qualifies here: it is confirmed later by
    // repeated wake-up rounds instead.
    let passive = passive_quality.strong_evidence
        && passive_quality.confidence >= SERIAL_RELIABLE_BAUD_SCORE
        && (passive_sample.len() >= SERIAL_MIN_DETECT_BYTES
            || passive_quality.prompt == SerialPromptKind::Named);
    let (sample, quality) = if passive {
        (passive_sample, passive_quality)
    } else {
        // The settle step above already established a quiet baseline. Drain
        // only bytes produced during passive sampling; sleeping again here
        // adds latency and can discard the beginning of a prompt.
        drain_serial_probe_input(port);
        wake_serial_console(port).await;
        let sample = read_serial_sample_async(port, phase.wake_sample_for()).await;
        let quality = analyze_serial_sample(&sample, encoding);
        (sample, quality)
    };
    let score = quality.confidence;
    let bytes_read = sample.len();
    log::debug!(
        target: "terminal.serial",
        "serial probe port='{port_name}' baud={baud_rate} phase={phase:?} score={score:.3} bytes={bytes_read} prompt={:?} passive={passive} elapsed_ms={}",
        quality.prompt,
        started_at.elapsed().as_millis()
    );
    Ok(SerialProbeScore {
        port_name: port_name.to_string(),
        baud_rate,
        score,
        bytes_read,
        can_open: true,
        sample,
        strong_evidence: quality.strong_evidence,
        prompt: quality.prompt,
        passive,
    })
}

fn set_serial_probe_baud(
    port: &mut tokio_serial::SerialStream,
    port_name: &str,
    baud_rate: u32,
) -> ConnectionResult<()> {
    port.set_baud_rate(baud_rate)
        .map_err(|error| classify_serial_config_error(port_name, baud_rate, error))
}

/// Open the port once at the initial candidate baud. Open failures depend on
/// the port/driver, not the baud rate, so retrying other bauds is pointless.
async fn open_serial_probe_handle(
    port_name: &str,
    initial_baud: u32,
    settings: &SerialLineSettings,
) -> ConnectionResult<tokio_serial::SerialStream> {
    open_serial_port_with_busy_retry(port_name, initial_baud, settings)
        .await
        .map_err(|error| classify_serial_open_error(port_name, initial_baud, error))
}

impl SerialProbeLogEntry {
    fn failed(port_name: &str, baud_rate: u32, can_open: bool) -> Self {
        Self {
            port_name: port_name.to_string(),
            baud_rate,
            score: 0.0,
            bytes_read: 0,
            can_open,
        }
    }
}

fn record_failed_serial_probe_scores(
    scores: &mut Vec<SerialProbeLogEntry>,
    port_name: &str,
    baud_candidates: &[u32],
    can_open: bool,
) {
    scores.extend(
        baud_candidates
            .iter()
            .map(|baud_rate| SerialProbeLogEntry::failed(port_name, *baud_rate, can_open)),
    );
}

async fn open_serial_selection(
    port_name: String,
    baud_rate: u32,
    settings: &SerialLineSettings,
) -> ConnectionResult<SerialOpenSelection> {
    let port = open_serial_port_with_busy_retry(&port_name, baud_rate, settings)
        .await
        .map_err(|error| classify_serial_open_error(&port_name, baud_rate, error))?;
    Ok(SerialOpenSelection {
        identity: None,
        port_name,
        baud_rate,
        initial_sample: Vec::new(),
        port,
    })
}

/// POSIX 下串口释放不是即时的:fd 持有的 TIOCEXCL/独占 flock 要随 close 解除,
/// USB 串口驱动也有释放延迟;外部程序(如 ModemManager 的 AT 探测)同样会短暂
/// 占用端口。对这些"忙"错误做有限的退避重试,而不是立刻把端口判为不可用。
async fn open_serial_port_with_busy_retry(
    port_name: &str,
    baud_rate: u32,
    settings: &SerialLineSettings,
) -> tokio_serial::Result<tokio_serial::SerialStream> {
    const BUSY_RETRY_BUDGET: Duration = Duration::from_millis(1_200);
    const BUSY_RETRY_INTERVAL: Duration = Duration::from_millis(120);
    let started_at = Instant::now();
    loop {
        let name = port_name.to_owned();
        let settings = *settings;
        let result =
            tokio::task::spawn_blocking(move || open_serial_port(&name, baud_rate, &settings))
                .await
                .map_err(|error| {
                    tokio_serial::Error::new(tokio_serial::ErrorKind::Unknown, error.to_string())
                })?;
        match result {
            Err(error)
                if serial_port_error_is_busy(&error)
                    && started_at.elapsed() + BUSY_RETRY_INTERVAL <= BUSY_RETRY_BUDGET =>
            {
                log::debug!(
                    target: "terminal.serial",
                    "serial port '{port_name}' is busy; retrying open"
                );
                tokio::time::sleep(BUSY_RETRY_INTERVAL).await;
            }
            result => return result,
        }
    }
}

fn serial_port_error_is_busy(error: &tokio_serial::Error) -> bool {
    let detail = error.to_string().to_lowercase();
    detail.contains("busy") || detail.contains("资源忙")
}

async fn prepare_serial_probe_port(port: &mut tokio_serial::SerialStream) {
    drain_serial_probe_input(port);
    tokio::time::sleep(Duration::from_millis(SERIAL_PROBE_SETTLE_MS)).await;
    drain_serial_probe_input(port);
}

fn drain_serial_probe_input(port: &mut tokio_serial::SerialStream) {
    let mut buffer = [0_u8; SERIAL_SAMPLE_MAX_BYTES];
    let mut drained = 0;
    while drained < SERIAL_SAMPLE_MAX_BYTES {
        let read_limit = SERIAL_SAMPLE_MAX_BYTES - drained;
        match port.try_read(&mut buffer[..read_limit]) {
            Ok(0) => return,
            Ok(size) => drained += size,
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) if error.kind() == ErrorKind::WouldBlock => return,
            Err(error) => {
                log::debug!(target: "terminal.serial", "serial probe input drain stopped: {error}");
                return;
            }
        }
    }
}

async fn wake_serial_console(port: &mut tokio_serial::SerialStream) {
    // Unix flush 调用同步 tcdrain，CTS 暂停时会阻塞运行时。直接等待设备响应。
    let write = tokio::io::AsyncWriteExt::write_all(port, SERIAL_WAKE_SEQUENCE);
    match tokio::time::timeout(Duration::from_millis(SERIAL_FAST_BAUD_SAMPLE_MS), write).await {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            log::debug!(target: "terminal.serial", "serial wake write failed during baud probe: {error}");
        }
        Err(_) => {
            log::debug!(target: "terminal.serial", "serial wake write timed out during baud probe");
        }
    }
}

async fn stabilize_serial_console(
    port: &mut tokio_serial::SerialStream,
    sample_for: Duration,
) -> Vec<u8> {
    // A wrong-baud probe can leave bytes in the host buffer. Clear those bytes,
    // settle once, then issue one clean wake-up. A second throw-away round was
    // previously used here, but it doubled confirmation latency and could
    // generate two commands on devices with a line-oriented console.
    prepare_serial_probe_port(port).await;
    wake_serial_console(port).await;
    read_serial_sample_async(port, sample_for).await
}

/// Confirmation runs at the same baud as the probe round that just succeeded,
/// so the port is already configured; only the console needs stabilizing.
async fn confirm_serial_baud(
    port: &mut tokio_serial::SerialStream,
    port_name: &str,
    baud_rate: u32,
    encoding: Option<&str>,
    phase: SerialProbePhase,
) -> SerialProbeScore {
    let sample_for = match phase {
        SerialProbePhase::Fast => Duration::from_millis(SERIAL_PROBE_MAX_SAMPLE_MS),
        SerialProbePhase::DeepSleep => phase.wake_sample_for(),
    };
    let sample = stabilize_serial_console(port, sample_for).await;
    let quality = analyze_serial_sample(&sample, encoding);
    SerialProbeScore {
        port_name: port_name.to_string(),
        baud_rate,
        score: quality.confidence,
        bytes_read: sample.len(),
        can_open: true,
        sample,
        strong_evidence: quality.strong_evidence,
        prompt: quality.prompt,
        passive: false,
    }
}

/// Confirm a bare prompt (`>`, `#`, `<>`) that carries no hostname. A single
/// marker is too weak to identify a rate, but each wake-up CR that draws
/// another marker is causal evidence that the device decoded our write at
/// this baud. A richer response (hostname prompt or structured text)
/// confirms at once.
async fn confirm_bare_serial_prompt(
    port: &mut tokio_serial::SerialStream,
    port_name: &str,
    baud_rate: u32,
    encoding: Option<&str>,
    phase: SerialProbePhase,
    first: SerialProbeScore,
    scores: &mut Vec<SerialProbeLogEntry>,
) -> Option<SerialProbeScore> {
    let mut accepted = first;
    // The probe round already observed one marker; the remaining wake-up CRs
    // bring the total to SERIAL_BARE_PROMPT_OBSERVATIONS.
    for _ in 1..SERIAL_BARE_PROMPT_OBSERVATIONS {
        let confirmation = confirm_serial_baud(port, port_name, baud_rate, encoding, phase).await;
        scores.push((&confirmation).into());
        if confirmation.prompt == SerialPromptKind::None && !is_reliable_serial_probe(&confirmation)
        {
            return None;
        }
        accepted = confirmation;
        if is_reliable_serial_probe(&accepted) {
            break;
        }
    }
    accepted.prompt = accepted.prompt.max(SerialPromptKind::Bare);
    accepted.score = accepted.score.max(SERIAL_CONFIRMED_PROMPT_CONFIDENCE);
    accepted.strong_evidence = true;
    Some(accepted)
}

async fn read_serial_sample_async(
    port: &mut tokio_serial::SerialStream,
    sample_for: Duration,
) -> Vec<u8> {
    use tokio::io::AsyncReadExt;
    use tokio::time::{timeout_at, Instant};

    let mut sample = vec![0; SERIAL_SAMPLE_MAX_BYTES];
    let mut used = 0;
    let start = Instant::now();
    let mut deadline = start + sample_for;
    let limit = start + Duration::from_millis(SERIAL_PROBE_MAX_SAMPLE_MS).max(sample_for);
    let quiet = Duration::from_millis(
        if sample_for > Duration::from_millis(SERIAL_FAST_BAUD_SAMPLE_MS) {
            SERIAL_WAKE_INTER_BYTE_TIMEOUT_MS
        } else {
            SERIAL_PROBE_INTER_BYTE_TIMEOUT_MS
        },
    );
    // AsyncReadExt::read 可安全取消，采样超时只结束本次等待，保留串口句柄。
    while used < sample.len() && Instant::now() < deadline {
        match timeout_at(deadline, port.read(&mut sample[used..])).await {
            Ok(Ok(0)) | Err(_) => break,
            Ok(Ok(size)) => {
                used += size;
                deadline = (Instant::now() + quiet).min(limit);
            }
            Ok(Err(error)) if error.kind() == ErrorKind::Interrupted => continue,
            Ok(Err(error)) => {
                log::debug!(target: "terminal.serial", "serial sample read failed: {error}");
                break;
            }
        }
    }
    sample.truncate(used);
    sample
}

fn serial_probe_score_summary(scores: &[SerialProbeLogEntry]) -> String {
    if scores.is_empty() {
        return "none".to_string();
    }

    scores
        .iter()
        .map(|score| {
            format!(
                "{}@{} score={:.3} bytes={} open={}",
                score.port_name, score.baud_rate, score.score, score.bytes_read, score.can_open
            )
        })
        .collect::<Vec<_>>()
        .join("; ")
}

fn sorted_serial_port_candidates(mut ports: Vec<SerialPortCandidate>) -> Vec<SerialPortCandidate> {
    ports.sort_by(|a, b| {
        b.usb
            .cmp(&a.usb)
            .then_with(|| compare_serial_port_names(&a.name, &b.name))
    });
    ports.dedup_by(|a, b| a.name == b.name);
    ports
}

pub(super) fn classify_serial_open_error(
    port_name: &str,
    baud_rate: u32,
    error: tokio_serial::Error,
) -> ConnectionError {
    log::warn!(target: "terminal.serial", "failed to open serial port '{port_name}' at {baud_rate} baud: {error}");
    let detail = error.to_string();
    // Linux 串口设备节点默认归属 root:dialout（Arch 等为 uucp），EACCES 几乎
    // 总是当前用户不在设备组；返回独立错误码，让前端给出“加入用户组”的可操作
    // 提示，而不是笼统的“端口不可用”。Windows 的 ACCESS_DENIED 多为端口被
    // 占用，仍按不可用处理。
    #[cfg(target_os = "linux")]
    if matches!(
        error.kind(),
        tokio_serial::ErrorKind::Io(std::io::ErrorKind::PermissionDenied)
    ) {
        return ConnectionError::with_args(
            "serial_port_permission_denied",
            format!("port={port_name}; {detail}"),
            serde_json::json!({ "portName": port_name, "detail": detail }),
            true,
        );
    }
    if serial_error_is_unavailable(&error) {
        return ConnectionError::serial_port_unavailable(port_name, detail);
    }
    ConnectionError::with_args(
        "serial_port_open_failed",
        format!("port={port_name}; baud={baud_rate}; {detail}"),
        serde_json::json!({ "portName": port_name, "baudRate": baud_rate, "detail": detail }),
        true,
    )
}

fn decode_serial_startup_sample(sample: &[u8], encoding: Option<&str>) -> String {
    if sample.is_empty() {
        return String::new();
    }
    let Some(label) = encoding.and_then(|value| Encoding::for_label(value.as_bytes())) else {
        return String::from_utf8_lossy(sample).into_owned();
    };
    let (decoded, _, _) = label.decode(sample);
    decoded.into_owned()
}

fn classify_serial_config_error(
    port_name: &str,
    baud_rate: u32,
    error: tokio_serial::Error,
) -> ConnectionError {
    log::warn!(target: "terminal.serial", "failed to configure serial port '{port_name}' at {baud_rate} baud: {error}");
    let detail = error.to_string();
    if serial_error_is_unavailable(&error) {
        return ConnectionError::serial_port_unavailable(port_name, detail);
    }
    ConnectionError::with_args(
        "serial_port_config_failed",
        format!("port={port_name}; baud={baud_rate}; {detail}"),
        serde_json::json!({ "portName": port_name, "baudRate": baud_rate, "detail": detail }),
        true,
    )
}

const SERIAL_UNAVAILABLE_ERROR_MARKERS: &[&str] = &[
    "access denied",
    "permission denied",
    "拒绝访问",
    "device is not functioning",
    "attached to the system is not functioning",
    "device is not ready",
    "device not ready",
    "device unavailable",
    "设备不可用",
    "设备未就绪",
    "设备没有发挥作用",
    "设备不能正常运行",
    "系统找不到指定的文件",
    "invalid handle",
    "句柄无效",
    "incorrect function",
    "函数不正确",
    "being used",
    "in use",
    // Linux EBUSY("Device or resource busy"):端口被 TIOCEXCL/flock 占用,
    // 常见于上一会话尚未释放或 ModemManager 等外部程序探测期间。
    "resource busy",
    "设备或资源忙",
    "占用",
];

fn serial_error_is_unavailable(error: &tokio_serial::Error) -> bool {
    matches!(
        error.kind(),
        tokio_serial::ErrorKind::NoDevice
            | tokio_serial::ErrorKind::Io(std::io::ErrorKind::NotFound)
            | tokio_serial::ErrorKind::Io(std::io::ErrorKind::PermissionDenied)
    ) || serial_error_looks_unavailable(&error.to_string())
}

pub(super) fn serial_error_looks_unavailable(detail: &str) -> bool {
    let normalized = detail.to_lowercase();
    SERIAL_UNAVAILABLE_ERROR_MARKERS
        .iter()
        .any(|marker| normalized.contains(marker))
}

#[cfg(test)]
mod tests {
    use super::{
        additional_serial_baud_candidates, is_decisive_serial_probe, is_reliable_serial_probe,
        merge_serial_probe_confirmation, open_baud_plan, redetect_quick_baud_candidates,
        serial_error_is_unavailable, serial_error_looks_unavailable, serial_port_error_is_busy,
        sorted_serial_port_candidates, SerialPortCandidate, SerialProbePhase, SerialProbeScore,
    };
    use crate::terminal::internal::codec::SerialPromptKind;
    use crate::terminal::internal::core::{BAUD_CANDIDATES, SERIAL_CONFIRMED_PROMPT_CONFIDENCE};
    use std::collections::HashSet;

    fn score(baud_rate: u32, value: f32, bytes_read: usize) -> SerialProbeScore {
        SerialProbeScore {
            port_name: "COM1".to_string(),
            baud_rate,
            score: value,
            bytes_read,
            can_open: true,
            sample: vec![b'x'; bytes_read],
            strong_evidence: bytes_read >= 4,
            prompt: SerialPromptKind::None,
            passive: false,
        }
    }

    #[test]
    fn passive_console_wins_over_higher_scoring_unconfirmed_text() {
        let mut passive = score(115_200, 0.75, 16);
        passive.passive = true;
        let other = score(9_600, 0.80, 32);
        assert!(super::is_better_serial_probe(&passive, &other));
        assert!(!super::is_better_serial_probe(&other, &passive));
    }

    #[test]
    fn low_confidence_noise_is_not_a_baud_candidate() {
        let scores = [score(9_600, 0.45, 4), score(115_200, 0.20, 32)];
        assert!(!scores.iter().any(is_reliable_serial_probe));
    }

    #[test]
    fn reliable_baud_requires_enough_data_and_strong_evidence() {
        assert!(is_reliable_serial_probe(&score(115_200, 0.82, 12)));
        assert!(!is_reliable_serial_probe(&score(9_600, 0.90, 3)));
        assert!(!is_reliable_serial_probe(&score(38_400, 0.10, 64)));
    }

    #[test]
    fn short_sample_requires_explicit_strong_evidence() {
        let mut short_prompt = score(115_200, 0.90, 2);
        assert!(!is_reliable_serial_probe(&short_prompt));

        short_prompt.strong_evidence = true;
        assert!(is_reliable_serial_probe(&short_prompt));
    }

    #[test]
    fn two_byte_hostname_prompt_is_reliable_and_decisive() {
        // `P>` carries no line structure; the prompt shape itself is the
        // evidence, so it must not be filtered by the four-byte text minimum.
        let mut prompt = score(115_200, 0.97, 2);
        prompt.strong_evidence = true;
        prompt.prompt = SerialPromptKind::Named;

        assert!(is_reliable_serial_probe(&prompt));
        assert!(is_decisive_serial_probe(&prompt));
    }

    #[test]
    fn bare_prompt_needs_repeated_rounds_before_it_is_accepted() {
        let mut bare = score(115_200, 0.45, 1);
        bare.strong_evidence = false;
        bare.prompt = SerialPromptKind::Bare;

        // A single `>`/`#` is weak: it must not confirm a rate on its own.
        assert!(!is_reliable_serial_probe(&bare));
        assert!(!is_decisive_serial_probe(&bare));

        // After the configured number of causal wake-up rounds the probe
        // layer raises the confidence to a decisive level.
        bare.score = bare.score.max(SERIAL_CONFIRMED_PROMPT_CONFIDENCE);
        bare.strong_evidence = true;
        assert!(is_reliable_serial_probe(&bare));
        assert!(is_decisive_serial_probe(&bare));
    }

    #[test]
    fn named_probe_confirmed_by_one_byte_marker_stays_reliable() {
        // The confirmation round may shrink to a lone marker (a banner-style
        // first response followed by `>`). The prompt pair is conclusive even
        // though the merged sample keeps the second round's one-byte length
        // while carrying the stronger round's prompt kind.
        let mut probe = score(115_200, 0.97, 2);
        probe.strong_evidence = true;
        probe.prompt = SerialPromptKind::Named;
        let mut confirmation = score(115_200, 0.45, 1);
        confirmation.prompt = SerialPromptKind::Bare;

        let merged = merge_serial_probe_confirmation(&probe, &confirmation)
            .expect("a prompt pair must merge");

        assert!(is_reliable_serial_probe(&merged));
        assert!(is_decisive_serial_probe(&merged));
    }

    #[test]
    fn redetection_quick_round_prioritizes_current_and_common_rates() {
        assert_eq!(
            redetect_quick_baud_candidates(38_400),
            vec![38_400, 9_600, 115_200]
        );
        assert_eq!(redetect_quick_baud_candidates(9_600), vec![9_600, 115_200]);
        assert_eq!(
            redetect_quick_baud_candidates(115_200),
            vec![115_200, 9_600]
        );
    }

    #[test]
    fn deep_probe_waits_for_startup_output_before_waking_the_console() {
        assert!(
            SerialProbePhase::DeepSleep.passive_sample_for()
                > SerialProbePhase::Fast.passive_sample_for()
        );
        assert_eq!(
            SerialProbePhase::DeepSleep.passive_sample_for(),
            std::time::Duration::from_millis(420)
        );
    }

    #[test]
    fn redetection_expansion_covers_all_remaining_known_rates() {
        let quick = redetect_quick_baud_candidates(38_400);
        let additional = additional_serial_baud_candidates(&quick, BAUD_CANDIDATES);
        let all: HashSet<u32> = quick.iter().chain(additional.iter()).copied().collect();
        assert!(BAUD_CANDIDATES
            .iter()
            .all(|baud_rate| all.contains(baud_rate)));
        assert_eq!(all.len(), quick.len() + additional.len());
    }

    #[test]
    fn expanded_search_contains_only_candidates_not_already_probed() {
        let additional =
            additional_serial_baud_candidates(&[9_600, 115_200], &[9_600, 38_400, 115_200]);

        assert_eq!(additional, vec![38_400]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn serial_probe_collects_fragmented_prompt_after_wake() {
        use super::{
            read_serial_sample_async, wake_serial_console, Duration, SERIAL_WAKE_SEQUENCE,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (mut peer, mut port) = tokio_serial::SerialStream::pair().unwrap();
        assert!(
            read_serial_sample_async(&mut port, Duration::from_millis(5))
                .await
                .is_empty()
        );
        let console = async {
            let mut wake = [0];
            peer.read_exact(&mut wake).await.unwrap();
            assert_eq!(wake, *SERIAL_WAKE_SEQUENCE);
            peer.write_all(b"router").await.unwrap();
            tokio::time::sleep(Duration::from_millis(10)).await;
            peer.write_all(b">").await.unwrap();
        };
        let probe = async {
            wake_serial_console(&mut port).await;
            let output = read_serial_sample_async(&mut port, Duration::from_millis(200)).await;
            assert_eq!(output, b"router>");
        };
        tokio::time::timeout(Duration::from_secs(1), async {
            tokio::join!(console, probe)
        })
        .await
        .unwrap();
    }

    #[test]
    fn quick_open_never_escalates_on_silent_ports() {
        for auto_port in [false, true] {
            for usb in [false, true] {
                let (rates, deep) = open_baud_plan(true, auto_port, usb);
                assert_eq!(rates, &[9_600, 115_200]);
                assert!(!deep);
                assert_eq!(
                    open_baud_plan(false, auto_port, usb),
                    (BAUD_CANDIDATES, !auto_port || usb)
                );
            }
        }
    }

    #[test]
    fn exhaustive_search_checks_common_rates_before_legacy_and_high_speed_rates() {
        assert_eq!(&BAUD_CANDIDATES[..3], &[9_600, 115_200, 38_400]);
        let legacy_position = BAUD_CANDIDATES
            .iter()
            .position(|rate| *rate == 300)
            .unwrap();
        let maximum_position = BAUD_CANDIDATES
            .iter()
            .position(|rate| *rate == 2_000_000)
            .unwrap();
        assert!(legacy_position < maximum_position);
    }

    #[test]
    fn baud_history_deduplicates_devices_and_evicts_oldest() {
        let mut history = Vec::new();
        for n in 0..65 {
            super::update_history(&mut history, [n; 16], 9600);
        }
        super::update_history(&mut history, [1; 16], 115200);
        assert_eq!(history.len(), 64);
        assert_eq!(history[0], ([1; 16], 115200));
        assert!(!history.iter().any(|(id, _)| *id == [0; 16]));
        assert_ne!(super::device_id(1, 2, "A"), super::device_id(1, 2, "B"));
    }

    #[test]
    fn history_only_reorders_allowed_baud_rates() {
        let mut rates = [9600, 115200, 38400];
        super::prioritize_baud(&mut rates, 38400);
        super::prioritize_baud(&mut rates, 57600);
        assert_eq!(rates, [38400, 9600, 115200]);
    }

    #[test]
    fn usb_serial_ports_are_probed_before_native_ports() {
        let candidate = |name: &str, usb: bool| SerialPortCandidate {
            name: name.to_string(),
            usb,
            identity: None,
        };
        let sorted = sorted_serial_port_candidates(vec![
            candidate("COM1", false),
            candidate("COM7", true),
            candidate("COM3", false),
            candidate("COM5", true),
        ]);
        let names: Vec<&str> = sorted.iter().map(|entry| entry.name.as_str()).collect();

        assert_eq!(names, ["COM5", "COM7", "COM1", "COM3"]);
    }

    #[test]
    fn serial_unavailable_detection_prefers_error_kind() {
        assert!(serial_error_is_unavailable(&tokio_serial::Error::new(
            tokio_serial::ErrorKind::NoDevice,
            "driver-specific text"
        )));
        assert!(serial_error_is_unavailable(&tokio_serial::Error::new(
            tokio_serial::ErrorKind::Io(std::io::ErrorKind::PermissionDenied),
            "driver-specific text"
        )));
    }

    #[test]
    fn serial_unavailable_detection_covers_windows_device_errors() {
        assert!(serial_error_looks_unavailable(
            "A device attached to the system is not functioning."
        ));
        assert!(serial_error_looks_unavailable("The device is not ready."));
        assert!(serial_error_looks_unavailable("设备不可用。"));
        assert!(serial_error_looks_unavailable("函数不正确。"));
    }

    #[test]
    fn serial_unavailable_detection_covers_contention_errors() {
        assert!(serial_error_looks_unavailable("Access denied."));
        assert!(serial_error_looks_unavailable(
            "The requested resource is in use."
        ));
        assert!(serial_error_looks_unavailable("端口已被占用"));
    }

    #[test]
    fn serial_unavailable_detection_covers_linux_busy_errors() {
        // EBUSY:上一会话的 fd 尚未释放(TIOCEXCL/flock)或外部程序短暂占用。
        assert!(serial_error_looks_unavailable(
            "EBUSY: Device or resource busy (os error 16)"
        ));
        assert!(serial_error_looks_unavailable("设备或资源忙"));
    }

    #[test]
    fn serial_busy_retry_matches_only_busy_errors() {
        let busy = tokio_serial::Error::new(
            tokio_serial::ErrorKind::NoDevice,
            "Device or resource busy (os error 16)",
        );
        let missing = tokio_serial::Error::new(
            tokio_serial::ErrorKind::NoDevice,
            "No such file or directory",
        );

        assert!(serial_port_error_is_busy(&busy));
        assert!(!serial_port_error_is_busy(&missing));
    }
}
