use crate::logging;

#[cfg(any(windows, unix))]
use std::ffi::OsStr;

use std::{
    io::{BufRead, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    process::Command,
    time::Duration,
};

#[cfg(target_os = "linux")]
pub(crate) fn stage_elevated_executable() -> Result<std::path::PathBuf, std::io::Error> {
    let source = std::env::current_exe()?;
    let target = std::env::temp_dir().join(format!(
        "xterm-elevated-{}-{:016x}",
        std::process::id(),
        rand::random::<u64>()
    ));
    use std::os::unix::fs::OpenOptionsExt;
    let mut input = std::fs::File::open(source)?;
    let mut output = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(&target)?;
    if let Err(error) = std::io::copy(&mut input, &mut output) {
        let _ = std::fs::remove_file(&target);
        return Err(error);
    }
    Ok(target)
}

#[derive(Clone, Copy, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum FirewallProtocol {
    Tcp,
    Udp,
}

impl FirewallProtocol {
    // Only the Windows rule description uses the wire protocol name; the
    // Linux path formats its own iptables rules and macOS uses pfctl protos.
    #[cfg(windows)]
    fn as_str(self) -> &'static str {
        match self {
            Self::Tcp => "TCP",
            Self::Udp => "UDP",
        }
    }
}

// Windows and macOS name their rules "{prefix} {port}"; Linux derives chain
// names from the prefix instead and never calls this.
#[cfg(any(windows, target_os = "macos"))]
pub(crate) fn rule_name(prefix: &str, port: u16) -> String {
    format!("{prefix} {port}")
}

#[derive(Debug)]
pub(crate) struct FirewallCommandError {
    pub(crate) user_message: String,
    pub(crate) detail: String,
}

impl FirewallCommandError {
    pub(crate) fn new(user_message: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            user_message: user_message.into(),
            detail: detail.into(),
        }
    }
}

struct FirewallTaskRequest {
    previous: Option<PreviousRule>,
    prefix: &'static str,
    action: &'static str,
    operation: FirewallOperation,
    protocol: FirewallProtocol,
    ports: Vec<u16>,
    all_ports: bool,
}

