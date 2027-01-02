//! 宿主平台的安装包格式识别与资产文件名后缀规则。

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PackageFormat {
    #[cfg(any(target_os = "windows", test))]
    Nsis,
    #[cfg(any(target_os = "macos", test))]
    Dmg,
    #[cfg(any(target_os = "linux", test))]
    Pacman,
    #[cfg(any(target_os = "linux", test))]
    Deb,
    #[cfg(any(target_os = "linux", test))]
    Rpm,
}

impl PackageFormat {
    pub(super) fn asset_suffix(self, arch: &str) -> Option<&'static str> {
        match (self, arch) {
            #[cfg(any(target_os = "windows", test))]
            (Self::Nsis, "x86_64") => Some("_x64-setup.exe"),
            #[cfg(any(target_os = "windows", test))]
            (Self::Nsis, "aarch64") => Some("_arm64-setup.exe"),
            #[cfg(any(target_os = "macos", test))]
            (Self::Dmg, "x86_64") => Some("_x64.dmg"),
            #[cfg(any(target_os = "macos", test))]
            (Self::Dmg, "aarch64") => Some("_aarch64.dmg"),
            #[cfg(any(target_os = "linux", test))]
            (Self::Pacman, "x86_64") => Some("-x86_64.pkg.tar.zst"),
            #[cfg(any(target_os = "linux", test))]
            (Self::Pacman, "aarch64") => Some("-aarch64.pkg.tar.zst"),
            #[cfg(any(target_os = "linux", test))]
            (Self::Deb, "x86_64") => Some("_amd64.deb"),
            #[cfg(any(target_os = "linux", test))]
            (Self::Deb, "aarch64") => Some("_arm64.deb"),
            #[cfg(any(target_os = "linux", test))]
            (Self::Rpm, "x86_64") => Some(".x86_64.rpm"),
            #[cfg(any(target_os = "linux", test))]
            (Self::Rpm, "aarch64") => Some(".aarch64.rpm"),
            _ => None,
        }
    }
}

#[cfg(target_os = "windows")]
pub(super) fn current_package_format() -> Option<PackageFormat> {
    Some(PackageFormat::Nsis)
}

#[cfg(target_os = "macos")]
pub(super) fn current_package_format() -> Option<PackageFormat> {
    Some(PackageFormat::Dmg)
}

// 只匹配发行版安装包，不回落 AppImage 通用包；未识别的发行版由前端打开发布页自选。
#[cfg(target_os = "linux")]
pub(super) fn current_package_format() -> Option<PackageFormat> {
    let os_release = std::fs::read_to_string("/etc/os-release").ok()?;
    linux_package_format(&os_release)
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub(super) fn current_package_format() -> Option<PackageFormat> {
    None
}

#[cfg(any(target_os = "linux", test))]
fn linux_package_format(os_release: &str) -> Option<PackageFormat> {
    let mut id = "";
    let mut id_like = "";
    for line in os_release.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let value = unquote_value(value.trim());
        match key.trim() {
            "ID" => id = value,
            "ID_LIKE" => id_like = value,
            _ => {}
        }
    }
    if id == "arch" || has_token(id_like, "arch") {
        Some(PackageFormat::Pacman)
    } else if matches!(id, "debian" | "ubuntu")
        || has_token(id_like, "debian")
        || has_token(id_like, "ubuntu")
    {
        Some(PackageFormat::Deb)
    } else if matches!(id, "fedora" | "rhel" | "centos")
        || has_token(id_like, "fedora")
        || has_token(id_like, "rhel")
    {
        Some(PackageFormat::Rpm)
    } else {
        None
    }
}

#[cfg(any(target_os = "linux", test))]
fn has_token(list: &str, token: &str) -> bool {
    list.split_whitespace().any(|item| item == token)
}

#[cfg(any(target_os = "linux", test))]
fn unquote_value(value: &str) -> &str {
    let bytes = value.as_bytes();
    if bytes.len() >= 2
        && ((bytes[0] == b'"' && bytes[bytes.len() - 1] == b'"')
            || (bytes[0] == b'\'' && bytes[bytes.len() - 1] == b'\''))
    {
        &value[1..value.len() - 1]
    } else {
        value
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_distro_family_parses_id_and_id_like_tokens() {
        let cases = [
            ("ID=arch\n", Some(PackageFormat::Pacman)),
            (
                "ID=manjaro\nID_LIKE=\"arch\"\n",
                Some(PackageFormat::Pacman),
            ),
            ("ID=ubuntu\nID_LIKE=debian\n", Some(PackageFormat::Deb)),
            (
                "ID=linuxmint\nID_LIKE='ubuntu debian'\n",
                Some(PackageFormat::Deb),
            ),
            (
                "ID=rocky\nID_LIKE=\"rhel centos fedora\"\n",
                Some(PackageFormat::Rpm),
            ),
            ("ID=alpine\nID_LIKE=archlinux\n", None),
        ];
        for (input, expected) in cases {
            assert_eq!(linux_package_format(input), expected, "{input:?}");
        }
    }
}
