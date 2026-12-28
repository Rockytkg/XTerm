use std::{net::SocketAddr, path::PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::{
    logging, network_interface::validate_bind_ip, storage::repository::SettingsRepository,
};

pub(crate) const FILE_TRANSFER_EVENT: &str = "file-transfer";
pub(crate) const FILE_SERVICE_CONFIG_EVENT: &str = "file-service-config";
pub(crate) const DEFAULT_TFTP_PORT: u16 = 69;
pub(crate) const FILE_SERVICE_BIND_IP_KEY: &str = "fileServiceBindIp";
pub(crate) const DEFAULT_SFTP_PORT: u16 = 22;
pub(crate) const DEFAULT_FTP_PORT: u16 = 21;
pub(crate) const DEFAULT_FTP_PASSIVE_START: u16 = 50000;
pub(crate) const DEFAULT_FTP_PASSIVE_END: u16 = 50100;
pub(crate) const FILE_SERVICE_PROTOCOL_KEY: &str = "fileServiceProtocol";
pub(crate) const FILE_SERVICE_SHARED_DIR_KEY: &str = "fileServiceSharedDir";
pub(crate) const FILE_SERVICE_USERNAME_KEY: &str = "fileServiceUsername";

/// Listen ports are fixed to the protocol defaults (TFTP 69, FTP 21,
/// SFTP 22); Linux binds privileged listeners through the elevation helper.
pub(crate) fn default_port(protocol: &str) -> u16 {
    match protocol {
        "ftp" => DEFAULT_FTP_PORT,
        "sftp" => DEFAULT_SFTP_PORT,
        _ => DEFAULT_TFTP_PORT,
    }
}

#[derive(Clone, Debug)]
pub(crate) struct FileServiceConfig {
    pub protocol: String,
    pub bind_ip: String,
    pub port: u16,
    pub shared_dir: String,
    pub username: String,
    pub password: String,
    pub running: bool,
}

/// Frontend-facing view of the file service configuration. Identical to
/// [`FileServiceConfig`] but without the password: the secret never leaves
/// the backend, the frontend only learns whether a non-default password is
/// configured via `passwordSet`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileServicePublicConfig {
    pub protocol: String,
    pub bind_ip: String,
    pub port: u16,
    pub shared_dir: String,
    pub username: String,
    pub password_set: bool,
    pub running: bool,
}

impl From<FileServiceConfig> for FileServicePublicConfig {
    fn from(config: FileServiceConfig) -> Self {
        Self {
            protocol: config.protocol,
            bind_ip: config.bind_ip,
            port: config.port,
            shared_dir: config.shared_dir,
            username: config.username,
            password_set: super::password::is_explicit_password(&config.password),
            running: config.running,
        }
    }
}

