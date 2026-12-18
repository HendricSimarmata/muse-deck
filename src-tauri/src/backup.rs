//! Encrypted backup export/import.
//!
//! One file holds account metadata, VPN profile metadata + configs,
//! the manual-proxy password, and settings — encrypted with a
//! user-chosen password (Argon2id KDF + AES-256-GCM). No home-grown
//! crypto. Muse sign-in sessions (webview cookies) are *not* in the
//! backup: they live in the OS browser profiles, so after importing
//! on another machine the user signs in again. The UI says so.

use crate::store::State;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const BACKUP_MAGIC: &str = "muse-deck-backup";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupPayload {
    pub state: State,
    /// profile id -> .conf text; plus "__manual_proxy_password".
    pub vault_entries: BTreeMap<String, String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupFile {
    magic: String,
    version: u32,
    kdf: String,
    salt: String,
    nonce: String,
    ciphertext: String,
}

fn derive_key(password: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    use argon2::{Algorithm, Argon2, Params, Version};
    // OWASP-ish Argon2id parameters: 19 MiB, 2 iterations, 1 lane.
    let params = Params::new(19_456, 2, 1, Some(32)).map_err(|e| e.to_string())?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = [0u8; 32];
    argon
        .hash_password_into(password.as_bytes(), salt, &mut key)
        .map_err(|e| e.to_string())?;
    Ok(key)
}

pub fn encrypt_backup(payload: &BackupPayload, password: &str) -> Result<String, String> {
    if password.chars().count() < 8 {
        return Err("Choose a backup password of at least 8 characters.".to_string());
    }
    use aes_gcm::aead::{Aead, KeyInit};
    let plaintext = serde_json::to_vec(payload).map_err(|e| e.to_string())?;
    let mut salt = [0u8; 16];
    rand::fill(&mut salt);
    let mut nonce = [0u8; 12];
    rand::fill(&mut nonce);
    let key = derive_key(password, &salt)?;
    let cipher = aes_gcm::Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
    let ciphertext = cipher
        .encrypt(aes_gcm::Nonce::from_slice(&nonce), plaintext.as_ref())
        .map_err(|_| "Backup encryption failed.".to_string())?;
    let b64 = base64::engine::general_purpose::STANDARD;
    let file = BackupFile {
        magic: BACKUP_MAGIC.to_string(),
        version: 1,
        kdf: "argon2id".to_string(),
        salt: b64.encode(salt),
        nonce: b64.encode(nonce),
        ciphertext: b64.encode(ciphertext),
    };
    serde_json::to_string_pretty(&file).map_err(|e| e.to_string())
}

pub fn decrypt_backup(text: &str, password: &str) -> Result<BackupPayload, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    let file: BackupFile = serde_json::from_str(text)
        .map_err(|_| "That file is not a Muse Deck backup.".to_string())?;
    if file.magic != BACKUP_MAGIC || file.version != 1 || file.kdf != "argon2id" {
        return Err(
            "That file is not a Muse Deck backup (or is from a newer version).".to_string(),
        );
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let salt = b64
        .decode(&file.salt)
        .map_err(|_| "Backup file is corrupt.".to_string())?;
    let nonce = b64
        .decode(&file.nonce)
        .map_err(|_| "Backup file is corrupt.".to_string())?;
    let ciphertext = b64
        .decode(&file.ciphertext)
        .map_err(|_| "Backup file is corrupt.".to_string())?;
    if nonce.len() != 12 || salt.len() < 8 {
        return Err("Backup file is corrupt.".to_string());
    }
    let key = derive_key(password, &salt)?;
    let cipher = aes_gcm::Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
    let plaintext = cipher
        .decrypt(aes_gcm::Nonce::from_slice(&nonce), ciphertext.as_ref())
        .map_err(|_| {
            "Could not open this backup. The password is wrong or the file is damaged.".to_string()
        })?;
    serde_json::from_slice(&plaintext).map_err(|_| "Backup contents are corrupt.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Account, VpnProfileMeta};

    fn payload() -> BackupPayload {
        let mut state = State::default();
        state.accounts.push(Account {
            id: "a1".into(),
            name: "Work".into(),
            profile_id: "11111111-1111-4111-8111-111111111111".into(),
            last_url: None,
            email: None,
            email_autofill: true,
            last_active_at: None,
            sleeping: false,
        });
        state.profiles.push(VpnProfileMeta {
            id: "p1".into(),
            name: "NL-FREE".into(),
            provider: "proton".into(),
            endpoint_host: "185.159.157.131".into(),
            endpoint_port: 51820,
            config_hash: None,
        });
        let mut vault_entries = BTreeMap::new();
        vault_entries.insert(
            "p1".to_string(),
            "[Interface]\nPrivateKey = super-secret-key".to_string(),
        );
        BackupPayload {
            state,
            vault_entries,
        }
    }

    #[test]
    fn backup_roundtrip_and_no_plaintext() {
        let text = encrypt_backup(&payload(), "correct horse battery").unwrap();
        assert!(!text.contains("super-secret-key"));
        assert!(!text.contains("PrivateKey"));
        let back = decrypt_backup(&text, "correct horse battery").unwrap();
        assert_eq!(back.state.accounts[0].name, "Work");
        assert_eq!(back.state.profiles[0].name, "NL-FREE");
        assert!(back.vault_entries["p1"].contains("super-secret-key"));
    }

    #[test]
    fn wrong_password_and_corrupt_file_fail_cleanly() {
        let text = encrypt_backup(&payload(), "correct horse battery").unwrap();
        let err = decrypt_backup(&text, "wrong password").unwrap_err();
        assert!(err.contains("password is wrong"));
        assert!(decrypt_backup("not json", "whatever123").is_err());
        assert!(decrypt_backup("{\"magic\":\"other\"}", "whatever123").is_err());
        // Tampered ciphertext must not decrypt.
        let tampered = text.replacen("ciphertext\": \"", "ciphertext\": \"AAAA", 1);
        assert!(decrypt_backup(&tampered, "correct horse battery").is_err());
        assert!(encrypt_backup(&payload(), "short").is_err());
    }
}
