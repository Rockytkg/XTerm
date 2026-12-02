use semver::Version;
use serde::{Deserialize, Serialize};

const PROJECT_REPOSITORY_URL: &str = "https://github.com/Rockytkg/xterm";
const PROJECT_ISSUES_URL: &str = "https://github.com/Rockytkg/xterm/issues";
const PROJECT_AUTHOR_URL: &str = "https://github.com/Rockytkg";
const PROJECT_LICENSE_URL: &str = "https://github.com/Rockytkg/xterm/blob/main/LICENSE";
const PROJECT_LICENSE: &str = "MIT";
const PROJECT_AUTHOR: &str = "Rockytkg";
const APP_DISPLAY_NAME: &str = "XTerm";
const GITHUB_RELEASES_URL: &str =
    "https://api.github.com/repos/Rockytkg/xterm/releases?per_page=30";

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
    browser_download_url: Option<String>,
}

#[derive(Deserialize, Clone)]
struct GithubRelease {
    tag_name: String,
    name: Option<String>,
    html_url: Option<String>,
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

impl UpdateChannel {
    /// 未携带或无法识别的值一律回落 stable：宁可少提示，不错推快照。
    fn from_param(raw: Option<String>) -> Self {
        match raw.as_deref() {
            Some("dev") => Self::Dev,
            _ => Self::Stable,
        }
    }

    fn accepts(self, release: &GithubRelease) -> bool {
        !release.draft && (self == Self::Dev || !release.prerelease)
    }
}

/// Returns compile-time app metadata used by the About screen.
///
/// The version comes from Cargo package metadata, so release builds display the
/// version that was compiled instead of a duplicated frontend constant.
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
    let client = crate::http::shared_client()
        .map_err(|error| format!("failed to create update client: {error}"))?;

    let releases = client
        .get(GITHUB_RELEASES_URL)
        .timeout(std::time::Duration::from_secs(12))
        .send()
        .await
        .map_err(|error| format!("failed to request releases: {error}"))?
        .error_for_status()
        .map_err(|error| format!("releases request failed: {error}"))?
        .json::<Vec<GithubRelease>>()
        .await
        .map_err(|error| format!("failed to parse releases: {error}"))?;

    let status = select_update(&current_version, channel, releases);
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
        .filter(|release| channel.accepts(release))
        .filter_map(|release| {
            Version::parse(&normalize_version(&release.tag_name))
                .ok()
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
                release.html_url,
                release.name,
                release.body,
                release.published_at,
                release
                    .assets
                    .into_iter()
                    .filter_map(|asset| {
                        asset.browser_download_url.map(|url| ReleaseAsset {
                            name: asset.name,
                            download_url: url,
                        })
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

fn base_version(version: &Version) -> Version {
    Version::new(version.major, version.minor, version.patch)
}

/// 候选版本排序键:基版本越高越新;同基版本快照高于正式版(快照构建自该 tag
/// 之后的提交);快照之间比序号。
fn remote_rank(version: &Version) -> (u64, u64, u64, u8, u64) {
    (
        version.major,
        version.minor,
        version.patch,
        u8::from(snapshot_number(version).is_some()),
        snapshot_number(version).unwrap_or(0),
    )
}

fn is_remote_version_newer(current: &Version, remote: &Version) -> bool {
    match (snapshot_number(current), snapshot_number(remote)) {
        // 当前为快照:正式版只有基版本更高才算覆盖(同基版本正式版发布于快照
        // 所基于的 tag,代码并不比快照新)
        (Some(_), None) => *remote > base_version(current),
        // 快照对快照:基版本更高,或同基版本序号更大
        (Some(current_n), Some(remote_n)) => {
            let (current_base, remote_base) = (base_version(current), base_version(remote));
            remote_base > current_base || (remote_base == current_base && remote_n > current_n)
        }
        (None, None) => remote > current,
        // 当前为正式版:同基版本或更高基版本的快照都构建自更晚的提交,算更新
        (None, Some(_)) => base_version(remote) >= *current,
    }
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
            html_url: None,
            body: None,
            published_at: None,
            draft: false,
            prerelease,
            assets: Vec::new(),
        }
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
    fn channel_param_defaults_to_stable() {
        assert!(matches!(
            UpdateChannel::from_param(None),
            UpdateChannel::Stable
        ));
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
