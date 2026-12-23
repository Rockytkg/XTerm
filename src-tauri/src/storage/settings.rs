use std::str::FromStr;

use redb::{ReadableDatabase, ReadableTable};

use super::schema::SETTINGS;
use super::Store;

impl Store {
    pub fn log_level(&self) -> Result<Option<String>, String> {
        self.setting_value("logLevel")
    }

    pub fn set_log_level(&self, level: &str) -> Result<(), String> {
        self.set_setting("logLevel", level)
    }

    pub fn setting_value(&self, key: &str) -> Result<Option<String>, String> {
        let read_txn = self
            .database
            .begin_read()
            .map_err(|error| format!("failed to start settings read transaction: {error}"))?;
        let table = read_txn
            .open_table(SETTINGS)
            .map_err(|error| format!("failed to open settings table: {error}"))?;
        table
            .get(key)
            .map(|value| value.map(|guard| guard.value().to_string()))
            .map_err(|error| format!("failed to read setting '{key}': {error}"))
    }

    pub fn reset_preferences(&self) -> Result<AppPreferences, String> {
        let txn = self.database.begin_write().map_err(|e| e.to_string())?;
        {
            let mut table = txn.open_table(SETTINGS).map_err(|e| e.to_string())?;
            for &key in PREFERENCE_KEYS {
                table
                    .remove(key)
                    .map_err(|e| format!("failed to reset '{key}': {e}"))?;
            }
        }
        txn.commit()
            .map_err(|e| format!("failed to reset preferences: {e}"))?;
        Ok(AppPreferences::default())
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        self.set_settings(&[(key, value)])
    }

    /// Writes several settings in a single transaction so a crash cannot leave
    /// a half-applied pair (e.g. a new proxy port with the old bind IP).
    pub fn set_settings(&self, entries: &[(&str, &str)]) -> Result<(), String> {
        let write_txn = self
            .database
            .begin_write()
            .map_err(|error| format!("failed to start settings write transaction: {error}"))?;
        {
            let mut table = write_txn
                .open_table(SETTINGS)
                .map_err(|error| format!("failed to open settings table: {error}"))?;
            for (key, value) in entries {
                table
                    .insert(*key, *value)
                    .map_err(|error| format!("failed to save setting '{key}': {error}"))?;
            }
        }
        write_txn
            .commit()
            .map_err(|error| format!("failed to commit settings: {error}"))
    }
}

fn parse_setting<T: FromStr>(key: &str, value: &str, default: T) -> T {
    value.parse().unwrap_or_else(|_| {
        log::warn!(target: "storage.settings", "invalid setting '{key}', using default");
        default
    })
}

