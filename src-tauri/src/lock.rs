//! Optional app lock (password/PIN) — off by default.
//!
//! The password is stored only as an Argon2id PHC hash with a random
//! salt. There is no recovery: forgetting it means resetting app
//! data (VPN profiles must be re-imported). The UI warns about this
//! before enabling. While locked, account webviews are hidden and
//! the forwarder blocks account traffic; unlocking re-verifies the
//! route before anything loads. No biometric unlock: Tauri has no
//! stable Windows Hello API without fragile third-party plugins, so
//! we do not fake one.

/// Hash a lock password for storage (Argon2id, random salt, PHC string).
pub fn hash_password(password: &str) -> Result<String, String> {
    use argon2::password_hash::{rand_core::OsRng, PasswordHasher, SaltString};
    if password.chars().count() < 6 {
        return Err("Use at least 6 characters for the app lock.".to_string());
    }
    let salt = SaltString::generate(&mut OsRng);
    argon2::Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| e.to_string())
}

pub fn verify_password(password: &str, phc_hash: &str) -> bool {
    use argon2::password_hash::{PasswordHash, PasswordVerifier};
    let Ok(parsed) = PasswordHash::new(phc_hash) else {
        return false;
    };
    argon2::Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

/// Weak-secret warning for the UI: short or numeric-only PINs are
/// allowed only with an explicit warning, never silently.
// Mirrored by the frontend weak-secret warning; unit-tested here.
#[allow(dead_code)]
pub fn is_weak(password: &str) -> bool {
    password.chars().count() < 10 || password.chars().all(|c| c.is_ascii_digit())
}

/// Escalating delay after consecutive failed unlock attempts:
/// 1s, 2s, 4s, 8s, ... capped at 60s.
pub fn lockout_delay_secs(failed_attempts: u32) -> u64 {
    if failed_attempts == 0 {
        return 0;
    }
    let shift = (failed_attempts - 1).min(6);
    (1u64 << shift).min(60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_verify_roundtrip() {
        let hash = hash_password("correct horse").unwrap();
        assert!(hash.starts_with("$argon2id$"));
        assert!(!hash.contains("correct horse"));
        assert!(verify_password("correct horse", &hash));
        assert!(!verify_password("wrong horse", &hash));
        assert!(!verify_password("correct horse", "not-a-hash"));
        assert!(hash_password("12345").is_err());
        // Same password, different salt each time.
        assert_ne!(hash, hash_password("correct horse").unwrap());
    }

    #[test]
    fn weak_and_backoff() {
        assert!(is_weak("123456"));
        assert!(is_weak("shortpw"));
        assert!(!is_weak("correct horse battery"));
        assert_eq!(lockout_delay_secs(0), 0);
        assert_eq!(lockout_delay_secs(1), 1);
        assert_eq!(lockout_delay_secs(2), 2);
        assert_eq!(lockout_delay_secs(3), 4);
        assert_eq!(lockout_delay_secs(7), 60);
        assert_eq!(lockout_delay_secs(100), 60);
    }
}
