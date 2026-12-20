//! Importing the user's own Muse session cookie into one account.
//!
//! A session cookie is effectively the account key, so this module
//! is deliberately narrow: only cookies for muse.ai (or a
//! subdomain) are accepted, the parsed list is stored in the
//! encrypted vault per account, injection targets only that
//! account's webview, and removal deletes both the stored copy and
//! the cookies in the webview. The UI warns in plain language before
//! accepting a paste. Cookie values never reach logs or diagnostics.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredCookie {
    pub name: String,
    pub value: String,
    /// Always muse.ai or a subdomain; enforced at parse time.
    pub domain: String,
    pub path: String,
}

pub fn vault_key(account_id: &str) -> String {
    format!("cookie:{account_id}")
}

fn err(lang: &str, en: &str, id: &str) -> String {
    if lang == "id" {
        id.to_string()
    } else {
        en.to_string()
    }
}

fn valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.chars().all(|c| {
            c.is_ascii_alphanumeric()
                || matches!(
                    c,
                    '-' | '_'
                        | '.'
                        | '!'
                        | '#'
                        | '$'
                        | '%'
                        | '&'
                        | '\''
                        | '*'
                        | '+'
                        | '^'
                        | '`'
                        | '|'
                        | '~'
                )
        })
}

fn allowed_domain(domain: &str) -> bool {
    let domain = domain.trim().trim_start_matches('.').to_ascii_lowercase();
    // Labels must be plain hostname labels: a stored/backup cookie
    // must not smuggle spaces or controls into the cookie jar.
    let labels_ok = domain.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    });
    labels_ok && (domain == "muse.ai" || domain.ends_with(".muse.ai"))
}

/// Validate cookies read back from storage (vault / backup import)
/// before injection. Parse-time checks alone are not enough: a
/// crafted backup could otherwise plant a cookie for any domain
/// into an account profile, bypassing the muse.ai-only rule.
pub fn validate_stored(cookies: &[StoredCookie]) -> Result<(), String> {
    if cookies.is_empty() || cookies.len() > 64 {
        return Err("The stored cookie list is not usable. Remove it and import again.".into());
    }
    for cookie in cookies {
        let value_ok = !cookie.value.is_empty()
            && cookie.value.len() <= 8192
            && !cookie.value.chars().any(|c| c.is_control() || c == ';');
        let path_ok = cookie.path.starts_with('/')
            && cookie.path.len() <= 1024
            && !cookie
                .path
                .chars()
                .any(|c| c.is_control() || c == ';' || c == ' ');
        if !valid_cookie_name(&cookie.name)
            || !value_ok
            || !path_ok
            || !allowed_domain(&cookie.domain)
        {
            return Err(
                "A stored cookie is not a valid muse.ai cookie. Remove it and import again.".into(),
            );
        }
    }
    Ok(())
}

