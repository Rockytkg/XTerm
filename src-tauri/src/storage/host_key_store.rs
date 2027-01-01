use redb::ReadableTable;

use super::schema::HOST_KEYS;
use super::Store;

pub(super) fn host_key_connection_key(connection_id: &str) -> String {
    connection_id.trim().to_string()
}

impl Store {
    pub fn host_key(&self, connection_id: &str) -> Result<Option<String>, String> {
        let key = host_key_connection_key(connection_id);
        if key.is_empty() {
            return Ok(None);
        }
        self.with_read_table(HOST_KEYS, "SSH host keys", |table| {
            table
                .get(key.as_str())
                .map_err(|error| format!("failed to read SSH host key: {error}"))?
                .map(|value| {
                    String::from_utf8(value.value().to_vec())
                        .map_err(|error| format!("failed to decode SSH host key: {error}"))
                })
                .transpose()
        })
    }

    pub fn upsert_host_key(&self, connection_id: &str, fingerprint: &str) -> Result<(), String> {
        let key = host_key_connection_key(connection_id);
        if key.is_empty() {
            return Err("SSH host key connection id is required".to_string());
        }
        self.with_write_table(HOST_KEYS, "SSH host key save", |table| {
            table
                .insert(key.as_str(), fingerprint.as_bytes())
                .map_err(|error| format!("failed to save SSH host key: {error}"))?;
            Ok(())
        })
    }

    pub fn delete_host_key(&self, connection_id: &str) -> Result<bool, String> {
        let key = host_key_connection_key(connection_id);
        if key.is_empty() {
            return Ok(false);
        }
        self.with_write_table(HOST_KEYS, "SSH host key delete", |table| {
            table
                .remove(key.as_str())
                .map(|removed| removed.is_some())
                .map_err(|error| format!("failed to delete SSH host key: {error}"))
        })
    }
}
