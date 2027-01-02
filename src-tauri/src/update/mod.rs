mod platform;

use platform::PackageFormat;
use semver::Version;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri_plugin_opener::OpenerExt;

const REPO_URL: &str = "https://github.com/Rockytkg/xterm";
const RELEASE_DOWNLOAD_PREFIX: &str = "https://github.com/Rockytkg/xterm/releases/download/";
const API: &str = "https://api.github.com/repos/Rockytkg/xterm";
const MIRROR: &str = "https://gh-proxy.org/";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    latest_version: Option<String>,
    update_available: bool,
    release_url: Option<String>,
    release_name: Option<String>,
    release_notes: Option<String>,
    published_at: Option<String>,
    asset_url: Option<String>,
}

#[derive(Deserialize)]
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

#[derive(Deserialize)]
struct GithubAsset {
    name: String,
}

/// 更新通道：stable 只与正式版比较；dev 额外接收 prerelease 快照。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UpdateChannel {
    Stable,
    Dev,
}

impl UpdateChannel {
    fn from_param(raw: Option<&str>) -> Self {
        match raw.unwrap_or_else(|| default_update_channel(env!("CARGO_PKG_VERSION"))) {
            "dev" => Self::Dev,
            _ => Self::Stable,
        }
    }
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

async fn fetch_json<T: serde::de::DeserializeOwned>(path: &str) -> Result<T, String> {
    let client = crate::http::shared_client()?;
    let mut last_error = String::new();
    for (prefix, timeout_secs) in [(MIRROR, 5), ("", 8)] {
        let attempt = async {
            client
                .get(format!("{prefix}{API}/{path}"))
                .timeout(Duration::from_secs(timeout_secs))
                .send()
                .await?
                .error_for_status()?
                .json::<T>()
                .await
        }
        .await;
        match attempt {
            Ok(value) => return Ok(value),
            Err(error) => last_error = error.to_string(),
        }
    }
    Err(last_error)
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

// CI 会清理旧快照标签；优先用精确构建 SHA 比较，否则回退正式标签加提交数偏移。
fn comparison_base(current: &Version, sha: Option<&str>) -> (String, usize) {
    if let Some(hash) = sha.filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())) {
        return (hash.to_owned(), 0);
    }
    let base = Version::new(current.major, current.minor, current.patch);
    (
        format!("v{base}"),
        snapshot_number(current).unwrap_or_default() as usize,
    )
}

