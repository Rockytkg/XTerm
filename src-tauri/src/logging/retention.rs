use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

use chrono::{Duration, Local, NaiveDate};

/// 超过该天数保留期的按日日志文件会被删除。
pub(crate) const DAILY_LOG_RETENTION_DAYS: i64 = 7;
/// 保留按日文件的数量上限，叠加在日期规则之上，防止时钟偏差或轮转文件激增写满磁盘。
pub(crate) const DAILY_LOG_MAX_FILES: usize = 14;
/// `panic.log` / `startup-error.log` 为只追加的应急文件，超过此大小后截断只保留尾部。
pub(crate) const EMERGENCY_FILE_MAX_BYTES: u64 = 4 * 1024 * 1024;

/// 从按日日志文件名（`YYYYMMDD.log`）中提取日期。
pub(crate) fn daily_log_date(name: &str) -> Option<NaiveDate> {
    let stem = name.strip_suffix(".log")?;
    if stem.len() == 8 && stem.starts_with("20") && stem.bytes().all(|byte| byte.is_ascii_digit()) {
        NaiveDate::parse_from_str(stem, "%Y%m%d").ok()
    } else {
        None
    }
}

fn daily_log_files(dir: &Path) -> Result<Vec<(NaiveDate, PathBuf)>, String> {
    let logs = fs::read_dir(dir)
        .map_err(|error| format!("failed to read log directory: {error}"))?
        .filter_map(|entry| {
            let entry = entry.ok()?;
            if !entry.path().is_file() {
                return None;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let date = daily_log_date(&name)?;
            Some((date, entry.path()))
        })
        .collect::<Vec<_>>();

    Ok(logs)
}

/// 删除保留窗口之外的按日日志文件，返回删除数量。应急文件（`panic.log`、`startup-error.log`）
/// 不匹配按日文件名模式，不会在此被删除。
pub fn prune_daily_logs(dir: &Path) -> Result<usize, String> {
    let today = Local::now().date_naive();
    let oldest_kept = today - Duration::days(DAILY_LOG_RETENTION_DAYS);
    let mut logs = daily_log_files(dir)?;
    // 即使时钟回拨，也为今天的写入器预留第一个槽位。
    logs.sort_unstable_by_key(|(date, _)| (*date != today, std::cmp::Reverse(*date)));
    remove_logs(
        logs.into_iter()
            .enumerate()
            .filter_map(|(index, (date, path))| {
                (index >= DAILY_LOG_MAX_FILES || date < oldest_kept).then_some(path)
            }),
    )
}

pub(super) fn clear_old_daily_logs(dir: &Path) -> Result<usize, String> {
    let today = Local::now().date_naive();
    remove_logs(
        daily_log_files(dir)?
            .into_iter()
            .filter_map(|(date, path)| (date != today).then_some(path)),
    )
}

fn remove_logs(paths: impl Iterator<Item = PathBuf>) -> Result<usize, String> {
    let mut removed = 0usize;
    let mut errors = Vec::new();

    for path in paths {
        match fs::remove_file(&path) {
            Ok(()) => removed += 1,
            Err(error) => errors.push(format!("{}: {error}", path.to_string_lossy())),
        }
    }

    if errors.is_empty() {
        Ok(removed)
    } else {
        Err(format!(
            "failed to remove old log file(s): {}",
            errors.join("; ")
        ))
    }
}

/// 从 `path` 末尾读取最多 `max_bytes` 字节，并对齐到下一个换行边界，确保结果不以半行开头；
/// 文件无换行符时回退为原始字节尾部。
pub(crate) fn read_file_tail(path: &Path, max_bytes: u64) -> std::io::Result<Vec<u8>> {
    let mut file = fs::File::open(path)?;
    let len = file.metadata()?.len();
    let start = len.saturating_sub(max_bytes);
    file.seek(SeekFrom::Start(start))?;
    let mut tail = Vec::new();
    file.read_to_end(&mut tail)?;
    if start > 0 {
        // 跳过从文件中间定位产生的首行残片。
        if let Some(position) = tail.iter().position(|byte| *byte == b'\n') {
            tail.drain(..=position);
        }
    }
    Ok(tail)
}

/// 用尾部内容重写应急日志，使其大小控制在 `max_bytes` 内。尽力而为：调用方本已处于失败路径，
/// 所有错误均有意忽略。
pub(crate) fn cap_emergency_file(path: &Path, max_bytes: u64) {
    let Ok(metadata) = fs::metadata(path) else {
        return;
    };
    if metadata.len() <= max_bytes {
        return;
    }
    // 只保留一半配额的尾部内容，避免下次追加后文件又贴近上限。
    let Ok(tail) = read_file_tail(path, max_bytes / 2) else {
        return;
    };
    if let Ok(mut file) = fs::File::create(path) {
        let _ = file.write_all(&tail);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::logging::test_support::temp_test_dir;

    fn write_file(dir: &Path, name: &str, content: &[u8]) {
        fs::write(dir.join(name), content).expect("failed to write test file");
    }

    #[test]
    fn daily_log_date_only_matches_daily_pattern() {
        assert!(daily_log_date("20260821.log").is_some());
        assert!(daily_log_date("panic.log").is_none());
        assert!(daily_log_date("startup-error.log").is_none());
        assert!(daily_log_date("20261340.log").is_none());
        assert!(daily_log_date("20260821.log.bak").is_none());
    }

    #[test]
    fn prune_removes_files_older_than_retention() {
        let dir = temp_test_dir("retention-days");
        let today = Local::now().date_naive();
        let old = (today - Duration::days(DAILY_LOG_RETENTION_DAYS + 1))
            .format("%Y%m%d")
            .to_string();
        let kept = today.format("%Y%m%d").to_string();
        write_file(&dir, &format!("{old}.log"), b"old");
        write_file(&dir, &format!("{kept}.log"), b"new");
        write_file(&dir, "panic.log", b"panic");

        let removed = prune_daily_logs(&dir).expect("prune failed");
        assert_eq!(removed, 1);
        assert!(!dir.join(format!("{old}.log")).exists());
        assert!(dir.join(format!("{kept}.log")).exists());
        assert!(dir.join("panic.log").exists());
    }

    #[test]
    fn manual_cleanup_keeps_only_today_among_daily_files() {
        let dir = temp_test_dir("manual-clear");
        let today = Local::now().date_naive();
        for offset in [-10, -1, 0, 1] {
            let date = today + Duration::days(offset);
            write_file(&dir, &date.format("%Y%m%d.log").to_string(), b"log");
        }
        write_file(&dir, "panic.log", b"panic");
        write_file(&dir, "other.log", b"other");
        assert_eq!(clear_old_daily_logs(&dir).unwrap(), 3);
        assert_eq!(clear_old_daily_logs(&dir).unwrap(), 0);
        assert_eq!(
            fs::read(dir.join(today.format("%Y%m%d.log").to_string())).unwrap(),
            b"log"
        );
        assert!(dir.join("panic.log").exists());
        assert!(dir.join("other.log").exists());
    }

    #[test]
    fn prune_enforces_max_file_count() {
        let dir = temp_test_dir("retention-count");
        let today = Local::now().date_naive();
        let total = DAILY_LOG_MAX_FILES + 3;
        for offset in 0..total {
            let date = (today - Duration::days(offset as i64))
                .format("%Y%m%d")
                .to_string();
            write_file(&dir, &format!("{date}.log"), b"x");
        }

        let removed = prune_daily_logs(&dir).expect("prune failed");
        // 偏移 0..=7 满足日期保留规则，数量上限 14 不会先生效，因此最近 8 个文件都会保留。
        let expected_kept = (DAILY_LOG_RETENTION_DAYS as usize + 1).min(DAILY_LOG_MAX_FILES);
        assert_eq!(removed, total - expected_kept);
        assert_eq!(daily_log_files(&dir).unwrap().len(), expected_kept);
        let oldest_kept = (today - Duration::days(DAILY_LOG_RETENTION_DAYS))
            .format("%Y%m%d")
            .to_string();
        assert!(dir.join(format!("{oldest_kept}.log")).exists());
    }

    #[test]
    fn cap_emergency_file_keeps_tail() {
        let dir = temp_test_dir("emergency-cap");
        let path = dir.join("panic.log");
        let mut content = b"first line\n".to_vec();
        for index in 0..100 {
            content.extend_from_slice(format!("line {index}\n").as_bytes());
        }
        fs::write(&path, &content).unwrap();

        cap_emergency_file(&path, 256);
        let capped = fs::read_to_string(&path).unwrap();
        assert!(capped.len() <= 128);
        assert!(capped.contains("line 99"));
        assert!(!capped.contains("first line"));

        // 小文件保持原样不动。
        let before = fs::read(&path).unwrap();
        cap_emergency_file(&path, 1024);
        assert_eq!(fs::read(&path).unwrap(), before);
    }
}
