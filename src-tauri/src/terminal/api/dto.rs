use serde::{Deserialize, Serialize};

use crate::terminal::domain::{ConnectionCapabilities, ProtocolKind};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalEventEnvelope<T: Serialize> {
    pub r#type: &'static str,
    pub name: String,
    pub payload: T,
}

impl<T: Serialize> TerminalEventEnvelope<T> {
    pub fn new(name: impl Into<String>, payload: T) -> Self {
        Self {
            r#type: "event",
            name: name.into(),
            payload,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionOpenRequest {
    pub connection_id: String,
    #[serde(default)]
    pub open_request_id: Option<String>,
    #[serde(default)]
    pub trust_host_key: Option<bool>,
    #[serde(default)]
    pub accept_host_key_once: Option<bool>,
    #[serde(default)]
    pub terminal_type: Option<String>,
    #[serde(default)]
    pub encoding: Option<String>,
    #[serde(default)]
    pub realtime_encoding_detection: Option<bool>,
    #[serde(default)]
    pub cols: Option<u32>,
    #[serde(default)]
    pub rows: Option<u32>,
    #[serde(default)]
    pub ssh_credential: Option<SshCredentialOverride>,
    /// VNC 认证重试提供的密码；作为 `inline_password` 应用。
    #[serde(default)]
    pub vnc_password: Option<String>,
    /// RDP 认证重试提供的密码；作为 `inline_password` 应用。
    #[serde(default)]
    pub rdp_password: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "status"
)]
pub(crate) enum ConnectionOpenResponse {
    Connected {
        connection_id: String,
        session_id: String,
        protocol: ProtocolKind,
        capabilities: ConnectionCapabilities,
        serial_port: Option<String>,
        baud_rate: Option<u32>,
        vnc_bridge: Option<crate::terminal::internal::VncBridgeInfo>,
        rdp_bridge: Option<crate::terminal::internal::RdpBridgeInfo>,
    },
    HostKeyChallenge {
        awaiting: &'static str,
        connection_id: String,
        protocol: ProtocolKind,
    },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionAuthenticateCommand {
    pub connection_id: String,
    #[serde(default)]
    pub open_request_id: Option<String>,
    #[serde(default)]
    pub trust_host_key: Option<bool>,
    #[serde(default)]
    pub accept_host_key_once: Option<bool>,
    #[serde(default)]
    pub cols: Option<u32>,
    #[serde(default)]
    pub rows: Option<u32>,
    #[serde(default)]
    pub ssh_credential: Option<SshCredentialOverride>,
}

impl ConnectionAuthenticateCommand {
    pub(crate) fn into_open_request(self) -> ConnectionOpenRequest {
        ConnectionOpenRequest {
            connection_id: self.connection_id,
            open_request_id: self.open_request_id,
            trust_host_key: self.trust_host_key,
            accept_host_key_once: self.accept_host_key_once,
            terminal_type: None,
            encoding: None,
            realtime_encoding_detection: None,
            cols: self.cols,
            rows: self.rows,
            ssh_credential: self.ssh_credential,
            vnc_password: None,
            rdp_password: None,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", tag = "authMethod")]
pub(crate) enum SshCredentialOverride {
    Password {
        #[serde(default)]
        username: Option<String>,
        password: String,
    },
    Key {
        #[serde(default)]
        username: Option<String>,
        private_key: String,
        #[serde(default)]
        passphrase: Option<String>,
    },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionOpenCancelCommand {
    pub connection_id: String,
    #[serde(default)]
    pub open_request_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionCloseCommand {
    pub session_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionEncodingDetectionCommand {
    pub session_id: String,
    #[serde(default)]
    pub channel_id: Option<u64>,
    pub enabled: bool,
    #[serde(default)]
    pub encoding: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionSerialRedetectCommand {
    pub session_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionMetricsEnabledCommand {
    pub session_id: String,
    pub enabled: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionDetachCommand {
    pub session_id: String,
    pub channel_id: u64,
    pub subscription_id: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionAttachResult {
    pub accepted: bool,
    pub session_id: String,
    pub connection_id: String,
    pub channel_id: u64,
    pub already_active: bool,
    pub subscription_id: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum TerminalClientFrame {
    #[serde(rename = "terminal.input.text")]
    InputText {
        session_id: String,
        channel_id: Option<u64>,
        input_sequence: Option<u64>,
        data: String,
    },
    #[serde(rename = "terminal.input.bytes")]
    InputBytes {
        session_id: String,
        channel_id: Option<u64>,
        input_sequence: Option<u64>,
        data_base64: String,
    },
    #[serde(rename = "terminal.resize")]
    Resize {
        session_id: String,
        channel_id: Option<u64>,
        cols: u32,
        rows: u32,
        width_px: Option<u32>,
        height_px: Option<u32>,
    },
    #[serde(rename = "terminal.raw_output")]
    RawOutput {
        session_id: String,
        channel_id: Option<u64>,
        enabled: bool,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum TerminalSessionChannelPayload {
    Text {
        connection_id: String,
        session_id: String,
        channel_id: u64,
        data: String,
        start_offset: usize,
        end_offset: usize,
    },
    Bytes {
        connection_id: String,
        session_id: String,
        channel_id: u64,
        data_base64: String,
        encoding: String,
        start_offset: usize,
        end_offset: usize,
    },
}

impl TerminalSessionChannelPayload {
    pub(crate) fn session_id(&self) -> &str {
        match self {
            Self::Text { session_id, .. } | Self::Bytes { session_id, .. } => session_id,
        }
    }

    pub(crate) fn channel_id(&self) -> u64 {
        match self {
            Self::Text { channel_id, .. } | Self::Bytes { channel_id, .. } => *channel_id,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinalTerminalOutput {
    pub data: String,
    pub start_offset: usize,
    pub end_offset: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionStatusChangedPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_output: Option<FinalTerminalOutput>,
    pub connection_id: String,
    pub session_id: String,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionHostKeyChallengePayload {
    pub connection_id: String,
    pub session_id: String,
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
}

#[cfg(test)]
mod tests {
    use super::ConnectionAuthenticateCommand;

    #[test]
    fn authenticate_open_request_keeps_auth_fields_and_clears_overrides() {
        let request = ConnectionAuthenticateCommand {
            connection_id: "connection-1".into(),
            open_request_id: Some("open-1".into()),
            trust_host_key: Some(true),
            accept_host_key_once: Some(false),
            cols: Some(100),
            rows: Some(30),
            ssh_credential: None,
        }
        .into_open_request();
        assert_eq!(
            (
                request.connection_id.as_str(),
                request.open_request_id.as_deref(),
                request.cols
            ),
            ("connection-1", Some("open-1"), Some(100))
        );
        assert!(
            request.terminal_type.is_none()
                && request.vnc_password.is_none()
                && request.rdp_password.is_none()
        );
    }
}
