//! 支持 `ssh://` 与 `telnet://` 系统级深链（分别遵循 draft-ietf-secsh-scp-sftp-ssh-uri 与 RFC 4248）。
//! scheme 注册交给 `tauri-plugin-deep-link`，不直接改各平台注册表。
//!
//! URI 格式：`ssh://[user[:password]@]host[:port]`、`telnet://[user[:password]@]host[:port]`

use crate::{
    ids, logging,
    state::AppState,
    terminal::{domain::ProtocolKind, internal::ResolvedConnection},
};
use serde::Serialize;

pub(crate) fn is_supported_deeplink(uri: &str) -> bool {
    split_scheme(uri).is_some()
}

fn split_scheme(uri: &str) -> Option<(Scheme, &str)> {
    let (name, rest) = uri.split_once("://")?;
    let scheme = if name.eq_ignore_ascii_case("ssh") {
        Scheme::Ssh
    } else if name.eq_ignore_ascii_case("telnet") {
        Scheme::Telnet
    } else {
        return None;
    };
    Some((scheme, rest))
}

/// 解析 `ssh://` 与 `telnet://` URI；先借用原串切片，仅对字段做按需百分号解码。
fn parse_uri(uri: &str) -> Option<ParsedUri> {
    let (scheme, authority) = split_scheme(uri)?;
    let authority = match authority.find(['/', '?', '#']) {
        Some(pos) => &authority[..pos],
        None => authority,
    };

    // 密码里可能含未转义的 @，按最后一个 @ 切分。
    let (userinfo, hostport) = match authority.rfind('@') {
        Some(pos) => (Some(&authority[..pos]), &authority[pos + 1..]),
        None => (None, authority),
    };

    let (user, password) = match userinfo {
        Some(raw) => match raw.find(':') {
            // 冒号后为空是显式空密码（ssh://user:@host），区别于未提供密码。
            Some(colon) => (
                non_empty(decode(&raw[..colon])?),
                Some(decode(&raw[colon + 1..])?),
            ),
            None => (non_empty(decode(raw)?), None),
        },
        None => (None, None),
    };

    // IPv6 字面量带方括号，端口只能取 ] 之后的冒号。
    let (host_raw, port) = if hostport.starts_with('[') {
        match hostport.find(']') {
            Some(close) => {
                let h = &hostport[..=close];
                let port = hostport[close + 1..]
                    .strip_prefix(':')
                    .and_then(|p| p.parse::<u16>().ok())
                    .unwrap_or(scheme.default_port());
                (h, port)
            }
            None => (hostport, scheme.default_port()),
        }
    } else {
        match hostport.rfind(':') {
            Some(pos) => {
                let port = hostport[pos + 1..].parse::<u16>().ok();
                (&hostport[..pos], port.unwrap_or(scheme.default_port()))
            }
            None => (hostport, scheme.default_port()),
        }
    };

    let host = decode(host_raw)?;
    if host.is_empty() {
        return None;
    }

    Some(ParsedUri {
        scheme,
        host,
        port,
        user,
        password,
    })
}

#[inline]
fn non_empty(s: String) -> Option<String> {
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

// URI userinfo 中加号是字面值。拒绝损坏的转义，避免静默改变凭据。
fn decode(raw: &str) -> Option<String> {
    if !raw.contains('%') {
        return Some(raw.to_owned());
    }
    let mut out = Vec::with_capacity(raw.len());
    let mut bytes = raw.bytes();
    while let Some(b) = bytes.next() {
        out.push(if b == b'%' {
            (hex(bytes.next()?)? << 4) | hex(bytes.next()?)?
        } else {
            b
        });
    }
    String::from_utf8(out).ok()
}

#[inline]
fn hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'A'..=b'F' | b'a'..=b'f' => Some((b & 0x0F) + 9),
        _ => None,
    }
}

#[derive(Clone, Copy)]
enum Scheme {
    Ssh,
    Telnet,
}

impl Scheme {
    #[inline]
    const fn default_port(self) -> u16 {
        match self {
            Self::Ssh => 22,
            Self::Telnet => 23,
        }
    }

    fn to_protocol_kind(self) -> ProtocolKind {
        match self {
            Self::Ssh => ProtocolKind::Ssh,
            Self::Telnet => ProtocolKind::Telnet,
        }
    }
}

