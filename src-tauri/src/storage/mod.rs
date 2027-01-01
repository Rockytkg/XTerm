mod connection_store;
mod credential_store;
mod host_key_store;
mod migration;
mod models;
mod resources;
mod schema;
mod settings;

use resources::Resource;
pub use settings::AppPreferences;

pub(crate) use credential_store::set_connection_saved_credential_id;
pub use models::{
    ConnectionDetails, ConnectionOptions, RdpConnectionDetails, SerialConnectionDetails,
    SshConnectionDetails, Store, StoreOpenError, StoredConnection, StoredConnectionRecord,
    StoredCredential, StoredCredentialRecord, TelnetConnectionDetails, VncConnectionDetails,
};

use redb::{Key, ReadOnlyTable, ReadableDatabase, Table, TableDefinition, Value};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

use crate::{logging, state::AppState};

impl Store {
    pub(super) fn with_read_table<K, V, T>(
        &self,
        definition: TableDefinition<'static, K, V>,
        label: &str,
        operation: impl FnOnce(&ReadOnlyTable<K, V>) -> Result<T, String>,
    ) -> Result<T, String>
    where
        K: Key + 'static,
        V: Value + 'static,
    {
        let read_txn = self
            .database
            .begin_read()
            .map_err(|error| format!("failed to start {label} read transaction: {error}"))?;
        let table = read_txn
            .open_table(definition)
            .map_err(|error| format!("failed to open {label} table: {error}"))?;
        operation(&table)
    }