impl FirewallTaskRequest {
    fn new(
        prefix: &'static str,
        action: &'static str,
        operation: FirewallOperation,
        protocol: FirewallProtocol,
        ports: Vec<u16>,
        all_ports: bool,
    ) -> Result<Self, FirewallCommandError> {
        if ports.is_empty() || ports.contains(&0) {
            return Err(FirewallCommandError::new(
                "Specify at least one valid firewall port.",
                "empty port list or zero port",
            ));
        }
        Ok(Self {
            previous: None,
            prefix,
            action,
            operation,
            protocol,
            ports,
            all_ports,
        })
    }
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub(crate) struct PreviousRule {
    prefix: String,
    ports: Vec<u16>,
    protocol: FirewallProtocol,
}

impl PreviousRule {
    pub(crate) fn valid(&self) -> bool {
        valid_service(&self.prefix, self.protocol)
            && !self.ports.is_empty()
            && !self.ports.contains(&0)
    }
}

tokio::task_local! {
    static RESTART: std::cell::RefCell<Option<PreviousRule>>;
}

// Keep the installed family until shutdown, including cleanup from a background task.
// Each service serializes its own start and stop operations.
#[cfg(target_os = "linux")]
static SERVICES: [(&str, &str, std::sync::atomic::AtomicBool); 4] = [
    ("XTerm Proxy", "XTerm Proxy IPv6", std::sync::atomic::AtomicBool::new(false)),
    ("XTerm FTP", "XTerm FTP IPv6", std::sync::atomic::AtomicBool::new(false)),
    ("XTerm SFTP", "XTerm SFTP IPv6", std::sync::atomic::AtomicBool::new(false)),
    ("XTerm TFTP", "XTerm TFTP IPv6", std::sync::atomic::AtomicBool::new(false)),
];

pub(crate) fn service_prefix(prefix: &'static str, family: Option<bool>) -> &'static str {
    #[cfg(target_os = "linux")]
    for (v4, v6, active) in &SERVICES {
        if *v4 == prefix {
            if let Some(ipv6) = family {
                active.store(ipv6, std::sync::atomic::Ordering::Release);
            }
            return if active.load(std::sync::atomic::Ordering::Acquire) { v6 } else { v4 };
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = family;
    prefix
}

pub(crate) fn take_previous() -> Option<PreviousRule> {
    RESTART.try_with(|slot| slot.take()).ok().flatten()
}

// 只在一次重启的 future 内延迟删除。绑定失败时仍须清理已停止的服务。
pub(crate) async fn restarting<T>(
    operation: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    RESTART.scope(std::cell::RefCell::new(None), async {
        let result = operation.await;
        if let Some(old) = take_previous() {
            let prefix = match old.prefix.as_str() {
                "XTerm Proxy IPv6" => "XTerm Proxy IPv6",
                "XTerm FTP IPv6" => "XTerm FTP IPv6",
                "XTerm SFTP IPv6" => "XTerm SFTP IPv6",
                "XTerm TFTP IPv6" => "XTerm TFTP IPv6",
                "XTerm FTP" => "XTerm FTP",
                "XTerm SFTP" => "XTerm SFTP",
                "XTerm TFTP" => "XTerm TFTP",
                "XTerm Proxy" => "XTerm Proxy",
                _ => return Err("Unknown firewall service".into()),
            };
            if let Err(cleanup) =
                remove_batch(prefix, "firewall.restart.cleanup", old.ports, old.protocol).await
            {
                return Err(match result {
                    Err(cause) => format!("{cause}. Firewall cleanup failed: {}", cleanup.user_message),
                    Ok(_) => cleanup.user_message,
                });
            }
        }
        result
    }).await
}

// FTP control and passive ranges may overlap or arrive in a different order.
fn same_ports(left: &[u16], right: &[u16]) -> bool {
    if left == right {
        return true;
    }
    fn normalized(ports: &[u16]) -> Vec<u16> {
        let mut ports = ports.to_vec();
        ports.sort_unstable();
        ports.dedup();
        ports
    }
    normalized(left) == normalized(right)
}

pub(crate) fn replace_rules(
    previous: Option<&PreviousRule>,
    prefix: &str,
    ports: &[u16],
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    if let Some(old) = previous {
        if old.prefix == prefix && same_ports(&old.ports, ports) {
            return Ok(());
        }
        remove_ports_rule_impl(&old.prefix, &old.ports, old.protocol)?;
    }
    allow_ports_impl(prefix, ports, protocol)
}

pub(crate) async fn allow_service_ports(
    prefix: &'static str,
    action: &'static str,
    ports: Vec<u16>,
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    let mut request = FirewallTaskRequest::new(
        prefix, action, FirewallOperation::Allow, protocol, ports, false,
    )?;
    request.previous = take_previous();
    if request.previous.as_ref().is_some_and(|old| old.prefix == prefix && same_ports(&old.ports, &request.ports)) {
        return Ok(());
    }
    let previous = request.previous.clone();
    let task_ports = request.ports.clone();
    run_firewall_task(request, move || {
        replace_rules(previous.as_ref(), prefix, &task_ports, protocol)
    })
    .await
}

pub(crate) async fn remove_service_port_rule(
    prefix: &'static str,
    action: &'static str,
    port: u16,
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    remove_service_ports_rule(prefix, action, vec![port], protocol).await
}

pub(crate) async fn remove_service_ports_rule(
    prefix: &'static str,
    action: &'static str,
    ports: Vec<u16>,
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    let prefix = service_prefix(prefix, None);
    if RESTART.try_with(|slot| {
        slot.replace(Some(PreviousRule { prefix: prefix.into(), ports: ports.clone(), protocol }));
    }).is_ok() {
        return Ok(());
    }
    remove_batch(prefix, action, ports, protocol).await
}

async fn remove_batch(
    prefix: &'static str,
    action: &'static str,
    ports: Vec<u16>,
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    let task_ports = ports.clone();
    run_firewall_task(
        FirewallTaskRequest::new(
            prefix,
            action,
            FirewallOperation::Remove,
            protocol,
            ports,
            false,
        )?,
        move || remove_ports_rule_impl(prefix, &task_ports, protocol),
    )
    .await
}

pub(crate) async fn remove_service_port_and_all_udp_ports_for_current_app_rule(
    prefix: &'static str,
    action: &'static str,
    port: u16,
) -> Result<(), FirewallCommandError> {
    remove_service_port_rule(prefix, action, port, FirewallProtocol::Udp).await
}

async fn run_firewall_task<F>(
    request: FirewallTaskRequest,
    task: F,
) -> Result<(), FirewallCommandError>
where
    F: FnOnce() -> Result<(), FirewallCommandError> + Send + 'static,
{
    match tokio::task::spawn_blocking(task).await {
        Ok(Ok(())) => {
            logging::event("firewall", request.action)
                .field("port", request.ports[0])
                .info();
            Ok(())
        }
        Ok(Err(error)) if firewall_error_requires_elevation(&error.detail) => {
            // The elevated helper waits synchronously for UAC/pkexec user
            // approval; running it on a tokio worker thread would stall the
            // runtime for the whole prompt.
            match tokio::task::spawn_blocking(move || {
                run_elevated_firewall_task(
                    request.prefix,
                    request.ports,
                    request.operation,
                    request.protocol,
                    request.all_ports,
                    request.previous,
                )
            })
            .await
            {
                Ok(result) => result,
                Err(join_error) => Err(FirewallCommandError::new(
                    "The firewall operation did not complete.",
                    join_error.to_string(),
                )),
            }
        }
        Ok(Err(error)) => {
            logging::event("firewall", request.action)
                .field("port", request.ports[0])
                .field("error", &error.detail)
                .error();
            Err(error)
        }
        Err(error) => {
            logging::event("firewall", request.action)
                .field("port", request.ports[0])
                .field("error", error.to_string())
                .error();
            Err(FirewallCommandError::new(
                "The firewall operation did not complete.",
                error.to_string(),
            ))
        }
    }
}

fn firewall_error_requires_elevation(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    lower.contains("0x80070005")
        || lower.contains("access is denied")
        || lower.contains("e_accessdenied")
        || lower.contains("permission denied")
        || lower.contains("operation not permitted")
        || lower.contains("not permitted")
        || lower.contains("must be root")
        || lower.contains("authorization failed")
}

#[cfg(windows)]
fn allow_ports_impl(
    prefix: &str,
    ports: &[u16],
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    if prefix == "XTerm TFTP" {
        remove_windows_rule("XTerm TFTP UDP Data Ports")?;
    }
    ports
        .iter()
        .try_for_each(|port| allow_port_impl(prefix, *port, protocol))
}

#[cfg(windows)]
fn remove_ports_rule_impl(
    prefix: &str,
    ports: &[u16],
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    if prefix == "XTerm TFTP" {
        remove_windows_rule("XTerm TFTP UDP Data Ports")?;
    }
    ports
        .iter()
        .try_for_each(|port| remove_port_rule_impl(prefix, *port, protocol))
}

#[cfg(any(windows, unix))]
const ELEVATED_FIREWALL_FLAG: &str = "--firewall-elevated";

#[cfg(any(windows, unix))]
const ELEVATED_FIREWALL_IPC_TIMEOUT: Duration = Duration::from_secs(15);

#[cfg(any(windows, unix))]
#[derive(Clone, Copy, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum FirewallOperation {
    Allow,
    Remove,
}

#[cfg(any(windows, unix))]
impl FirewallOperation {
    fn user_action(self) -> &'static str {
        match self {
            Self::Allow => "apply",
            Self::Remove => "remove",
        }
    }
}

#[cfg(any(windows, unix))]
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FirewallRuleSpec {
    prefix: String,
    ports: Vec<u16>,
    protocol: FirewallProtocol,
    all_ports: bool,
}

#[cfg(any(windows, unix))]
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElevatedFirewallRequest {
    previous: Option<PreviousRule>,
    operation: FirewallOperation,
    rule: FirewallRuleSpec,
    reply: ElevatedFirewallReplyEndpoint,
}

#[cfg(any(windows, unix))]
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElevatedFirewallReplyEndpoint {
    host: IpAddr,
    port: u16,
    nonce: String,
}

#[cfg(any(windows, unix))]
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElevatedFirewallResponse {
    nonce: String,
    ok: bool,
    user_message: Option<String>,
    detail: Option<String>,
}

#[cfg(any(windows, unix))]
pub(crate) fn handle_elevated_helper() -> bool {
    use std::process;

    let mut args = std::env::args_os();
    let _ = args.next();

    let Some(flag) = args.next() else {
        return false;
    };
    if flag != OsStr::new(ELEVATED_FIREWALL_FLAG) {
        return false;
    }

    let Some(request) = parse_elevated_request(args).and_then(validate_elevated_request) else {
        process::exit(2);
    };

    let rule = &request.rule;
    let result = match request.operation {
        FirewallOperation::Allow => replace_rules(request.previous.as_ref(), &rule.prefix, &rule.ports, rule.protocol),
        FirewallOperation::Remove => remove_ports_rule_impl(&rule.prefix, &rule.ports, rule.protocol),
    };
    let ok = result.is_ok();
    let response = ElevatedFirewallResponse {
        nonce: request.reply.nonce.clone(),
        ok,
        user_message: result
            .as_ref()
            .err()
            .map(|error| error.user_message.clone()),
        detail: result.err().map(|error| error.detail),
    };
    let _ = send_elevated_response(&request.reply, &response);
    process::exit(if ok { 0 } else { 1 });
}

fn run_elevated_firewall_task(
    prefix: &'static str,
    ports: Vec<u16>,
    operation: FirewallOperation,
    protocol: FirewallProtocol,
    all_ports: bool,
    previous: Option<PreviousRule>,
) -> Result<(), FirewallCommandError> {
    #[cfg(not(target_os = "linux"))]
    let exe_path = std::env::current_exe().map_err(|error| {
        FirewallCommandError::new(
            "Unable to request administrator approval for the firewall change.",
            error.to_string(),
        )
    })?;
    let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)).map_err(
        |error| {
            FirewallCommandError::new(
                "Unable to prepare the firewall approval response channel.",
                error.to_string(),
            )
        },
    )?;
    let local_addr = listener.local_addr().map_err(|error| {
        FirewallCommandError::new(
            "Unable to prepare the firewall approval response channel.",
            error.to_string(),
        )
    })?;
    let nonce = elevated_nonce();
    let request = ElevatedFirewallRequest {
        previous,
        operation,
        rule: FirewallRuleSpec {
            prefix: prefix.to_string(),
            ports,
            protocol,
            all_ports,
        },
        reply: ElevatedFirewallReplyEndpoint {
            host: local_addr.ip(),
            port: local_addr.port(),
            nonce: nonce.clone(),
        },
    };
    #[cfg(target_os = "linux")]
    let exe_path = stage_elevated_executable().map_err(|error| {
        FirewallCommandError::new(
            "Unable to prepare the administrator approval helper.",
            error.to_string(),
        )
    })?;
    #[cfg(target_os = "linux")]
    let cleanup_path = exe_path.clone();
    let mut command = Command::new(exe_path);
    command
        .arg(ELEVATED_FIREWALL_FLAG)
        .arg(encode_elevated_request(&request));

