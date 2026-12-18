pub mod ligatures;

use font_kit::source::SystemSource;
use std::time::Duration;
use tokio::sync::Semaphore;

// 超时不会终止阻塞的系统调用，许可必须保留到工作线程退出。
static ENUMERATION: Semaphore = Semaphore::const_new(1);

#[tauri::command]
pub async fn system_fonts_list() -> Result<Vec<String>, String> {
    let permit = ENUMERATION
        .try_acquire()
        .map_err(|_| "font enumeration busy")?;
    let task = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let mut families = SystemSource::new()
            .all_families()
            .map_err(|error| format!("font-kit system source failed: {error:?}"))?;
        families.retain_mut(|family| {
            let name = family.trim().trim_matches('"').trim();
            if name.is_empty() {
                return false;
            }
            if name.len() != family.len() {
                *family = name.to_owned();
            }
            true
        });
        if families.is_empty() {
            return Err("no system fonts available".to_owned());
        }
        Ok(families)
    });
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .map_err(|_| "font enumeration timed out")?
        .map_err(|error| error.to_string())?
}
