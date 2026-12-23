use serde::{Deserialize, Serialize};

use crate::credentials::{
    credential_metadata_by_id_in_store, decrypt_secret, encrypt_secret, CredentialMetadata,
};
use crate::ids;
use crate::logging;
use crate::state::AppState;
use crate::storage::{ConnectionOptions, Store, StoredConnection, StoredConnectionRecord};
use crate::terminal::domain::ProtocolKind;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpHostHop {
    #[serde(default)]
    pub connection_id: Option<String>,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: Option<String>,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub auth_method: Option<String>,
    #[serde(default)]
    pub saved_credential_id: Option<String>,
    /// 连接级跳板密码（明文仅存在于内存；落盘时为加密串，随连接删除）。
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub private_key: Option<String>,
    #[serde(default)]
    pub key_passphrase: Option<String>,
}

/// Protocol-agnostic options shared by all connection kinds. Kept separate
/// from protocol-specific details so new protocols can be added without
/// growing the profile struct.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfileOptions {
    pub(crate) terminal_type: Option<String>,
    pub(crate) encoding: Option<String>,
    pub(crate) backspace_sends: Option<String>,
    pub(crate) telnet_enter_sends: Option<String>,
    pub(crate) ssh_allow_legacy_algorithms: Option<bool>,
    pub(crate) realtime_encoding_detection: Option<bool>,
    pub(crate) terminal_highlight_enabled: Option<bool>,
    pub(crate) terminal_more_prompt_cleanup: Option<bool>,
    /// 运行时指标采集开关；SSH 默认开启。仅支持单通道 shell 的设备
    /// （部分交换机）需要关闭，否则 exec 探测会触发远端断开整个会话。
    pub(crate) runtime_metrics: Option<bool>,
    /// 首次连接询问"是否保存到凭证管理"被用户拒绝后置位；密码变更时复位。
    pub(crate) password_prompt_dismissed: Option<bool>,
}