#[tauri::command]
pub async fn update_release_notes(latest: String) -> Option<String> {
    let current = Version::parse(env!("CARGO_PKG_VERSION")).ok()?;
    let target = Version::parse(&latest).ok()?;
    if remote_rank(&target) <= remote_rank(&current) {
        return None;
    }
    let (base, skip) = comparison_base(&current, option_env!("GITHUB_SHA"));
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
    loop {
        let page = start / 100 + 1;
        let path = format!("compare/{base}...v{target}?per_page=100&page={page}");
        let data: Comparison = fetch_json(&path).await.ok()?;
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

/// 校验浏览器下载跳转只允许指向本仓库指定版本标签的安装包文件。
fn valid_asset_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix(RELEASE_DOWNLOAD_PREFIX) else {
        return false;
    };
    let Some((tag, name)) = rest.split_once('/') else {
        return false;
    };
    tag.strip_prefix('v')
        .and_then(|raw| Version::parse(raw).ok())
        .is_some()
        && valid_filename(name)
}

async fn mirror_link(url: &str) -> Option<String> {
    let link = format!("{MIRROR}{url}");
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

/// 原生侧完成镜像可达性探测并直接打开浏览器下载，省去前端多跳 IPC。
#[tauri::command]
pub async fn open_update_download(app: tauri::AppHandle, url: String) -> Result<(), String> {
    if !valid_asset_url(&url) {
        return Err("invalid release asset url".to_owned());
    }
    let target = mirror_link(&url).await.unwrap_or(url);
    app.opener()
        .open_url(&target, None::<&str>)
        .map_err(|error| error.to_string())
}

fn valid_filename(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
}

/// 查询 GitHub releases 并与编译时版本比较，同时选定匹配当前平台与架构的安装包。
#[tauri::command]
pub async fn check_for_updates(channel: Option<String>) -> Result<UpdateStatus, String> {
    let channel = UpdateChannel::from_param(channel.as_deref());
    let current_version = env!("CARGO_PKG_VERSION");
    let releases = match channel {
        UpdateChannel::Stable => fetch_json("releases/latest").await.map(|item| vec![item]),
        UpdateChannel::Dev => fetch_json("releases?per_page=10").await,
    }?;
    let status = select_update(
        current_version,
        channel,
        releases,
        platform::current_package_format(),
        std::env::consts::ARCH,
    );
    if status.latest_version.is_none() {
        return Err("no matching release".to_owned());
    }
    log::info!(
        target: "app.update",
        "checked updates: channel={channel:?}, current={current_version}, latest={:?}, available={}",
        status.latest_version,
        status.update_available
    );
    Ok(status)
}

fn select_update(
    current_raw: &str,
    channel: UpdateChannel,
    releases: Vec<GithubRelease>,
    package_format: Option<PackageFormat>,
    arch: &str,
) -> UpdateStatus {
    let current = Version::parse(normalize_version(current_raw)).ok();

    // rank 与更新判定使用同一全序：只需跟踪 rank 最大的候选。
    let latest = releases
        .into_iter()
        .filter(|release| !release.draft && (channel == UpdateChannel::Dev || !release.prerelease))
        .filter_map(|release| {
            let version = Version::parse(normalize_version(&release.tag_name)).ok()?;
            (version.pre.is_empty()
                || (channel == UpdateChannel::Dev && snapshot_number(&version).is_some()))
            .then_some((release, version))
        })
        .max_by_key(|(_, version)| remote_rank(version));

    let update_available = match (&current, &latest) {
        (Some(current), Some((_, remote))) => remote_rank(remote) > remote_rank(current),
        // 当前版本号无法解析时退化为字符串不等比较，避免永远提示或永不提示
        (None, Some((release, _))) => {
            normalize_version(&release.tag_name) != normalize_version(current_raw)
        }
        (_, None) => false,
    };

    let Some((release, remote)) = latest else {
        return UpdateStatus {
            latest_version: None,
            update_available,
            release_url: None,
            release_name: None,
            release_notes: None,
            published_at: None,
            asset_url: None,
        };
    };

    let tag_name = release.tag_name;
    let suffix = package_format.and_then(|format| format.asset_suffix(arch));
    let asset_url = suffix
        .and_then(|suffix| {
            release.assets.into_iter().find(|item| {
                valid_filename(&item.name) && item.name.to_lowercase().ends_with(suffix)
            })
        })
        .map(|item| format!("{RELEASE_DOWNLOAD_PREFIX}{tag_name}/{}", item.name));

    UpdateStatus {
        latest_version: Some(remote.to_string()),
        update_available,
        release_url: Some(format!("{REPO_URL}/releases/tag/{tag_name}")),
        release_name: release.name,
        release_notes: release.body,
        published_at: release.published_at,
        asset_url,
    }
}

fn normalize_version(raw: &str) -> &str {
    raw.trim().trim_start_matches('v')
}

/// 提取快照序号：`1.0.7-rc.5` -> `Some(5)`；兼容旧版 `1.0.7-dev.141` 快照。
fn snapshot_number(version: &Version) -> Option<u64> {
    version
        .pre
        .as_str()
        .strip_prefix("rc.")
        .or_else(|| version.pre.as_str().strip_prefix("dev."))?
        .parse()
        .ok()
}

// RC 快照构建自同基版本正式 tag 之后的提交，故同基版本快照排在正式版之后。
fn remote_rank(version: &Version) -> (u64, u64, u64, Option<u64>) {
    (
        version.major,
        version.minor,
        version.patch,
        snapshot_number(version),
    )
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
    fn channel_and_semver_rules_share_one_rank_order() {
        assert_eq!(snapshot_number(&v("1.0.7-rc.5")), Some(5));
        assert_eq!(snapshot_number(&v("1.0.7-dev.141+141")), Some(141));
        assert_eq!(snapshot_number(&v("1.0.7")), None);
        assert_eq!(default_update_channel("1.0.8-rc.12+42"), "dev");
        assert_eq!(default_update_channel("1.0.8"), "stable");
        assert_eq!(
            UpdateChannel::from_param(Some("nightly")),
            UpdateChannel::Stable
        );
        assert_eq!(UpdateChannel::from_param(Some("dev")), UpdateChannel::Dev);

        assert!(remote_rank(&v("1.0.8")) > remote_rank(&v("1.0.7-rc.9")));
        assert!(remote_rank(&v("1.0.7-rc.1")) > remote_rank(&v("1.0.7")));
        assert!(remote_rank(&v("1.0.7-dev.141+141")) < remote_rank(&v("1.0.7-rc.142")));

        let releases = || {
            vec![
                release("v1.0.8", false),
                release("v1.0.8-rc.2", true),
                release("v1.0.8-rc.1", false),
                release("v1.0.7", false),
            ]
        };
        let stable = select_update("1.0.7", UpdateChannel::Stable, releases(), None, "x86_64");
        assert_eq!(
            (stable.latest_version.as_deref(), stable.update_available),
            (Some("1.0.8"), true)
        );
        let latest_stable =
            select_update("1.0.8", UpdateChannel::Stable, releases(), None, "x86_64");
        assert!(!latest_stable.update_available);
        let dev = select_update("1.0.8", UpdateChannel::Dev, releases(), None, "x86_64");
        assert_eq!(
            (dev.latest_version.as_deref(), dev.update_available),
            (Some("1.0.8-rc.2"), true)
        );

        let mut draft = release("v9.9.9", false);
        draft.draft = true;
        let skipped = select_update(
            "1.0.6",
            UpdateChannel::Dev,
            vec![draft, release("nightly", true), release("v1.0.7", false)],
            None,
            "x86_64",
        );
        assert_eq!(skipped.latest_version.as_deref(), Some("1.0.7"));
    }

    #[test]
    fn validates_asset_url_and_comparison_base() {
        assert!(valid_asset_url(
            "https://github.com/Rockytkg/xterm/releases/download/v1.2.3/XTerm_1.2.3_x64-setup.exe"
        ));
        for bad in [
            "https://github.com/other/repo/releases/download/v1.2.3/a.exe",
            "https://github.com/Rockytkg/xterm/releases/download/latest/a.exe",
            "https://github.com/Rockytkg/xterm/releases/download/v1.2.3/a/b.exe",
            "https://github.com/Rockytkg/xterm/releases/download/v1.2.3/../evil_x64-setup.exe",
            "file:///etc/passwd",
        ] {
            assert!(!valid_asset_url(bad), "{bad}");
        }

        let current = v("1.2.3-rc.10");
        assert_eq!(
            comparison_base(&current, Some(&"a".repeat(40))),
            ("a".repeat(40), 0)
        );
        assert_eq!(
            comparison_base(&current, Some("bad")),
            ("v1.2.3".into(), 10)
        );
        assert_eq!(comparison_base(&current, None), ("v1.2.3".into(), 10));
    }

    #[test]
    fn selects_platform_asset_url_without_appimage_fallback() {
        let asset_names = [
            "XTerm_1.2.3_amd64.AppImage",
            "XTerm_1.2.3_x64-setup.exe",
            "XTerm_1.2.3_arm64-setup.exe",
            "XTerm_1.2.3_x64_en-US.msi",
            "XTerm_1.2.3_x64.dmg",
            "XTerm_1.2.3_aarch64.dmg",
            "XTerm-1.2.3-1-x86_64.pkg.tar.zst",
            "XTerm_1.2.3_amd64.deb",
            "XTerm-1.2.3-1.x86_64.rpm",
        ];
        let cases = [
            (
                Some(PackageFormat::Nsis),
                "x86_64",
                Some("XTerm_1.2.3_x64-setup.exe"),
            ),
            (
                Some(PackageFormat::Nsis),
                "aarch64",
                Some("XTerm_1.2.3_arm64-setup.exe"),
            ),
            (
                Some(PackageFormat::Dmg),
                "x86_64",
                Some("XTerm_1.2.3_x64.dmg"),
            ),
            (
                Some(PackageFormat::Dmg),
                "aarch64",
                Some("XTerm_1.2.3_aarch64.dmg"),
            ),
            (
                Some(PackageFormat::Pacman),
                "x86_64",
                Some("XTerm-1.2.3-1-x86_64.pkg.tar.zst"),
            ),
            (
                Some(PackageFormat::Deb),
                "x86_64",
                Some("XTerm_1.2.3_amd64.deb"),
            ),
            (Some(PackageFormat::Deb), "aarch64", None),
            (
                Some(PackageFormat::Rpm),
                "x86_64",
                Some("XTerm-1.2.3-1.x86_64.rpm"),
            ),
            (None, "x86_64", None),
        ];
        for (format, arch, expected) in cases {
            let mut item = release("v1.2.3", false);
            item.assets = asset_names
                .iter()
                .map(|name| GithubAsset {
                    name: (*name).into(),
                })
                .collect();
            let status = select_update("1.0.0", UpdateChannel::Stable, vec![item], format, arch);
            let expected_url =
                expected.map(|name| format!("{RELEASE_DOWNLOAD_PREFIX}v1.2.3/{name}"));
            assert_eq!(
                status.asset_url, expected_url,
                "format={format:?} arch={arch}"
            );
            assert_eq!(
                status.release_url.as_deref(),
                Some("https://github.com/Rockytkg/xterm/releases/tag/v1.2.3")
            );
        }
    }
}