    pub(super) fn with_write_table<K, V, T>(
        &self,
        definition: TableDefinition<'static, K, V>,
        label: &str,
        operation: impl FnOnce(&mut Table<'_, K, V>) -> Result<T, String>,
    ) -> Result<T, String>
    where
        K: Key + 'static,
        V: Value + 'static,
    {
        let write_txn = self
            .database
            .begin_write()
            .map_err(|error| format!("failed to start {label} write transaction: {error}"))?;
        // 表 guard 必须先于 commit 释放；失败时不提交直接回滚。
        let result = {
            let mut table = write_txn
                .open_table(definition)
                .map_err(|error| format!("failed to open {label} table: {error}"))?;
            operation(&mut table)
        };
        let value = result?;
        write_txn
            .commit()
            .map_err(|error| format!("failed to commit {label}: {error}"))?;
        Ok(value)
    }
}

pub(super) fn resolve_reordered_ids(
    existing_ids: &[String],
    ordered_ids: &[String],
    entity: &str,
) -> Result<Vec<String>, String> {
    let existing = existing_ids
        .iter()
        .map(String::as_str)
        .collect::<HashSet<_>>();
    let mut seen = HashSet::new();
    let mut reordered = Vec::with_capacity(existing_ids.len());

    for id in ordered_ids {
        if !existing.contains(id.as_str()) {
            return Err(format!("{entity} '{id}' not found"));
        }
        if !seen.insert(id.as_str()) {
            return Err(format!("{entity} '{id}' appears more than once"));
        }
        reordered.push(id.clone());
    }

    for id in existing_ids {
        if seen.insert(id.as_str()) {
            reordered.push(id.clone());
        }
    }

    Ok(reordered)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeHighlightScheme {
    id: String,
    name: String,
    themes: Vec<String>,
    rules: Vec<RuntimeHighlightRule>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeHighlightRule {
    match_type: String,
    pattern: String,
    #[serde(default)]
    case_sensitive: bool,
    effect: String,
    color: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportedHighlightScheme {
    name: String,
    rules: Vec<RuntimeHighlightRule>,
}

#[tauri::command]
pub(crate) async fn preferences_get(
    state: tauri::State<'_, AppState>,
) -> Result<AppPreferences, String> {
    logging::event("storage.commands", "preferences.get").trace();
    state
        .inner()
        .run_store_blocking(|store| store.preferences())
        .await
}

#[tauri::command]
pub(crate) async fn setting_set(
    state: tauri::State<'_, AppState>,
    key: String,
    value: String,
) -> Result<(), String> {
    logging::event("storage.commands", "preferences.setting_set")
        .field("key", &key)
        .trace();
    state
        .inner()
        .run_store_blocking(move |store| store.set_setting(&key, &value))
        .await
}

#[tauri::command]
pub(crate) async fn setting_get(
    state: tauri::State<'_, AppState>,
    key: String,
) -> Result<Option<String>, String> {
    state
        .inner()
        .run_store_blocking(move |store| store.setting_value(&key))
        .await
}

#[tauri::command]
pub(crate) async fn preferences_reset(
    state: tauri::State<'_, AppState>,
) -> Result<AppPreferences, String> {
    crate::paths::commands::reset_path_settings(state.inner()).await?;
    let preferences = state
        .inner()
        .run_store_blocking(|store| store.reset_preferences())
        .await?;
    logging::event("storage.commands", "preferences.reset").warn();
    Ok(preferences)
}

#[tauri::command]
pub(crate) async fn resource_get(
    state: tauri::State<'_, AppState>,
    resource: Resource,
) -> Result<String, String> {
    state
        .inner()
        .run_store_blocking(move |store| store.read_resource(resource))
        .await
}

#[tauri::command]
pub(crate) async fn resource_save(
    state: tauri::State<'_, AppState>,
    resource: Resource,
    value: String,
) -> Result<(), String> {
    state
        .inner()
        .run_store_blocking(move |store| store.write_resource(resource, &value))
        .await
}

#[tauri::command]
pub(crate) async fn terminal_highlight_schemes_import(
    dropped_path: Option<std::path::PathBuf>,
    app: AppHandle,
) -> Result<Option<Vec<RuntimeHighlightScheme>>, String> {
    let path = if let Some(path) = dropped_path {
        crate::app::take_import_drop(&app, path, "json")?
    } else {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        app.dialog()
            .file()
            .set_title("Import keyword highlight schemes")
            .add_filter("JSON files", &["json"])
            .add_filter("All files", &["*"])
            .pick_file(move |path| {
                let _ = sender.send(path);
            });
        let Some(path) = receiver.await.map_err(|_| {
            "highlight scheme import picker closed before returning a result".to_string()
        })?
        else {
            return Ok(None);
        };
        path.into_path()
            .map_err(|error| format!("failed to resolve selected file: {error}"))?
    };
    let raw = tokio::fs::read_to_string(&path).await.map_err(|error| {
        format!(
            "failed to read highlight schemes file '{}': {error}",
            path.to_string_lossy()
        )
    })?;
    let schemes = parse_imported_highlight_schemes(&raw)?;
    logging::event("storage.commands", "terminal_highlight_schemes.import")
        .field("path", path.to_string_lossy())
        .field("count", schemes.len())
        .info();
    Ok(Some(schemes))
}

#[tauri::command]
pub(crate) async fn terminal_highlight_schemes_export(
    app: AppHandle,
    scheme: ExportedHighlightScheme,
) -> Result<Option<String>, String> {
    let schemes = [scheme];
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Export keyword highlight schemes")
        .set_file_name("keyword-highlight-schemes.json")
        .add_filter("JSON files", &["json"])
        .add_filter("All files", &["*"])
        .save_file(move |path| {
            let _ = sender.send(path);
        });
    let Some(path) = receiver.await.map_err(|_| {
        "highlight scheme export picker closed before returning a result".to_string()
    })?
    else {
        return Ok(None);
    };
    let path = path
        .into_path()
        .map_err(|error| format!("failed to resolve export path: {error}"))?;
    let path = ensure_json_extension(&path);
    let raw = serde_json::to_string_pretty(&schemes)
        .map_err(|error| format!("failed to serialize highlight schemes: {error}"))?;
    tokio::fs::write(&path, raw).await.map_err(|error| {
        format!(
            "failed to write highlight schemes file '{}': {error}",
            path.to_string_lossy()
        )
    })?;
    logging::event("storage.commands", "terminal_highlight_schemes.export")
        .field("path", path.to_string_lossy())
        .info();
    Ok(Some(path.to_string_lossy().to_string()))
}

fn parse_imported_highlight_schemes(raw: &str) -> Result<Vec<RuntimeHighlightScheme>, String> {
    let value: serde_json::Value = serde_json::from_str(raw)
        .map_err(|error| format!("failed to parse highlight schemes JSON: {error}"))?;
    // 同时接受方案数组和单个方案对象。
    let items = match value {
        serde_json::Value::Array(items) => items,
        serde_json::Value::Object(_) => vec![value],
        _ => {
            return Err(
                "highlight schemes file must contain a scheme object or an array".to_string(),
            )
        }
    };
    // 导入在规则粒度宽松处理：无效规则或方案跳过并记日志，而不是让整个文件失败——
    // 运行时高亮器同样忽略无效规则。
    let mut imported = Vec::new();
    let mut skipped_schemes = 0usize;
    let mut skipped_rules = 0usize;
    for item in items {
        let Ok(scheme) = serde_json::from_value::<ImportedHighlightScheme>(item) else {
            skipped_schemes += 1;
            continue;
        };
        let mut rules = Vec::with_capacity(scheme.rules.len());
        for rule in scheme.rules {
            match normalize_imported_highlight_rule(rule) {
                Ok(rule) => rules.push(rule),
                Err(reason) => {
                    skipped_rules += 1;
                    logging::event(
                        "storage.commands",
                        "terminal_highlight_schemes.rule_skipped",
                    )
                    .field("reason", &reason)
                    .debug();
                }
            }
        }
        if rules.is_empty() {
            skipped_schemes += 1;
            continue;
        }
        imported.push(RuntimeHighlightScheme {
            id: crate::ids::new_id(),
            name: scheme.name,
            themes: Vec::new(),
            rules,
        });
    }
    if skipped_schemes > 0 || skipped_rules > 0 {
        logging::event(
            "storage.commands",
            "terminal_highlight_schemes.import_skipped",
        )
        .field("schemes", skipped_schemes)
        .field("rules", skipped_rules)
        .warn();
    }
    if imported.is_empty() {
        return Err("no valid highlight schemes found in the file".to_string());
    }
    Ok(imported)
}

/// 导入侧的方案结构：缺省名称使用回退值，规则保留原始 JSON，
/// 避免单条格式错误的规则拖垮整个方案。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportedHighlightScheme {
    #[serde(default = "default_imported_scheme_name")]
    name: String,
    #[serde(default)]
    rules: Vec<serde_json::Value>,
}

fn default_imported_scheme_name() -> String {
    "Imported".to_string()
}

/// 导入侧的规则结构：仅要求语义必需的字段，`case_sensitive` 缺省为 false。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportedHighlightRule {
    match_type: String,
    pattern: String,
    #[serde(default)]
    case_sensitive: bool,
    effect: String,
    color: String,
}

fn normalize_imported_highlight_rule(
    rule: serde_json::Value,
) -> Result<RuntimeHighlightRule, String> {
    let rule: ImportedHighlightRule =
        serde_json::from_value(rule).map_err(|error| error.to_string())?;
    let pattern = rule.pattern.trim().to_string();
    if pattern.is_empty() {
        return Err("empty pattern".to_string());
    }
    let match_type = rule.match_type.trim().to_ascii_lowercase();
    if match_type != "text" && match_type != "regex" {
        return Err(format!("unknown matchType '{}'", rule.match_type));
    }
    let effect = rule.effect.trim().to_ascii_lowercase();
    if effect != "foreground" && effect != "background" {
        return Err(format!("unknown effect '{}'", rule.effect));
    }
    let color = normalize_hex_color(&rule.color)
        .ok_or_else(|| format!("invalid color '{}'", rule.color))?;
    Ok(RuntimeHighlightRule {
        match_type,
        pattern,
        case_sensitive: rule.case_sensitive,
        effect,
        color,
    })
}

/// 接受 `#rgb`、`#rgba`、`#rrggbb`、`#rrggbbaa`（不区分大小写，`#` 前缀可省略），
/// 统一规范为小写 `#rrggbb`/`#rrggbbaa`。
fn normalize_hex_color(raw: &str) -> Option<String> {
    let hex = raw.trim().strip_prefix('#').unwrap_or(raw.trim());
    if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let full: String = match hex.len() {
        3 | 4 => hex.chars().flat_map(|digit| [digit, digit]).collect(),
        6 | 8 => hex.to_string(),
        _ => return None,
    };
    Some(format!("#{full}").to_ascii_lowercase())
}

fn ensure_json_extension(path: &Path) -> PathBuf {
    if path
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case("json"))
    {
        path.to_path_buf()
    } else {
        path.with_extension("json")
    }
}

#[cfg(test)]
mod tests {
    use super::{normalize_hex_color, parse_imported_highlight_schemes};

