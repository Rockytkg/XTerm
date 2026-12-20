//! 代理和文件服务共用监听入口。先尝试直接绑定，再放行防火墙。
//! Linux 特权端口遇到 EACCES 时由同一次 pkexec 授权完成绑定和规则设置，
//! 通过 SCM_RIGHTS 移交套接字。FTP 仅移交控制监听器，被动端口按需绑定。

use std::net::SocketAddr;

use crate::{
    firewall::{self, FirewallProtocol},
    logging,
};

#[cfg(target_os = "linux")]
use crate::firewall::FirewallCommandError;

/// 一个服务的防火墙放行描述：`prefix` 同时用作 iptables 链名来源与规则注释。
pub(crate) struct ServiceRule {
    pub(crate) prefix: &'static str,
    pub(crate) action: &'static str,
    pub(crate) protocol: FirewallProtocol,
    pub(crate) ports: Vec<u16>,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub(crate) struct BindSpec {
    pub(crate) addr: SocketAddr,
    pub(crate) protocol: FirewallProtocol,
    /// 可选绑定点（如 TFTP 的每网卡监听）：单个失败只跳过不报错。
    pub(crate) optional: bool,
}

impl BindSpec {
    pub(crate) fn tcp(addr: SocketAddr) -> Self {
        Self {
            addr,
            protocol: FirewallProtocol::Tcp,
            optional: false,
        }
    }

    pub(crate) fn udp(addr: SocketAddr, optional: bool) -> Self {
        Self {
            addr,
            protocol: FirewallProtocol::Udp,
            optional,
        }
    }
}

pub(crate) enum BoundSocket {
    Tcp(std::net::TcpListener),
    Udp(std::net::UdpSocket),
}

impl BoundSocket {
    fn set_nonblocking(&self) -> std::io::Result<()> {
        match self {
            Self::Tcp(listener) => listener.set_nonblocking(true),
            Self::Udp(socket) => socket.set_nonblocking(true),
        }
    }

    #[cfg(target_os = "linux")]
    fn protocol(&self) -> FirewallProtocol {
        match self {
            Self::Tcp(_) => FirewallProtocol::Tcp,
            Self::Udp(_) => FirewallProtocol::Udp,
        }
    }

