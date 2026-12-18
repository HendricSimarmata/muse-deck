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
}
