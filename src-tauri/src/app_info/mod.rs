use semver::Version;
use serde::{Deserialize, Serialize};
use std::time::Duration;

const PROJECT_REPOSITORY_URL: &str = "https://github.com/Rockytkg/xterm";
const PROJECT_ISSUES_URL: &str = "https://github.com/Rockytkg/xterm/issues";
const PROJECT_AUTHOR_URL: &str = "https://github.com/Rockytkg";
const PROJECT_LICENSE_URL: &str = "https://github.com/Rockytkg/xterm/blob/main/LICENSE";
const PROJECT_LICENSE: &str = "MIT";
const PROJECT_AUTHOR: &str = "Rockytkg";
const APP_DISPLAY_NAME: &str = "XTerm";

#[derive(Serialize)]
pub struct AppMetadata {
    name: &'static str,
    version: &'static str,
    author: &'static str,
    author_url: &'static str,
    license: &'static str,
    license_url: &'static str,
    repository_url: &'static str,
    issues_url: &'static str,
}

#[tauri::command]
pub fn app_metadata() -> AppMetadata {
    AppMetadata {
        name: APP_DISPLAY_NAME,
        version: env!("CARGO_PKG_VERSION"),
        author: PROJECT_AUTHOR,
        author_url: PROJECT_AUTHOR_URL,
        license: PROJECT_LICENSE,
        license_url: PROJECT_LICENSE_URL,
        repository_url: PROJECT_REPOSITORY_URL,
        issues_url: PROJECT_ISSUES_URL,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAsset {
    name: String,
    download_url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    current_version: String,
    latest_version: Option<String>,
    update_available: bool,
    release_url: Option<String>,
    release_name: Option<String>,
    release_notes: Option<String>,
    published_at: Option<String>,
    assets: Vec<ReleaseAsset>,
    platform: &'static str,
    arch: &'static str,
}

#[derive(Deserialize, Clone)]
struct GithubAsset {
    name: String,
}

#[derive(Deserialize, Clone)]
struct GithubRelease {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    published_at: Option<String>,
    draft: bool,
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

/// 更新通道：stable 只与正式版比较；dev 额外接收 prerelease 快照。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UpdateChannel {
    Stable,
    Dev,
}

pub(crate) fn default_update_channel(raw: &str) -> &'static str {
    if Version::parse(raw)
        .ok()
        .and_then(|v| snapshot_number(&v))
        .is_some()
    {
        "dev"
    } else {
        "stable"
    }
}

impl UpdateChannel {
    fn from_param(raw: Option<String>) -> Self {
        match raw
            .as_deref()
            .unwrap_or_else(|| default_update_channel(env!("CARGO_PKG_VERSION")))
        {
            "dev" => Self::Dev,
            _ => Self::Stable,
        }
    }
}

const PROXY: &str = "https://gh-proxy.org/";
const API: &str = "https://api.github.com/repos/Rockytkg/xterm";

async fn api_json<T: serde::de::DeserializeOwned>(path: &str, proxy: bool) -> Result<T, String> {
    let prefix = if proxy { PROXY } else { "" };
    crate::http::shared_client()?
        .get(format!("{prefix}{API}/{path}"))
        .timeout(Duration::from_secs(if proxy { 5 } else { 7 }))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())
}

async fn fetch_releases(
    channel: UpdateChannel,
    fallback: bool,
) -> Result<Vec<GithubRelease>, String> {
    match channel {
        UpdateChannel::Stable => api_json("releases/latest", !fallback)
            .await
            .map(|item| vec![item]),
        UpdateChannel::Dev => api_json("releases?per_page=10", !fallback).await,
    }
}

#[derive(Deserialize)]
struct Comparison {
    total_commits: usize,
    status: String,
    commits: Vec<CommitEntry>,
}
#[derive(Deserialize)]
struct CommitEntry {
    commit: CommitMessage,
}
#[derive(Deserialize)]
struct CommitMessage {
    message: String,
}