struct ParsedUri {
    scheme: Scheme,
    host: String,
    port: u16,
    user: Option<String>,
    password: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeepLinkEndpoint {
    protocol: ProtocolKind,
    host: String,
    port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    user: Option<String>,
}

impl ParsedUri {
    fn into_resolved(self, id: String) -> ResolvedConnection {
        ResolvedConnection {
            id,
            open_request_id: None,
            open_scope: None,
            protocol: self.scheme.to_protocol_kind(),
            host: Some(self.host),
            port: Some(self.port),
            user: self.user,
            serial_port: None,
            baud_rate: None,
            serial_quick_auto_baud: None,
            data_bits: None,
            flow_control: None,
            parity: None,
            stop_bits: None,
            encoding: None,
            realtime_encoding_detection: None,
            auth_method: None,
            saved_credential_id: None,
            inline_password: self.password,
            inline_private_key: None,
            inline_private_key_passphrase: None,
            trust_host_key: None,
            accept_host_key_once: None,
            terminal_type: None,
            runtime_metrics: None,
            ssh_allow_legacy_algorithms: None,
            telnet_enter_sends: None,
            cols: None,
            rows: None,
            jump_hosts: None,
            vnc_shared: None,
            rdp_domain: None,
            rdp_scale_mode: None,
            rdp_clipboard_sync: None,
            rdp_resize_session: None,
        }
    }
}

#[tauri::command]
pub(crate) fn terminal_resolve_uri(
    state: tauri::State<'_, AppState>,
    uri: String,
) -> Result<DeepLinkResolvedConnection, String> {
    let parsed = parse_uri(&uri).ok_or_else(|| format!("unsupported or malformed URI: {uri}"))?;
    let id = ids::new_id();
    let protocol = parsed.scheme.to_protocol_kind();
    let endpoint = DeepLinkEndpoint {
        protocol,
        host: parsed.host.clone(),
        port: parsed.port,
        user: parsed.user.clone(),
    };

    logging::event("deep_link", "terminal.open.uri")
        .field("connection_id", &id)
        .field("protocol", protocol.as_str())
        .field("host", format_args!("{}:{}", parsed.host, parsed.port))
        .field("has_password", parsed.password.is_some())
        .info();

    let resolved = parsed.into_resolved(id.clone());
    state.remember_transient_connection(resolved);

    Ok(DeepLinkResolvedConnection {
        connection_id: id,
        name: format_endpoint_name(endpoint.user.as_deref(), &endpoint.host, endpoint.port),
        protocol,
        endpoint,
        transient: true,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeepLinkResolvedConnection {
    connection_id: String,
    endpoint: DeepLinkEndpoint,
    name: String,
    protocol: ProtocolKind,
    transient: bool,
}

fn format_endpoint_name(user: Option<&str>, host: &str, port: u16) -> String {
    let authority = match user.filter(|value| !value.is_empty()) {
        Some(user) => format!("{user}@{host}"),
        None => host.to_string(),
    };
    format!("{authority}:{port}")
}

#[cfg(test)]
mod tests {
    use super::{decode, is_supported_deeplink, parse_uri};

    #[test]
    fn unicode_arguments_and_mixed_case_schemes() {
        assert!(!is_supported_deeplink("a中文路径"));
        assert!(parse_uri("a中文路径").is_none());
        assert!(is_supported_deeplink("TeLnEt://主机"));
        assert_eq!(parse_uri("SsH://用户@主机").unwrap().host, "主机");
    }

    #[test]
    fn percent_decoding_reassembles_multibyte_utf8() {
        // 回归测试：若把每个转义字节各自转成 char，%E4%B8%AD 会变成乱码而非“中”。
        assert_eq!(decode("%E4%B8%AD").as_deref(), Some("中"));
        assert_eq!(decode("user%40name").as_deref(), Some("user@name"));
        assert_eq!(decode("a+b%20").as_deref(), Some("a+b "));
        assert_eq!(decode("plain").as_deref(), Some("plain"));
        for bad in ["a%2", "%GG", "%ff"] {
            assert!(parse_uri(&format!("ssh://user:{bad}@host")).is_none());
        }
    }

    #[test]
    fn parse_uri_decodes_non_ascii_user_and_password() {
        let parsed = parse_uri("ssh://%E4%B8%AD:%E5%AF%86%E7%A0%81@example.com:2222").unwrap();
        assert_eq!(parsed.user.as_deref(), Some("中"));
        assert_eq!(parsed.password.as_deref(), Some("密码"));
        assert_eq!(parsed.host, "example.com");
        assert_eq!(parsed.port, 2222);
    }

    #[test]
    fn parse_uri_preserves_an_explicit_empty_password() {
        // ssh://user:@host 表示显式空密码；只有无冒号的 userinfo 才算未提供密码。
        let parsed = parse_uri("ssh://root:@example.com").unwrap();
        assert_eq!(parsed.user.as_deref(), Some("root"));
        assert_eq!(parsed.password.as_deref(), Some(""));
        let parsed = parse_uri("ssh://root@example.com").unwrap();
        assert_eq!(parsed.password, None);
    }

    #[test]
    fn parse_uri_accepts_uppercase_schemes() {
        // RFC 3986 §3.1 规定 scheme 不区分大小写，Windows 移交的 URI 保留用户原始大小写。
        let parsed = parse_uri("SSH://admin@example.com").unwrap();
        assert_eq!(parsed.host, "example.com");
        assert_eq!(parsed.port, 22);
        let parsed = parse_uri("Telnet://10.0.0.1:2323").unwrap();
        assert_eq!(parsed.host, "10.0.0.1");
        assert_eq!(parsed.port, 2323);
    }
}