    #[test]
    fn import_skips_bad_rules_and_schemes_instead_of_failing() {
        // 混合输入：1 条有效规则、未知 matchType、非法颜色、空 pattern，
        // 外加一个无有效规则的方案和一条非对象数据。
        let raw = r##"[
            {
                "name": "mixed",
                "rules": [
                    {"matchType": "regex", "pattern": "ERROR", "effect": "foreground", "color": "#f55"},
                    {"matchType": "fuzzy", "pattern": "WARN", "effect": "foreground", "color": "#ffae42"},
                    {"matchType": "text", "pattern": "INFO", "effect": "foreground", "color": "blue"},
                    {"matchType": "text", "pattern": "   ", "effect": "background", "color": "#ffffff"}
                ]
            },
            {"name": "empty", "rules": []},
            "not a scheme"
        ]"##;
        let schemes = parse_imported_highlight_schemes(raw).unwrap();
        assert_eq!(schemes.len(), 1);
        assert_eq!(schemes[0].name, "mixed");
        assert_eq!(schemes[0].rules.len(), 1);
        let rule = &schemes[0].rules[0];
        assert_eq!(rule.pattern, "ERROR");
        assert_eq!(rule.color, "#ff5555"); // #rgb 已展开
        assert!(!rule.case_sensitive); // 缺省字段回退为 false