// CI 会删除旧快照标签。rc.N 是从正式标签起算的提交数，Compare 按时间正序分页。
fn comparison_start(current: &Version) -> (String, usize) {
    let base = Version::new(current.major, current.minor, current.patch);
    (
        format!("v{base}"),
        snapshot_number(current).unwrap_or_default() as usize,
    )
}

// CI 构建保留提交 SHA，即使旧标签被清理也能按提交图准确比较。
fn comparison_range(current: &Version, sha: Option<&str>) -> (String, usize) {
    if let Some(hash) = sha.filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())) {
        return (hash.to_owned(), 0);
    }
    comparison_start(current)
}

#[tauri::command]
pub async fn update_release_notes(latest: String) -> Option<String> {
    let current = Version::parse(env!("CARGO_PKG_VERSION")).ok()?;
    let target = Version::parse(&latest).ok()?;
    if !is_remote_version_newer(&current, &target) {
        return None;
    }
    let (base, skip) = comparison_range(&current, option_env!("GITHUB_SHA"));
    tokio::time::timeout(
        Duration::from_secs(14),
        cumulative_notes(&base, skip, &target),
    )
    .await
    .ok()
    .flatten()
}

async fn cumulative_notes(base: &str, mut start: usize, target: &Version) -> Option<String> {
    let mut notes = Vec::new();
    let mut expected = None;
    let mut proxy = true;
    loop {
        let page = start / 100 + 1;
        let path = format!("compare/{base}...v{target}?per_page=100&page={page}");
        let data: Comparison = match api_json(&path, proxy).await {
            Ok(data) => data,
            Err(_) if proxy => {
                proxy = false;
                api_json(&path, false).await.ok()?
            }
            Err(_) => return None,
        };
        if data.status != "ahead"
            || data.total_commits <= start
            || *expected.get_or_insert(data.total_commits) != data.total_commits
            || data.commits.len() != (data.total_commits - (page - 1) * 100).min(100)
        {
            return None;
        }
        for entry in data.commits.into_iter().skip(start % 100) {
            let subject = entry.commit.message.lines().next()?.trim();
            if !subject.is_empty() {
                notes.push(format!("- {subject}"));
            }
            start += 1;
        }
        if start == data.total_commits {
            notes.reverse();
            return (!notes.is_empty()).then(|| notes.join("\n"));
        }
    }
}

#[tauri::command]
pub async fn resolve_update_download(url: String) -> Option<String> {
    let path = url.strip_prefix("https://github.com/Rockytkg/xterm/releases/download/")?;
    let (tag, name) = path.split_once('/')?;
    Version::parse(tag.strip_prefix('v')?).ok()?;
    if !valid_filename(name) {
        return None;
    }
    let link = format!("{PROXY}{url}");
    let mut response = crate::http::shared_client()
        .ok()?
        .get(&link)
        .header(reqwest::header::RANGE, "bytes=0-0")
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .ok()?;
    if !matches!(response.status().as_u16(), 200 | 206)
        || response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)?
            .to_str()
            .ok()?
            .starts_with("text/")
        || response.chunk().await.ok()??.is_empty()
    {
        return None;
    }
    Some(link)
}

fn valid_filename(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
}

/// Checks the GitHub releases feed and compares it with the compiled app
/// version. This only detects availability; installation still belongs to a
/// future signed updater pipeline.
///
/// 通道规则:
/// - stable:候选只含正式版,标准 semver 比较;
/// - dev:候选含 prerelease 快照(`X-rc.N`,兼容旧 `X-dev.N`),同基版本快照
///   视为比该正式版更新(快照构建自 tag 之后的提交)。
#[tauri::command]
pub async fn check_for_updates(channel: Option<String>) -> Result<UpdateStatus, String> {
    let channel = UpdateChannel::from_param(channel);
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let mut result = Err("no matching release".to_owned());
    for fallback in [false, true] {
        result = fetch_releases(channel, fallback)
            .await
            .and_then(|releases| {
                let status = select_update(&current_version, channel, releases);
                status
                    .latest_version
                    .is_some()
                    .then_some(status)
                    .ok_or_else(|| "no matching release".to_owned())
            });
        if result.is_ok() {
            break;
        }
    }
    let status = result?;
    log::info!(
        target: "app.update",
        "checked updates: channel={:?}, current={}, latest={:?}, available={}",
        channel,
        status.current_version,
        status.latest_version,
        status.update_available
    );
    Ok(status)
}

