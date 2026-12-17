//! Persistent state and the encrypted profile vault.
//!
//! `state.json` holds accounts, VPN profile metadata, and preferences —
//! never secrets. `vault.json` holds imported `.conf` texts and the manual
//! proxy password, encrypted with AES-256-GCM using a random key kept in
//! the OS keychain (DPAPI / Keychain / Secret Service). If no keychain is
//! available, entries fall back to plaintext with a loud flag the UI shows
//! as a warning; the file permissions are still restricted on Unix.
//!
//! Writes are atomic (tmp file + rename). A corrupt file is backed up to
//! `*.corrupt-<timestamp>` and the app starts from defaults instead of
//! crashing.

use crate::isolation::IsolationSettings;
use crate::route::RoutePref;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub name: String,
    /// UUID bytes identify the isolated browser profile
    /// (WebView2 named profile / WKWebsiteDataStore / Linux data dir).
    pub profile_id: String,
    pub last_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnProfileMeta {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub endpoint_host: String,
    pub endpoint_port: u16,
    /// Hash of the imported config text, for duplicate detection.
    /// Absent in state written by v0.1.3 and earlier.
    #[serde(default)]
    pub config_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    pub accounts: Vec<Account>,
    pub active_account_id: Option<String>,
    pub profiles: Vec<VpnProfileMeta>,
    pub selected_profile_id: Option<String>,
    pub route: RoutePref,
    pub theme: String, // "auto" | "light" | "dark"
    /// Privacy isolation (timezone/language/geolocation/WebRTC).
    /// Absent in older state files: defaults apply.
    #[serde(default)]
    pub isolation: IsolationSettings,
    /// Account page zoom factor (0.5..=1.5).
    #[serde(default = "default_zoom")]
    pub zoom: f64,
}

fn default_zoom() -> f64 {
    1.0
}

impl Default for State {
    fn default() -> Self {
        State {
            accounts: Vec::new(),
            active_account_id: None,
            profiles: Vec::new(),
            selected_profile_id: None,
            route: RoutePref::Direct,
            theme: "auto".to_string(),
            isolation: IsolationSettings::default(),
            zoom: 1.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct VaultFile {
    version: u32,
    encrypted: bool,
    /// profile id -> sealed conf text; plus "__manual_proxy_password".
    entries: BTreeMap<String, String>,
}

pub const MANUAL_PASSWORD_KEY: &str = "__manual_proxy_password";
const KEYRING_SERVICE: &str = "muse-deck";
const KEYRING_USER: &str = "vault-key";

pub struct Store {
    dir: PathBuf,
    pub state: State,
    vault: VaultFile,
    vault_key: Option<[u8; 32]>,
    pub warnings: Vec<String>,
}

fn atomic_write(path: &Path, contents: &str) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, contents)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    match std::fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(first) => {
            // Some Windows/filesystem combinations refuse to rename
            // over an existing file. Remove the destination and retry
            // once instead of silently keeping the old state.
            if path.exists() {
                let _ = std::fs::remove_file(path);
                std::fs::rename(&tmp, path)
            } else {
                Err(first)
            }
        }
    }
}

fn backup_corrupt(path: &Path) {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let backup = path.with_extension(format!("corrupt-{ts}"));
    let _ = std::fs::rename(path, backup);
}

fn load_json<T: serde::de::DeserializeOwned + Default>(path: &Path, warnings: &mut Vec<String>) -> T {
    match std::fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str::<T>(&text) {
            Ok(value) => value,
            Err(_) => {
                backup_corrupt(path);
                warnings.push(format!(
                    "{} was corrupt and has been backed up; starting from defaults.",
                    path.file_name().unwrap_or_default().to_string_lossy()
                ));
                T::default()
            }
        },
        // A missing file is a fresh install. Any other read error must
        // be loud: silently starting from defaults would let the next
        // save overwrite the user's real profiles/accounts.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => T::default(),
        Err(e) => {
            warnings.push(format!(
                "{} could not be read ({e}); starting from defaults. \
                 Your previous data was left untouched on disk.",
                path.file_name().unwrap_or_default().to_string_lossy()
            ));
            T::default()
        }
    }
}