    let output = elevated_command::Command::new(command).output();
    #[cfg(target_os = "linux")]
    let _ = std::fs::remove_file(cleanup_path);
    let output = output
        .map_err(|error| {
            FirewallCommandError::new(
                "Unable to request administrator approval for the firewall change.",
                error.to_string(),
            )
        })?;
    if !elevated_command_started(&output) {
        return Err(FirewallCommandError::new(
            "Administrator approval was cancelled or the firewall helper could not start.",
            elevated_status_detail(&output),
        ));
    }
    let response = wait_for_elevated_response(listener, &nonce)?;
    if response.ok {
        return Ok(());
    }

    Err(FirewallCommandError::new(
        response.user_message.unwrap_or_else(|| {
            format!(
                "Unable to {} the firewall rule after administrator approval.",
                operation.user_action()
            )
        }),
        response
            .detail
            .unwrap_or_else(|| "elevated helper did not return an error detail".to_string()),
    ))
}

#[cfg(windows)]
fn elevated_command_started(output: &std::process::Output) -> bool {
    output.status.code().is_some_and(|code| code > 32)
}

#[cfg(not(windows))]
fn elevated_command_started(output: &std::process::Output) -> bool {
    matches!(output.status.code(), Some(0 | 1))
}

fn elevated_status_detail(output: &std::process::Output) -> String {
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    format!(
        "elevated command launch status {}; stdout: {}; stderr: {}",
        output.status,
        if stdout.is_empty() {
            "<empty>"
        } else {
            &stdout
        },
        if stderr.is_empty() {
            "<empty>"
        } else {
            &stderr
        },
    )
}