fn select_update(
    current_raw: &str,
    channel: UpdateChannel,
    releases: Vec<GithubRelease>,
) -> UpdateStatus {
    let current = Version::parse(&normalize_version(current_raw)).ok();

    // rank 与 is_remote_version_newer 全序一致(见测试):最新候选不比当前新,
    // 则没有任何候选比当前新,因此只跟踪一个 latest 即同时得到"有更新时的新版"
    // 与"已是最新时可展示的最近发布"。
    let latest = releases
        .into_iter()
        .filter(|release| !release.draft && (channel == UpdateChannel::Dev || !release.prerelease))
        .filter_map(|release| {
            Version::parse(&normalize_version(&release.tag_name))
                .ok()
                .filter(|v| {
                    v.pre.is_empty()
                        || (channel == UpdateChannel::Dev && snapshot_number(v).is_some())
                })
                .map(|version| (release, version))
        })
        .max_by(|(_, a), (_, b)| remote_rank(a).cmp(&remote_rank(b)));

    let update_available = match (&current, &latest) {
        (Some(current), Some((_, remote))) => is_remote_version_newer(current, remote),
        // 当前版本号无法解析时退化为字符串不等比较,避免永远提示或永不提示
        (None, Some((release, _))) => {
            normalize_version(&release.tag_name) != normalize_version(current_raw)
        }
        (_, None) => false,
    };

    let (latest_version, release_url, release_name, release_notes, published_at, assets) =
        match latest {
            Some((release, remote)) => (
                Some(remote.to_string()),
                Some(format!(
                    "{PROJECT_REPOSITORY_URL}/releases/tag/{}",
                    release.tag_name
                )),
                release.name,
                release.body,
                release.published_at,
                release
                    .assets
                    .into_iter()
                    .filter(|asset| valid_filename(&asset.name))
                    .map(|asset| ReleaseAsset {
                        download_url: format!(
                            "{PROJECT_REPOSITORY_URL}/releases/download/{}/{}",
                            release.tag_name, asset.name
                        ),
                        name: asset.name,
                    })
                    .collect(),
            ),
            None => (None, None, None, None, None, Vec::new()),
        };

    UpdateStatus {
        current_version: current_raw.to_string(),
        latest_version,
        update_available,
        release_url,
        release_name,
        release_notes,
        published_at,
        assets,
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
    }
}

/// Restarts the app after a setting change that only takes effect at startup.
#[tauri::command]
pub fn app_restart(app: tauri::AppHandle) {
    log::info!(target: "app.update", "restarting application by user request");
    app.restart();
}

fn normalize_version(raw: &str) -> String {
    raw.trim().trim_start_matches('v').to_string()
}

/// 提取快照序号:`1.0.7-rc.5` -> `Some(5)`;兼容旧版 `1.0.7-dev.141` 快照,
/// 让存量 dev 构建在新规则下仍能正确比较。
fn snapshot_number(version: &Version) -> Option<u64> {
    version
        .pre
        .as_str()
        .strip_prefix("rc.")
        .or_else(|| version.pre.as_str().strip_prefix("dev."))?
        .parse()
        .ok()
}

// RC 构建来自正式版标签之后的提交。忽略不影响先后顺序的构建元数据。
fn remote_rank(version: &Version) -> (u64, u64, u64, Option<u64>) {
    (
        version.major,
        version.minor,
        version.patch,
        snapshot_number(version),
    )
}

