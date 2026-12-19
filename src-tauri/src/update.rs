//! Update check against the public GitHub repo's latest release.
//!
//! Runs on the app's own direct connection (not through the account
//! route/forwarder — the check must work while the route is blocked,
//! and it sends nothing but a plain HTTPS GET to api.github.com).
//! Never downloads or installs anything; the UI only offers a link
//! to the release page. Failures (offline, rate limit) are silent
//! unless the user asked manually.

use serde::Serialize;

pub const RELEASES_URL: &str = "https://github.com/moccalatte/muse-deck/releases";
const LATEST_API: &str = "https://api.github.com/repos/moccalatte/muse-deck/releases/latest";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub latest_version: String,
    pub release_url: String,
}

/// Parse "v1.2.3" / "1.2.3" into a comparable tuple. Prerelease or
/// malformed tags return None (ignored, never offered as updates).
pub fn parse_version(tag: &str) -> Option<(u64, u64, u64)> {
    let raw = tag.trim().strip_prefix('v').unwrap_or(tag.trim());
    if raw.contains('-') || raw.contains('+') {
        return None;
    }
    let mut parts = raw.split('.');
    let major: u64 = parts.next()?.parse().ok()?;
    let minor: u64 = parts.next()?.parse().ok()?;
    let patch: u64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// Whether an available update should be offered. "Skip this
/// version" silences automatic checks for exactly that release; a
/// manual check always answers, and any newer release is offered
/// again because it no longer equals the skipped version.
pub fn should_offer(latest_version: &str, skipped: Option<&str>, manual: bool) -> bool {
    manual || skipped != Some(latest_version)
}

pub fn is_newer(current: &str, latest_tag: &str) -> bool {
    match (parse_version(current), parse_version(latest_tag)) {
        (Some(current), Some(latest)) => latest > current,
        _ => false,
    }
}

/// Extract (tag, html_url) from a GitHub releases/latest JSON body.
pub fn parse_release_json(body: &str) -> Option<(String, String)> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    if value.get("draft").and_then(|v| v.as_bool()) == Some(true)
        || value.get("prerelease").and_then(|v| v.as_bool()) == Some(true)
    {
        return None;
    }
    let tag = value.get("tag_name")?.as_str()?.to_string();
    let url = value
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or(RELEASES_URL)
        .to_string();
    Some((tag, url))
}

/// Ok(Some) = newer release exists, Ok(None) = up to date,
/// Err = check failed (caller decides whether to stay silent).
pub fn check_for_update(current_version: &str) -> Result<Option<UpdateInfo>, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(5))
        .timeout_read(std::time::Duration::from_secs(8))
        .user_agent("MuseDeck/0.1 (+https://github.com/moccalatte/muse-deck)")
        .build();
    let body = agent
        .get(LATEST_API)
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| format!("Update check failed: {e}"))?
        .into_string()
        .map_err(|e| format!("Update check failed: {e}"))?;
    let Some((tag, url)) = parse_release_json(&body) else {
        return Ok(None);
    };
    if is_newer(current_version, &tag) {
        Ok(Some(UpdateInfo {
            latest_version: tag.trim_start_matches('v').to_string(),
            release_url: url,
        }))
    } else {
        Ok(None)
    }
}

/// One downloadable release asset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseAsset {
    pub name: String,
    pub url: String,
}

/// Pick the asset for this OS/arch from a release asset list.
/// Linux prefers the AppImage (self-replacing); the .deb is the
/// fallback. Returns None when no asset fits (honest error upstream).
pub fn pick_asset<'a>(
    assets: &'a [ReleaseAsset],
    os: &str,
    arch: &str,
) -> Option<&'a ReleaseAsset> {
    let want: &[&str] = match (os, arch) {
        ("windows", _) => &["x64-setup.exe"],
        ("macos", "aarch64") => &["aarch64.dmg"],
        ("macos", _) => &["x64.dmg"],
        ("linux", "x86_64") => &["amd64.AppImage", "amd64.deb"],
        _ => return None,
    };
    for suffix in want {
        if let Some(asset) = assets.iter().find(|a| a.name.ends_with(suffix)) {
            return Some(asset);
        }
    }
    None
}

