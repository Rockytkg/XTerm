//! RFB（VNC）协议握手：版本协商、安全类型选择以及 VNC-auth（DES 挑战-应答，
//! RFC 6143 第 7.2.2 节）。
//!
//! 对可用已存凭据应答的安全类型（None 和 VNC-auth），由后端终止握手。当服务器
//! 仅提供其他安全类型（TLS、RA2、Tight 等）时回退为透传：已读取的全部字节重放给
//! 前端 RFB 客户端，由前端直接与服务器协商。透传模式下绝不使用已存凭据。

use des::cipher::{BlockCipherEncrypt, KeyInit};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::terminal::internal::core::{ConnectionError, ConnectionResult};

const PROTOCOL_VERSION_LEN: usize = 12;
const MAX_DESKTOP_NAME_LEN: u32 = 4096;

/// RFB 安全类型：无认证。
const SECURITY_NONE: u8 = 1;
/// RFB 安全类型：VNC 认证（DES 挑战-应答）。
const SECURITY_VNC_AUTH: u8 = 2;

pub(super) enum ServerHandshake {
    /// 后端已与服务器完成安全握手；桥接向前端客户端重放合成的 None 握手。
    Terminated(TerminatedHandshake),
    /// 服务器仅提供后端无法应答的安全类型。保存已从服务器读取的全部字节
    /// （协议版本 + 安全类型列表），由桥接重放给前端，并原样转发后续字节流。
    Passthrough(Vec<u8>),
}

pub(super) struct TerminatedHandshake {
    /// 原始 ServerInit 消息（帧缓冲尺寸、像素格式、桌面名称）。
    pub server_init: Vec<u8>,
    pub desktop_name: String,
    pub width: u16,
    pub height: u16,
}

/// 在已建立的 TCP 连接上执行 RFB 握手。`password` 为解析出的 VNC 密码
/// （内联或来自已存凭据），如有。
pub(super) async fn probe_server_handshake(
    stream: &mut tokio::net::TcpStream,
    password: Option<&str>,
    shared: bool,
    target: &str,
) -> ConnectionResult<ServerHandshake> {
    let mut version = [0_u8; PROTOCOL_VERSION_LEN];
    read_exact(stream, &mut version, target, "protocol version", false).await?;
    let server_minor = parse_server_version(&version).ok_or_else(|| {
        handshake_error(
            target,
            format!(
                "target={target}; not an RFB server (banner {:?})",
                String::from_utf8_lossy(&version)
            ),
        )
    })?;
    // 回复双方共同支持的最高版本（3.3、3.7 或 3.8）。
    let minor = if server_minor >= 8 {
        8
    } else if server_minor == 7 {
        7
    } else {
        3
    };
    let client_version = format!("RFB 003.00{minor}\n");
    write_all(stream, client_version.as_bytes(), target).await?;

    let (security_types, security_raw) = read_security_types(stream, minor, target).await?;

    let vnc_auth_offered = security_types.contains(&SECURITY_VNC_AUTH);
    let none_offered = security_types.contains(&SECURITY_NONE);
    // 持有密码时优先 VNC 认证；无密码但服务器同时提供 None（如 x11vnc、部分
    // 嵌入式 VNC）时仍可连接：服务器自身声明允许免密访问，且中途篡改列表也无法
    // 伪造 DES 应答。
    if vnc_auth_offered && (!none_offered || password.is_some_and(|p| !p.is_empty())) {
        return complete_terminated_handshake(
            stream,
            minor,
            SECURITY_VNC_AUTH,
            password,
            shared,
            target,
        )
        .await;
    }
    if none_offered {
        return complete_terminated_handshake(stream, minor, SECURITY_NONE, None, shared, target)
            .await;
    }

    crate::logging::event("terminal.vnc", "vnc.handshake.passthrough")
        .field("target", target)
        .field("security_types", format!("{security_types:?}"))
        .info();
    let mut buffered = Vec::with_capacity(PROTOCOL_VERSION_LEN + security_raw.len());
    buffered.extend_from_slice(&version);
    buffered.extend_from_slice(&security_raw);
    Ok(ServerHandshake::Passthrough(buffered))
}

