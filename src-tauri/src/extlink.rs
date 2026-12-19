//! External links from account pages.
//!
//! Clicking a link to another site inside muse.ai (a GitHub release
//! link in a chat, say) must open the system browser. The native
//! new-window/navigation callbacks alone proved unreliable for that:
//! `target="_blank"` links and `window.open` calls from the page can
//! be swallowed before any callback fires, so the click appears to do
//! nothing. Instead the account page gets a small init script that
//! intercepts external-link clicks and signals the shell through a
//! same-origin path (the page has no IPC), exactly like the
//! account-switch shortcut signal. The shell validates the target and
//! hands it to the OS browser. Internal muse.ai / auth links are
//! untouched, and only http/https ever leaves the app.

use tauri::Url;

/// Path prefix the init script navigates to; intercepted in
/// `on_navigation` and never actually loaded.
pub const SIGNAL_PREFIX: &str = "/__muse-deck-external/";

/// Hosts that stay inside the account webview (Muse itself and the
/// sign-in providers). Mirrors `navigation_allowed` in lib.rs.
const IN_APP_HOSTS: &[&str] = &[
    "muse.ai",
    "accounts.google.com",
    "facebook.com",
    "appleid.apple.com",
    "login.microsoftonline.com",
    "meta.com",
    "instagram.com",
];

pub fn is_in_app_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    IN_APP_HOSTS
        .iter()
        .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

/// A URL may be handed to the system browser only when it is plain
/// http/https to a host outside the in-app set. Anything else
/// (file:, javascript:, custom schemes, in-app hosts) is refused so a
/// hostile page cannot launch arbitrary protocol handlers.
pub fn external_target(url: &Url) -> Option<String> {
    if url.scheme() != "http" && url.scheme() != "https" {
        return None;
    }
    let host = url.host_str()?;
    if is_in_app_host(host) {
        return None;
    }
    Some(url.to_string())
}

/// Parse the signal navigation back into the external URL to open.
/// Returns None for non-signal URLs and for targets that fail
/// validation (the navigation is still denied by the caller).
pub fn parse_signal(url: &Url) -> Option<String> {
    let encoded = url.path().strip_prefix(SIGNAL_PREFIX)?;
    let decoded = percent_decode(encoded)?;
    let target = Url::parse(&decoded).ok()?;
    external_target(&target)
}

pub fn is_signal(url: &Url) -> bool {
    url.path().starts_with(SIGNAL_PREFIX)
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = input.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Init script for account (and auth popup) webviews. Capture-phase
/// click interception runs before the page's own handlers, so SPA
/// routers cannot swallow the click; `window.open` is wrapped for
/// script-opened external links. Internal links keep native
/// behaviour, including auth popups.
pub fn init_script() -> &'static str {
    r#"(function () {
  if (window.__museDeckExternalLinks) return;
  window.__museDeckExternalLinks = true;
  var IN_APP = ['muse.ai','accounts.google.com','facebook.com',
    'appleid.apple.com','login.microsoftonline.com','meta.com',
    'instagram.com'];
  function isExternal(raw) {
    try {
      var u = new URL(raw, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      var host = u.hostname.toLowerCase();
      for (var i = 0; i < IN_APP.length; i++) {
        if (host === IN_APP[i] || host.endsWith('.' + IN_APP[i])) return null;
      }
      return u.href;
    } catch (e) { return null; }
  }
  function signal(href) {
    location.assign('/__muse-deck-external/' + encodeURIComponent(href));
  }
  document.addEventListener('click', function (event) {
    if (event.defaultPrevented || event.button !== 0) return;
    var node = event.target;
    while (node && node.tagName !== 'A') node = node.parentElement;
    if (!node || !node.href) return;
    // Downloads stay in-app: the download handler owns them.
    if (node.hasAttribute('download')) return;
    var href = isExternal(node.href);
    if (!href) return;
    event.preventDefault();
    event.stopPropagation();
    signal(href);
  }, true);
  var nativeOpen = window.open;
  window.open = function (url) {
    if (url) {
      var href = isExternal(String(url));
      if (href) { signal(href); return null; }
    }
    return nativeOpen.apply(window, arguments);
  };
})();"#
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        Url::parse(raw).unwrap()
    }

    #[test]
    fn external_https_link_is_opened() {
        assert_eq!(
            external_target(&url("https://github.com/moccalatte/muse-deck/releases")),
            Some("https://github.com/moccalatte/muse-deck/releases".to_string())
        );
    }

    #[test]
    fn internal_and_auth_links_stay_in_app() {
        for raw in [
            "https://muse.ai/chat/123",
            "https://www.muse.ai/",
            "https://accounts.google.com/signin",
            "https://www.facebook.com/login",
        ] {
            assert_eq!(external_target(&url(raw)), None, "{raw}");
        }
    }

    #[test]
    fn dangerous_schemes_are_refused() {
        for raw in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ms-msdt:/id",
            "intent://scan/#Intent;scheme=zxing;end",
        ] {
            // Url::parse accepts these; validation must refuse them.
            if let Ok(parsed) = Url::parse(raw) {
                assert_eq!(external_target(&parsed), None, "{raw}");
            }
        }
    }

    #[test]
    fn signal_round_trips() {
        let target = "https://github.com/moccalatte/muse-deck/releases/tag/v0.3.3?x=1&y=2";
        let encoded = target
            .replace('%', "%25")
            .replace(':', "%3A")
            .replace('/', "%2F")
            .replace('?', "%3F")
            .replace('&', "%26")
            .replace('=', "%3D");
        let signal = url(&format!("https://muse.ai{SIGNAL_PREFIX}{encoded}"));
        assert!(is_signal(&signal));
        assert_eq!(parse_signal(&signal), Some(target.to_string()));
    }

    #[test]
    fn signal_to_internal_or_scheme_is_refused() {
        let signal = url("https://muse.ai/__muse-deck-external/https%3A%2F%2Fmuse.ai%2Fchat");
        assert!(is_signal(&signal));
        assert_eq!(parse_signal(&signal), None);
    }
}
