use redb::ReadableTable;
use serde::{Deserialize, Serialize};

use super::host_key_store::host_key_connection_key;
use super::schema::{decode_record, encode_record, CONNECTIONS, HOST_KEYS};
use super::{resolve_reordered_ids, Store, StoredConnection, StoredConnectionRecord};
use crate::logging;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct StoredConnectionEntry {
    pub(super) position: i64,
    pub(super) connection: StoredConnection,
}

pub(super) fn decode_connection_entry(
    id: &str,
    bytes: &[u8],
) -> Result<StoredConnectionEntry, String> {
    let entry: StoredConnectionEntry = decode_record(&format!("connection '{id}'"), bytes)?;
    use super::models::ConnectionDetails;
    let expected = match &entry.connection.details {
        ConnectionDetails::Ssh(_) => "ssh",
        ConnectionDetails::Telnet(_) => "telnet",
        ConnectionDetails::Serial(_) => "serial",
        ConnectionDetails::Vnc(_) => "vnc",
        ConnectionDetails::Rdp(_) => "rdp",
    };
    if entry.connection.protocol != expected {
        return Err(format!(
            "connection '{id}' has inconsistent protocol details"
        ));
    }
    Ok(entry)
}

impl Store {
    pub fn connections(&self) -> Result<Vec<StoredConnectionRecord>, String> {
        logging::event("storage.connection_store", "connections.list").debug();
        let mut entries = self.with_read_table(CONNECTIONS, "connections", |table| {
            let mut entries = Vec::new();
            for row in table
                .iter()
                .map_err(|error| format!("failed to iterate connections: {error}"))?
            {
                let (key, value) =
                    row.map_err(|error| format!("failed to read connection row: {error}"))?;
                let id = key.value().to_string();
                match decode_connection_entry(&id, value.value()) {
                    Ok(entry) => entries.push((id, entry)),
                    // 单条记录无法解码（新版写入的未知协议、手工修改或数据损坏）时跳过并告警，
                    // 不能让整表读取失败而隐藏所有其它连接。
                    Err(error) => {
                        logging::event("storage.connection_store", "connections.record.skipped")
                            .field("connection_id", &id)
                            .field("error", &error)
                            .warn();
                    }
                }
            }
            Ok(entries)
        })?;
        entries.sort_by(|a, b| {
            a.1.position
                .cmp(&b.1.position)
                .then_with(|| {
                    a.1.connection
                        .name
                        .to_ascii_lowercase()
                        .cmp(&b.1.connection.name.to_ascii_lowercase())
                })
                .then_with(|| a.0.cmp(&b.0))
        });
        let results = entries
            .into_iter()
            .map(|(id, entry)| StoredConnectionRecord {
                id,
                connection: entry.connection,
            })
            .collect::<Vec<_>>();
        logging::event("storage.connection_store", "connections.list.success")
            .field("count", results.len())
            .debug();
        Ok(results)
    }

    pub fn connection_by_id(&self, id: &str) -> Result<Option<StoredConnection>, String> {
        logging::event("storage.connection_store", "connection.get")
            .field("connection_id", id)
            .debug();
        let result = self.with_read_table(CONNECTIONS, "connections", |table| {
            table
                .get(id)
                .map_err(|error| format!("failed to read connection '{id}': {error}"))?
                .map(|value| {
                    decode_connection_entry(id, value.value()).map(|entry| entry.connection)
                })
                .transpose()
        })?;
        logging::event("storage.connection_store", "connection.get.success")
            .field("connection_id", id)
            .field("found", result.is_some())
            .debug();
        Ok(result)
    }

    pub fn insert_connection(&self, id: &str, c: &StoredConnection) -> Result<(), String> {
        logging::event("storage.connection_store", "connection.insert")
            .field("connection_id", id)
            .field("protocol", &c.protocol)
            .info();
        let result = self.with_write_table(CONNECTIONS, "connection insert", |table| {
            if table
                .get(id)
                .map_err(|error| format!("failed to check connection '{id}': {error}"))?
                .is_some()
            {
                return Err(format!("connection '{id}' already exists"));
            }
            let mut next_position = 0;
            for row in table
                .iter()
                .map_err(|error| format!("failed to iterate connections: {error}"))?
            {
                let (key, value) =
                    row.map_err(|error| format!("failed to read connection row: {error}"))?;
                // 无法解码的行（见 connections()）不参与 position 计算；
                // position 相同时回退按名称/id 排序。
                if let Ok(entry) = decode_connection_entry(key.value(), value.value()) {
                    next_position = next_position.max(entry.position + 1);
                }
            }
            let entry = StoredConnectionEntry {
                position: next_position,
                connection: c.clone(),
            };
            let bytes = encode_record(&format!("connection '{id}'"), &entry)?;
            table
                .insert(id, bytes.as_slice())
                .map_err(|error| format!("failed to insert connection '{id}': {error}"))?;
            Ok(())
        });
        if let Err(error) = &result {
            logging::event("storage.connection_store", "connection.insert.failed")
                .field("connection_id", id)
                .field("error", error)
                .error();
        }
        result
    }