fn is_remote_version_newer(current: &Version, remote: &Version) -> bool {
    remote_rank(remote) > remote_rank(current)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(raw: &str) -> Version {
        Version::parse(raw).unwrap()
    }

    fn release(tag: &str, prerelease: bool) -> GithubRelease {
        GithubRelease {
            tag_name: tag.to_string(),
            name: None,
            body: None,
            published_at: None,
            draft: false,
            prerelease,
            assets: Vec::new(),
        }
    }

    #[test]
    fn comparison_prefers_exact_build_over_snapshot_count() {
        let sha = "a".repeat(40);
        let v = v("1.2.3-rc.10");
        assert_eq!(comparison_range(&v, Some(&sha)), (sha, 0));
        assert_eq!(comparison_range(&v, Some("invalid")), ("v1.2.3".into(), 10));
    }

    #[test]
    fn deleted_snapshot_uses_stable_base_and_offset() {
        assert_eq!(comparison_start(&v("1.2.3-rc.10")), ("v1.2.3".into(), 10));
        assert!(!valid_filename("../other.exe"));
    }

    #[test]
    fn snapshot_number_parses_rc_and_legacy_dev() {
        assert_eq!(snapshot_number(&v("1.0.7-rc.5")), Some(5));
        assert_eq!(snapshot_number(&v("1.0.7-dev.141+141")), Some(141));
        assert_eq!(snapshot_number(&v("1.0.7")), None);
        assert_eq!(snapshot_number(&v("1.0.7-beta.1")), None);
    }

    #[test]
    fn stable_current_plain_semver() {
        assert!(is_remote_version_newer(&v("1.0.7"), &v("1.0.8")));
        assert!(!is_remote_version_newer(&v("1.0.7"), &v("1.0.7")));
        assert!(!is_remote_version_newer(&v("1.0.7"), &v("1.0.6")));
    }

    #[test]
    fn stable_current_accepts_same_or_higher_base_snapshot() {
        // dev 通道下,同基版本快照构建自正式版 tag 之后的提交,算更新
        assert!(is_remote_version_newer(&v("1.0.7"), &v("1.0.7-rc.1")));
        assert!(is_remote_version_newer(&v("1.0.6"), &v("1.0.7-rc.1")));
        assert!(!is_remote_version_newer(&v("1.0.8"), &v("1.0.7-rc.9")));
    }

    #[test]
    fn snapshot_current_ignores_same_base_stable() {
        // 基于 v1.0.7 之后代码的快照不应再提示 v1.0.7 是"新版本"
        assert!(!is_remote_version_newer(&v("1.0.7-rc.5"), &v("1.0.7")));
        assert!(!is_remote_version_newer(&v("1.0.7-rc.5"), &v("1.0.6")));
        assert!(is_remote_version_newer(&v("1.0.7-rc.5"), &v("1.0.8")));
    }

    #[test]
    fn snapshot_current_compares_snapshots_by_base_then_number() {
        assert!(is_remote_version_newer(&v("1.0.7-rc.5"), &v("1.0.7-rc.6")));
        assert!(!is_remote_version_newer(&v("1.0.7-rc.5"), &v("1.0.7-rc.5")));
        assert!(!is_remote_version_newer(&v("1.0.7-rc.5"), &v("1.0.7-rc.4")));
        assert!(is_remote_version_newer(&v("1.0.7-rc.5"), &v("1.0.8-rc.1")));
        assert!(!is_remote_version_newer(&v("1.0.7-rc.5"), &v("1.0.6-rc.9")));
        // 旧版 dev 快照与新 rc 快照按同一序号轴比较
        assert!(is_remote_version_newer(
            &v("1.0.7-dev.141+141"),
            &v("1.0.7-rc.142")
        ));
        assert!(!is_remote_version_newer(
            &v("1.0.7-rc.142"),
            &v("1.0.7-dev.141+141")
        ));
    }

    #[test]
    fn remote_rank_orders_base_then_snapshot_then_number() {
        assert!(remote_rank(&v("1.0.8")) > remote_rank(&v("1.0.7-rc.9")));
        // 同基版本快照高于正式版
        assert!(remote_rank(&v("1.0.7-rc.1")) > remote_rank(&v("1.0.7")));
        assert!(remote_rank(&v("1.0.7-rc.6")) > remote_rank(&v("1.0.7-rc.5")));
        assert!(remote_rank(&v("1.0.7")) > remote_rank(&v("1.0.6-rc.9")));
    }

    #[test]
    fn rank_max_agrees_with_newer() {
        // select_update 只跟踪 rank 最大的候选:rank 更高者必须同样被判定为更新,
        // 否则"最新候选"与"有更新"会给出矛盾答案。
        let current = v("1.0.7-rc.5");
        let candidates = [
            v("1.0.6"),
            v("1.0.7"),
            v("1.0.7-rc.4"),
            v("1.0.7-rc.6"),
            v("1.0.8"),
            v("1.0.8-rc.1"),
        ];
        let mut sorted = candidates.to_vec();
        sorted.sort_by_key(remote_rank);
        for pair in sorted.windows(2) {
            let (lower, higher) = (&pair[0], &pair[1]);
            if is_remote_version_newer(&current, lower) {
                assert!(
                    is_remote_version_newer(&current, higher),
                    "rank({higher}) > rank({lower}) 但 newer 判定不一致"
                );
            }
        }
    }

    #[test]
    fn stable_channel_ignores_prereleases() {
        let releases = vec![
            release("v1.0.8", false),
            release("v1.0.8-rc.2", true),
            release("v1.0.8-rc.1", false),
            release("v1.0.7", false),
        ];
        let status = select_update("1.0.7", UpdateChannel::Stable, releases.clone());
        assert_eq!(status.latest_version.as_deref(), Some("1.0.8"));
        assert!(status.update_available);

        // 已是最新正式版时,dev 快照不影响"已是最新"的结论
        let status = select_update("1.0.8", UpdateChannel::Stable, releases);
        assert_eq!(status.latest_version.as_deref(), Some("1.0.8"));
        assert!(!status.update_available);
    }

    #[test]
    fn dev_channel_prefers_newest_snapshot() {
        let releases = vec![
            release("v1.0.8", false),
            release("v1.0.8-rc.2", true),
            release("v1.0.8-rc.1", false),
            release("v1.0.8-rc.1", true),
        ];
        // 同基版本快照高于正式版:rc.2 构建自 v1.0.8 之后
        let status = select_update("1.0.8", UpdateChannel::Dev, releases.clone());
        assert_eq!(status.latest_version.as_deref(), Some("1.0.8-rc.2"));
        assert!(status.update_available);

        let status = select_update("1.0.8-rc.2", UpdateChannel::Dev, releases);
        assert!(!status.update_available);
    }

    #[test]
    fn dev_channel_offers_snapshot_to_stable_user() {
        let releases = vec![release("v1.0.7", false), release("v1.0.7-rc.3", true)];
        let status = select_update("1.0.7", UpdateChannel::Dev, releases);
        assert_eq!(status.latest_version.as_deref(), Some("1.0.7-rc.3"));
        assert!(status.update_available);
    }

    #[test]
    fn drafts_and_unparseable_tags_are_skipped() {
        let mut draft = release("v9.9.9", false);
        draft.draft = true;
        let releases = vec![draft, release("nightly", true), release("v1.0.7", false)];
        let status = select_update("1.0.6", UpdateChannel::Dev, releases);
        assert_eq!(status.latest_version.as_deref(), Some("1.0.7"));
        assert!(status.update_available);
    }

    #[test]
    fn channel_defaults_and_overrides() {
        assert_eq!(default_update_channel("1.0.8-rc.12+42"), "dev");
        assert_eq!(default_update_channel("1.0.8"), "stable");
        assert_eq!(
            UpdateChannel::from_param(None),
            UpdateChannel::from_param(Some(
                default_update_channel(env!("CARGO_PKG_VERSION")).into()
            ))
        );
        assert!(matches!(
            UpdateChannel::from_param(Some("stable".to_string())),
            UpdateChannel::Stable
        ));
        assert!(matches!(
            UpdateChannel::from_param(Some("nightly".to_string())),
            UpdateChannel::Stable
        ));
        assert!(matches!(
            UpdateChannel::from_param(Some("dev".to_string())),
            UpdateChannel::Dev
        ));
    }
}