    #[cfg(target_os = "linux")]
    fn raw_fd(&self) -> std::os::unix::io::RawFd {
        use std::os::unix::io::AsRawFd;
        match self {
            Self::Tcp(listener) => listener.as_raw_fd(),
            Self::Udp(socket) => socket.as_raw_fd(),
        }
    }
}

struct BindFailure {
    message: String,
    permission_denied: bool,
}

/// 先尝试直接 bind 全部监听点，成功后放行防火墙；Linux 下若因权限不足
/// 失败且目标都是特权端口，则走 pkexec helper 一并完成放行与绑定。
pub(crate) async fn bind_service_sockets(
    mut rule: ServiceRule,
    binds: Vec<BindSpec>,
    fallback: Option<BindSpec>,
) -> Result<Vec<BoundSocket>, String> {
    let address = binds
        .first()
        .or(fallback.as_ref())
        .ok_or_else(|| "Missing service bind address".to_string())?
        .addr;
    rule.prefix = firewall::service_prefix(rule.prefix, Some(address.is_ipv6()));
    match bind_direct(&binds, fallback.as_ref()) {
        Ok(sockets) => {
            allow_service_rule(rule).await?;
            Ok(sockets)
        }
        Err(failure) => {
            #[cfg(target_os = "linux")]
            if failure.permission_denied
                && binds
                    .iter()
                    .chain(fallback.as_ref())
                    .all(|spec| spec.addr.port() < 1024)
            {
                return bind_elevated(rule, binds, fallback).await;
            }
            #[cfg(not(target_os = "linux"))]
            let _ = failure.permission_denied;
            Err(failure.message)
        }
    }
}

async fn allow_service_rule(rule: ServiceRule) -> Result<(), String> {
    let result =
        firewall::allow_service_ports(rule.prefix, rule.action, rule.ports, rule.protocol).await;
    result.map_err(|error| {
        logging::event("firewall", "firewall.allow.failed")
            .field("prefix", rule.prefix)
            .field("detail", &error.detail)
            .warn();
        error.user_message
    })
}

/// 直接 bind：非可选点失败立即整体失败；可选点失败跳过并记录；全部可选点
/// 失败时退回 `fallback`（如 TFTP 从每网卡监听退回通配地址）。
fn bind_direct(
    binds: &[BindSpec],
    fallback: Option<&BindSpec>,
) -> Result<Vec<BoundSocket>, BindFailure> {
    let mut sockets = Vec::new();
    for spec in binds {
        match bind_one(spec) {
            Ok(socket) => sockets.push(socket),
            Err(error) if spec.optional => {
                logging::event("service.listener", "service.listener.bind_failed")
                    .field("bind_addr", spec.addr)
                    .field("error", error.to_string())
                    .warn();
            }
            Err(error) => {
                return Err(BindFailure {
                    permission_denied: error.kind() == std::io::ErrorKind::PermissionDenied,
                    message: format_bind_error(spec.addr, &error),
                });
            }
        }
    }
    if !sockets.is_empty() {
        return Ok(sockets);
    }
    match fallback {
        Some(spec) => bind_one(spec)
            .map(|socket| vec![socket])
            .map_err(|error| BindFailure {
                permission_denied: error.kind() == std::io::ErrorKind::PermissionDenied,
                message: format_bind_error(spec.addr, &error),
            }),
        None => Err(BindFailure {
            permission_denied: false,
            message: "No service bind address was available.".to_string(),
        }),
    }
}

fn bind_one(spec: &BindSpec) -> std::io::Result<BoundSocket> {
    let socket = match spec.protocol {
        FirewallProtocol::Tcp => std::net::TcpListener::bind(spec.addr).map(BoundSocket::Tcp),
        FirewallProtocol::Udp => std::net::UdpSocket::bind(spec.addr).map(BoundSocket::Udp),
    }?;
    // 主进程随后会把这些 fd 转交 tokio，必须是非阻塞的。
    socket.set_nonblocking()?;
    Ok(socket)
}

fn format_bind_error(addr: SocketAddr, error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::AddrInUse => {
            format!("Port {} is already in use on {}.", addr.port(), addr.ip())
        }
        std::io::ErrorKind::PermissionDenied => {
            format!("The service could not bind to {addr} because access was denied.")
        }
        _ => format!("Failed to bind the service listener to {addr}: {error}"),
    }
}

#[cfg(target_os = "linux")]
const ELEVATED_BIND_FLAG: &str = "--bind-elevated";

#[cfg(target_os = "linux")]
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElevatedBindRequest {
    previous: Option<firewall::FirewallRuleSpec>,
    prefix: String,
    firewall_ports: Vec<u16>,
    firewall_protocol: FirewallProtocol,
    binds: Vec<BindSpec>,
    fallback: Option<BindSpec>,
    reply: ElevatedBindReply,
}

#[cfg(target_os = "linux")]
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct ElevatedBindReply {
    path: std::path::PathBuf,
    nonce: String,
}

#[cfg(target_os = "linux")]
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElevatedBindResponse {
    nonce: String,
    ok: bool,
    user_message: Option<String>,
    detail: Option<String>,
    /// 每个成功绑定的 socket 的协议，与随后通过 SCM_RIGHTS 传入的 fd 一一对应。
    protocols: Vec<FirewallProtocol>,
}

/// 提权 helper 的回复 Unix socket 读写超时，与防火墙提权共用同一预算。
#[cfg(target_os = "linux")]
const ELEVATED_IPC_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

#[cfg(target_os = "linux")]
fn encode_elevated_token(request: &ElevatedBindRequest) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};

    URL_SAFE_NO_PAD.encode(serde_json::to_vec(request).unwrap_or_default())
}

#[cfg(target_os = "linux")]
fn decode_elevated_token(
    mut args: impl Iterator<Item = std::ffi::OsString>,
) -> Option<ElevatedBindRequest> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};

    let first = args.next()?;
    let decoded = URL_SAFE_NO_PAD.decode(first.to_str()?).ok()?;
    serde_json::from_slice(&decoded).ok()
}

