use super::{
    connection_store::decode_connection_entry,
    schema::{CONNECTIONS, CREDENTIALS, SETTINGS},
    settings::PREFERENCE_KEYS,
    Resource, Store, StoredCredential,
};
use redb::{ReadableTable, TableDefinition};
use serde_json::{json, Value};
use std::collections::HashSet;

type Failure = Box<dyn std::error::Error>;

fn normalize_keys(value: &mut Value) -> Result<(), Failure> {
    let obj = value.as_object_mut().ok_or("Expected a record")?;
    for key in obj
        .keys()
        .filter(|k| k.bytes().any(|c| c.is_ascii_uppercase()))
        .cloned()
        .collect::<Vec<_>>()
    {
        let mut snake = String::new();
        for c in key.chars() {
            if c.is_ascii_uppercase() {
                snake.push('_');
            }
            snake.push(c.to_ascii_lowercase());
        }
        let field = obj.remove(&key).unwrap();
        obj.entry(snake).or_insert(field);
    }
    Ok(())
}

fn connection(id: &str, mut row: Value) -> Result<Value, Failure> {
    if row.get("connection").is_none() {
        row = json!({"position":row.get("position"),"connection":row});
    }
    if row["position"].is_null() {
        row["position"] = json!(0);
    }
    let c = &mut row["connection"];
    normalize_keys(c)?;
    for key in ["name", "host", "user"] {
        if c[key].is_null() {
            c[key] = json!("");
        }
    }
    if c["port"].is_number() {
        c["port"] = json!(c["port"].to_string());
    }
    // 旧版字段平铺在连接上，由当前类型选取各协议实际使用的字段。
    let mut flat = c.clone();
    for key in ["options", "details"] {
        flat.as_object_mut().unwrap().remove(key);
    }
    for group in ["options", "details"] {
        if c[group].is_null() {
            c[group] = json!({});
        }
        normalize_keys(&mut c[group])?;
        for (key, value) in flat.as_object().unwrap() {
            c[group]
                .as_object_mut()
                .unwrap()
                .entry(key.clone())
                .or_insert_with(|| value.clone());
        }
    }
    let details = &mut c["details"];
    for key in [
        "baud_rate",
        "data_bits",
        "stop_bits",
        "quality",
        "compression",
    ] {
        if let Some(n) = details[key].as_str() {
            details[key] = json!(n.parse::<i64>()?);
        }
    }
    if let Some(raw) = details["jump_hosts"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
    {
        let hops: Vec<crate::workspace::JumpHostHop> = serde_json::from_str(raw)?;
        details["jump_hosts"] = json!(serde_json::to_string(&hops)?);
    }
    let entry = decode_connection_entry(id, &serde_json::to_vec(&row)?)?;
    Ok(serde_json::to_value(entry)?)
}

fn credential(_: &str, mut row: Value) -> Result<Value, Failure> {
    normalize_keys(&mut row)?;
    if row["name"].is_null() {
        row["name"] = row["username"].take();
    }
    Ok(serde_json::to_value(serde_json::from_value::<
        StoredCredential,
    >(row)?)?)
}

fn rewrite(
    tx: &redb::WriteTransaction,
    def: TableDefinition<&str, &[u8]>,
    convert: fn(&str, Value) -> Result<Value, Failure>,
) -> Result<(), Failure> {
    let mut table = tx.open_table(def)?;
    let mut changes = Vec::new();
    for item in table.iter()? {
        let (key, value) = item?;
        let old: Value = serde_json::from_slice(value.value())?;
        let next = convert(key.value(), old.clone())
            .map_err(|_| format!("Cannot migrate record {}", key.value()))?;
        if next != old {
            changes.push((key.value().to_owned(), serde_json::to_vec(&next)?));
        }
    }
    for (key, value) in changes {
        table.insert(key.as_str(), value.as_slice())?;
    }
    Ok(())
}

fn retain_fields(row: &mut Value, fields: &[&str]) -> Result<(), Failure> {
    row.as_object_mut()
        .ok_or("Invalid object")?
        .retain(|k, _| fields.contains(&k.as_str()));
    Ok(())
}

fn merge(resource: Resource, current: &str, legacy: &str) -> Result<Option<String>, Failure> {
    let existing: Vec<Value> = serde_json::from_str(current)?;
    let mut rows = Vec::new();
    let mut ids = HashSet::new();
    for mut row in existing
        .iter()
        .cloned()
        .chain(serde_json::from_str::<Vec<Value>>(legacy)?)
    {
        let id = row["id"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .ok_or("Missing resource ID")?
            .to_owned();
        match resource {
            Resource::Scripts => {
                if !row["code"].is_string() {
                    return Err("Missing script code".into());
                }
                retain_fields(
                    &mut row,
                    &[
                        "id",
                        "name",
                        "code",
                        "author",
                        "homepage",
                        "description",
                        "version",
                        "updateUrl",
                        "updateAvailableVersion",
                        "createdAt",
                        "updatedAt",
                    ],
                )?;
            }
            Resource::QuickButtons => {
                retain_fields(&mut row, &["id", "name", "type", "value", "color"])?
            }
            Resource::HighlightSchemes => {
                retain_fields(&mut row, &["id", "name", "themes", "rules"])?;
                for rule in row["rules"]
                    .as_array_mut()
                    .ok_or("Invalid highlight rules")?
                {
                    retain_fields(
                        rule,
                        &["matchType", "pattern", "caseSensitive", "effect", "color"],
                    )?;
                }
            }
        }
        if ids.insert(id) {
            rows.push(row);
        }
    }
    Ok((rows != existing).then(|| Value::Array(rows).to_string()))
}

const SERVICE_KEYS: &[&str] = &[
    "logLevel",
    "proxyBindIp",
    "proxyPort",
    "fileServiceBindIp",
    "fileServiceProtocol",
    "fileServiceSharedDir",
    "fileServiceUsername",
    "serialBaudHistory",
    "scriptAuthorProfile",
    "scriptUpdateIntervalHours",
];

impl Store {
    pub(super) fn migrate_data(&self) -> Result<(), Failure> {
        let tx = self.database.begin_write()?;
        rewrite(&tx, CONNECTIONS, connection)?;
        rewrite(&tx, CREDENTIALS, credential)?;
        let mut files = Vec::new();
        {
            let mut settings = tx.open_table(SETTINGS)?;
            for (key, resource) in [
                ("userScripts", Resource::Scripts),
                ("quickButtons", Resource::QuickButtons),
                ("terminalHighlightSchemes", Resource::HighlightSchemes),
            ] {
                let old = self.read_resource(resource)?;
                let legacy = settings.get(key)?;
                let raw = legacy
                    .as_ref()
                    .map(|v| v.value())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("[]");
                if let Some(next) = merge(resource, &old, raw).map_err(|e| format!("{key}: {e}"))? {
                    files.push((resource, old, next));
                }
            }
            let profile = settings
                .get("scriptAuthorProfile")?
                .map(|v| v.value().to_owned());
            if let Some(raw) = profile {
                let mut value: Value = serde_json::from_str(&raw)?;
                retain_fields(&mut value, &["author", "homepage"])?;
                settings.insert("scriptAuthorProfile", value.to_string().as_str())?;
            }
            settings
                .retain(|key, _| PREFERENCE_KEYS.contains(&key) || SERVICE_KEYS.contains(&key))?;
        }
        // 先写资源，最后提交旧键删除。中途退出后按 ID 重试不会重复导入。
        let mut written = 0;
        let result = (|| -> Result<(), Failure> {
            for (resource, _, next) in &files {
                self.write_resource(*resource, next)?;
                written += 1;
            }
            tx.commit()?;
            Ok(())
        })();
        if result.is_err() {
            for (resource, old, _) in files.iter().take(written) {
                self.write_resource(*resource, old)?;
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn migration_preserves_references_and_is_repeatable() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        store
            .set_setting(
                "userScripts",
                r#"[{"id":"a","code":"old"},{"id":"b","code":"keep","obsolete":1}]"#,
            )
            .unwrap();
        store
            .write_resource(Resource::Scripts, r#"[{"id":"a","code":"new"}]"#)
            .unwrap();
        store.set_setting("proxyPort", "8888").unwrap();
        store.set_setting("enableAnimations", "false").unwrap();
        for _ in 0..2 {
            store.migrate_data().unwrap();
            assert_eq!(
                store.setting_value("proxyPort").unwrap().as_deref(),
                Some("8888")
            );
            for key in ["enableAnimations", "userScripts"] {
                assert!(store.setting_value(key).unwrap().is_none());
            }
            assert_eq!(
                serde_json::from_str::<Value>(&store.read_resource(Resource::Scripts).unwrap())
                    .unwrap(),
                json!([{"id":"a","code":"new"},{"id":"b","code":"keep"}])
            );
        }
    }
    #[test]
    fn invalid_resource_aborts_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        store.set_setting("quickButtons", "broken").unwrap();
        store.set_setting("enableAnimations", "false").unwrap();
        assert!(store.migrate_data().is_err());
        assert!(store.setting_value("enableAnimations").unwrap().is_some());
    }
    #[test]
    fn flat_connection_preserves_credential() {
        let row=connection("c",json!({"protocol":"ssh","savedCredentialId":"abc","port":22,"obsolete":1,"terminalType":"vt100"})).unwrap();
        assert_eq!(row["connection"]["details"]["saved_credential_id"], "abc");
        assert_eq!(row["connection"]["options"]["terminal_type"], "vt100");
        assert!(row["connection"].get("obsolete").is_none());
    }
}