/// Get or create the vault key in the OS keychain.
/// Returns None when no keychain is available (caller falls back loudly).
fn load_vault_key() -> Option<[u8; 32]> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).ok()?;
    match entry.get_password() {
        Ok(encoded) => {
            let bytes = base64::engine::general_purpose::STANDARD.decode(encoded).ok()?;
            bytes.try_into().ok()
        }
        Err(keyring::Error::NoEntry) => {
            let mut key = [0u8; 32];
            rand::fill(&mut key);
            let encoded = base64::engine::general_purpose::STANDARD.encode(key);
            entry.set_password(&encoded).ok()?;
            Some(key)
        }
        Err(_) => None,
    }
}

fn seal(key: &[u8; 32], plaintext: &str) -> Result<String, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    let cipher = aes_gcm::Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    let mut nonce = [0u8; 12];
    rand::fill(&mut nonce);
    let ciphertext = cipher
        .encrypt(aes_gcm::Nonce::from_slice(&nonce), plaintext.as_bytes())
        .map_err(|_| "Encryption failed.".to_string())?;
    let mut blob = nonce.to_vec();
    blob.extend_from_slice(&ciphertext);
    Ok(base64::engine::general_purpose::STANDARD.encode(blob))
}

fn unseal(key: &[u8; 32], encoded: &str) -> Result<String, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    let blob = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| "Stored profile is corrupt.".to_string())?;
    if blob.len() <= 12 {
        return Err("Stored profile is corrupt.".to_string());
    }
    let cipher = aes_gcm::Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    let plaintext = cipher
        .decrypt(aes_gcm::Nonce::from_slice(&blob[..12]), &blob[12..])
        .map_err(|_| "Could not decrypt the stored profile (keychain key changed?).".to_string())?;
    String::from_utf8(plaintext).map_err(|_| "Stored profile is corrupt.".to_string())
}

impl Store {
    pub fn load(dir: PathBuf) -> Store {
        let _ = std::fs::create_dir_all(&dir);
        let mut warnings = Vec::new();
        let state: State = load_json(&dir.join("state.json"), &mut warnings);
        let vault: VaultFile = load_json(&dir.join("vault.json"), &mut warnings);
        let vault_key = load_vault_key();
        if vault_key.is_none() {
            warnings.push(
                "OS keychain is unavailable on this device. VPN configs are stored unencrypted in the app data folder (file permissions restricted). Keep that folder private."
                    .to_string(),
            );
        }
        Store {
            dir,
            state,
            vault,
            vault_key,
            warnings,
        }
    }

    pub fn encryption_available(&self) -> bool {
        self.vault_key.is_some()
    }

    pub fn save_state(&self) -> Result<(), String> {
        let text = serde_json::to_string_pretty(&self.state).map_err(|e| e.to_string())?;
        atomic_write(&self.dir.join("state.json"), &text).map_err(|e| e.to_string())
    }

    fn save_vault(&self) -> Result<(), String> {
        let text = serde_json::to_string_pretty(&self.vault).map_err(|e| e.to_string())?;
        atomic_write(&self.dir.join("vault.json"), &text).map_err(|e| e.to_string())
    }

    pub fn vault_put(&mut self, key: &str, plaintext: &str) -> Result<(), String> {
        let stored = match &self.vault_key {
            Some(k) => seal(k, plaintext)?,
            None => plaintext.to_string(),
        };
        self.vault.version = 1;
        self.vault.encrypted = self.vault_key.is_some();
        self.vault.entries.insert(key.to_string(), stored);
        self.save_vault()
    }

    pub fn vault_get(&self, key: &str) -> Result<Option<String>, String> {
        let Some(stored) = self.vault.entries.get(key) else {
            return Ok(None);
        };
        if self.vault.encrypted {
            let Some(k) = &self.vault_key else {
                return Err(
                    "This profile is encrypted but the OS keychain is unavailable right now."
                        .to_string(),
                );
            };
            Ok(Some(unseal(k, stored)?))
        } else {
            Ok(Some(stored.clone()))
        }
    }

