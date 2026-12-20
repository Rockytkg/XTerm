use crate::logging;

#[cfg(not(windows))]
use std::process::Command;

#[cfg(any(windows, unix))]
use std::ffi::OsStr;

use std::{
    io::{BufRead, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    time::Duration,
};

#[cfg(target_os = "linux")]
fn stage_elevated_executable() -> Result<std::path::PathBuf, std::io::Error> {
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

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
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
#[cfg(any(windows, target_os = "macos", test))]
pub(crate) fn rule_name(prefix: &str, port: u16) -> String {
    format!("{prefix} {port}")
}

#[derive(Debug)]
pub(crate) struct FirewallCommandError {
    pub(crate) user_message: String,
    pub(crate) detail: String,
    requires_elevation: bool,
}

impl FirewallCommandError {
    pub(crate) fn new(user_message: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            user_message: user_message.into(),
            detail: detail.into(),
            requires_elevation: false,
        }
    }

    fn permission_denied(message: &'static str, detail: impl Into<String>) -> Self {
        Self {
            requires_elevation: true,
            ..Self::new(message, detail)
        }
    }
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FirewallRuleSpec {
    prefix: String,
    ports: Vec<u16>,
    protocol: FirewallProtocol,
}

impl FirewallRuleSpec {
    fn new(
        prefix: &str,
        ports: Vec<u16>,
        protocol: FirewallProtocol,
    ) -> Result<Self, FirewallCommandError> {
        let rule = Self {
            prefix: prefix.to_owned(),
            ports,
            protocol,
        };
        if !rule.valid() {
            return Err(FirewallCommandError::new(
                "Invalid firewall service or port list.",
                "unknown service, incompatible protocol, or invalid ports",
            ));
        }
        Ok(rule)
    }

    pub(crate) fn valid(&self) -> bool {
        valid_service(&self.prefix, self.protocol)
            && !self.ports.is_empty()
            && !self.ports.contains(&0)
    }
}

tokio::task_local! {
    static RESTART: std::cell::RefCell<Option<FirewallRuleSpec>>;
}

// Keep the installed family until shutdown, including cleanup from a background task.
// Each service serializes its own start and stop operations.
#[cfg(target_os = "linux")]
static SERVICES: [(&str, &str, std::sync::atomic::AtomicBool); 4] = [
    (
        "XTerm Proxy",
        "XTerm Proxy IPv6",
        std::sync::atomic::AtomicBool::new(false),
    ),
    (
        "XTerm FTP",
        "XTerm FTP IPv6",
        std::sync::atomic::AtomicBool::new(false),
    ),
    (
        "XTerm SFTP",
        "XTerm SFTP IPv6",
        std::sync::atomic::AtomicBool::new(false),
    ),
    (
        "XTerm TFTP",
        "XTerm TFTP IPv6",
        std::sync::atomic::AtomicBool::new(false),
    ),
];

pub(crate) fn service_prefix(prefix: &'static str, family: Option<bool>) -> &'static str {
    #[cfg(target_os = "linux")]
    for (v4, v6, active) in &SERVICES {
        if *v4 == prefix {
            if let Some(ipv6) = family {
                active.store(ipv6, std::sync::atomic::Ordering::Release);
            }
            return if active.load(std::sync::atomic::Ordering::Acquire) {
                v6
            } else {
                v4
            };
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = family;
    prefix
}

pub(crate) fn take_previous() -> Option<FirewallRuleSpec> {
    RESTART.try_with(|slot| slot.take()).ok().flatten()
}

// 只在一次重启的 future 内延迟删除。绑定失败时仍须清理已停止的服务。
pub(crate) async fn restarting<T>(
    operation: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    RESTART
        .scope(std::cell::RefCell::new(None), async {
            let result = operation.await;
            if let Some(old) = take_previous() {
                if let Err(cleanup) = run_firewall_task(
                    "firewall.restart.cleanup",
                    FirewallOperation::Remove,
                    old,
                    None,
                )
                .await
                {
                    return Err(match result {
                        Err(cause) => {
                            format!("{cause}. Firewall cleanup failed: {}", cleanup.user_message)
                        }
                        Ok(_) => cleanup.user_message,
                    });
                }
            }
            result
        })
        .await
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
    previous: Option<&FirewallRuleSpec>,
    prefix: &str,
    ports: &[u16],
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    if let Some(old) = previous {
        if old.prefix == prefix && old.protocol == protocol && same_ports(&old.ports, ports) {
            return Ok(());
        }
        // PF replaces the complete filter ruleset in one transaction.
        #[cfg(target_os = "macos")]
        if old.prefix == prefix {
            return allow_ports_impl(prefix, ports, protocol);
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
    let rule = FirewallRuleSpec::new(prefix, ports, protocol)?;
    run_firewall_task(action, FirewallOperation::Allow, rule, take_previous()).await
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
    let rule = FirewallRuleSpec::new(service_prefix(prefix, None), ports, protocol)?;
    let mut pending = Some(rule);
    // If another stop was already deferred, clean that rule up now.
    let deferred = RESTART.try_with(|slot| slot.replace(pending.take()));
    match deferred.unwrap_or(pending) {
        Some(rule) => run_firewall_task(action, FirewallOperation::Remove, rule, None).await,
        None => Ok(()),
    }
}

async fn run_firewall_task(
    action: &'static str,
    operation: FirewallOperation,
    rule: FirewallRuleSpec,
    previous: Option<FirewallRuleSpec>,
) -> Result<(), FirewallCommandError> {
    let port = rule.ports[0];
    let count = rule.ports.len();
    let started = std::time::Instant::now();
    // Keep both the native call and any interactive approval off Tokio workers.
    let result =
        tokio::task::spawn_blocking(move || match operation.execute(&rule, previous.as_ref()) {
            Err(error) if error.requires_elevation => {
                run_elevated_firewall_task(operation, rule, previous)
            }
            other => other,
        })
        .await
        .unwrap_or_else(|error| {
            Err(FirewallCommandError::new(
                "The firewall operation did not complete.",
                error.to_string(),
            ))
        });
    let event = logging::event("firewall", action)
        .field("port", port)
        .field("port_count", count)
        .field("duration_ms", started.elapsed().as_millis());
    match &result {
        Ok(()) => event.info(),
        Err(error) => event.field("error", &error.detail).error(),
    }
    result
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
    if prefix == "XTerm FTP" && ports.len() > 1 {
        cleanup_legacy_ftp_rules(prefix, ports)?;
    }
    apply_windows_rule(prefix, ports, protocol)
}

#[cfg(windows)]
fn remove_ports_rule_impl(
    prefix: &str,
    ports: &[u16],
    _protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    if prefix == "XTerm TFTP" {
        remove_windows_rule("XTerm TFTP UDP Data Ports")?;
    }
    remove_windows_rule(&windows_rule_name(prefix, ports))
}

#[cfg(any(windows, unix))]
const ELEVATED_FIREWALL_FLAG: &str = "--firewall-elevated";

#[cfg(any(windows, unix))]
const ELEVATED_FIREWALL_IPC_TIMEOUT: Duration = Duration::from_secs(15);

#[cfg(any(windows, unix))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum FirewallOperation {
    Allow,
    Remove,
}

#[cfg(any(windows, unix))]
impl FirewallOperation {
    fn execute(
        self,
        rule: &FirewallRuleSpec,
        previous: Option<&FirewallRuleSpec>,
    ) -> Result<(), FirewallCommandError> {
        match self {
            Self::Allow => replace_rules(previous, &rule.prefix, &rule.ports, rule.protocol),
            Self::Remove => remove_ports_rule_impl(&rule.prefix, &rule.ports, rule.protocol),
        }
    }

    fn user_action(self) -> &'static str {
        match self {
            Self::Allow => "apply",
            Self::Remove => "remove",
        }
    }
}

#[cfg(any(windows, unix))]
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElevatedFirewallRequest {
    previous: Option<FirewallRuleSpec>,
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
    let result = request.operation.execute(rule, request.previous.as_ref());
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
    if send_elevated_response(&request.reply, &response).is_err() {
        if ok
            && request.operation == FirewallOperation::Allow
            && remove_ports_rule_impl(&rule.prefix, &rule.ports, rule.protocol).is_err()
        {
            process::exit(4);
        }
        process::exit(3);
    }
    process::exit(if ok { 0 } else { 1 });
}

fn run_elevated_firewall_task(
    operation: FirewallOperation,
    rule: FirewallRuleSpec,
    previous: Option<FirewallRuleSpec>,
) -> Result<(), FirewallCommandError> {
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
        rule,
        reply: ElevatedFirewallReplyEndpoint {
            host: local_addr.ip(),
            port: local_addr.port(),
            nonce: nonce.clone(),
        },
    };
    launch_firewall_helper(&encode_elevated_request(&request))?;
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
fn launch_firewall_helper(token: &str) -> Result<(), FirewallCommandError> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows::{
        core::{w, HSTRING, PCWSTR},
        Win32::{
            Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
            System::Threading::{GetExitCodeProcess, WaitForSingleObject},
            UI::Shell::{
                ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
            },
        },
    };

    let exe = std::env::current_exe().map_err(|error| {
        FirewallCommandError::new("Unable to locate the firewall helper.", error.to_string())
    })?;
    let file = HSTRING::from(exe.as_os_str());
    // The URL-safe base64 token contains no whitespace or quoting characters.
    let args = HSTRING::from(format!("{ELEVATED_FIREWALL_FLAG} {token}"));
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        lpVerb: w!("runas"),
        lpFile: PCWSTR(file.as_ptr()),
        lpParameters: PCWSTR(args.as_ptr()),
        ..Default::default()
    };
    // ShellExecuteW only reported launch success. Keep the process handle so a
    // rejected request or crash cannot masquerade as an IPC timeout.
    unsafe { ShellExecuteExW(&mut info) }.map_err(|error| {
        FirewallCommandError::new(
            "Administrator approval was cancelled or the firewall helper could not start.",
            error.to_string(),
        )
    })?;
    let process = info.hProcess;
    if process.is_invalid() {
        return Err(FirewallCommandError::new(
            "Unable to monitor the firewall helper.",
            "ShellExecuteExW returned no process handle",
        ));
    }
    // SEE_MASK_NOCLOSEPROCESS transfers ownership to the caller.
    let _owner = unsafe { OwnedHandle::from_raw_handle(process.0) };
    match unsafe { WaitForSingleObject(process, 60_000) } {
        WAIT_OBJECT_0 => {}
        WAIT_TIMEOUT => {
            return Err(FirewallCommandError::new(
                "The Windows firewall helper is taking too long.",
                "firewall helper still running after 60 seconds",
            ))
        }
        _ => {
            return Err(FirewallCommandError::new(
                "Unable to wait for the firewall helper.",
                std::io::Error::last_os_error().to_string(),
            ))
        }
    }
    let mut code = 0;
    unsafe { GetExitCodeProcess(process, &mut code) }.map_err(|error| {
        FirewallCommandError::new(
            "Unable to read the firewall helper status.",
            error.to_string(),
        )
    })?;
    check_helper_exit(code)
}

fn check_helper_exit(code: u32) -> Result<(), FirewallCommandError> {
    // Both success and firewall API failure send a detailed, nonce-bound reply.
    let message = match code {
        0 | 1 => return Ok(()),
        2 => "The service helper rejected the request.",
        3 => "The service helper could not return the result.",
        4 => "The service helper could not return the result or remove the firewall rules.",
        _ => "The service helper exited unexpectedly.",
    };
    Err(FirewallCommandError::new(
        message,
        format!("service helper exit code {code:#010x}"),
    ))
}

#[cfg(target_os = "macos")]
fn launch_firewall_helper(token: &str) -> Result<(), FirewallCommandError> {
    // Keep paths with spaces or apostrophes out of the script source. Return
    // the actual helper status separately from osascript cancellation errors.
    let script = r#"on run argv
        set cmd to quoted form of (item 1 of argv) & " " & quoted form of (item 2 of argv) & " " & quoted form of (item 3 of argv)
        return do shell script (cmd & " >/dev/null 2>&1; echo $?") with administrator privileges
    end run"#;
    let launch_error = |error: std::io::Error| {
        FirewallCommandError::new(
            "Unable to start the macOS firewall helper.",
            error.to_string(),
        )
    };
    let output = Command::new("/usr/bin/osascript")
        .args(["-e", script])
        .arg(std::env::current_exe().map_err(launch_error)?)
        .args([ELEVATED_FIREWALL_FLAG, token])
        .output()
        .map_err(launch_error)?;
    if !output.status.success() {
        return Err(FirewallCommandError::new(
            "Administrator approval was cancelled or the firewall helper could not start.",
            String::from_utf8_lossy(&output.stderr).trim(),
        ));
    }
    let code = String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse()
        .map_err(|error: std::num::ParseIntError| {
            FirewallCommandError::new("Invalid macOS helper status.", error.to_string())
        })?;
    check_helper_exit(code)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn launch_firewall_helper(token: &str) -> Result<(), FirewallCommandError> {
    launch_service_helper(ELEVATED_FIREWALL_FLAG, token)
}

#[cfg(not(any(windows, target_os = "macos")))]
pub(crate) fn launch_service_helper(flag: &str, token: &str) -> Result<(), FirewallCommandError> {
    #[cfg(not(target_os = "linux"))]
    let exe_path = std::env::current_exe().map_err(|error| {
        FirewallCommandError::new("Unable to locate the firewall helper.", error.to_string())
    })?;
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
    command.arg(flag).arg(token);

    let output = elevated_command::Command::new(command).output();
    #[cfg(target_os = "linux")]
    let _ = std::fs::remove_file(cleanup_path);
    let output = output.map_err(|error| {
        FirewallCommandError::new(
            "Unable to request administrator approval for the firewall change.",
            error.to_string(),
        )
    })?;
    if let Some(code @ 0..=4) = output.status.code() {
        return check_helper_exit(code as u32);
    }
    Err(FirewallCommandError::new(
        "Administrator approval was cancelled or the service helper could not start.",
        elevated_status_detail(&output),
    ))
}

#[cfg(not(any(windows, target_os = "macos")))]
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
    if request.previous.as_ref().is_some_and(|old| !old.valid()) || !request.rule.valid() {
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
            | (
                "XTerm FTP" | "XTerm SFTP" | "XTerm Proxy",
                FirewallProtocol::Tcp
            )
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
    // All launchers wait for helper exit. A successful send is already queued.
    let (stream, peer_addr) = listener
        .set_nonblocking(true)
        .and_then(|()| listener.accept())
        .map_err(|error| {
            FirewallCommandError::new(
                "The firewall helper exited without a reply.",
                error.to_string(),
            )
        })?;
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
    use std::io::Read;
    let mut reader = std::io::BufReader::new(stream.take(64 * 1024));
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|error| {
        FirewallCommandError::new(
            "Unable to read the firewall approval result.",
            error.to_string(),
        )
    })?;
    if !line.ends_with('\n') {
        return Err(FirewallCommandError::new(
            "The firewall approval result was incomplete.",
            "missing frame terminator or response exceeded 64 KiB",
        ));
    }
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

#[cfg(windows)]
fn cleanup_legacy_ftp_rules(prefix: &str, ports: &[u16]) -> Result<(), FirewallCommandError> {
    // Older versions added and removed control first, then passive ports in
    // order. Check both ends to catch interrupted starts and stops without
    // doing 101 COM lookups on every normal start.
    let (control, passive) = ports.split_first().expect("validated FTP ports");
    remove_windows_rule(&rule_name(prefix, *control))?;
    let exists = |port| {
        windows_firewall::rule_exists(&rule_name(prefix, port)).map_err(|error| {
            map_windows_error("Unable to inspect the Windows Firewall rules.", error)
        })
    };
    if exists(passive[0])? || exists(passive[passive.len() - 1])? {
        for &port in passive {
            remove_windows_rule(&rule_name(prefix, port))?;
        }
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn windows_rule_name(prefix: &str, ports: &[u16]) -> String {
    match ports {
        [port] => rule_name(prefix, *port),
        _ => format!("{prefix} Ports"),
    }
}

#[cfg(windows)]
fn apply_windows_rule(
    prefix: &str,
    ports: &[u16],
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    use windows_firewall::{
        add_rule_or_update, Action, Direction, FirewallRule, Port, PortRange, Profile, Protocol,
    };

    let windows_protocol = match protocol {
        FirewallProtocol::Tcp => Protocol::Tcp,
        FirewallProtocol::Udp => Protocol::Udp,
    };
    // Each add_rule_or_update creates a COM policy. Batch FTP control and
    // passive ports without opening the gap between them.
    let local_ports = port_ranges(ports).into_iter().map(|(start, end)| {
        if start == end {
            Port::Port(start)
        } else {
            Port::Range(PortRange::new(start, end).expect("sorted firewall range"))
        }
    });
    let rule = FirewallRule::builder()
        .name(windows_rule_name(prefix, ports))
        .description(format!(
            "Allow inbound {} traffic for {prefix}.",
            protocol.as_str()
        ))
        .grouping(prefix)
        .direction(Direction::In)
        .enabled(true)
        .action(Action::Allow)
        .protocol(windows_protocol)
        .local_ports(local_ports)
        .profiles(Profile::All)
        .build();

    add_rule_or_update(&rule)
        .map(|_| ())
        .map_err(|error| map_windows_error("Unable to add the Windows Firewall rule.", error))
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
    use std::error::Error;
    // Property setters wrap the HRESULT, while policy operations expose it directly.
    let native = match &error {
        windows_firewall::WindowsFirewallError::WindowsError(native) => Some(native),
        _ => error
            .source()
            .and_then(|cause| cause.downcast_ref::<windows::core::Error>()),
    };
    if native.is_some_and(|cause| cause.code() == windows::Win32::Foundation::E_ACCESSDENIED) {
        return FirewallCommandError::permission_denied(
            "Windows blocked the firewall change because administrator approval is required.",
            error.to_string(),
        );
    }
    FirewallCommandError::new(fallback_message, error.to_string())
}

#[cfg(target_os = "linux")]
pub(crate) fn allow_ports_impl(
    prefix: &str,
    ports: &[u16],
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    let ipt = linux_table(prefix)?;
    let chain = linux_chain_name(prefix);
    let result = install_linux_rules(&ipt, &chain, prefix, ports, protocol);
    if let Err(mut error) = result {
        if let Err(cleanup) = cleanup_linux_chain(&ipt, &chain, protocol) {
            error
                .detail
                .push_str(&format!("; cleanup failed: {}", cleanup.detail));
        }
        return Err(error);
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn linux_table(prefix: &str) -> Result<iptables::IPTables, FirewallCommandError> {
    if !elevated_command::Command::is_elevated() {
        return Err(FirewallCommandError::permission_denied(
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
pub(crate) fn remove_ports_rule_impl(
    prefix: &str,
    _ports: &[u16],
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    // Each service owns its chain, including any legacy TFTP UDP exception.
    cleanup_linux_chain(&linux_table(prefix)?, &linux_chain_name(prefix), protocol)
}

#[cfg(target_os = "linux")]
fn install_linux_rules(
    ipt: &iptables::IPTables,
    chain: &str,
    prefix: &str,
    ports: &[u16],
    protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    let chain_exists = ipt.chain_exists("filter", chain).map_err(|error| {
        FirewallCommandError::new(
            "Unable to inspect the Linux firewall chain.",
            error.to_string(),
        )
    })?;
    if chain_exists {
        // A previous interrupted stop can leave obsolete ports in our chain.
        ipt.flush_chain("filter", chain).map_err(|error| {
            FirewallCommandError::new(
                "Unable to clear the Linux firewall chain.",
                error.to_string(),
            )
        })?;
    } else {
        ipt.new_chain("filter", chain).map_err(|error| {
            FirewallCommandError::new(
                "Unable to create the Linux firewall chain.",
                error.to_string(),
            )
        })?;
    }

    for (start, end) in port_ranges(ports) {
        let rule = accept_rule(prefix, start, end, protocol);
        ipt.append("filter", chain, &rule).map_err(|error| {
            FirewallCommandError::new("Unable to add the Linux firewall rule.", error.to_string())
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
        FirewallCommandError::new(
            "Unable to inspect the Linux firewall hook.",
            error.to_string(),
        )
    })? {
        ipt.delete("filter", "INPUT", &jump_rule).map_err(|error| {
            FirewallCommandError::new(
                "Unable to detach the Linux firewall chain from INPUT.",
                error.to_string(),
            )
        })?;
    }

    if ipt.chain_exists("filter", chain).map_err(|error| {
        FirewallCommandError::new(
            "Unable to inspect the Linux firewall chain.",
            error.to_string(),
        )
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

#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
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
        AnchorChange, AnchorKind, Direction, Endpoint, FilterRuleAction, FilterRuleBuilder, PfCtl,
        Port, PortRangeModifier, Proto,
    };

    let mut pf = PfCtl::new().map_err(map_pfctl_error(
        "Unable to initialize the macOS firewall integration.",
    ))?;
    pf.try_enable().map_err(map_pfctl_error(
        "Unable to enable Packet Filter for the firewall rule.",
    ))?;
    pf.try_add_anchor(prefix, AnchorKind::Filter)
        .map_err(map_pfctl_error(
            "Unable to create the macOS firewall anchor.",
        ))?;
    let mut rules = Vec::new();
    for (start, end) in port_ranges(ports) {
        let port = if start == end {
            Port::from(start)
        } else {
            Port::Range(start, end, PortRangeModifier::Inclusive)
        };
        let pf_protocol = match protocol {
            FirewallProtocol::Tcp => Proto::Tcp,
            FirewallProtocol::Udp => Proto::Udp,
        };
        let rule = FilterRuleBuilder::default()
            .action(FilterRuleAction::Pass)
            .direction(Direction::In)
            .quick(true)
            .proto(pf_protocol)
            .to(Endpoint::new(pfctl::Ip::Any, port))
            .label(rule_name(prefix, start))
            .build()
            .map_err(|error| {
                FirewallCommandError::new(
                    "Unable to prepare the macOS firewall rule.",
                    error.to_string(),
                )
            })?;

        rules.push(rule);
    }
    let mut change = AnchorChange::new();
    change.set_filter_rules(rules);
    pf.set_rules(prefix, change).map_err(map_pfctl_error(
        "Unable to replace the macOS firewall rules.",
    ))
}

#[cfg(target_os = "macos")]
fn remove_ports_rule_impl(
    prefix: &str,
    _ports: &[u16],
    _protocol: FirewallProtocol,
) -> Result<(), FirewallCommandError> {
    use pfctl::{AnchorKind, PfCtl, RulesetKind};

    let mut pf = PfCtl::new().map_err(map_pfctl_error(
        "Unable to initialize the macOS firewall integration.",
    ))?;
    pf.flush_rules(prefix, RulesetKind::Filter)
        .map_err(map_pfctl_error("Unable to clear the macOS firewall rules."))?;
    pf.try_remove_anchor(prefix, AnchorKind::Filter)
        .map_err(map_pfctl_error(
            "Unable to remove the macOS firewall anchor.",
        ))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn map_pfctl_error(message: &'static str) -> impl FnOnce(pfctl::Error) -> FirewallCommandError {
    move |error| map_filter_error(message, &error)
}

#[cfg(any(target_os = "macos", test))]
fn map_filter_error(message: &'static str, error: &dyn std::error::Error) -> FirewallCommandError {
    // pfctl omits the underlying errno from Display for both open and ioctl.
    if let Some(source) = error
        .source()
        .and_then(|cause| cause.downcast_ref::<std::io::Error>())
    {
        let detail = format!("{error}: {source}");
        if source.kind() == std::io::ErrorKind::PermissionDenied {
            return FirewallCommandError::permission_denied(
                "Administrator permission is required to update the macOS firewall rule.",
                detail,
            );
        }
        return FirewallCommandError::new(message, detail);
    }
    FirewallCommandError::new(message, error.to_string())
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

    #[test]
    fn filter_permission_uses_underlying_io_error() {
        let wrap = |kind| std::io::Error::new(kind, "localized message");
        let denied = wrap(std::io::ErrorKind::PermissionDenied);
        let missing = wrap(std::io::ErrorKind::NotFound);
        // Use an explicit wrapper because io::Error itself forwards source().
        #[derive(Debug)]
        struct FilterError(std::io::Error);
        impl std::fmt::Display for FilterError {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("Unable to open PF device file")
            }
        }
        impl std::error::Error for FilterError {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                Some(&self.0)
            }
        }
        assert!(map_filter_error("open", &FilterError(denied)).requires_elevation);
        assert!(!map_filter_error("open", &FilterError(missing)).requires_elevation);
    }

    #[test]
    fn ftp_control_and_passive_ports_remain_separate() {
        let ports: Vec<_> = std::iter::once(21).chain(50000..=50100).collect();
        assert_eq!(port_ranges(&ports), [(21, 21), (50000, 50100)]);
    }

    #[test]
    fn windows_batch_name_is_stable_and_distinct_from_legacy_rules() {
        let name = windows_rule_name("XTerm FTP", &[21, 50000, 50001]);
        assert_eq!(name, windows_rule_name("XTerm FTP", &[50001, 50000, 21]));
        assert_ne!(name, rule_name("XTerm FTP", 21));
        assert_eq!(windows_rule_name("XTerm SFTP", &[22]), "XTerm SFTP 22");
    }

    #[test]
    fn direct_and_elevated_rules_share_validation() {
        for ports in [vec![], vec![0], vec![21, 0]] {
            assert!(FirewallRuleSpec::new("XTerm FTP", ports, FirewallProtocol::Tcp).is_err());
        }
        assert!(FirewallRuleSpec::new("XTerm FTP", vec![21], FirewallProtocol::Udp).is_err());
        assert!(FirewallRuleSpec::new("XTerm TFTP", vec![69], FirewallProtocol::Udp).is_ok());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn ipv6_ftp_rules_use_a_distinct_chain_and_exact_range() {
        assert_ne!(
            linux_chain_name("XTerm FTP"),
            linux_chain_name("XTerm FTP IPv6")
        );
        assert!(valid_service("XTerm FTP IPv6", FirewallProtocol::Tcp));
        assert!(
            accept_rule("XTerm FTP IPv6", 50000, 50100, FirewallProtocol::Tcp)
                .contains("--dport 50000:50100 ")
        );
    }

    #[test]
    fn restart_consumes_deferred_removal_once() {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(async {
                restarting(async {
                    remove_service_ports_rule(
                        "XTerm FTP",
                        "test.remove",
                        vec![21, 50000],
                        FirewallProtocol::Tcp,
                    )
                    .await
                    .map_err(|e| e.detail)?;
                    // Inspect the deferred rule before executing to avoid touching the OS in tests.
                    let old = take_previous().expect("deferred removal");
                    assert_eq!(old.prefix, "XTerm FTP");
                    assert_eq!(old.ports, [21, 50000]);
                    assert!(take_previous().is_none());
                    Ok(())
                })
                .await
                .unwrap();
            });
    }

    #[test]
    fn only_completed_operations_have_a_reply() {
        for code in [0, 1] {
            check_helper_exit(code).unwrap();
        }
        for code in [2, 3, 4, 0xc0000005] {
            assert!(check_helper_exit(code).is_err());
        }
    }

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
        assert_eq!(parsed.reply.nonce, "nonce");
    }

    #[test]
    fn exited_helper_without_reply_is_reported_immediately() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let error = wait_for_elevated_response(listener, "nonce").unwrap_err();
        assert!(error.user_message.contains("exited without a reply"));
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

        send_elevated_response(&endpoint, &response).unwrap();
        let received = wait_for_elevated_response(listener, &nonce).expect("response");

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

        send_elevated_response(&endpoint, &response).unwrap();
        let error = wait_for_elevated_response(listener, "expected").expect_err("nonce mismatch");

        assert!(error.detail.contains("nonce"));
    }
}

#[cfg(test)]
mod restart_tests {
    #[test]
    fn equivalent_ftp_rules_skip_reauthorization() {
        assert!(super::same_ports(
            &[21, 50000, 50001],
            &[50001, 21, 50000, 21]
        ));
        assert!(!super::same_ports(&[21, 50000], &[21, 50001]));
    }
}