#[cfg(any(windows, unix))]
fn encode_elevated_request(request: &ElevatedFirewallRequest) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};

    let payload = serde_json::to_vec(request).unwrap_or_default();
    URL_SAFE_NO_PAD.encode(payload)
}

#[cfg(any(windows, unix))]
fn parse_elevated_request(
    mut args: impl Iterator<Item = std::ffi::OsString>,
) -> Option<ElevatedFirewallRequest> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};

    let first = args.next()?;
    let decoded = URL_SAFE_NO_PAD.decode(first.to_str()?).ok()?;
    serde_json::from_slice::<ElevatedFirewallRequest>(&decoded).ok()
}

#[cfg(any(windows, unix))]
fn validate_elevated_request(request: ElevatedFirewallRequest) -> Option<ElevatedFirewallRequest> {
    if request.previous.as_ref().is_some_and(|old| !old.valid()) || request.rule.ports.is_empty() || request.rule.ports.contains(&0) {
        return None;
    }
    if !valid_service(&request.rule.prefix, request.rule.protocol)
        || request.rule.all_ports
    {
        return None;
    }
    if !request.reply.host.is_loopback()
        || request.reply.port == 0
        || request.reply.nonce.is_empty()
    {
        return None;
    }
    Some(request)
}

#[cfg(any(windows, unix))]
fn elevated_nonce() -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}

pub(crate) fn valid_service(prefix: &str, protocol: FirewallProtocol) -> bool {
    #[cfg(target_os = "linux")]
    let prefix = prefix.strip_suffix(" IPv6").unwrap_or(prefix);
    matches!(
        (prefix, protocol),
        ("XTerm TFTP", FirewallProtocol::Udp)
            | ("XTerm FTP" | "XTerm SFTP" | "XTerm Proxy", FirewallProtocol::Tcp)
    )
}