// 只读取偏好键。缺失时直接使用当前版本的默认值，不在建库时固化默认值。
macro_rules! define_preference_mappings {
    ($( $field:ident : $ty:ty = $default:expr => $key:literal ;)*) => {
        #[derive(Clone, Debug, serde::Serialize)]
        pub struct AppPreferences {
            $( #[serde(rename = $key)] pub $field: $ty, )*
        }

        impl Default for AppPreferences {
            fn default() -> Self {
                Self { $( $field: $default, )* }
            }
        }

        pub(super) const PREFERENCE_KEYS: &[&str] = &[$($key,)*];

        impl Store {
            pub fn preferences(&self) -> Result<AppPreferences, String> {
                let txn = self.database.begin_read().map_err(|e| e.to_string())?;
                let table = txn.open_table(SETTINGS).map_err(|e| e.to_string())?;
                let mut prefs = AppPreferences::default();
                $(
                    if let Some(value) = table.get($key).map_err(|e| format!("failed to read '{}': {e}", $key))? {
                        prefs.$field = parse_setting($key, value.value(), prefs.$field);
                    }
                )*
                Ok(prefs)
            }
        }
    };
}

define_preference_mappings! {
    enable_animations: bool = true => "enableAnimations";
    ui_font_size: i64 = 14 => "uiFontSize";
    locale: String = "zh-CN".to_string() => "locale";
    show_latency: bool = true => "showLatency";
    update_notifications_enabled: bool = true => "updateNotificationsEnabled";
    update_skipped_version: String = String::new() => "updateSkippedVersion";
    update_channel: String = crate::app_info::default_update_channel(env!("CARGO_PKG_VERSION")).to_owned() => "updateChannel";
    proxy_toolbar_enabled: bool = true => "proxyToolbarEnabled";
    file_service_toolbar_enabled: bool = true => "fileServiceToolbarEnabled";
    serial_redetect_baud_shortcut: String = "Ctrl+Alt+B".to_string() => "serialRedetectBaudShortcut";
    session_recording_shortcut: String = "Ctrl+Alt+R".to_string() => "sessionRecordingShortcut";
    terminal_theme: String = "default".to_string() => "terminalTheme";
    terminal_theme_follow_app: bool = false => "terminalThemeFollowApp";
    terminal_theme_light: String = "light".to_string() => "terminalThemeLight";
    terminal_theme_dark: String = "default".to_string() => "terminalThemeDark";
    terminal_font_family: String = "Consolas".to_string() => "terminalFontFamily";
    terminal_font_size: i64 = 16 => "terminalFontSize";
    terminal_line_height: f64 = 1.0 => "terminalLineHeight";
    editor_font_family: String = "Consolas".to_string() => "editorFontFamily";
    editor_font_size: i64 = 14 => "editorFontSize";
    editor_tab_size: i64 = 2 => "editorTabSize";
    editor_line_wrapping: bool = true => "editorLineWrapping";
    editor_highlight_active_line: bool = true => "editorHighlightActiveLine";
    editor_theme_mode: String = "follow".to_string() => "editorThemeMode";
    terminal_scrollback: i64 = 9001 => "terminalScrollback";
    terminal_cursor_blink: bool = true => "terminalCursorBlink";
    terminal_cursor_style: String = "block".to_string() => "terminalCursorStyle";
    terminal_cursor_inactive_style: String = "outline".to_string() => "terminalCursorInactiveStyle";
    terminal_cursor_width: i64 = 1 => "terminalCursorWidth";
    terminal_scroll_sensitivity: f64 = 1.0 => "terminalScrollSensitivity";
    terminal_fast_scroll_sensitivity: f64 = 5.0 => "terminalFastScrollSensitivity";
    terminal_smooth_scroll_duration: i64 = 0 => "terminalSmoothScrollDuration";
    terminal_alt_click_moves_cursor: bool = true => "terminalAltClickMovesCursor";
    terminal_right_click_selects_word: bool = false => "terminalRightClickSelectsWord";
    terminal_scroll_on_user_input: bool = true => "terminalScrollOnUserInput";
    terminal_scroll_on_erase_in_display: bool = false => "terminalScrollOnEraseInDisplay";
    terminal_draw_bold_text_in_bright_colors: bool = false => "terminalDrawBoldTextInBrightColors";
    terminal_minimum_contrast_ratio: f64 = 1.0 => "terminalMinimumContrastRatio";
    terminal_custom_glyphs: bool = true => "terminalCustomGlyphs";
    terminal_rescale_overlapping_glyphs: bool = false => "terminalRescaleOverlappingGlyphs";
    terminal_mac_option_is_meta: bool = false => "terminalMacOptionIsMeta";
    terminal_mac_option_click_forces_selection: bool = false => "terminalMacOptionClickForcesSelection";
    terminal_webgl: bool = true => "terminalWebgl";
    terminal_trzsz: bool = true => "terminalTrzsz";
    transfer_drag_upload: bool = true => "transferDragUpload";
    transfer_directory_upload: bool = true => "transferDirectoryUpload";
    transfer_max_chunk_size: i64 = 10 * 1024 * 1024 => "transferMaxChunkSize";
    transfer_drag_init_timeout: i64 = 3000 => "transferDragInitTimeout";
    terminal_type: String = "xterm-256color".to_string() => "terminalType";
    terminal_search_shortcut: String = "Ctrl+F".to_string() => "terminalSearchShortcut";
    open_devtools_shortcut: String = String::new() => "openDevToolsShortcut";
    theme: String = "light".to_string() => "theme";
    credential_layout_mode: String = "graph".to_string() => "credentialLayoutMode";
    ui_theme_light: String = "default".to_string() => "uiThemeLight";
    ui_theme_dark: String = "default".to_string() => "uiThemeDark";
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_reset_only_affect_preferences() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let prefs = store.preferences().unwrap();
        let json = serde_json::to_value(&prefs).unwrap();
        assert_eq!(json["proxyToolbarEnabled"], true);
        assert_eq!(json["fileServiceToolbarEnabled"], true);
        assert_eq!(json.as_object().unwrap().len(), PREFERENCE_KEYS.len());
        assert_eq!(store.setting_value("proxyToolbarEnabled").unwrap(), None);
        store
            .set_settings(&[
                ("proxyToolbarEnabled", "false"),
                ("uiFontSize", "bad"),
                ("logLevel", "debug"),
            ])
            .unwrap();
        let changed = store.preferences().unwrap();
        assert!(!changed.proxy_toolbar_enabled);
        assert_eq!(changed.ui_font_size, prefs.ui_font_size);
        store.reset_preferences().unwrap();
        assert!(store.preferences().unwrap().proxy_toolbar_enabled);
        assert_eq!(store.log_level().unwrap().as_deref(), Some("debug"));
    }
}