/// Expected SHA-256 for `name` from a SHA256SUMS.txt body.
pub fn expected_checksum(sums: &str, name: &str) -> Option<String> {
    for line in sums.lines() {
        let mut parts = line.split_whitespace();
        let (Some(hash), Some(file)) = (parts.next(), parts.next()) else {
            continue;
        };
        if file.trim_start_matches('*') == name
            && hash.len() == 64
            && hash.chars().all(|c| c.is_ascii_hexdigit())
        {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn fetch_text(url: &str) -> Result<String, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(30))
        .user_agent("MuseDeck update (+https://github.com/moccalatte/muse-deck)")
        .build();
    agent
        .get(url)
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| format!("Download failed: {e}"))?
        .into_string()
        .map_err(|e| format!("Download failed: {e}"))
}

fn fetch_bytes(url: &str) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(300))
        .user_agent("MuseDeck update (+https://github.com/moccalatte/muse-deck)")
        .build();
    let response = agent
        .get(url)
        .call()
        .map_err(|e| format!("Download failed: {e}"))?;
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(400 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Download failed: {e}"))?;
    Ok(bytes)
}

/// Download the newest release asset for this platform, verify its
/// SHA-256 against the release SHA256SUMS.txt, and write it to a
/// temp file. Nothing is installed here; a checksum mismatch is a
/// hard error and the file is deleted.
pub fn download_verified_update() -> Result<std::path::PathBuf, String> {
    let body = fetch_text(LATEST_API)?;
    let value: serde_json::Value =
        serde_json::from_str(&body).map_err(|_| "Release list unreadable.".to_string())?;
    let assets: Vec<ReleaseAsset> = value
        .get("assets")
        .and_then(|a| a.as_array())
        .map(|list| {
            list.iter()
                .filter_map(|asset| {
                    Some(ReleaseAsset {
                        name: asset.get("name")?.as_str()?.to_string(),
                        url: asset.get("browser_download_url")?.as_str()?.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let asset = pick_asset(&assets, std::env::consts::OS, std::env::consts::ARCH)
        .ok_or_else(|| "No update package for this platform in the latest release.".to_string())?
        .clone();
    let sums_asset = assets
        .iter()
        .find(|a| a.name == "SHA256SUMS.txt")
        .ok_or_else(|| "The release has no SHA256SUMS.txt to verify against.".to_string())?;
    let sums = fetch_text(&sums_asset.url)?;
    let expected = expected_checksum(&sums, &asset.name)
        .ok_or_else(|| format!("{} is not listed in SHA256SUMS.txt.", asset.name))?;
    let bytes = fetch_bytes(&asset.url)?;
    let actual = sha256_hex(&bytes);
    if actual != expected {
        return Err(format!(
            "Checksum mismatch for {} — download discarded, nothing installed.",
            asset.name
        ));
    }
    let path = std::env::temp_dir().join(&asset.name);
    std::fs::write(&path, &bytes).map_err(|e| format!("Could not save the update: {e}"))?;
    Ok(path)
}

/// Launch the platform installer for a verified package and return;
/// the caller exits the app so the installer can replace it, and the
/// helper relaunches Muse Deck afterwards where the platform allows.
pub fn launch_installer(package: &std::path::Path) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    {
        // NSIS silent install, then relaunch. The installer hooks
        // close the running app first (same as a manual upgrade).
        let script = format!(
            "Start-Process -FilePath '{}' -ArgumentList '/S' -Wait; Start-Process -FilePath '{}'",
            package.display(),
            exe.display()
        );
        std::process::Command::new("powershell")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
            .spawn()
            .map_err(|e| format!("Could not start the installer: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        let script = format!(
            "M=$(mktemp -d); hdiutil attach -nobrowse -mountpoint \"$M\" '{}' >/dev/null && \
             APP=$(ls -d \"$M\"/*.app | head -1) && \
             DEST=/Applications; [ -w \"$DEST\" ] || DEST=\"$HOME/Applications\"; \
             mkdir -p \"$DEST\"; rm -rf \"$DEST/$(basename \"$APP\")\"; \
             cp -R \"$APP\" \"$DEST/\"; hdiutil detach \"$M\" >/dev/null; \
             open \"$DEST/$(basename \"$APP\")\"",
            package.display()
        );
        std::process::Command::new("sh")
            .args(["-c", &script])
            .spawn()
            .map_err(|e| format!("Could not start the installer: {e}"))?;
    }
    #[cfg(target_os = "linux")]
    {
        let name = package
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if name.ends_with(".AppImage") {
            if let Ok(appimage) = std::env::var("APPIMAGE") {
                let target = std::path::PathBuf::from(appimage);
                let staged = target.with_extension("AppImage.new");
                std::fs::copy(package, &staged)
                    .map_err(|e| format!("Could not stage the update: {e}"))?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ =
                        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755));
                }
                std::fs::rename(&staged, &target)
                    .map_err(|e| format!("Could not replace the AppImage: {e}"))?;
                std::process::Command::new(&target)
                    .spawn()
                    .map_err(|e| format!("Update installed but relaunch failed: {e}"))?;
            } else {
                // Not running as an AppImage: hand the package to
                // the system opener and let the user finish.
                tauri_plugin_opener::open_path(package, None::<&str>).map_err(|e| e.to_string())?;
            }
        } else {
            // .deb: system package install (password prompt), then
            // relaunch. Failure leaves the current app untouched.
            let status = std::process::Command::new("pkexec")
                .args(["dpkg", "-i"])
                .arg(package)
                .status()
                .map_err(|e| format!("Could not start the installer: {e}"))?;
            if !status.success() {
                return Err("Package install was cancelled or failed.".to_string());
            }
            std::process::Command::new(&exe)
                .spawn()
                .map_err(|e| format!("Update installed but relaunch failed: {e}"))?;
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (package, exe);
        return Err("In-app install is not supported on this platform.".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_comparison() {
        assert!(is_newer("0.1.5", "v0.1.6"));
        assert!(is_newer("0.1.5", "v0.2.0"));
        assert!(is_newer("0.1.5", "1.0.0"));
        assert!(!is_newer("0.1.5", "v0.1.5"));
        assert!(!is_newer("0.1.5", "v0.1.4"));
        // Prereleases and junk are never offered.
        assert!(!is_newer("0.1.5", "v0.2.0-beta.1"));
        assert!(!is_newer("0.1.5", "nightly"));
        assert!(!is_newer("0.1.5", "v0.2"));
    }

    #[test]
    fn release_json_parsing() {
        let body = r#"{"tag_name":"v0.2.0","html_url":"https://example.invalid/r","draft":false,"prerelease":false}"#;
        assert_eq!(
            parse_release_json(body),
            Some((
                "v0.2.0".to_string(),
                "https://example.invalid/r".to_string()
            ))
        );
        let pre = r#"{"tag_name":"v0.2.0","prerelease":true}"#;
        assert!(parse_release_json(pre).is_none());
        assert!(parse_release_json("not json").is_none());
    }
    #[test]
    fn skip_this_version_silences_only_that_release() {
        assert!(should_offer("0.1.9", None, false));
        assert!(!should_offer("0.1.9", Some("0.1.9"), false));
        assert!(should_offer("0.1.9", Some("0.1.9"), true));
        assert!(should_offer("0.2.0", Some("0.1.9"), false));
    }
    #[test]
    fn asset_pick_and_checksum() {
        let assets = vec![
            ReleaseAsset {
                name: "Muse.Deck_0.3.6_x64-setup.exe".into(),
                url: "u1".into(),
            },
            ReleaseAsset {
                name: "Muse.Deck_0.3.6_aarch64.dmg".into(),
                url: "u2".into(),
            },
            ReleaseAsset {
                name: "Muse.Deck_0.3.6_x64.dmg".into(),
                url: "u3".into(),
            },
            ReleaseAsset {
                name: "Muse.Deck_0.3.6_amd64.AppImage".into(),
                url: "u4".into(),
            },
            ReleaseAsset {
                name: "Muse.Deck_0.3.6_amd64.deb".into(),
                url: "u5".into(),
            },
            ReleaseAsset {
                name: "MuseDeck-0.3.6-android.apk".into(),
                url: "u6".into(),
            },
        ];
        assert_eq!(pick_asset(&assets, "windows", "x86_64").unwrap().url, "u1");
        assert_eq!(pick_asset(&assets, "macos", "aarch64").unwrap().url, "u2");
        assert_eq!(pick_asset(&assets, "macos", "x86_64").unwrap().url, "u3");
        assert_eq!(pick_asset(&assets, "linux", "x86_64").unwrap().url, "u4");
        assert!(pick_asset(&assets, "linux", "aarch64").is_none());
        let hash = sha256_hex(b"hello");
        assert_eq!(
            hash,
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        let sums = format!("{hash}  Muse.Deck_0.3.6_amd64.AppImage\n");
        assert_eq!(
            expected_checksum(&sums, "Muse.Deck_0.3.6_amd64.AppImage"),
            Some(hash)
        );
        assert!(expected_checksum(&sums, "other").is_none());
    }
}