    pub fn vault_remove(&mut self, key: &str) -> Result<(), String> {
        self.vault.entries.remove(key);
        self.save_vault()
    }

    /// Directory holding one account's browser profile on Linux
    /// (Windows/macOS use profile identifiers instead).
    pub fn account_data_dir(&self, account_id: &str) -> PathBuf {
        self.dir.join("profiles").join(account_id)
    }

    pub fn runtime_dir(&self) -> PathBuf {
        self.dir.join("runtime")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seal_unseal_roundtrip_and_tamper_detection() {
        let key = [7u8; 32];
        let sealed = seal(&key, "[Interface]\nPrivateKey = secret").unwrap();
        assert!(!sealed.contains("secret"));
        assert_eq!(unseal(&key, &sealed).unwrap(), "[Interface]\nPrivateKey = secret");
        let wrong = [8u8; 32];
        assert!(unseal(&wrong, &sealed).is_err());
        assert!(unseal(&key, "not-base64!!").is_err());
    }

    #[test]
    fn corrupt_state_is_backed_up_not_fatal() {
        let dir = std::env::temp_dir().join(format!("muse-deck-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("state.json"), "{broken json").unwrap();
        let mut warnings = Vec::new();
        let state: State = load_json(&dir.join("state.json"), &mut warnings);
        assert!(state.accounts.is_empty());
        assert_eq!(warnings.len(), 1);
        assert!(!dir.join("state.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_state_with_profile_still_loads() {
        // Exact state.json shape written by v0.1.0-v0.1.2: an update
        // must never lose the imported VPN profile.
        let dir = std::env::temp_dir().join(format!("muse-deck-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("state.json"),
            r#"{
              "accounts": [{"id":"a1","name":"Account 1","profileId":"11111111-1111-4111-8111-111111111111","lastUrl":"https://muse.ai/"}],
              "activeAccountId": "a1",
              "profiles": [{"id":"p1","name":"SG","provider":"windscribe","endpointHost":"example.invalid","endpointPort":443}],
              "selectedProfileId": "p1",
              "route": {"kind":"vpn"},
              "theme": "auto"
            }"#,
        )
        .unwrap();
        let store = Store::load(dir.clone());
        assert_eq!(store.state.profiles.len(), 1);
        assert_eq!(store.state.profiles[0].name, "SG");
        assert_eq!(store.state.selected_profile_id.as_deref(), Some("p1"));
        assert_eq!(store.state.accounts.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn saved_state_survives_reload() {
        let dir = std::env::temp_dir().join(format!("muse-deck-test-{}", uuid::Uuid::new_v4()));
        let mut store = Store::load(dir.clone());
        store.state.profiles.push(VpnProfileMeta {
            id: "p1".into(),
            name: "SG".into(),
            provider: "windscribe".into(),
            endpoint_host: "example.invalid".into(),
            endpoint_port: 443,
            config_hash: None,
        });
        store.state.selected_profile_id = Some("p1".into());
        store.save_state().unwrap();
        // Save again over the existing file (the Windows rename path).
        store.state.theme = "dark".into();
        store.save_state().unwrap();
        let reloaded = Store::load(dir.clone());
        assert_eq!(reloaded.state.profiles.len(), 1);
        assert_eq!(reloaded.state.theme, "dark");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn state_roundtrip() {
        let mut state = State::default();
        state.accounts.push(Account {
            id: "a1".into(),
            name: "Work".into(),
            profile_id: uuid::Uuid::new_v4().to_string(),
            last_url: Some("https://muse.ai/".into()),
        });
        state.route = RoutePref::Vpn;
        let text = serde_json::to_string(&state).unwrap();
        let back: State = serde_json::from_str(&text).unwrap();
        assert_eq!(back.accounts[0].name, "Work");
        assert_eq!(back.route, RoutePref::Vpn);
    }
}