/// Protocol-specific details for a connection profile.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "protocol", rename_all = "camelCase")]
pub enum ConnectionProfileDetails {
    Ssh(ConnectionProfileSshDetails),
    Telnet(ConnectionProfileTelnetDetails),
    Serial(ConnectionProfileSerialDetails),
    Vnc(ConnectionProfileVncDetails),
    Rdp(ConnectionProfileRdpDetails),
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfileSshDetails {
    pub(crate) auth_method: Option<String>,
    pub(crate) saved_credential_id: Option<String>,
    pub(crate) jump_hosts: Option<Vec<JumpHostHop>>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfileTelnetDetails {
    pub(crate) auth_method: Option<String>,
    pub(crate) saved_credential_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfileSerialDetails {
    pub(crate) auth_method: Option<String>,
    pub(crate) saved_credential_id: Option<String>,
    pub(crate) baud_rate: Option<ConnectionBaudRate>,
    pub(crate) serial_quick_auto_baud: Option<bool>,
    pub(crate) data_bits: Option<u8>,
    pub(crate) flow_control: Option<String>,
    pub(crate) parity: Option<String>,
    pub(crate) stop_bits: Option<u8>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfileVncDetails {
    pub(crate) auth_method: Option<String>,
    pub(crate) saved_credential_id: Option<String>,
    pub(crate) view_only: Option<bool>,
    pub(crate) shared: Option<bool>,
    pub(crate) quality: Option<i64>,
    pub(crate) compression: Option<i64>,
    pub(crate) scale_mode: Option<String>,
    pub(crate) clipboard_sync: Option<bool>,
    pub(crate) resize_session: Option<bool>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfileRdpDetails {
    pub(crate) auth_method: Option<String>,
    pub(crate) saved_credential_id: Option<String>,
    pub(crate) domain: Option<String>,
    pub(crate) scale_mode: Option<String>,
    pub(crate) clipboard_sync: Option<bool>,
    pub(crate) resize_session: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfile {
    pub(crate) id: String,
    pub(crate) protocol: String,
    pub(crate) port: Option<String>,
    pub(crate) name: String,
    pub(crate) host: String,
    pub(crate) user: String,
    pub(crate) options: ConnectionProfileOptions,
    pub(crate) details: ConnectionProfileDetails,
    /// 连接级密码：明文仅在内存与单次 connection_get 响应中流转，落盘前
    /// 由 StoredConnection 的 TryFrom 加密；空串也原样保存（空密码服务器免弹窗）。
    /// connection_update 里"未携带 = 保留原值、显式变更 = 复位保存询问"。
    #[serde(default)]
    password: Option<String>,
    #[serde(default, skip_serializing)]
    clear_password: bool,
}

impl ConnectionProfile {
    fn ssh_details(&self) -> Option<&ConnectionProfileSshDetails> {
        match &self.details {
            ConnectionProfileDetails::Ssh(details) => Some(details),
            _ => None,
        }
    }

    fn serial_details(&self) -> Option<&ConnectionProfileSerialDetails> {
        match &self.details {
            ConnectionProfileDetails::Serial(details) => Some(details),
            _ => None,
        }
    }

    pub(crate) fn vnc_details(&self) -> Option<&ConnectionProfileVncDetails> {
        match &self.details {
            ConnectionProfileDetails::Vnc(details) => Some(details),
            _ => None,
        }
    }

    pub(crate) fn rdp_details(&self) -> Option<&ConnectionProfileRdpDetails> {
        match &self.details {
            ConnectionProfileDetails::Rdp(details) => Some(details),
            _ => None,
        }
    }

    pub(crate) fn auth_method(&self) -> Option<&str> {
        match &self.details {
            ConnectionProfileDetails::Ssh(details) => details.auth_method.as_deref(),
            ConnectionProfileDetails::Telnet(details) => details.auth_method.as_deref(),
            ConnectionProfileDetails::Serial(details) => details.auth_method.as_deref(),
            ConnectionProfileDetails::Vnc(details) => details.auth_method.as_deref(),
            ConnectionProfileDetails::Rdp(details) => details.auth_method.as_deref(),
        }
    }

    pub(crate) fn saved_credential_id(&self) -> Option<&str> {
        match &self.details {
            ConnectionProfileDetails::Ssh(details) => details.saved_credential_id.as_deref(),
            ConnectionProfileDetails::Telnet(details) => details.saved_credential_id.as_deref(),
            ConnectionProfileDetails::Serial(details) => details.saved_credential_id.as_deref(),
            ConnectionProfileDetails::Vnc(details) => details.saved_credential_id.as_deref(),
            ConnectionProfileDetails::Rdp(details) => details.saved_credential_id.as_deref(),
        }
    }

    pub(crate) fn password(&self) -> Option<&str> {
        self.password.as_deref()
    }

    pub(crate) fn jump_hosts(&self) -> Option<&Vec<JumpHostHop>> {
        self.ssh_details()
            .and_then(|details| details.jump_hosts.as_ref())
    }

    pub(crate) fn baud_rate(&self) -> Option<&ConnectionBaudRate> {
        self.serial_details()
            .and_then(|details| details.baud_rate.as_ref())
    }

    pub(crate) fn serial_quick_auto_baud(&self) -> Option<bool> {
        self.serial_details()
            .and_then(|details| details.serial_quick_auto_baud)
    }

    pub(crate) fn data_bits(&self) -> Option<u8> {
        self.serial_details().and_then(|details| details.data_bits)
    }

    pub(crate) fn flow_control(&self) -> Option<&str> {
        self.serial_details()
            .and_then(|details| details.flow_control.as_deref())
    }

    pub(crate) fn parity(&self) -> Option<&str> {
        self.serial_details()
            .and_then(|details| details.parity.as_deref())
    }

    pub(crate) fn stop_bits(&self) -> Option<u8> {
        self.serial_details().and_then(|details| details.stop_bits)
    }

    fn ssh_details_mut(&mut self) -> Option<&mut ConnectionProfileSshDetails> {
        match &mut self.details {
            ConnectionProfileDetails::Ssh(details) => Some(details),
            _ => None,
        }
    }

    fn serial_details_mut(&mut self) -> Option<&mut ConnectionProfileSerialDetails> {
        match &mut self.details {
            ConnectionProfileDetails::Serial(details) => Some(details),
            _ => None,
        }
    }

    fn vnc_details_mut(&mut self) -> Option<&mut ConnectionProfileVncDetails> {
        match &mut self.details {
            ConnectionProfileDetails::Vnc(details) => Some(details),
            _ => None,
        }
    }

    fn rdp_details_mut(&mut self) -> Option<&mut ConnectionProfileRdpDetails> {
        match &mut self.details {
            ConnectionProfileDetails::Rdp(details) => Some(details),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum ConnectionBaudRate {
    Auto(String),
    Rate(u32),
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionListItem {
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub host: String,
    pub port: Option<String>,
    pub user: String,
    pub baud_rate: Option<ConnectionBaudRate>,
    pub auth_method: Option<String>,
    pub saved_credential_id: Option<String>,
    /// 连接级密码已设置且非空（仅布尔信号；密文不外泄到列表响应）。
    pub password_set: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password_prompt_dismissed: Option<bool>,
    pub realtime_encoding_detection: Option<bool>,
    pub terminal_highlight_enabled: Option<bool>,
    pub serial_quick_auto_baud: Option<bool>,
    pub data_bits: Option<u8>,
    pub flow_control: Option<String>,
    pub parity: Option<String>,
    pub stop_bits: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jump_hosts: Option<Vec<JumpHostHop>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backspace_sends: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub telnet_enter_sends: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_allow_legacy_algorithms: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_more_prompt_cleanup: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_metrics: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vnc_view_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vnc_shared: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vnc_quality: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vnc_compression: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vnc_scale_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vnc_clipboard_sync: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vnc_resize_session: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rdp_domain: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rdp_scale_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rdp_clipboard_sync: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rdp_resize_session: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceTab {
    id: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBootstrap {
    connections: Vec<ConnectionListItem>,
    active_sessions: Vec<String>,
    tabs: Vec<WorkspaceTab>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionCredentialLinkInput {
    pub connection_id: String,
    pub credential_id: String,
}

#[tauri::command]
pub(crate) fn workspace_bootstrap(
    state: tauri::State<'_, AppState>,
) -> Result<WorkspaceBootstrap, String> {
    let connections: Vec<ConnectionListItem> = state
        .store()
        .connections()?
        .into_iter()
        .map(ConnectionListItem::from)
        .collect();
    logging::event("workspace.commands", "workspace.bootstrap")
        .field("connections", connections.len())
        .debug();
    Ok(WorkspaceBootstrap {
        connections,
        active_sessions: Vec::new(),
        tabs: default_tabs(),
    })
}

#[tauri::command]
pub(crate) fn connection_get(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<Option<ConnectionProfile>, String> {
    logging::event("workspace.commands", "connection.get")
        .field("connection_id", &id)
        .trace();
    connection_profile_by_id(state.inner(), &id)
}

#[tauri::command]
pub(crate) fn connection_create(
    state: tauri::State<'_, AppState>,
    mut profile: ConnectionProfile,
) -> Result<String, String> {
    logging::event("workspace.commands", "connection.create.start")
        .field("protocol", &profile.protocol)
        .field("name", &profile.name)
        .info();
    profile.id = profile.id.trim().to_string();
    let mut store = state.store();
    normalize_connection_profile(&store, &mut profile)?;
    if profile.id.is_empty() || store.connection_by_id(&profile.id)?.is_some() {
        profile.id = ids::new_id();
    }
    let stored = StoredConnection::try_from(&profile)?;
    store.insert_connection(&profile.id, &stored)?;
    logging::event("workspace.commands", "connection.create.success")
        .field("connection_id", &profile.id)
        .field("protocol", &profile.protocol)
        .info();
    Ok(profile.id)
}

#[tauri::command]
pub(crate) fn connection_update(
    state: tauri::State<'_, AppState>,
    id: String,
    mut profile: ConnectionProfile,
) -> Result<(), String> {
    logging::event("workspace.commands", "connection.update.start")
        .field("connection_id", &id)
        .field("requested_protocol", &profile.protocol)
        .info();
    profile.id = id;
    let requested_protocol = normalize_connection_protocol(&profile.protocol)?;
    let store = state.store();
    let existing = store
        .connection_by_id(&profile.id)?
        .ok_or_else(|| format!("connection '{}' not found", profile.id))?;
    let current_protocol = normalize_connection_protocol(&existing.protocol)?;
    if requested_protocol != current_protocol {
        return Err("connection protocol cannot be changed".to_string());
    }
    profile.protocol = requested_protocol;
    let previous = connection_profile_from_stored(profile.id.clone(), existing)?;
    merge_connection_password_update(&mut profile, &previous);
    normalize_connection_profile(&store, &mut profile)?;
    let stored = StoredConnection::try_from(&profile)?;
    let found = store.update_connection(&profile.id, &stored)?;
    if !found {
        return Err(format!("connection '{}' not found", profile.id));
    }
    logging::event("workspace.commands", "connection.update.success")
        .field("connection_id", &profile.id)
        .field("protocol", &profile.protocol)
        .info();
    Ok(())
}

#[tauri::command]
pub(crate) async fn connection_set_saved_credential(
    state: tauri::State<'_, AppState>,
    link: ConnectionCredentialLinkInput,
) -> Result<(), String> {
    let connection_id = link.connection_id.clone();
    let credential_id = link.credential_id.clone();
    state
        .inner()
        .run_store_blocking(move |store| {
            update_connection_credential_in_store(store, &connection_id, Some(&credential_id))
        })
        .await?;
    logging::event("workspace.commands", "connection.set_saved_credential")
        .field("connection_id", &link.connection_id)
        .field("credential_id", &link.credential_id)
        .info();
    Ok(())
}

#[tauri::command]
pub(crate) async fn connection_clear_saved_credential(
    state: tauri::State<'_, AppState>,
    connection_id: String,
) -> Result<(), String> {
    let connection_id_for_store = connection_id.clone();
    state
        .inner()
        .run_store_blocking(move |store| {
            update_connection_credential_in_store(store, &connection_id_for_store, None)
        })
        .await?;
    logging::event("workspace.commands", "connection.clear_saved_credential")
        .field("connection_id", &connection_id)
        .warn();
    Ok(())
}

#[tauri::command]
pub(crate) fn connection_reorder(
    state: tauri::State<'_, AppState>,
    order: Vec<String>,
) -> Result<(), String> {
    let mut store = state.store();
    store.reorder_connections(&order)?;
    logging::event("workspace.commands", "connection.reorder")
        .field("count", order.len())
        .info();
    Ok(())
}

#[tauri::command]
pub(crate) fn connection_delete(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let store = state.store();
    store.delete_connection(&id)?;
    store.delete_host_key(&id)?;
    logging::event("workspace.commands", "connection.delete")
        .field("connection_id", &id)
        .warn();
    Ok(())
}

pub(crate) fn workspace_connection_by_id(
    state: &AppState,
    connection_id: &str,
) -> Result<Option<ConnectionProfile>, String> {
    connection_profile_by_id(state, connection_id)
}

fn connection_profile_by_id(
    state: &AppState,
    connection_id: &str,
) -> Result<Option<ConnectionProfile>, String> {
    let store = state.store();
    let stored = store.connection_by_id(connection_id)?;
    stored
        .map(|stored| {
            let mut profile = connection_profile_from_stored(connection_id.to_string(), stored)?;
            normalize_connection_profile(&store, &mut profile)?;
            Ok(profile)
        })
        .transpose()
}

fn update_connection_credential_in_store(
    store: &mut Store,
    connection_id: &str,
    credential_id: Option<&str>,
) -> Result<(), String> {
    let stored = store
        .connection_by_id(connection_id)?
        .ok_or_else(|| format!("connection '{connection_id}' not found"))?;
    let mut profile = connection_profile_from_stored(connection_id.to_string(), stored)?;
    if ProtocolKind::from_str(&profile.protocol).is_none() {
        return Err(
            "only SSH, Telnet, serial, VNC, and RDP connections can use saved credentials"
                .to_string(),
        );
    }
    match &mut profile.details {
        ConnectionProfileDetails::Ssh(details) => {
            details.saved_credential_id = credential_id.map(str::to_string);
        }
        ConnectionProfileDetails::Telnet(details) => {
            details.saved_credential_id = credential_id.map(str::to_string);
        }
        ConnectionProfileDetails::Serial(details) => {
            details.saved_credential_id = credential_id.map(str::to_string);
        }
        ConnectionProfileDetails::Vnc(details) => {
            details.saved_credential_id = credential_id.map(str::to_string);
        }
        ConnectionProfileDetails::Rdp(details) => {
            details.saved_credential_id = credential_id.map(str::to_string);
        }
    }
    normalize_connection_profile(store, &mut profile)?;
    let stored = StoredConnection::try_from(&profile)?;
    if !store.update_connection(&profile.id, &stored)? {
        return Err(format!("connection '{}' not found", profile.id));
    }
    Ok(())
}

/// 连接级密码的更新语义（与凭证更新一致："未携带 = 保留"）：更新报文未携带
/// 密码或询问标记时沿用原值；密码被显式修改（含清除）时复位"不再询问保存
/// 到凭证管理"，让新密码在首次连接成功后重新询问。前端无需比较新旧值。
fn merge_connection_password_update(next: &mut ConnectionProfile, previous: &ConnectionProfile) {
    if next.clear_password {
        next.password = None;
    } else if next.password.is_none() {
        next.password = previous.password.clone();
    }
    if next.options.password_prompt_dismissed.is_none() {
        next.options.password_prompt_dismissed = previous.options.password_prompt_dismissed;
    }
    if next.password != previous.password {
        next.options.password_prompt_dismissed = None;
    }
}

fn normalize_connection_profile(
    store: &Store,
    connection: &mut ConnectionProfile,
) -> Result<(), String> {
    let protocol = normalize_connection_protocol_kind(&connection.protocol)?;
    connection.protocol = protocol.as_str().to_string();
    clear_protocol_scoped_fields(connection);
    let credential = connection_credential_metadata(store, connection)?;
    apply_connection_defaults(
        connection,
        credential.as_ref().map(|value| value.cred_type()),
    );
    // 已关联凭证的连接不再保留连接级密码：避免两份认证材料并存，
    // 连接时inline 优先会让其中一份永远失效。
    if connection.saved_credential_id().is_some() {
        connection.password = None;
    }
    if protocol == ProtocolKind::Ssh && connection.user.trim().is_empty() {
        return Err("SSH username is required".to_string());
    }
    Ok(())
}

fn connection_credential_metadata(
    store: &Store,
    connection: &ConnectionProfile,
) -> Result<Option<CredentialMetadata>, String> {
    match connection.saved_credential_id() {
        Some(credential_id) if !credential_id.trim().is_empty() => {
            let credential = credential_metadata_by_id_in_store(store, credential_id)?
                .ok_or_else(|| format!("selected credential '{credential_id}' does not exist"))?;
            let protocol = ProtocolKind::from_str(&connection.protocol).ok_or_else(|| {
                format!("unsupported connection protocol '{}'", connection.protocol)
            })?;
            if protocol.requires_password_credential() && credential.cred_type() != "password" {
                return Err(format!(
                    "{} connections can only use saved password credentials",
                    connection.protocol
                ));
            }
            Ok(Some(credential))
        }
        _ => Ok(None),
    }
}

fn normalize_connection_protocol(protocol: &str) -> Result<String, String> {
    normalize_connection_protocol_kind(protocol).map(|protocol| protocol.as_str().to_string())
}

fn normalize_connection_protocol_kind(protocol: &str) -> Result<ProtocolKind, String> {
    ProtocolKind::from_str(protocol)
        .ok_or_else(|| format!("unsupported connection protocol '{}'", protocol.trim()))
}

fn clear_protocol_scoped_fields(connection: &mut ConnectionProfile) {
    let protocol = ProtocolKind::from_str(&connection.protocol);
    if let Some(details) = connection.ssh_details_mut() {
        if protocol != Some(ProtocolKind::Ssh) {
            details.jump_hosts = None;
        }
    }
    if protocol.is_none() {
        match &mut connection.details {
            ConnectionProfileDetails::Ssh(details) => {
                details.auth_method = None;
                details.saved_credential_id = None;
            }
            ConnectionProfileDetails::Telnet(details) => {
                details.auth_method = None;
                details.saved_credential_id = None;
            }
            ConnectionProfileDetails::Serial(details) => {
                details.auth_method = None;
                details.saved_credential_id = None;
            }
            ConnectionProfileDetails::Vnc(details) => {
                details.auth_method = None;
                details.saved_credential_id = None;
            }
            ConnectionProfileDetails::Rdp(details) => {
                details.auth_method = None;
                details.saved_credential_id = None;
            }
        }
    }

    if let Some(details) = connection.serial_details_mut() {
        if protocol != Some(ProtocolKind::Serial) {
            details.baud_rate = None;
            details.serial_quick_auto_baud = None;
            details.data_bits = None;
            details.flow_control = None;
            details.parity = None;
            details.stop_bits = None;
        }
    }

    if let Some(details) = connection.vnc_details_mut() {
        if protocol != Some(ProtocolKind::Vnc) {
            details.view_only = None;
            details.shared = None;
            details.quality = None;
            details.compression = None;
            details.scale_mode = None;
            details.clipboard_sync = None;
            details.resize_session = None;
        }
    }

    if let Some(details) = connection.rdp_details_mut() {
        if protocol != Some(ProtocolKind::Rdp) {
            details.domain = None;
            details.scale_mode = None;
            details.clipboard_sync = None;
            details.resize_session = None;
        }
    }
}

fn apply_connection_defaults(connection: &mut ConnectionProfile, credential_type: Option<&str>) {
    let protocol = ProtocolKind::from_str(&connection.protocol);
    if protocol == Some(ProtocolKind::Serial) {
        if !matches!(connection.details, ConnectionProfileDetails::Serial(_)) {
            connection.details =
                ConnectionProfileDetails::Serial(ConnectionProfileSerialDetails::default());
        }
        if let Some(details) = connection.serial_details_mut() {
            if details.serial_quick_auto_baud.is_none() {
                details.serial_quick_auto_baud = Some(true);
            }
            details.data_bits = Some(details.data_bits.unwrap_or(8));
            details.flow_control = Some(normalize_serial_text_setting(
                details.flow_control.as_deref(),
                "none",
            ));
            details.parity = Some(normalize_serial_text_setting(
                details.parity.as_deref(),
                "none",
            ));
            details.stop_bits = Some(details.stop_bits.unwrap_or(1));
        }
    } else if let Some(details) = connection.serial_details_mut() {
        details.baud_rate = None;
        details.serial_quick_auto_baud = None;
        details.data_bits = None;
        details.flow_control = None;
        details.parity = None;
        details.stop_bits = None;
    }
    if let Some(credential_type) = credential_type {
        match &mut connection.details {
            ConnectionProfileDetails::Ssh(details) => {
                details.auth_method = Some(credential_type.to_string());
            }
            ConnectionProfileDetails::Telnet(details) => {
                details.auth_method = Some(credential_type.to_string());
            }
            ConnectionProfileDetails::Serial(details) => {
                details.auth_method = Some(credential_type.to_string());
            }
            ConnectionProfileDetails::Vnc(details) => {
                details.auth_method = Some(credential_type.to_string());
            }
            ConnectionProfileDetails::Rdp(details) => {
                details.auth_method = Some(credential_type.to_string());
            }
        }
    } else if ProtocolKind::from_str(&connection.protocol)
        .is_some_and(|protocol| protocol.requires_password_credential())
    {
        match &mut connection.details {
            ConnectionProfileDetails::Ssh(details) => {
                details.auth_method = Some("password".to_string());
            }
            ConnectionProfileDetails::Telnet(details) => {
                details.auth_method = Some("password".to_string());
            }
            ConnectionProfileDetails::Serial(details) => {
                details.auth_method = Some("password".to_string());
            }
            ConnectionProfileDetails::Vnc(details) => {
                details.auth_method = Some("password".to_string());
            }
            ConnectionProfileDetails::Rdp(details) => {
                details.auth_method = Some("password".to_string());
            }
        }
    }
    if protocol == Some(ProtocolKind::Vnc) {
        if !matches!(connection.details, ConnectionProfileDetails::Vnc(_)) {
            connection.details =
                ConnectionProfileDetails::Vnc(ConnectionProfileVncDetails::default());
        }
        if let Some(details) = connection.vnc_details_mut() {
            details.view_only = Some(details.view_only.unwrap_or(false));
            details.shared = Some(details.shared.unwrap_or(true));
            details.quality = Some(details.quality.unwrap_or(6).clamp(0, 9));
            details.compression = Some(details.compression.unwrap_or(2).clamp(0, 9));
            details.scale_mode = Some(normalize_desktop_scale_mode(details.scale_mode.as_deref()));
            details.clipboard_sync = Some(details.clipboard_sync.unwrap_or(true));
            details.resize_session = Some(details.resize_session.unwrap_or(false));
            if details.auth_method.is_none() {
                details.auth_method = Some("password".to_string());
            }
        }
    }
    if protocol == Some(ProtocolKind::Rdp) {
        if !matches!(connection.details, ConnectionProfileDetails::Rdp(_)) {
            connection.details =
                ConnectionProfileDetails::Rdp(ConnectionProfileRdpDetails::default());
        }
        if let Some(details) = connection.rdp_details_mut() {
            details.scale_mode = Some(normalize_desktop_scale_mode(details.scale_mode.as_deref()));
            details.clipboard_sync = Some(details.clipboard_sync.unwrap_or(true));
            // 与前端默认值对齐：动态分辨率默认关。
            details.resize_session = Some(details.resize_session.unwrap_or(false));
            if details.auth_method.is_none() {
                details.auth_method = Some("password".to_string());
            }
        }
    }
    // 连接级密码由 normalize_connection_profile 按"是否已关联凭证"决定取舍，
    // 此处不再无条件清空。
}

/// 桌面前端（VNC/RDP）共用的缩放模式归一化：fit（默认）/none/clip。
fn normalize_desktop_scale_mode(value: Option<&str>) -> String {
    match value.map(|raw| raw.trim().to_ascii_lowercase()).as_deref() {
        Some("none") => "none".to_string(),
        Some("clip") => "clip".to_string(),
        _ => "fit".to_string(),
    }
}

fn normalize_serial_text_setting(value: Option<&str>, default: &str) -> String {
    let trimmed = value.unwrap_or(default).trim();
    if trimmed.is_empty() {
        default.to_string()
    } else {
        trimmed.to_ascii_lowercase()
    }
}

fn default_tabs() -> Vec<WorkspaceTab> {
    vec![
        WorkspaceTab { id: "shell" },
        WorkspaceTab { id: "files" },
        WorkspaceTab { id: "sftp" },
    ]
}

impl From<StoredConnectionRecord> for ConnectionListItem {
    fn from(record: StoredConnectionRecord) -> Self {
        flatten_stored_connection(record.id, record.connection)
    }
}

fn flatten_stored_connection(id: String, c: StoredConnection) -> ConnectionListItem {
    let stored_password = c.password.clone();
    let password_prompt_dismissed = c.options.password_prompt_dismissed;
    let (
        auth_method,
        saved_credential_id,
        baud_rate,
        serial_quick_auto_baud,
        data_bits,
        flow_control,
        parity,
        stop_bits,
        jump_hosts,
        vnc_options,
        rdp_options,
    ) = match c.details {
        crate::storage::ConnectionDetails::Ssh(details) => (
            details.auth_method,
            details.saved_credential_id,
            None,
            None,
            None,
            None,
            None,
            None,
            parse_jump_hosts(details.jump_hosts),
            None,
            None,
        ),
        crate::storage::ConnectionDetails::Telnet(details) => (
            details.auth_method,
            details.saved_credential_id,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        ),
        crate::storage::ConnectionDetails::Serial(details) => (
            details.auth_method,
            details.saved_credential_id,
            details.baud_rate.map(|v| {
                if v > 0 {
                    ConnectionBaudRate::Rate(u32::try_from(v).unwrap_or(9600))
                } else {
                    ConnectionBaudRate::Auto("auto".to_string())
                }
            }),
            details.serial_quick_auto_baud,
            details.data_bits.and_then(|v| u8::try_from(v).ok()),
            details.flow_control,
            details.parity,
            details.stop_bits.and_then(|v| u8::try_from(v).ok()),
            None,
            None,
            None,
        ),
        crate::storage::ConnectionDetails::Vnc(details) => (
            details.auth_method,
            details.saved_credential_id,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            Some((
                details.view_only,
                details.shared,
                details.quality,
                details.compression,
                details.scale_mode,
                details.clipboard_sync,
                details.resize_session,
            )),
            None,
        ),
        crate::storage::ConnectionDetails::Rdp(details) => (
            details.auth_method,
            details.saved_credential_id,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            Some((
                details.domain,
                details.scale_mode,
                details.clipboard_sync,
                details.resize_session,
            )),
        ),
    };
    let (
        vnc_view_only,
        vnc_shared,
        vnc_quality,
        vnc_compression,
        vnc_scale_mode,
        vnc_clipboard_sync,
        vnc_resize_session,
    ) = vnc_options.unwrap_or_default();
    let (rdp_domain, rdp_scale_mode, rdp_clipboard_sync, rdp_resize_session) =
        rdp_options.unwrap_or_default();

    ConnectionListItem {
        id,
        name: c.name,
        protocol: c.protocol,
        host: c.host,
        port: c.port,
        user: c.user,
        baud_rate,
        auth_method,
        saved_credential_id,
        password_set: stored_password
            .as_deref()
            .is_some_and(|password| !password.is_empty()),
        password_prompt_dismissed,
        realtime_encoding_detection: c.options.realtime_encoding_detection,
        terminal_highlight_enabled: c.options.terminal_highlight_enabled,
        serial_quick_auto_baud,
        data_bits,
        flow_control,
        parity,
        stop_bits,
        jump_hosts,
        terminal_type: c.options.terminal_type,
        encoding: c.options.encoding,
        backspace_sends: c.options.backspace_sends,
        telnet_enter_sends: c.options.telnet_enter_sends,
        ssh_allow_legacy_algorithms: c.options.ssh_allow_legacy_algorithms,
        terminal_more_prompt_cleanup: c.options.terminal_more_prompt_cleanup,
        runtime_metrics: c.options.runtime_metrics,
        vnc_view_only,
        vnc_shared,
        vnc_quality,
        vnc_compression,
        vnc_scale_mode,
        vnc_clipboard_sync,
        vnc_resize_session,
        rdp_domain,
        rdp_scale_mode,
        rdp_clipboard_sync,
        rdp_resize_session,
    }
}

fn connection_profile_from_stored(
    id: String,
    c: StoredConnection,
) -> Result<ConnectionProfile, String> {
    let item = flatten_stored_connection(id, c.clone());
    // 密文损坏按"未设置密码"降级并告警：连接仍可用，重新编辑即可修复。
    let password = match decrypt_secret(c.password.as_deref()) {
        Ok(value) => value,
        Err(error) => {
            log::warn!(target: "workspace.connections", "failed to decrypt connection password: {error}");
            None
        }
    };
    let options = ConnectionProfileOptions {
        terminal_type: item.terminal_type,
        encoding: item.encoding,
        backspace_sends: item.backspace_sends,
        telnet_enter_sends: item.telnet_enter_sends,
        ssh_allow_legacy_algorithms: item.ssh_allow_legacy_algorithms,
        realtime_encoding_detection: item.realtime_encoding_detection,
        terminal_highlight_enabled: item.terminal_highlight_enabled,
        terminal_more_prompt_cleanup: item.terminal_more_prompt_cleanup,
        runtime_metrics: item.runtime_metrics,
        password_prompt_dismissed: item.password_prompt_dismissed,
    };
    let details = match item.protocol.as_str() {
        "ssh" => ConnectionProfileDetails::Ssh(ConnectionProfileSshDetails {
            auth_method: item.auth_method,
            saved_credential_id: item.saved_credential_id,
            jump_hosts: item.jump_hosts,
        }),
        "serial" => ConnectionProfileDetails::Serial(ConnectionProfileSerialDetails {
            auth_method: item.auth_method,
            saved_credential_id: item.saved_credential_id,
            baud_rate: item.baud_rate,
            serial_quick_auto_baud: item.serial_quick_auto_baud,
            data_bits: item.data_bits,
            flow_control: item.flow_control,
            parity: item.parity,
            stop_bits: item.stop_bits,
        }),
        "vnc" => ConnectionProfileDetails::Vnc(ConnectionProfileVncDetails {
            auth_method: item.auth_method,
            saved_credential_id: item.saved_credential_id,
            view_only: item.vnc_view_only,
            shared: item.vnc_shared,
            quality: item.vnc_quality,
            compression: item.vnc_compression,
            scale_mode: item.vnc_scale_mode,
            clipboard_sync: item.vnc_clipboard_sync,
            resize_session: item.vnc_resize_session,
        }),
        // 必须显式列出 Rdp 臂：落到 `_`（Telnet）会静默丢失 domain/scale 等字段。
        "rdp" => ConnectionProfileDetails::Rdp(ConnectionProfileRdpDetails {
            auth_method: item.auth_method,
            saved_credential_id: item.saved_credential_id,
            domain: item.rdp_domain,
            scale_mode: item.rdp_scale_mode,
            clipboard_sync: item.rdp_clipboard_sync,
            resize_session: item.rdp_resize_session,
        }),
        _ => ConnectionProfileDetails::Telnet(ConnectionProfileTelnetDetails {
            auth_method: item.auth_method,
            saved_credential_id: item.saved_credential_id,
        }),
    };
    Ok(ConnectionProfile {
        id: item.id,
        protocol: item.protocol,
        port: item.port,
        name: item.name,
        host: item.host,
        user: item.user,
        options,
        details,
        clear_password: false,
        password,
    })
}

impl TryFrom<&ConnectionProfile> for StoredConnection {
    type Error = String;

    fn try_from(c: &ConnectionProfile) -> Result<Self, String> {
        let options = ConnectionOptions {
            terminal_type: c.options.terminal_type.clone(),
            encoding: c.options.encoding.clone(),
            backspace_sends: c.options.backspace_sends.clone(),
            telnet_enter_sends: c.options.telnet_enter_sends.clone(),
            ssh_allow_legacy_algorithms: c.options.ssh_allow_legacy_algorithms,
            realtime_encoding_detection: c.options.realtime_encoding_detection,
            terminal_highlight_enabled: c.options.terminal_highlight_enabled,
            terminal_more_prompt_cleanup: c.options.terminal_more_prompt_cleanup,
            runtime_metrics: c.options.runtime_metrics,
            password_prompt_dismissed: c.options.password_prompt_dismissed,
        };

        let details = match c.protocol.as_str() {
            "ssh" => crate::storage::ConnectionDetails::Ssh(crate::storage::SshConnectionDetails {
                auth_method: c.auth_method().map(str::to_string),
                saved_credential_id: c.saved_credential_id().map(str::to_string),
                jump_hosts: serialize_jump_hosts(c.jump_hosts())?,
            }),
            "telnet" => {
                crate::storage::ConnectionDetails::Telnet(crate::storage::TelnetConnectionDetails {
                    auth_method: c.auth_method().map(str::to_string),
                    saved_credential_id: c.saved_credential_id().map(str::to_string),
                })
            }
            "serial" => {
                crate::storage::ConnectionDetails::Serial(crate::storage::SerialConnectionDetails {
                    auth_method: c.auth_method().map(str::to_string),
                    saved_credential_id: c.saved_credential_id().map(str::to_string),
                    baud_rate: c.baud_rate().map(|v| match v {
                        ConnectionBaudRate::Rate(r) => i64::from(*r),
                        ConnectionBaudRate::Auto(_) => 0,
                    }),
                    serial_quick_auto_baud: c.serial_quick_auto_baud(),
                    data_bits: c.data_bits().map(i64::from),
                    flow_control: c.flow_control().map(str::to_string),
                    parity: c.parity().map(str::to_string),
                    stop_bits: c.stop_bits().map(i64::from),
                })
            }
            "vnc" => {
                let vnc = c.vnc_details();
                crate::storage::ConnectionDetails::Vnc(crate::storage::VncConnectionDetails {
                    auth_method: c.auth_method().map(str::to_string),
                    saved_credential_id: c.saved_credential_id().map(str::to_string),
                    view_only: vnc.and_then(|details| details.view_only),
                    shared: vnc.and_then(|details| details.shared),
                    quality: vnc.and_then(|details| details.quality),
                    compression: vnc.and_then(|details| details.compression),
                    scale_mode: vnc.and_then(|details| details.scale_mode.clone()),
                    clipboard_sync: vnc.and_then(|details| details.clipboard_sync),
                    resize_session: vnc.and_then(|details| details.resize_session),
                })
            }
            // 必须显式列出 Rdp 臂：`_` 会静默把 RDP 配置写成 Telnet details。
            "rdp" => {
                let rdp = c.rdp_details();
                crate::storage::ConnectionDetails::Rdp(crate::storage::RdpConnectionDetails {
                    auth_method: c.auth_method().map(str::to_string),
                    saved_credential_id: c.saved_credential_id().map(str::to_string),
                    domain: rdp.and_then(|details| details.domain.clone()),
                    scale_mode: rdp.and_then(|details| details.scale_mode.clone()),
                    clipboard_sync: rdp.and_then(|details| details.clipboard_sync),
                    resize_session: rdp.and_then(|details| details.resize_session),
                })
            }
            _ => {
                crate::storage::ConnectionDetails::Telnet(crate::storage::TelnetConnectionDetails {
                    auth_method: None,
                    saved_credential_id: None,
                })
            }
        };

        Ok(Self {
            protocol: c.protocol.clone(),
            port: c.port.clone(),
            name: c.name.clone(),
            host: c.host.clone(),
            user: c.user.clone(),
            options,
            details,
            password: c.password.as_deref().map(encrypt_secret).transpose()?,
        })
    }
}

fn parse_jump_hosts(jump_hosts: Option<String>) -> Option<Vec<JumpHostHop>> {
    if let Some(raw) = jump_hosts {
        if let Ok(parsed) = serde_json::from_str::<Vec<JumpHostHop>>(&raw) {
            let cleaned = parsed
                .into_iter()
                .map(|hop| JumpHostHop {
                    connection_id: hop
                        .connection_id
                        .map(|v| v.trim().to_string())
                        .filter(|v| !v.is_empty()),
                    host: hop.host.trim().to_string(),
                    port: hop
                        .port
                        .map(|v| v.trim().to_string())
                        .filter(|v| !v.is_empty()),
                    user: hop
                        .user
                        .map(|v| v.trim().to_string())
                        .filter(|v| !v.is_empty()),
                    auth_method: hop
                        .auth_method
                        .map(|v| v.trim().to_string())
                        .filter(|v| !v.is_empty()),
                    saved_credential_id: hop
                        .saved_credential_id
                        .map(|v| v.trim().to_string())
                        .filter(|v| !v.is_empty()),
                    // 密码不做任何修剪，密文损坏按未设置处理（连接仍可用）。
                    password: decrypt_hop_password(hop.password),
                    private_key: decrypt_hop_password(hop.private_key),
                    key_passphrase: decrypt_hop_password(hop.key_passphrase),
                })
                .filter(|hop| hop.connection_id.is_some() || !hop.host.is_empty())
                .collect::<Vec<_>>();
            if !cleaned.is_empty() {
                return Some(cleaned);
            }
        }
    }
    None
}

fn serialize_jump_hosts(jump_hosts: Option<&Vec<JumpHostHop>>) -> Result<Option<String>, String> {
    let Some(hops) = jump_hosts else {
        return Ok(None);
    };
    let cleaned = hops
        .iter()
        .map(|hop| -> Result<JumpHostHop, String> {
            Ok(JumpHostHop {
                connection_id: hop
                    .connection_id
                    .as_ref()
                    .map(|v| v.trim().to_string())
                    .filter(|v| !v.is_empty()),
                host: hop.host.trim().to_string(),
                port: hop
                    .port
                    .as_ref()
                    .map(|v| v.trim().to_string())
                    .filter(|v| !v.is_empty()),
                user: hop
                    .user
                    .as_ref()
                    .map(|v| v.trim().to_string())
                    .filter(|v| !v.is_empty()),
                auth_method: hop
                    .auth_method
                    .as_ref()
                    .map(|v| v.trim().to_string())
                    .filter(|v| !v.is_empty()),
                saved_credential_id: hop
                    .saved_credential_id
                    .as_ref()
                    .map(|v| v.trim().to_string())
                    .filter(|v| !v.is_empty()),
                // 密码原样加密入库（含空串）：空密码跳板机免登。
                password: hop.password.as_deref().map(encrypt_secret).transpose()?,
                private_key: hop.private_key.as_deref().map(encrypt_secret).transpose()?,
                key_passphrase: hop
                    .key_passphrase
                    .as_deref()
                    .map(encrypt_secret)
                    .transpose()?,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let cleaned = cleaned
        .into_iter()
        .filter(|hop| hop.connection_id.is_some() || !hop.host.is_empty())
        .collect::<Vec<_>>();
    if cleaned.is_empty() {
        Ok(None)
    } else {
        Ok(serde_json::to_string(&cleaned).ok())
    }
}

fn decrypt_hop_password(password: Option<String>) -> Option<String> {
    let password = password.as_deref()?;
    match decrypt_secret(Some(password)) {
        Ok(value) => value,
        Err(error) => {
            log::warn!(target: "workspace.connections", "failed to decrypt jump host password: {error}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        connection_profile_from_stored, merge_connection_password_update, ConnectionListItem,
        ConnectionProfile, StoredConnection, StoredConnectionRecord,
    };
    use crate::storage::{ConnectionDetails, ConnectionOptions, TelnetConnectionDetails};

    fn stored_connection() -> StoredConnection {
        StoredConnection {
            protocol: "telnet".to_string(),
            port: Some("23".to_string()),
            name: "legacy switch".to_string(),
            host: "10.0.0.1".to_string(),
            user: String::new(),
            options: ConnectionOptions {
                terminal_type: Some("vt100".to_string()),
                encoding: None,
                backspace_sends: None,
                telnet_enter_sends: None,
                ssh_allow_legacy_algorithms: Some(true),
                realtime_encoding_detection: Some(false),
                terminal_highlight_enabled: Some(true),
                terminal_more_prompt_cleanup: Some(true),
                runtime_metrics: None,
                password_prompt_dismissed: None,
            },
            details: ConnectionDetails::Telnet(TelnetConnectionDetails {
                auth_method: Some("password".to_string()),
                saved_credential_id: None,
            }),
            password: None,
        }
    }

    #[test]
    fn connection_list_item_includes_more_prompt_cleanup_flag() {
        let item = ConnectionListItem::from(StoredConnectionRecord {
            id: "conn-1".to_string(),
            connection: stored_connection(),
        });

        assert_eq!(item.terminal_more_prompt_cleanup, Some(true));
        assert_eq!(item.realtime_encoding_detection, Some(false));
    }

    #[test]
    fn connection_list_item_reports_password_set_only_for_non_empty_password() {
        let mut stored = stored_connection();
        stored.password = Some("ciphertext".to_string());
        let item = ConnectionListItem::from(StoredConnectionRecord {
            id: "conn-1".to_string(),
            connection: stored,
        });
        assert!(item.password_set);

        let mut stored = stored_connection();
        stored.password = Some(String::new());
        let item = ConnectionListItem::from(StoredConnectionRecord {
            id: "conn-1".to_string(),
            connection: stored,
        });
        assert!(!item.password_set);
    }

    #[test]
    fn legacy_ssh_algorithm_flag_round_trips_through_workspace_profile() {
        let profile = connection_profile_from_stored("conn-1".to_string(), stored_connection())
            .expect("profile from stored");
        assert_eq!(profile.options.ssh_allow_legacy_algorithms, Some(true));
        let stored = StoredConnection::try_from(&profile).expect("stored from profile");
        assert_eq!(stored.options.ssh_allow_legacy_algorithms, Some(true));
    }

    fn profile_with_password(password: Option<&str>, dismissed: Option<bool>) -> ConnectionProfile {
        let mut profile = connection_profile_from_stored("conn-1".to_string(), stored_connection())
            .expect("profile from stored");
        profile.password = password.map(str::to_string);
        profile.options.password_prompt_dismissed = dismissed;
        profile
    }

    #[test]
    fn password_update_absent_fields_preserve_previous_state() {
        let previous = profile_with_password(Some("old"), Some(true));
        let mut next = profile_with_password(None, None);
        merge_connection_password_update(&mut next, &previous);
        assert_eq!(next.password.as_deref(), Some("old"));
        assert_eq!(next.options.password_prompt_dismissed, Some(true));
    }

    #[test]
    fn password_change_resets_save_prompt_dismissal() {
        let previous = profile_with_password(Some("old"), Some(true));
        let mut next = profile_with_password(Some("new"), None);
        merge_connection_password_update(&mut next, &previous);
        assert_eq!(next.password.as_deref(), Some("new"));
        assert_eq!(next.options.password_prompt_dismissed, None);
    }

    #[test]
    fn clearing_and_explicit_empty_are_distinct() {
        let previous = profile_with_password(Some("old"), Some(true));
        let mut next = profile_with_password(Some(""), None);
        merge_connection_password_update(&mut next, &previous);
        assert_eq!(next.password.as_deref(), Some(""));
        next.clear_password = true;
        merge_connection_password_update(&mut next, &previous);
        assert_eq!(next.password, None);
        assert_eq!(next.options.password_prompt_dismissed, None);
    }

    #[test]
    fn unchanged_password_keeps_dismissal() {
        let previous = profile_with_password(Some("same"), Some(true));
        let mut next = profile_with_password(Some("same"), None);
        merge_connection_password_update(&mut next, &previous);
        assert_eq!(next.password.as_deref(), Some("same"));
        assert_eq!(next.options.password_prompt_dismissed, Some(true));
    }
}