        // 完全无有效规则的文件仍应报错。
        assert!(parse_imported_highlight_schemes(r#"[{"name":"x","rules":[]}]"#).is_err());
    }

    #[test]
    fn import_accepts_a_single_scheme_object_and_lax_field_spelling() {
        let raw = r#"{
            "name": "single",
            "rules": [
                {"matchType": "TEXT", "pattern": "OK", "effect": "Foreground", "color": "00FF00"}
            ]
        }"#;
        let schemes = parse_imported_highlight_schemes(raw).unwrap();
        assert_eq!(schemes.len(), 1);
        let rule = &schemes[0].rules[0];
        assert_eq!(rule.match_type, "text");
        assert_eq!(rule.effect, "foreground");
        assert_eq!(rule.color, "#00ff00");
    }

    #[test]
    fn hex_color_normalization_accepts_css_forms() {
        assert_eq!(normalize_hex_color("#f55").as_deref(), Some("#ff5555"));
        assert_eq!(normalize_hex_color("#f558").as_deref(), Some("#ff555588"));
        assert_eq!(normalize_hex_color("FF5555").as_deref(), Some("#ff5555"));
        assert_eq!(
            normalize_hex_color("#FF555580").as_deref(),
            Some("#ff555580")
        );
        assert_eq!(
            normalize_hex_color("#ff5555ff").as_deref(),
            Some("#ff5555ff")
        );
        assert_eq!(normalize_hex_color("blue"), None);
        assert_eq!(normalize_hex_color("#ff"), None);
    }
}

#[tauri::command]
pub(crate) async fn migrate_data(state: tauri::State<'_, AppState>) -> Result<(), String> {
    state
        .inner()
        .run_store_blocking(|store| store.migrate_data().map_err(|error| error.to_string()))
        .await
}