#[cfg(target_os = "linux")]
async fn bind_elevated(
    rule: ServiceRule,
    binds: Vec<BindSpec>,
    fallback: Option<BindSpec>,
) -> Result<Vec<BoundSocket>, String> {
    let request = ElevatedBindRequest {
        previous: firewall::take_previous(),
        prefix: rule.prefix.to_string(),
        firewall_ports: rule.ports,
        firewall_protocol: rule.protocol,
        binds,
        fallback,
        reply: ElevatedBindReply {
            path: std::env::temp_dir().join(format!(
                "xterm-bind-{}-{:016x}.sock",
                std::process::id(),
                rand::random::<u64>()
            )),
            nonce: format!("{}:{:016x}", std::process::id(), rand::random::<u64>()),
        },
    };
    // pkexec 会阻塞等待用户授权，放进 blocking 线程池。
    match tokio::task::spawn_blocking(move || run_elevated_bind(request)).await {
        Ok(Ok(sockets)) => Ok(sockets),
        Ok(Err(error)) => {
            logging::event("service.listener", "service.listener.elevated_failed")
                .field("prefix", rule.prefix)
                .field("detail", &error.detail)
                .warn();
            Err(error.user_message)
        }
        Err(join_error) => Err(format!("The service listener did not start: {join_error}")),
    }
}

/// 父进程侧：监听回复 Unix socket，启动 pkexec helper，收回结果与 fd。
#[cfg(target_os = "linux")]
fn run_elevated_bind(
    request: ElevatedBindRequest,
) -> Result<Vec<BoundSocket>, FirewallCommandError> {
    use std::os::unix::net::UnixListener;

    let listener = UnixListener::bind(&request.reply.path).map_err(|error| {
        FirewallCommandError::new(
            "Unable to prepare the service listener approval channel.",
            error.to_string(),
        )
    })?;
    // helper 连接后该路径就没有用了；无论成败都删掉，避免 /tmp 残留。
    let _cleanup = SocketFileCleanup(request.reply.path.clone());

    firewall::launch_service_helper(ELEVATED_BIND_FLAG, &encode_elevated_token(&request))?;
    // pkexec has already reaped the helper. No new reply can arrive after this.
    let (mut stream, _) = listener
        .set_nonblocking(true)
        .and_then(|()| listener.accept())
        .map_err(|error| {
            FirewallCommandError::new(
                "The service listener helper exited without a reply.",
                error.to_string(),
            )
        })?;
    let response = read_bind_response(&mut stream)?;
    if response.nonce != request.reply.nonce {
        return Err(FirewallCommandError::new(
            "The service listener approval result failed validation.",
            "response nonce did not match the request",
        ));
    }
    if !response.ok {
        return Err(FirewallCommandError::new(
            response.user_message.unwrap_or_else(|| {
                "Unable to start the service listener after administrator approval.".to_string()
            }),
            response.detail.unwrap_or_else(|| {
                "elevated bind helper did not return an error detail".to_string()
            }),
        ));
    }

    if response.protocols.is_empty()
        || response.protocols.len() > request.binds.len().max(1)
        || response
            .protocols
            .iter()
            .any(|p| *p != request.firewall_protocol)
    {
        return Err(FirewallCommandError::new(
            "The service listener approval result was invalid.",
            "unexpected number or type of listener sockets",
        ));
    }
    let mut sockets = Vec::with_capacity(response.protocols.len());
    for protocol in response.protocols {
        use std::os::unix::io::FromRawFd;

        let fd = recv_fd(&stream)?;
        // SAFETY: fd 来自同一 helper 经 SCM_RIGHTS 传入，所有权随之移交；
        // 每个 fd 只在此封装一次。
        let socket = unsafe {
            match protocol {
                FirewallProtocol::Tcp => BoundSocket::Tcp(std::net::TcpListener::from_raw_fd(fd)),
                FirewallProtocol::Udp => BoundSocket::Udp(std::net::UdpSocket::from_raw_fd(fd)),
            }
        };
        socket.set_nonblocking().map_err(|error| {
            FirewallCommandError::new(
                "Unable to prepare the service listener socket.",
                error.to_string(),
            )
        })?;
        sockets.push(socket);
    }
    Ok(sockets)
}

