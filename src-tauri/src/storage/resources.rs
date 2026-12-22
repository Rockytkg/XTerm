use super::Store;
use serde::Deserialize;
use std::io::{ErrorKind, Write};
use tempfile::NamedTempFile;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Resource {
    Scripts,
    HighlightSchemes,
    QuickButtons,
}

impl Resource {
    fn filename(self) -> &'static str {
        match self {
            Self::Scripts => "scripts.json",
            Self::HighlightSchemes => "highlight-schemes.json",
            Self::QuickButtons => "quick-buttons.json",
        }
    }
}

impl Store {
    pub(super) fn read_resource(&self, resource: Resource) -> Result<String, String> {
        let path = self.data_dir.join(resource.filename());
        match std::fs::read_to_string(&path) {
            Ok(raw) => Ok(raw),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok("[]".into()),
            Err(e) => Err(format!("failed to read '{}': {e}", path.display())),
        }
    }

    pub(super) fn write_resource(&self, resource: Resource, raw: &str) -> Result<(), String> {
        let path = self.data_dir.join(resource.filename());
        serde_json::from_str::<Vec<serde::de::IgnoredAny>>(raw)
            .map_err(|e| format!("invalid resource list '{}': {e}", path.display()))?;
        let save = || -> std::io::Result<()> {
            // 同目录替换，写入失败时保留上次完整内容。
            let mut file = NamedTempFile::new_in(&self.data_dir)?;
            file.write_all(raw.as_bytes())?;
            file.as_file().sync_all()?;
            file.persist(&path)?;
            Ok(())
        };
        save().map_err(|e| format!("failed to save '{}': {e}", path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resources_survive_reset_and_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let scripts = r#"[{"id":"test","code":"hello"}]"#;
        store.write_resource(Resource::Scripts, "[]").unwrap();
        store.write_resource(Resource::Scripts, scripts).unwrap();
        assert!(store.write_resource(Resource::Scripts, "{}").is_err());
        store.reset_preferences().unwrap();
        drop(store);
        let store = Store::open(dir.path()).unwrap();
        assert_eq!(store.read_resource(Resource::Scripts).unwrap(), scripts);
        assert_eq!(store.read_resource(Resource::QuickButtons).unwrap(), "[]");
        assert_eq!(
            store.read_resource(Resource::HighlightSchemes).unwrap(),
            "[]"
        );
    }
}