#[cfg(any(windows, unix))]
fn send_elevated_response(
    endpoint: &ElevatedFirewallReplyEndpoint,
    response: &ElevatedFirewallResponse,
) -> Result<(), FirewallCommandError> {
    if !endpoint.host.is_loopback() {
        return Err(FirewallCommandError::new(
            "Unable to return the firewall approval result.",
            "reply endpoint is not loopback",
        ));
    }
    let addr = SocketAddr::new(endpoint.host, endpoint.port);
    let mut stream =
        TcpStream::connect_timeout(&addr, ELEVATED_FIREWALL_IPC_TIMEOUT).map_err(|error| {
            FirewallCommandError::new(
                "Unable to return the firewall approval result.",
                error.to_string(),
            )
        })?;
    stream
        .set_write_timeout(Some(ELEVATED_FIREWALL_IPC_TIMEOUT))
        .map_err(|error| {
            FirewallCommandError::new(
                "Unable to return the firewall approval result.",
                error.to_string(),
            )
        })?;
    let payload = serde_json::to_vec(response).map_err(|error| {
        FirewallCommandError::new(
            "Unable to serialize the firewall approval result.",
            error.to_string(),
        )
    })?;
    stream.write_all(&payload).map_err(|error| {
        FirewallCommandError::new(
            "Unable to return the firewall approval result.",
            error.to_string(),
        )
    })?;
    stream.write_all(b"\n").map_err(|error| {
        FirewallCommandError::new(
            "Unable to return the firewall approval result.",
            error.to_string(),
        )
    })
}

#[cfg(any(windows, unix))]
fn wait_for_elevated_response(
    listener: TcpListener,
    nonce: &str,
) -> Result<ElevatedFirewallResponse, FirewallCommandError> {
    let (stream, peer_addr) = accept_with_timeout(listener)?;
    if !peer_addr.ip().is_loopback() {
        return Err(FirewallCommandError::new(
            "The firewall approval result came from an invalid source.",
            peer_addr.to_string(),
        ));
    }
    stream
        .set_read_timeout(Some(ELEVATED_FIREWALL_IPC_TIMEOUT))
        .map_err(|error| {
            FirewallCommandError::new(
                "Unable to wait for the firewall approval result.",
                error.to_string(),
            )
        })?;
    let mut reader = std::io::BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|error| {
        FirewallCommandError::new(
            "Unable to read the firewall approval result.",
            error.to_string(),
        )
    })?;
    let response = serde_json::from_str::<ElevatedFirewallResponse>(&line).map_err(|error| {
        FirewallCommandError::new(
            "The firewall approval result was invalid.",
            error.to_string(),
        )
    })?;
    if response.nonce != nonce {
        return Err(FirewallCommandError::new(
            "The firewall approval result failed validation.",
            "response nonce did not match the request",
        ));
    }
    Ok(response)
}