#[cfg(test)]
impl Default for FileServiceConfig {
    fn default() -> Self {
        Self {
            protocol: "tftp".to_string(),
            bind_ip: crate::network_interface::DEFAULT_WILDCARD_BIND_IP.to_string(),
            port: DEFAULT_TFTP_PORT,
            shared_dir: default_shared_dir(),
            username: "admin".to_string(),
            password: super::password::DEFAULT_FILE_SERVICE_PASSWORD.to_string(),
            running: false,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileTransferEvent {
    pub transfer_id: String,
    pub direction: String,
    pub name: String,
    pub peer: String,
    pub transferred: u64,
    pub total: u64,
    pub started_at_ms: u128,
    pub updated_at_ms: u128,
    pub done: bool,
    pub error: Option<String>,
}

/// Reads a single setting, logging a read failure (key only, never the
/// value) and returning `None` so the caller falls back to its default.
fn setting_value_or(store: &impl SettingsRepository, key: &str) -> Option<String> {
    match store.setting_value(key) {
        Ok(value) => value,
        Err(error) => {
            log::warn!(
                target: "file_service.settings",
                "failed to read setting '{key}': {error}; falling back to default"
            );
            None
        }
    }
}

impl FileServiceConfig {
    pub(crate) fn from_store(store: &impl SettingsRepository) -> Self {
        let bind_ip = crate::network_interface::load_bind_ip(store, FILE_SERVICE_BIND_IP_KEY);
        let protocol = setting_value_or(store, FILE_SERVICE_PROTOCOL_KEY)
            .filter(|value| value == "tftp" || value == "ftp" || value == "sftp")
            .unwrap_or_else(|| "tftp".to_string());
        let username = setting_value_or(store, FILE_SERVICE_USERNAME_KEY)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "admin".to_string());
        // keyring 读取走 Secret Service D-Bus，窗口创建前的同步阶段不阻塞；
        // 真实口令由 FileServiceService::ensure_password_loaded 按需加载回填。
        let password = super::password::DEFAULT_FILE_SERVICE_PASSWORD.to_string();
        let shared_dir = setting_value_or(store, FILE_SERVICE_SHARED_DIR_KEY)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(default_shared_dir);
        let port = default_port(&protocol);
        Self {
            protocol,
            bind_ip,
            port,
            shared_dir,
            username,
            password,
            running: false,
        }
    }

    pub(super) fn persist(&self, store: &impl SettingsRepository) -> Result<(), String> {
        store.set_settings(&[
            (FILE_SERVICE_BIND_IP_KEY, &self.bind_ip),
            (FILE_SERVICE_PROTOCOL_KEY, &self.protocol),
            (FILE_SERVICE_SHARED_DIR_KEY, &self.shared_dir),
            (FILE_SERVICE_USERNAME_KEY, &self.username),
        ])
    }
}

fn default_shared_dir() -> String {
    std::env::current_dir()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default()
}

pub(super) async fn prepare_service(
    config: &FileServiceConfig,
) -> Result<(PathBuf, SocketAddr), String> {
    let address = SocketAddr::new(validate_bind_ip(&config.bind_ip)?, config.port);
    if config.protocol != "tftp" && config.username.trim().is_empty() {
        return Err(format!(
            "{} username is required.",
            config.protocol.to_ascii_uppercase()
        ));
    }
    if config.shared_dir.trim().is_empty() {
        return Err("Choose a shared directory before starting the file service.".to_string());
    }
    let root = tokio::fs::canonicalize(&config.shared_dir)
        .await
        .map_err(|e| format!("failed to resolve shared directory: {e}"))?;
    let metadata = tokio::fs::metadata(&root)
        .await
        .map_err(|error| format!("failed to read shared directory: {error}"))?;
    if !metadata.is_dir() {
        return Err("The shared path is not a directory.".to_string());
    }
    Ok((root, address))
}

pub(crate) fn emit_file_transfer(app: &AppHandle, event: &FileTransferEvent) {
    if let Err(error) = app.emit(FILE_TRANSFER_EVENT, event) {
        logging::event("file_service.events", "file_service.transfer.emit_failed")
            .field("error", error)
            .warn();
    }
}

pub(crate) fn emit_file_service_config(app: &AppHandle, public: FileServicePublicConfig) {
    if let Err(error) = app.emit(FILE_SERVICE_CONFIG_EVENT, public) {
        logging::event("file_service.events", "file_service.config.emit_failed")
            .field("error", error)
            .warn();
    }
}

#[cfg(test)]
mod tests {
    use super::{prepare_service, FileServiceConfig, FileServicePublicConfig};

    #[test]
    fn public_config_never_serializes_the_password() {
        let config = FileServiceConfig {
            password: "s3cret".to_string(),
            running: true,
            ..Default::default()
        };

        let public = FileServicePublicConfig::from(config.clone());
        let raw = serde_json::to_value(&public).expect("public config should serialize");

        assert!(raw.get("password").is_none());
        assert!(raw.get("passwordSet").is_some());
        assert_eq!(raw["passwordSet"], true);
        assert_eq!(raw["running"], true);
        assert_eq!(raw["protocol"], config.protocol);
    }

    #[test]
    fn default_password_is_reported_as_not_set() {
        let config = FileServiceConfig::default();
        let public = FileServicePublicConfig::from(config);
        assert!(!public.password_set);
    }

    #[tokio::test]
    async fn only_authenticated_protocols_require_a_username() {
        let mut config = FileServiceConfig {
            username: "  ".into(),
            ..Default::default()
        };
        assert!(prepare_service(&config).await.is_ok());
        for protocol in ["ftp", "sftp"] {
            config.protocol = protocol.into();
            assert!(prepare_service(&config)
                .await
                .unwrap_err()
                .contains("username"));
        }
    }
}
