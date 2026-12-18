//! Startup diagnostics: when a panel or webview fails to come up,
//! the failure is written to `startup-error.txt` in the app data
//! folder and the UI points at that file, instead of the app dying
//! silently or showing a raw OS error with no next step.
//!
//! The file contains only the app version, OS, timestamp, and the
//! error text — never account data, configs, or secrets. It is
//! overwritten on each new startup failure and left in place
//! afterwards so the user can still attach it to a bug report.

use std::path::{Path, PathBuf};

pub const STARTUP_ERROR_FILE: &str = "startup-error.txt";

pub fn startup_error_path(data_dir: &Path) -> PathBuf {
    data_dir.join(STARTUP_ERROR_FILE)
}

/// Format the diagnostic file body. Pure, so the no-secrets shape is
/// unit-tested.
pub fn format_startup_error(version: &str, os: &str, stage: &str, error: &str) -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!(
        "Muse Deck startup problem\n\
         Version: {version}\n\
         OS: {os}\n\
         Time (unix): {secs}\n\
         Stage: {stage}\n\
         Error: {error}\n\
         \n\
         This file contains no account data or secrets. Attach it when\n\
         reporting the problem. On Windows, a missing or broken\n\
         Microsoft Edge WebView2 Runtime is the most common cause of\n\
         a blank window; reinstalling Muse Deck (the installer\n\
         includes the WebView2 bootstrapper) usually fixes it.\n"
    )
}

/// Write the diagnostic file (best effort) and return its path.
pub fn write_startup_error(
    data_dir: &Path,
    version: &str,
    stage: &str,
    error: &str,
) -> Option<PathBuf> {
    let _ = std::fs::create_dir_all(data_dir);
    let path = startup_error_path(data_dir);
    let body = format_startup_error(version, std::env::consts::OS, stage, error);
    std::fs::write(&path, body).ok().map(|_| path)
}

/// The stored diagnostic path if a previous startup failure left one.
pub fn existing_startup_error(data_dir: &Path) -> Option<PathBuf> {
    let path = startup_error_path(data_dir);
    path.exists().then_some(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostic_file_shape() {
        let body = format_startup_error("0.1.8", "windows", "shell webview", "0x8007139F");
        assert!(body.contains("Version: 0.1.8"));
        assert!(body.contains("Stage: shell webview"));
        assert!(body.contains("0x8007139F"));
        assert!(body.contains("WebView2"));
        assert!(body.contains("no account data or secrets"));
    }

    #[test]
    fn write_and_detect() {
        let dir = std::env::temp_dir().join(format!("muse-deck-diag-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(existing_startup_error(&dir).is_none());
        let path = write_startup_error(&dir, "0.1.8", "test", "boom").unwrap();
        assert_eq!(path.file_name().unwrap(), STARTUP_ERROR_FILE);
        assert!(existing_startup_error(&dir).is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