/// Parse a pasted cookie export. Two shapes are accepted:
/// - header style: `name=value; name2=value2`
/// - JSON array export: `[{"name": "...", "value": "...",
///   "domain": ".muse.ai", "path": "/"}]`
///
/// Anything for another domain is refused outright.
pub fn parse_cookie_paste(text: &str, lang: &str) -> Result<Vec<StoredCookie>, String> {
    let text = text.trim();
    if text.is_empty() || text.len() > 64 * 1024 {
        return Err(err(
            lang,
            "Paste your Muse session cookie first (name=value pairs, or a JSON cookie export).",
            "Tempel cookie sesi Muse kamu dulu (pasangan name=value, atau ekspor cookie JSON).",
        ));
    }
    let mut cookies: Vec<StoredCookie> = Vec::new();
    if text.starts_with('[') {
        let value: serde_json::Value = serde_json::from_str(text).map_err(|_| {
            err(
                lang,
                "That JSON cookie export could not be read. Paste name=value pairs instead, or export again.",
                "Ekspor cookie JSON itu tidak bisa dibaca. Tempel pasangan name=value saja, atau ekspor ulang.",
            )
        })?;
        let Some(items) = value.as_array() else {
            return Err(err(
                lang,
                "That JSON is not a cookie export list.",
                "JSON itu bukan daftar ekspor cookie.",
            ));
        };
        for item in items {
            let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let value = item.get("value").and_then(|v| v.as_str()).unwrap_or("");
            let domain = item
                .get("domain")
                .and_then(|v| v.as_str())
                .unwrap_or(".muse.ai");
            let path = item.get("path").and_then(|v| v.as_str()).unwrap_or("/");
            if !allowed_domain(domain) {
                return Err(err(
                    lang,
                    "That export contains cookies for another site. Only muse.ai cookies can be imported here — export just those.",
                    "Ekspor itu berisi cookie situs lain. Hanya cookie muse.ai yang bisa diimpor di sini — ekspor yang itu saja.",
                ));
            }
            if valid_cookie_name(name) && !value.is_empty() {
                cookies.push(StoredCookie {
                    name: name.to_string(),
                    value: value.to_string(),
                    domain: domain.trim().trim_start_matches('.').to_ascii_lowercase(),
                    path: if path.starts_with('/') {
                        path.to_string()
                    } else {
                        "/".to_string()
                    },
                });
            }
        }
    } else {
        for pair in text.split(';') {
            let pair = pair.trim();
            if pair.is_empty() {
                continue;
            }
            if matches!(pair.to_ascii_lowercase().as_str(), "secure" | "httponly") {
                continue;
            }
            let Some((name, value)) = pair.split_once('=') else {
                return Err(err(
                    lang,
                    "That paste is not in name=value form. Copy the cookie header value, e.g. session=abc123; other=xyz.",
                    "Tempelan itu bukan bentuk name=value. Salin nilai header cookie-nya, contoh session=abc123; other=xyz.",
                ));
            };
            let name = name.trim();
            let value = value.trim().trim_matches('"');
            // Header attributes from a Set-Cookie paste are not
            // cookies themselves; skip them instead of importing junk.
            if matches!(
                name.to_ascii_lowercase().as_str(),
                "path" | "domain" | "expires" | "max-age" | "samesite" | "secure" | "httponly"
            ) {
                continue;
            }
            if !valid_cookie_name(name) || value.is_empty() {
                return Err(err(
                    lang,
                    "One of those cookie pairs does not look right. Check the paste and try again.",
                    "Salah satu pasangan cookie itu sepertinya salah. Cek tempelannya lalu coba lagi.",
                ));
            }
            cookies.push(StoredCookie {
                name: name.to_string(),
                value: value.to_string(),
                domain: "muse.ai".to_string(),
                path: "/".to_string(),
            });
        }
    }
    if validate_stored(&cookies).is_err() && !cookies.is_empty() {
        return Err(err(
            lang,
            "One of those cookies does not look right. Check the paste and try again.",
            "Salah satu cookie itu sepertinya salah. Cek tempelannya lalu coba lagi.",
        ));
    }
    if !cookies.is_empty() && validate_stored(&cookies).is_err() {
        return Err(err(
            lang,
            "One of those cookies does not look right. Check the paste and try again.",
            "Salah satu cookie itu sepertinya salah. Cek tempelannya lalu coba lagi.",
        ));
    }
    if cookies.is_empty() || cookies.len() > 64 {
        return Err(err(
            lang,
            "No usable muse.ai cookies were found in that paste.",
            "Tidak ada cookie muse.ai yang bisa dipakai dari tempelan itu.",
        ));
    }
    Ok(cookies)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_style_paste() {
        let cookies = parse_cookie_paste("session=abc123; theme=dark", "en").unwrap();
        assert_eq!(cookies.len(), 2);
        assert_eq!(cookies[0].name, "session");
        assert_eq!(cookies[0].domain, "muse.ai");
        // Set-Cookie attributes are skipped, not imported.
        let cookies = parse_cookie_paste("session=abc; Path=/; Secure; HttpOnly", "id").unwrap();
        assert_eq!(cookies.len(), 1);
    }

    #[test]
    fn json_export_paste_and_domain_guard() {
        let ok = r#"[{"name":"session","value":"abc","domain":".muse.ai","path":"/"}]"#;
        assert_eq!(parse_cookie_paste(ok, "en").unwrap().len(), 1);
        let foreign = r#"[{"name":"session","value":"abc","domain":".example.com"}]"#;
        assert!(parse_cookie_paste(foreign, "en").is_err());
        assert!(parse_cookie_paste(foreign, "id").is_err());
    }

    #[test]
    fn stored_cookies_are_revalidated_before_injection() {
        // A crafted backup/vault entry must not plant foreign or
        // malformed cookies, bypassing the parse-time guard.
        let foreign = vec![StoredCookie {
            name: "session".into(),
            value: "abc".into(),
            domain: "google.com".into(),
            path: "/".into(),
        }];
        assert!(validate_stored(&foreign).is_err());
        let smuggled = vec![StoredCookie {
            name: "session".into(),
            value: "abc; Domain=evil.example".into(),
            domain: "muse.ai".into(),
            path: "/".into(),
        }];
        assert!(validate_stored(&smuggled).is_err());
        let good = vec![StoredCookie {
            name: "session".into(),
            value: "abc123".into(),
            domain: "muse.ai".into(),
            path: "/".into(),
        }];
        assert!(validate_stored(&good).is_ok());
        // JSON paste with a semicolon value is refused at parse too.
        let paste = r#"[{"name":"session","value":"a;b","domain":".muse.ai","path":"/"}]"#;
        assert!(parse_cookie_paste(paste, "en").is_err());
    }

    #[test]
    fn junk_is_refused() {
        assert!(parse_cookie_paste("", "en").is_err());
        assert!(parse_cookie_paste("just some words", "en").is_err());
        assert!(parse_cookie_paste("[not json", "id").is_err());
        assert!(parse_cookie_paste("=valueonly", "en").is_err());
    }
}