    pub fn update_connection(&self, id: &str, c: &StoredConnection) -> Result<bool, String> {
        logging::event("storage.connection_store", "connection.update")
            .field("connection_id", id)
            .field("protocol", &c.protocol)
            .info();
        let updated = self.with_write_table(CONNECTIONS, "connection update", |table| {
            let current = table
                .get(id)
                .map_err(|error| format!("failed to read connection '{id}': {error}"))?
                .map(|existing| decode_connection_entry(id, existing.value()))
                .transpose()?;
            match current {
                None => Ok(false),
                Some(current) => {
                    let entry = StoredConnectionEntry {
                        position: current.position,
                        connection: c.clone(),
                    };
                    let bytes = encode_record(&format!("connection '{id}'"), &entry)?;
                    table
                        .insert(id, bytes.as_slice())
                        .map_err(|error| format!("failed to update connection '{id}': {error}"))?;
                    Ok(true)
                }
            }
        });
        let updated = match updated {
            Ok(updated) => updated,
            Err(error) => {
                logging::event("storage.connection_store", "connection.update.failed")
                    .field("connection_id", id)
                    .field("error", &error)
                    .error();
                return Err(error);
            }
        };
        logging::event("storage.connection_store", "connection.update.success")
            .field("connection_id", id)
            .field("updated", updated)
            .debug();
        Ok(updated)
    }

    pub fn reorder_connections(&self, ordered_ids: &[String]) -> Result<(), String> {
        logging::event("storage.connection_store", "connection.reorder")
            .field("count", ordered_ids.len())
            .info();
        let existing_ids = self
            .connections()?
            .into_iter()
            .map(|connection| connection.id)
            .collect::<Vec<_>>();
        let reordered = resolve_reordered_ids(&existing_ids, ordered_ids, "connection")?;

        self.with_write_table(CONNECTIONS, "connection reorder", |table| {
            for (index, id) in reordered.iter().enumerate() {
                let Some(mut entry) = table
                    .get(id.as_str())
                    .map_err(|error| format!("failed to read connection '{id}': {error}"))?
                    .map(|current| decode_connection_entry(id, current.value()))
                    .transpose()?
                else {
                    return Err(format!("connection '{id}' not found"));
                };
                entry.position = index as i64;
                let bytes = encode_record(&format!("connection '{id}'"), &entry)?;
                table
                    .insert(id.as_str(), bytes.as_slice())
                    .map_err(|error| format!("failed to reorder connection '{id}': {error}"))?;
            }
            Ok(())
        })?;
        logging::event("storage.connection_store", "connection.reorder.success")
            .field("count", reordered.len())
            .debug();
        Ok(())
    }

    pub fn delete_connection_and_host_key(&self, id: &str) -> Result<bool, String> {
        logging::event("storage.connection_store", "connection.delete")
            .field("connection_id", id)
            .warn();
        let write_txn = self
            .database
            .begin_write()
            .map_err(|error| format!("failed to start connection delete transaction: {error}"))?;
        let deleted = {
            let mut table = write_txn
                .open_table(CONNECTIONS)
                .map_err(|error| format!("failed to open connections table: {error}"))?;
            let removed = table
                .remove(id)
                .map_err(|error| format!("failed to delete connection '{id}': {error}"))?;
            removed.is_some()
        };
        let host_key = host_key_connection_key(id);
        if !host_key.is_empty() {
            let mut table = write_txn
                .open_table(HOST_KEYS)
                .map_err(|error| format!("failed to open SSH host keys table: {error}"))?;
            table
                .remove(host_key.as_str())
                .map_err(|error| format!("failed to delete SSH host key: {error}"))?;
        }
        write_txn
            .commit()
            .map_err(|error| format!("failed to commit connection delete: {error}"))?;
        logging::event("storage.connection_store", "connection.delete.success")
            .field("connection_id", id)
            .field("deleted", deleted)
            .debug();
        Ok(deleted)
    }
}