#[cfg(target_os = "linux")]
struct SocketFileCleanup(std::path::PathBuf);

#[cfg(target_os = "linux")]
impl Drop for SocketFileCleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

// Length framing avoids a syscall per byte without reading past the JSON
// into the SCM_RIGHTS messages that follow it.
#[cfg(target_os = "linux")]
fn read_bind_response(
    stream: &mut std::os::unix::net::UnixStream,
) -> Result<ElevatedBindResponse, FirewallCommandError> {
    use std::io::Read;

    stream
        .set_read_timeout(Some(ELEVATED_IPC_TIMEOUT))
        .map_err(|error| {
            FirewallCommandError::new(
                "Unable to wait for the service listener approval result.",
                error.to_string(),
            )
        })?;
    let failure = |error: std::io::Error| {
        FirewallCommandError::new(
            "Unable to read the service listener approval result.",
            error.to_string(),
        )
    };
    let mut length = [0u8; 4];
    stream.read_exact(&mut length).map_err(failure)?;
    let length = u32::from_be_bytes(length) as usize;
    if length == 0 || length > MAX_BIND_RESPONSE {
        return Err(FirewallCommandError::new(
            "The service listener approval result was invalid.",
            "invalid response frame length",
        ));
    }
    let mut buffer = vec![0; length];
    stream.read_exact(&mut buffer).map_err(failure)?;
    serde_json::from_slice(&buffer).map_err(|error| {
        FirewallCommandError::new(
            "The service listener approval result was invalid.",
            error.to_string(),
        )
    })
}

#[cfg(target_os = "linux")]
const CONTROL_WORDS: usize = {
    // SAFETY: CMSG_SPACE is a pure size calculation for one descriptor.
    let bytes = unsafe { libc::CMSG_SPACE(std::mem::size_of::<libc::c_int>() as _) } as usize;
    bytes.div_ceil(std::mem::size_of::<usize>())
};

