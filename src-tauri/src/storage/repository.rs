use super::{AppPreferences, Store};

/// 设置表的读写接口。抽成 trait 是为了让只依赖设置的模块（文件服务、代理）
/// 测试时可使用内存假实现，而不必打开真实的 redb 数据库。
pub(crate) trait SettingsRepository {
    fn log_level(&self) -> Result<Option<String>, String>;
    fn set_log_level(&self, level: &str) -> Result<(), String>;
    fn preferences(&self) -> Result<AppPreferences, String>;
    fn setting_value(&self, key: &str) -> Result<Option<String>, String>;
    fn set_setting(&self, key: &str, value: &str) -> Result<(), String>;
    /// 将多个设置作为整体持久化。默认逐项调用 `set_setting`；支持多键事务的后端会重写此方法。
    fn set_settings(&self, entries: &[(&str, &str)]) -> Result<(), String> {
        for (key, value) in entries {
            self.set_setting(key, value)?;
        }
        Ok(())
    }
}

impl SettingsRepository for Store {
    fn log_level(&self) -> Result<Option<String>, String> {
        Store::log_level(self)
    }

    fn set_log_level(&self, level: &str) -> Result<(), String> {
        Store::set_log_level(self, level)
    }

    fn preferences(&self) -> Result<AppPreferences, String> {
        Store::preferences(self)
    }

    fn setting_value(&self, key: &str) -> Result<Option<String>, String> {
        Store::setting_value(self, key)
    }

    fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        Store::set_setting(self, key, value)
    }

    fn set_settings(&self, entries: &[(&str, &str)]) -> Result<(), String> {
        Store::set_settings(self, entries)
    }
}