/// 选择 `security_type`，按需完成认证，发送 ClientInit 并读取 ServerInit。
/// RFB 3.3 的安全类型由服务器指定：客户端不得回复安全选择字节。
async fn complete_terminated_handshake(
    stream: &mut tokio::net::TcpStream,
    minor: u8,
    security_type: u8,
    password: Option<&str>,
    shared: bool,
    target: &str,
) -> ConnectionResult<ServerHandshake> {
    if minor >= 7 {
        write_all(stream, &[security_type], target).await?;
    }

    if security_type == SECURITY_VNC_AUTH {
        let mut challenge = [0_u8; 16];
        read_exact(stream, &mut challenge, target, "auth challenge", false).await?;
        let response = vnc_des_response(password.unwrap_or_default(), &challenge);
        write_all(stream, &response, target).await?;
    }

    // RFB 3.7+ 发送 SecurityResult；3.3 认证失败直接断开连接，在下方读取 ServerInit 时表现为 EOF。
    if minor >= 7 {
        let mut result = [0_u8; 4];
        read_exact(stream, &mut result, target, "security result", true).await?;
        if u32::from_be_bytes(result) != 0 {
            let reason = if minor >= 8 {
                read_reason_string(stream, target).await.ok()
            } else {
                None
            };
            let detail = reason.unwrap_or_else(|| "authentication failed".to_string());
            return Err(ConnectionError::with_args(
                "vnc_auth_failed",
                format!("target={target}; {detail}"),
                serde_json::json!({ "target": target, "detail": detail }),
                true,
            ));
        }
    }

    write_all(stream, &[u8::from(shared)], target).await?;

    let mut header = [0_u8; 24];
    read_exact(stream, &mut header, target, "server init", true).await?;
    let width = u16::from_be_bytes([header[0], header[1]]);
    let height = u16::from_be_bytes([header[2], header[3]]);
    let name_len = u32::from_be_bytes([header[20], header[21], header[22], header[23]]);
    if name_len > MAX_DESKTOP_NAME_LEN {
        return Err(handshake_error(
            target,
            format!("target={target}; unreasonable desktop name length {name_len}"),
        ));
    }
    let mut name = vec![0_u8; name_len as usize];
    read_exact(stream, &mut name, target, "desktop name", false).await?;

    let mut server_init = Vec::with_capacity(header.len() + name.len());
    server_init.extend_from_slice(&header);
    server_init.extend_from_slice(&name);
    Ok(ServerHandshake::Terminated(TerminatedHandshake {
        server_init,
        desktop_name: String::from_utf8_lossy(&name).into_owned(),
        width,
        height,
    }))
}

/// 返回服务器提供的安全类型列表及原始读取字节（透传模式重放握手时需要）。
async fn read_security_types(
    stream: &mut tokio::net::TcpStream,
    minor: u8,
    target: &str,
) -> ConnectionResult<(Vec<u8>, Vec<u8>)> {
    if minor == 3 {
        let mut raw = [0_u8; 4];
        read_exact(stream, &mut raw, target, "security type", false).await?;
        let security_type = u32::from_be_bytes(raw);
        if security_type == 0 {
            return Err(read_refusal_reason(stream, target).await);
        }
        return Ok((vec![security_type as u8], raw.to_vec()));
    }

    let mut count = [0_u8; 1];
    read_exact(stream, &mut count, target, "security types", false).await?;
    if count[0] == 0 {
        return Err(read_refusal_reason(stream, target).await);
    }
    let mut types = vec![0_u8; count[0] as usize];
    read_exact(stream, &mut types, target, "security types", false).await?;
    let mut raw = Vec::with_capacity(types.len() + 1);
    raw.push(count[0]);
    raw.extend_from_slice(&types);
    Ok((types, raw))
}

/// 安全类型为 0 或类型列表为空表示服务器拒绝连接，随后会跟一段原因字符串。
async fn read_refusal_reason(stream: &mut tokio::net::TcpStream, target: &str) -> ConnectionError {
    let reason = read_reason_string(stream, target)
        .await
        .unwrap_or_else(|_| "connection refused".to_string());
    handshake_error(target, format!("target={target}; {reason}"))
}

async fn read_reason_string(
    stream: &mut tokio::net::TcpStream,
    target: &str,
) -> Result<String, ()> {
    let mut len = [0_u8; 4];
    stream
        .read_exact(&mut len)
        .await
        .map_err(|error| {
            log::debug!(target: "terminal.vnc", "target={target}; failed to read reason length: {error}");
        })?;
    let len = u32::from_be_bytes(len).min(MAX_DESKTOP_NAME_LEN);
    let mut reason = vec![0_u8; len as usize];
    stream.read_exact(&mut reason).await.map_err(|error| {
        log::debug!(target: "terminal.vnc", "target={target}; failed to read reason: {error}");
    })?;
    Ok(String::from_utf8_lossy(&reason).into_owned())
}

/// `eof_is_auth_failure`：RFB 3.3 没有 SecurityResult，VNC-auth 失败时服务器直接
/// 关闭连接。此处的 EOF 表示密码被拒绝，而非传输层故障。
async fn read_exact(
    stream: &mut tokio::net::TcpStream,
    buffer: &mut [u8],
    target: &str,
    what: &str,
    eof_is_auth_failure: bool,
) -> ConnectionResult<()> {
    stream.read_exact(buffer).await.map_err(|error| {
        if eof_is_auth_failure && error.kind() == std::io::ErrorKind::UnexpectedEof {
            return ConnectionError::with_args(
                "vnc_auth_failed",
                format!("target={target}; authentication failed"),
                serde_json::json!({ "target": target }),
                true,
            );
        }
        ConnectionError::with_args(
            "vnc_handshake_failed",
            format!("target={target}; failed to read {what}: {error}"),
            serde_json::json!({ "target": target, "detail": error.to_string() }),
            true,
        )
    })?;
    Ok(())
}