#[cfg(any(windows, unix))]
fn accept_with_timeout(
    listener: TcpListener,
) -> Result<(TcpStream, SocketAddr), FirewallCommandError> {
    listener.set_nonblocking(true).map_err(|error| {
        FirewallCommandError::new(
            "Unable to wait for the firewall approval result.",
            error.to_string(),
        )
    })?;
    let deadline = std::time::Instant::now() + ELEVATED_FIREWALL_IPC_TIMEOUT;
    loop {
        match listener.accept() {
            Ok(result) => return Ok(result),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if std::time::Instant::now() >= deadline {
                    return Err(FirewallCommandError::new(
                        "The firewall approval request did not return a result.",
                        "timed out waiting for elevated helper response",
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                return Err(FirewallCommandError::new(
                    "Unable to wait for the firewall approval result.",
                    error.to_string(),
                ));
            }
        }
    }
}

#[cfg(windows)]
fn allow_port_impl(
    prefix: &str,
    port: u16,
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    use windows_firewall::{
        add_rule_or_update, Action, Direction, FirewallRule, Profile, Protocol,
    };

    let windows_protocol = match protocol {
        FirewallProtocol::Tcp => Protocol::Tcp,
        FirewallProtocol::Udp => Protocol::Udp,
    };
    let rule = FirewallRule::builder()
        .name(rule_name(prefix, port))
        .description(format!(
            "Allow inbound {} traffic for {prefix} on port {port}.",
            protocol.as_str()
        ))
        .grouping(prefix)
        .direction(Direction::In)
        .enabled(true)
        .action(Action::Allow)
        .protocol(windows_protocol)
        .local_ports([port])
        .profiles(Profile::All)
        .build();

    add_rule_or_update(&rule)
        .map(|_| ())
        .map_err(|error| map_windows_error("Unable to add the Windows Firewall rule.", error))
}

#[cfg(windows)]
fn remove_port_rule_impl(
    prefix: &str,
    port: u16,
    _protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    remove_windows_rule(&rule_name(prefix, port))
}

#[cfg(windows)]
fn remove_windows_rule(name: &str) -> Result<(), FirewallCommandError> {
    use windows_firewall::{remove_rule, rule_exists};

    if !rule_exists(name).map_err(|error| {
        map_windows_error("Unable to inspect the Windows Firewall rules.", error)
    })? {
        return Ok(());
    }

    remove_rule(name)
        .map_err(|error| map_windows_error("Unable to remove the Windows Firewall rule.", error))
}

#[cfg(windows)]
fn map_windows_error(
    fallback_message: &str,
    error: windows_firewall::WindowsFirewallError,
) -> FirewallCommandError {
    let detail = error.to_string();
    let user_message = if firewall_error_requires_elevation(&detail) {
        "Windows blocked the firewall change because administrator approval is required."
    } else {
        fallback_message
    };
    FirewallCommandError::new(user_message, detail)
}

/// 幂等地追加一条规则：已存在则视为成功。iptables 的 `append_unique` 在规则
/// 已存在时会返回错误，导致「停止未删除规则 + 再次开启」时报出
/// “Unable to add the Linux firewall rule.”，这里用先查后加的方式规避。
#[cfg(target_os = "linux")]
fn append_rule_if_absent(
    ipt: &iptables::IPTables,
    chain: &str,
    rule: &str,
) -> Result<(), FirewallCommandError> {
    match ipt.exists("filter", chain, rule) {
        Ok(true) => Ok(()),
        Ok(false) => ipt.append("filter", chain, rule).map_err(|error| {
            FirewallCommandError::new("Unable to add the Linux firewall rule.", error.to_string())
        }),
        Err(error) => Err(FirewallCommandError::new(
            "Unable to inspect the Linux firewall rule.",
            error.to_string(),
        )),
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn allow_ports_impl(
    prefix: &str,
    ports: &[u16],
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    let ipt = linux_table(prefix)?;
    let chain = linux_chain_name(prefix);
    ensure_linux_chain(&ipt, &chain, protocol)?;
    for (start, end) in port_ranges(ports) {
        let rule = accept_rule(prefix, start, end, protocol);
        append_rule_if_absent(&ipt, &chain, &rule)?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn linux_table(prefix: &str) -> Result<iptables::IPTables, FirewallCommandError> {
    if !elevated_command::Command::is_elevated() {
        return Err(FirewallCommandError::new(
            "Administrator permission is required to update the Linux firewall.",
            "permission denied",
        ));
    }
    iptables::new(prefix.ends_with(" IPv6")).map_err(|error| {
        FirewallCommandError::new(
            "Unable to initialize the Linux firewall integration.",
            error.to_string(),
        )
    })
}

#[cfg(target_os = "linux")]
fn remove_ports_rule_impl(
    prefix: &str,
    _ports: &[u16],
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    // Each service owns its chain, including any legacy TFTP UDP exception.
    cleanup_linux_chain(&linux_table(prefix)?, &linux_chain_name(prefix), protocol)
}

#[cfg(target_os = "linux")]
fn ensure_linux_chain(
    ipt: &iptables::IPTables,
    chain: &str,
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    let chain_exists = ipt.chain_exists("filter", chain).map_err(|error| {
        FirewallCommandError::new(
            "Unable to inspect the Linux firewall chain.",
            error.to_string(),
        )
    })?;
    if !chain_exists {
        ipt.new_chain("filter", chain).map_err(|error| {
            FirewallCommandError::new(
                "Unable to create the Linux firewall chain.",
                error.to_string(),
            )
        })?;
    }

    let jump_rule = linux_jump_rule(chain, protocol);
    let jump_exists = ipt.exists("filter", "INPUT", &jump_rule).map_err(|error| {
        FirewallCommandError::new(
            "Unable to inspect the Linux firewall hook.",
            error.to_string(),
        )
    })?;
    if !jump_exists {
        ipt.append("filter", "INPUT", &jump_rule).map_err(|error| {
            FirewallCommandError::new(
                "Unable to hook the Linux firewall chain into INPUT.",
                error.to_string(),
            )
        })?;
    }

    Ok(())
}

#[cfg(target_os = "linux")]
fn cleanup_linux_chain(
    ipt: &iptables::IPTables,
    chain: &str,
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    let jump_rule = linux_jump_rule(chain, protocol);
    if ipt.exists("filter", "INPUT", &jump_rule).map_err(|error| {
        FirewallCommandError::new("Unable to inspect the Linux firewall hook.", error.to_string())
    })? {
        ipt.delete("filter", "INPUT", &jump_rule).map_err(|error| {
            FirewallCommandError::new(
                "Unable to detach the Linux firewall chain from INPUT.",
                error.to_string(),
            )
        })?;
    }

    if ipt.chain_exists("filter", chain).map_err(|error| {
        FirewallCommandError::new("Unable to inspect the Linux firewall chain.", error.to_string())
    })? {
        ipt.flush_chain("filter", chain).map_err(|error| {
            FirewallCommandError::new(
                "Unable to clear the Linux firewall chain.",
                error.to_string(),
            )
        })?;
        ipt.delete_chain("filter", chain).map_err(|error| {
            FirewallCommandError::new(
                "Unable to remove the Linux firewall chain.",
                error.to_string(),
            )
        })?;
    }

    Ok(())
}

#[cfg(target_os = "linux")]
fn linux_chain_name(prefix: &str) -> String {
    prefix
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_uppercase()
}

#[cfg(target_os = "linux")]
fn linux_protocol(protocol: FirewallProtocol) -> &'static str {
    match protocol {
        FirewallProtocol::Tcp => "tcp",
        FirewallProtocol::Udp => "udp",
    }
}

#[cfg(target_os = "linux")]
fn linux_jump_rule(chain: &str, protocol: FirewallProtocol) -> String {
    format!("-p {} -j {chain}", linux_protocol(protocol))
}

#[cfg(target_os = "linux")]
fn port_ranges(ports: &[u16]) -> Vec<(u16, u16)> {
    let mut sorted = ports.to_vec();
    sorted.sort_unstable();
    let mut ranges = Vec::new();
    for port in sorted {
        match ranges.last_mut() {
            Some((_, end)) if port <= u16::saturating_add(*end, 1) => *end = port,
            _ => ranges.push((port, port)),
        }
    }
    ranges
}

#[cfg(target_os = "linux")]
fn accept_rule(prefix: &str, start: u16, end: u16, protocol: FirewallProtocol) -> String {
    let port = if start == end {
        start.to_string()
    } else {
        format!("{start}:{end}")
    };
    format!(
        "-p {} --dport {port} -m comment --comment \"{prefix}\" -j ACCEPT",
        linux_protocol(protocol)
    )
}

#[cfg(target_os = "macos")]
fn allow_ports_impl(
    prefix: &str,
    ports: &[u16],
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    use pfctl::{
        AnchorKind, Endpoint, FilterRuleAction, FilterRuleBuilder, PfCtl, Port, Proto, RulesetKind,
    };

    let mut pf = PfCtl::new().map_err(map_pfctl_init_error)?;
    pf.try_enable().map_err(map_pfctl_runtime_error(
        "Unable to enable Packet Filter for the firewall rule.",
    ))?;
    pf.try_add_anchor(prefix, AnchorKind::Filter)
        .map_err(map_pfctl_runtime_error(
            "Unable to create the macOS firewall anchor.",
        ))?;
    pf.flush_rules(prefix, RulesetKind::Filter)
        .map_err(map_pfctl_runtime_error(
            "Unable to refresh the macOS firewall rules.",
        ))?;

    ports.iter().try_for_each(|&port| {
        let pf_protocol = match protocol {
            FirewallProtocol::Tcp => Proto::Tcp,
            FirewallProtocol::Udp => Proto::Udp,
        };
        let rule = FilterRuleBuilder::default()
            .action(FilterRuleAction::Pass)
            .quick(true)
            .proto(pf_protocol)
            .to(Endpoint::new(pfctl::Ip::Any, Port::from(port)))
            .label(rule_name(prefix, port))
            .build()
            .map_err(|error| {
                FirewallCommandError::new(
                    "Unable to prepare the macOS firewall rule.",
                    error.to_string(),
                )
            })?;

        pf.add_rule(prefix, &rule).map_err(map_pfctl_runtime_error(
            "Unable to add the macOS firewall rule.",
        ))
    })
}

#[cfg(target_os = "macos")]
fn remove_ports_rule_impl(
    prefix: &str,
    _ports: &[u16],
    _protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    use pfctl::{AnchorKind, PfCtl, RulesetKind};

    let mut pf = PfCtl::new().map_err(map_pfctl_init_error)?;
    pf.flush_rules(prefix, RulesetKind::Filter)
        .map_err(map_pfctl_runtime_error("Unable to clear the macOS firewall rules."))?;
    pf.try_remove_anchor(prefix, AnchorKind::Filter)
        .map_err(map_pfctl_runtime_error("Unable to remove the macOS firewall anchor."))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn map_pfctl_init_error(error: pfctl::Error) -> FirewallCommandError {
    let detail = error.to_string();
    let user_message = if firewall_error_requires_elevation(&detail) {
        "Administrator permission is required to update the macOS firewall rule."
    } else {
        "Unable to initialize the macOS firewall integration."
    };
    FirewallCommandError::new(user_message, detail)
}

#[cfg(target_os = "macos")]
fn map_pfctl_runtime_error(
    fallback_message: &'static str,
) -> impl FnOnce(pfctl::Error) -> FirewallCommandError {
    move |error| {
        let detail = error.to_string();
        let user_message = if firewall_error_requires_elevation(&detail) {
            "Administrator permission is required to update the macOS firewall rule."
        } else {
            fallback_message
        };
        FirewallCommandError::new(user_message, detail)
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn allow_ports_impl(
    _prefix: &str,
    _ports: &[u16],
    _protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    Err(FirewallCommandError::new(
        "Automatic firewall rule management is not implemented for this platform.",
        "unsupported platform",
    ))
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn remove_ports_rule_impl(
    _prefix: &str,
    _ports: &[u16],
    _protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    Err(FirewallCommandError::new(
        "Automatic firewall rule management is not implemented for this platform.",
        "unsupported platform",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn passive_ranges_preserve_gaps_and_handle_max_port() {
        assert_eq!(
            port_ranges(&[65535, 21, 50001, 50000, 21, 65534, 65535]),
            [(21, 21), (50000, 50001), (65534, 65535)]
        );
    }

    #[test]
    fn service_protocol_is_restricted() {
        assert!(valid_service("XTerm TFTP", FirewallProtocol::Udp));
        assert!(!valid_service("XTerm FTP", FirewallProtocol::Udp));
        assert!(!valid_service("XTerm Other", FirewallProtocol::Tcp));
    }

    #[test]
    fn elevated_request_token_round_trips_space_containing_rule() {
        let request = ElevatedFirewallRequest {
            previous: None,
            operation: FirewallOperation::Allow,
            rule: FirewallRuleSpec {
                prefix: "XTerm Proxy".to_string(),
                ports: vec![3128],
                protocol: FirewallProtocol::Tcp,
                all_ports: false,
            },
            reply: ElevatedFirewallReplyEndpoint {
                host: IpAddr::V4(Ipv4Addr::LOCALHOST),
                port: 49152,
                nonce: "nonce".to_string(),
            },
        };

        let token = encode_elevated_request(&request);
        assert!(!token.contains([' ', '"', '\\']));

        let parsed = parse_elevated_request(std::iter::once(token.into())).expect("request");
        assert!(matches!(parsed.operation, FirewallOperation::Allow));
        assert_eq!(parsed.rule.prefix, "XTerm Proxy");
        assert_eq!(parsed.rule.ports, vec![3128]);
        assert!(matches!(parsed.rule.protocol, FirewallProtocol::Tcp));
        assert!(!parsed.rule.all_ports);
        assert_eq!(parsed.reply.nonce, "nonce");
    }

    #[test]
    fn elevated_ipc_accepts_matching_nonce_response() {
        let listener =
            TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let nonce = "nonce-ok".to_string();
        let endpoint = ElevatedFirewallReplyEndpoint {
            host: addr.ip(),
            port: addr.port(),
            nonce: nonce.clone(),
        };
        let response = ElevatedFirewallResponse {
            nonce: nonce.clone(),
            ok: true,
            user_message: None,
            detail: None,
        };

        let sender = std::thread::spawn(move || send_elevated_response(&endpoint, &response));
        let received = wait_for_elevated_response(listener, &nonce).expect("response");
        sender.join().unwrap().expect("send");

        assert!(received.ok);
        assert_eq!(received.nonce, nonce);
    }

    #[test]
    fn elevated_ipc_rejects_mismatched_nonce_response() {
        let listener =
            TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let endpoint = ElevatedFirewallReplyEndpoint {
            host: addr.ip(),
            port: addr.port(),
            nonce: "actual".to_string(),
        };
        let response = ElevatedFirewallResponse {
            nonce: "actual".to_string(),
            ok: true,
            user_message: None,
            detail: None,
        };

        let sender = std::thread::spawn(move || send_elevated_response(&endpoint, &response));
        let error = wait_for_elevated_response(listener, "expected").expect_err("nonce mismatch");
        sender.join().unwrap().expect("send");

        assert!(error.detail.contains("nonce"));
    }
}

#[cfg(test)]
mod restart_tests {
    #[test]
    fn equivalent_ftp_rules_skip_reauthorization() {
        assert!(super::same_ports(&[21, 50000, 50001], &[50001, 21, 50000, 21]));
        assert!(!super::same_ports(&[21, 50000], &[21, 50001]));
    }
}