/// 经 SCM_RIGHTS 发送一个 fd，附 1 字节载荷（stream 套接字要求每条消息
/// 至少 1 字节才能携带控制信息）。
#[cfg(target_os = "linux")]
fn send_fd(
    stream: &std::os::unix::net::UnixStream,
    fd: std::os::unix::io::RawFd,
) -> Result<(), FirewallCommandError> {
    use std::os::unix::io::AsRawFd;

    let payload = [0u8; 1];
    let iov = libc::iovec {
        iov_base: payload.as_ptr() as *mut libc::c_void,
        iov_len: 1,
    };
    // Linux cmsghdr requires native word alignment.
    let mut control = [0usize; CONTROL_WORDS];
    // SAFETY: msg 指向有效的 iov 与 control 缓冲区，control 容量按
    // CMSG_SPACE 分配，写入不超过 CMSG_LEN(sizeof c_int)。
    let result = unsafe {
        let mut message: libc::msghdr = std::mem::zeroed();
        message.msg_iov = &iov as *const libc::iovec as *mut libc::iovec;
        message.msg_iovlen = 1;
        message.msg_control = control.as_mut_ptr() as *mut libc::c_void;
        message.msg_controllen = std::mem::size_of_val(&control) as _;
        let header = libc::CMSG_FIRSTHDR(&message);
        if header.is_null() {
            return Err(FirewallCommandError::new(
                "Unable to hand the service listener socket back.",
                "CMSG_FIRSTHDR returned null while sending",
            ));
        }
        (*header).cmsg_level = libc::SOL_SOCKET;
        (*header).cmsg_type = libc::SCM_RIGHTS;
        (*header).cmsg_len = libc::CMSG_LEN(std::mem::size_of::<libc::c_int>() as _) as _;
        std::ptr::write(libc::CMSG_DATA(header) as *mut libc::c_int, fd);
        libc::sendmsg(stream.as_raw_fd(), &message, libc::MSG_NOSIGNAL)
    };
    if result < 0 {
        return Err(FirewallCommandError::new(
            "Unable to hand the service listener socket back.",
            std::io::Error::last_os_error().to_string(),
        ));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn recv_fd(
    stream: &std::os::unix::net::UnixStream,
) -> Result<std::os::unix::io::RawFd, FirewallCommandError> {
    use std::os::unix::io::AsRawFd;

    let mut payload = [0u8; 1];
    let mut iov = libc::iovec {
        iov_base: payload.as_mut_ptr() as *mut libc::c_void,
        iov_len: 1,
    };
    // Linux cmsghdr requires native word alignment.
    let mut control = [0usize; CONTROL_WORDS];
    // SAFETY: msg_iov/msg_control 分别指向有效的 iov 与 control 缓冲区，
    // 容量按 CMSG_SPACE 分配，recvmsg 写入不越界。
    let mut message: libc::msghdr = unsafe { std::mem::zeroed() };
    message.msg_iov = &mut iov;
    message.msg_iovlen = 1;
    message.msg_control = control.as_mut_ptr() as *mut libc::c_void;
    message.msg_controllen = std::mem::size_of_val(&control) as _;
    // SAFETY: message 及其引用的缓冲区均有效。
    let received =
        unsafe { libc::recvmsg(stream.as_raw_fd(), &mut message, libc::MSG_CMSG_CLOEXEC) };
    if received <= 0 {
        return Err(FirewallCommandError::new(
            "Unable to receive the service listener socket.",
            std::io::Error::last_os_error().to_string(),
        ));
    }
    // SAFETY: message 已被 recvmsg 填充，header 落在 control 缓冲区内。
    let header = unsafe { libc::CMSG_FIRSTHDR(&message) };
    if header.is_null()
    // SAFETY: header 非空时指向 recvmsg 写入的控制消息头。
        || unsafe { (*header).cmsg_level != libc::SOL_SOCKET || (*header).cmsg_type != libc::SCM_RIGHTS }
    {
        return Err(FirewallCommandError::new(
            "Unable to receive the service listener socket.",
            "reply message did not carry a file descriptor",
        ));
    }
    // SAFETY: header 已通过校验，CMSG_DATA 区域含一个 c_int fd。
    Ok(unsafe { std::ptr::read(libc::CMSG_DATA(header) as *const libc::c_int) })
}

/// helper 入口（root）：放行防火墙、绑定特权端口，把 fd 回传父进程后退出。
/// 返回 true 表示当前进程是 helper，调用方应立即返回，不再启动应用。
#[cfg(target_os = "linux")]
pub(crate) fn handle_elevated_bind_helper() -> bool {
    use std::{ffi::OsStr, process};

    let mut args = std::env::args_os();
    let _ = args.next();
    let Some(flag) = args.next() else {
        return false;
    };
    if flag != OsStr::new(ELEVATED_BIND_FLAG) {
        return false;
    }

    let Some(request) = decode_elevated_token(args).and_then(validate_elevated_bind_request) else {
        // helper 进程在应用日志系统初始化之前运行，应急路径只能写 stderr。
        eprintln!("elevated bind helper: rejecting invalid or expired token");
        process::exit(2);
    };

    let (sockets, error) = match run_bind_helper(&request) {
        Ok(sockets) => (sockets, None),
        Err(error) => (Vec::new(), Some(error)),
    };
    let response = ElevatedBindResponse {
        nonce: request.reply.nonce.clone(),
        ok: error.is_none(),
        user_message: error.as_ref().map(|e| e.user_message.clone()),
        detail: error.map(|e| e.detail),
        protocols: sockets.iter().map(BoundSocket::protocol).collect(),
    };
    if send_bind_response(&request.reply, &response, &sockets).is_err() {
        if response.ok
            && firewall::remove_ports_rule_impl(
                &request.prefix,
                &request.firewall_ports,
                request.firewall_protocol,
            )
            .is_err()
        {
            process::exit(4);
        }
        process::exit(3);
    }
    process::exit(if response.ok { 0 } else { 1 });
}

#[cfg(target_os = "linux")]
fn send_bind_response(
    reply: &ElevatedBindReply,
    response: &ElevatedBindResponse,
    sockets: &[BoundSocket],
) -> Result<(), FirewallCommandError> {
    use std::os::unix::net::UnixStream;
    let failure = |error: std::io::Error| {
        FirewallCommandError::new("Unable to return the listener result.", error.to_string())
    };
    let mut stream = UnixStream::connect(&reply.path).map_err(failure)?;
    stream
        .set_write_timeout(Some(ELEVATED_IPC_TIMEOUT))
        .map_err(failure)?;
    write_bind_response(&mut stream, response).map_err(failure)?;
    for socket in sockets {
        send_fd(&stream, socket.raw_fd())?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn run_bind_helper(
    request: &ElevatedBindRequest,
) -> Result<Vec<BoundSocket>, FirewallCommandError> {
    let sockets = bind_direct(&request.binds, request.fallback.as_ref()).map_err(|error| {
        FirewallCommandError::new("Unable to bind the service after approval.", error.message)
    })?;
    firewall::replace_rules(
        request.previous.as_ref(),
        &request.prefix,
        &request.firewall_ports,
        request.firewall_protocol,
    )?;
    Ok(sockets)
}

/// helper 以 root 运行，必须收紧请求：规则前缀限定 XTerm 命名空间，绑定
/// 目标限定特权端口，回复路径限定绝对路径下的 xterm-bind-* 命名，防止
/// 被其他本地进程借道占用任意端口或改写无关防火墙规则。
#[cfg(target_os = "linux")]
fn validate_elevated_bind_request(request: ElevatedBindRequest) -> Option<ElevatedBindRequest> {
    let privileged = |spec: &BindSpec| {
        (1..1024).contains(&spec.addr.port())
            && spec.protocol == request.firewall_protocol
            && request.firewall_ports.contains(&spec.addr.port())
    };
    if request.previous.as_ref().is_some_and(|old| !old.valid()) {
        return None;
    }
    if !firewall::valid_service(&request.prefix, request.firewall_protocol)
        || request.firewall_ports.is_empty()
        || request.firewall_ports.contains(&0)
    {
        return None;
    }
    if (request.binds.is_empty() && request.fallback.is_none())
        || request.binds.len() > 32
        || !request.binds.iter().all(privileged)
        || request
            .fallback
            .as_ref()
            .is_some_and(|spec| !privileged(spec))
    {
        return None;
    }
    let reply_name = request
        .reply
        .path
        .file_name()
        .and_then(|name| name.to_str());
    if !request.reply.path.is_absolute()
        || !reply_name.is_some_and(|name| name.starts_with("xterm-bind-"))
        || request.reply.nonce.is_empty()
    {
        return None;
    }
    Some(request)
}

#[cfg(target_os = "linux")]
const MAX_BIND_RESPONSE: usize = 64 * 1024;

#[cfg(target_os = "linux")]
fn write_bind_response(
    stream: &mut std::os::unix::net::UnixStream,
    response: &ElevatedBindResponse,
) -> std::io::Result<()> {
    use std::io::Write;

    let payload = serde_json::to_vec(response)?;
    if payload.len() > MAX_BIND_RESPONSE {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "bind response exceeds 64 KiB",
        ));
    }
    stream.write_all(&(payload.len() as u32).to_be_bytes())?;
    stream.write_all(&payload)
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use std::{
        net::{IpAddr, Ipv4Addr, SocketAddr},
        os::unix::{
            io::{AsRawFd, FromRawFd},
            net::UnixStream,
        },
    };

    use super::*;

    #[test]
    fn framed_reply_preserves_following_udp_descriptor() {
        let (mut sender, mut receiver) = UnixStream::pair().unwrap();
        let socket = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let response = ElevatedBindResponse {
            nonce: "reply".into(),
            ok: true,
            user_message: None,
            detail: None,
            protocols: vec![FirewallProtocol::Udp],
        };
        write_bind_response(&mut sender, &response).unwrap();
        send_fd(&sender, socket.as_raw_fd()).unwrap();
        drop(sender);
        assert_eq!(read_bind_response(&mut receiver).unwrap().nonce, "reply");
        let fd = recv_fd(&receiver).unwrap();
        // SAFETY: recv_fd returns a new, owned descriptor.
        let copy = unsafe { std::net::UdpSocket::from_raw_fd(fd) };
        assert_eq!(socket.local_addr().unwrap(), copy.local_addr().unwrap());
    }

    #[test]
    fn rejects_oversized_or_truncated_reply() {
        use std::io::Write;
        for length in [0, 8, 65537] {
            let (mut sender, mut receiver) = UnixStream::pair().unwrap();
            sender.write_all(&u32::to_be_bytes(length)).unwrap();
            drop(sender);
            assert!(read_bind_response(&mut receiver).is_err());
        }
    }

    #[test]
    fn fd_passing_round_trips_tcp_listener() {
        let (sender, receiver) = UnixStream::pair().unwrap();
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = listener.local_addr().unwrap();

        send_fd(&sender, listener.as_raw_fd()).unwrap();
        let fd = recv_fd(&receiver).unwrap();
        // SAFETY: fd 由 send_fd 经 SCM_RIGHTS 复制而来，此处独占封装一次。
        let received = unsafe { std::net::TcpListener::from_raw_fd(fd) };
        assert_eq!(received.local_addr().unwrap(), addr);
        // SAFETY: received owns a valid descriptor throughout fcntl.
        let flags = unsafe { libc::fcntl(received.as_raw_fd(), libc::F_GETFD) };
        assert!(flags >= 0 && flags & libc::FD_CLOEXEC != 0);
    }

    fn request(prefix: &str, port: u16, reply_path: &str) -> ElevatedBindRequest {
        ElevatedBindRequest {
            previous: None,
            prefix: prefix.to_string(),
            firewall_ports: vec![port],
            firewall_protocol: FirewallProtocol::Tcp,
            binds: vec![BindSpec::tcp(SocketAddr::new(
                IpAddr::V4(Ipv4Addr::LOCALHOST),
                port,
            ))],
            fallback: None,
            reply: ElevatedBindReply {
                path: reply_path.into(),
                nonce: "nonce".to_string(),
            },
        }
    }

    #[test]
    fn helper_validation_accepts_privileged_xterm_bind() {
        assert!(validate_elevated_bind_request(request(
            "XTerm SFTP",
            22,
            "/tmp/xterm-bind-a.sock"
        ))
        .is_some());
    }

    #[test]
    fn ftp_approval_binds_only_control_but_allows_passive_range() {
        let mut req = request("XTerm FTP", 21, "/tmp/xterm-bind-ftp.sock");
        req.firewall_ports = std::iter::once(21).chain(50000..=50100).collect();
        let token = encode_elevated_token(&req);
        let parsed = decode_elevated_token(std::iter::once(token.into())).unwrap();
        let validated = validate_elevated_bind_request(parsed).unwrap();
        assert_eq!(validated.binds.len(), 1);
        assert_eq!(validated.binds[0].addr.port(), 21);
        assert_eq!(validated.firewall_ports, req.firewall_ports);
    }

    #[test]
    fn bind_helper_requires_matching_listener_and_rule() {
        let mut req = request("XTerm SFTP", 22, "/tmp/xterm-bind-a.sock");
        req.firewall_ports = vec![23];
        assert!(validate_elevated_bind_request(req).is_none());
        let mut req = request("XTerm SFTP", 22, "/tmp/xterm-bind-a.sock");
        req.binds.clear();
        assert!(validate_elevated_bind_request(req).is_none());
    }

    #[test]
    fn helper_validation_rejects_foreign_prefix_and_high_port() {
        assert!(validate_elevated_bind_request(request(
            "Other Service",
            22,
            "/tmp/xterm-bind-a.sock"
        ))
        .is_none());
        // 高端口必须直接绑定，不允许借道 root helper 抢占。
        assert!(validate_elevated_bind_request(request(
            "XTerm Proxy",
            3128,
            "/tmp/xterm-bind-a.sock"
        ))
        .is_none());
    }

    #[test]
    fn helper_validation_rejects_suspicious_reply_path() {
        assert!(
            validate_elevated_bind_request(request("XTerm SFTP", 22, "xterm-bind-a.sock"))
                .is_none()
        );
        assert!(
            validate_elevated_bind_request(request("XTerm SFTP", 22, "/tmp/evil.sock")).is_none()
        );
    }
}