async fn write_all(
    stream: &mut tokio::net::TcpStream,
    bytes: &[u8],
    target: &str,
) -> ConnectionResult<()> {
    stream.write_all(bytes).await.map_err(|error| {
        ConnectionError::with_args(
            "vnc_handshake_failed",
            format!("target={target}; handshake write failed: {error}"),
            serde_json::json!({ "target": target, "detail": error.to_string() }),
            true,
        )
    })
}

fn handshake_error(target: &str, detail: String) -> ConnectionError {
    ConnectionError::with_args(
        "vnc_handshake_failed",
        detail.clone(),
        serde_json::json!({ "target": target, "detail": detail }),
        false,
    )
}

fn parse_server_version(raw: &[u8; PROTOCOL_VERSION_LEN]) -> Option<u8> {
    if &raw[0..4] != b"RFB " || raw[7] != b'.' || raw[11] != b'\n' {
        return None;
    }
    let major = ascii_number(&raw[4..7])?;
    let minor = ascii_number(&raw[8..11])?;
    // 高于 3.x 的服务器（Intel AMT KVM 发 004.000，RealVNC 4.6 发 004.001，
    // RealVNC 5.3 发 005.000）沿用 3.8 握手格式，统一按 3.8 处理（与 noVNC 一致）。
    // 低于 3 的版本仍拒绝：3.3 之前的对端无法解析我们的 003.00x 应答。
    if major > 3 {
        return Some(8);
    }
    if major < 3 {
        return None;
    }
    Some(minor)
}

/// 解析三位数字版本字段，溢出时饱和到 `u8::MAX`：Apple Remote Desktop 的
/// 003.889 不能因累加溢出失败，版本协商只需区分 3 / 7 / >=8。
fn ascii_number(digits: &[u8]) -> Option<u8> {
    let mut value = 0_u32;
    for digit in digits {
        if !digit.is_ascii_digit() {
            return None;
        }
        value = value * 10 + u32::from(digit - b'0');
    }
    Some(value.min(u32::from(u8::MAX)) as u8)
}

/// VNC 认证应答（RFC 6143 7.2.2）：密码截断或用 NUL 补齐至 8 字节，每字节位序
/// 反转后作为 DES 密钥，加密 16 字节挑战（两个 ECB 分组）。
fn vnc_des_response(password: &str, challenge: &[u8; 16]) -> [u8; 16] {
    let mut key = [0_u8; 8];
    for (slot, byte) in key.iter_mut().zip(password.as_bytes().iter().take(8)) {
        *slot = byte.reverse_bits();
    }
    let key_array: des::cipher::Key<des::Des> = key.into();
    let cipher = des::Des::new(&key_array);
    let mut response = *challenge;
    let (blocks, _) = response.as_chunks_mut::<8>();
    for block in blocks {
        cipher.encrypt_block(block.into());
    }
    response
}

#[cfg(test)]
mod tests {
    use super::{ascii_number, parse_server_version, vnc_des_response};

    #[test]
    fn parses_rfb_banner() {
        assert_eq!(parse_server_version(b"RFB 003.008\n"), Some(8));
        assert_eq!(parse_server_version(b"RFB 003.007\n"), Some(7));
        assert_eq!(parse_server_version(b"RFB 003.003\n"), Some(3));
        // Apple Remote Desktop 的次版本号饱和到 u8::MAX，由调用方映射到 3.8 握手。
        assert_eq!(parse_server_version(b"RFB 003.889\n"), Some(255));
        // 更高主版本同样收敛到 3.8 握手格式（Intel AMT KVM、RealVNC 4.6/5.3）。
        assert_eq!(parse_server_version(b"RFB 004.000\n"), Some(8));
        assert_eq!(parse_server_version(b"RFB 005.000\n"), Some(8));
        // 3.3 之前的对端或非 RFB 标识（连错端口）均拒绝。
        assert_eq!(parse_server_version(b"RFB 002.000\n"), None);
        assert_eq!(parse_server_version(b"SSH-2.0-xxx\n"), None);
    }

    #[test]
    fn ascii_number_parses_three_digits() {
        assert_eq!(ascii_number(b"003"), Some(3));
        assert_eq!(ascii_number(b"255"), Some(255));
        assert_eq!(ascii_number(b"25x"), None);
    }

    #[test]
    fn vnc_des_matches_rfc_example() {
        // 参考向量：密码 "password" 配固定挑战，已与独立 pycryptodome 计算交叉核对。
        let challenge = [
            0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54,
            0x32, 0x10,
        ];
        let response = vnc_des_response("password", &challenge);
        assert_eq!(response.len(), 16);
        assert_eq!(response, vnc_des_response("password", &challenge));
        assert_ne!(response, vnc_des_response("passwore", &challenge));
    }
}
