//! Privacy isolation for account pages: timezone, language, geolocation
//! and WebRTC signals presented to muse.ai.
//!
//! The route (VPN/manual/direct) decides the IP. This module decides
//! what the *browser* claims about where the user is, so a Singapore
//! exit IP is not contradicted by an Asia/Jakarta browser timezone.
//!
//! Honest limits (also in the README): this is an initialization
//! script, so it covers the JS-visible signals (Intl, Date,
//! navigator.language, geolocation, RTCPeerConnection). It cannot
//! change the timezone stored server-side on the Muse account itself,
//! the Accept-Language header on macOS/Linux (Windows gets
//! --accept-lang at startup), or hardware/screen fingerprint signals,
//! which we deliberately do not spoof: inconsistent values are easier
//! to detect than honest ones and can break sign-in.

use crate::route::RoutePref;
use crate::store::VpnProfileMeta;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IsolationSettings {
    /// "auto" | "custom" | "system"
    pub timezone_mode: String,
    pub custom_timezone: String,
    /// "auto" | "custom" | "system"
    pub language_mode: String,
    pub custom_language: String,
    /// "block" | "fake" | "system"
    pub geolocation: String,
    pub block_webrtc: bool,
}

impl Default for IsolationSettings {
    fn default() -> Self {
        IsolationSettings {
            timezone_mode: "auto".to_string(),
            custom_timezone: "Asia/Singapore".to_string(),
            language_mode: "auto".to_string(),
            custom_language: "en-SG".to_string(),
            geolocation: "block".to_string(),
            block_webrtc: true,
        }
    }
}

impl IsolationSettings {
    pub fn sanitized(mut self) -> Self {
        if !["auto", "custom", "system"].contains(&self.timezone_mode.as_str()) {
            self.timezone_mode = "auto".to_string();
        }
        if !["auto", "custom", "system"].contains(&self.language_mode.as_str()) {
            self.language_mode = "auto".to_string();
        }
        if !["block", "fake", "system"].contains(&self.geolocation.as_str()) {
            self.geolocation = "block".to_string();
        }
        if timezone_info(&self.custom_timezone).is_none() {
            self.custom_timezone = "Asia/Singapore".to_string();
        }
        if !valid_language(&self.custom_language) {
            self.custom_language = "en-SG".to_string();
        }
        self
    }
}

pub fn valid_language(value: &str) -> bool {
    let mut parts = value.split('-');
    let lang = parts.next().unwrap_or("");
    let region = parts.next();
    parts.next().is_none()
        && (2..=3).contains(&lang.len())
        && lang.chars().all(|c| c.is_ascii_lowercase())
        && region
            .map(|r| r.len() == 2 && r.chars().all(|c| c.is_ascii_uppercase()))
            .unwrap_or(true)
}

/// One known place: IANA timezone, default locale, city coordinates
/// (used only for the opt-in fake geolocation), and the tokens that
/// identify it in a profile name or endpoint host.
pub struct Place {
    pub timezone: &'static str,
    pub language: &'static str,
    pub latitude: f64,
    pub longitude: f64,
    pub tokens: &'static [&'static str],
}

pub const PLACES: &[Place] = &[
    Place {
        timezone: "Asia/Singapore",
        language: "en-SG",
        latitude: 1.3521,
        longitude: 103.8198,
        tokens: &["singapore", "sg", "sin"],
    },
    Place {
        timezone: "Australia/Sydney",
        language: "en-AU",
        latitude: -33.8688,
        longitude: 151.2093,
        tokens: &["sydney", "syd", "australia", "au"],
    },
    Place {
        timezone: "Australia/Melbourne",
        language: "en-AU",
        latitude: -37.8136,
        longitude: 144.9631,
        tokens: &["melbourne", "mel"],
    },
    Place {
        timezone: "Australia/Perth",
        language: "en-AU",
        latitude: -31.9505,
        longitude: 115.8605,
        tokens: &["perth", "per"],
    },
    Place {
        timezone: "Australia/Brisbane",
        language: "en-AU",
        latitude: -27.4698,
        longitude: 153.0251,
        tokens: &["brisbane", "bne"],
    },
    Place {
        timezone: "Pacific/Auckland",
        language: "en-NZ",
        latitude: -36.8485,
        longitude: 174.7633,
        tokens: &["auckland", "new zealand", "nz"],
    },
    Place {
        timezone: "Asia/Tokyo",
        language: "ja-JP",
        latitude: 35.6762,
        longitude: 139.6503,
        tokens: &["tokyo", "japan", "jp", "nrt", "hnd"],
    },
    Place {
        timezone: "Asia/Seoul",
        language: "ko-KR",
        latitude: 37.5665,
        longitude: 126.9780,
        tokens: &["seoul", "korea", "kr", "icn"],
    },
    Place {
        timezone: "Asia/Hong_Kong",
        language: "en-HK",
        latitude: 22.3193,
        longitude: 114.1694,
        tokens: &["hong kong", "hk", "hkg"],
    },
    Place {
        timezone: "Asia/Taipei",
        language: "zh-TW",
        latitude: 25.0330,
        longitude: 121.5654,
        tokens: &["taipei", "taiwan", "tw", "tpe"],
    },
    Place {
        timezone: "Asia/Kuala_Lumpur",
        language: "en-MY",
        latitude: 3.1390,
        longitude: 101.6869,
        tokens: &["kuala lumpur", "malaysia", "my", "kul"],
    },
    Place {
        timezone: "Asia/Jakarta",
        language: "id-ID",
        latitude: -6.2088,
        longitude: 106.8456,
        tokens: &["jakarta", "indonesia", "id", "cgk"],
    },
    Place {
        timezone: "Asia/Bangkok",
        language: "th-TH",
        latitude: 13.7563,
        longitude: 100.5018,
        tokens: &["bangkok", "thailand", "th", "bkk"],
    },
    Place {
        timezone: "Asia/Manila",
        language: "en-PH",
        latitude: 14.5995,
        longitude: 120.9842,
        tokens: &["manila", "philippines", "ph", "mnl"],
    },
    Place {
        timezone: "Asia/Ho_Chi_Minh",
        language: "vi-VN",
        latitude: 10.8231,
        longitude: 106.6297,
        tokens: &["ho chi minh", "saigon", "vietnam", "vn", "sgn"],
    },
    Place {
        timezone: "Asia/Kolkata",
        language: "en-IN",
        latitude: 19.0760,
        longitude: 72.8777,
        tokens: &["mumbai", "india", "in", "bom", "delhi", "del"],
    },
    Place {
        timezone: "Asia/Dubai",
        language: "en-AE",
        latitude: 25.2048,
        longitude: 55.2708,
        tokens: &["dubai", "uae", "ae", "dxb"],
    },
    Place {
        timezone: "Europe/London",
        language: "en-GB",
        latitude: 51.5074,
        longitude: -0.1278,
        tokens: &["london", "united kingdom", "uk", "gb", "lhr"],
    },
    Place {
        timezone: "Europe/Dublin",
        language: "en-IE",
        latitude: 53.3498,
        longitude: -6.2603,
        tokens: &["dublin", "ireland", "ie", "dub"],
    },
    Place {
        timezone: "Europe/Paris",
        language: "fr-FR",
        latitude: 48.8566,
        longitude: 2.3522,
        tokens: &["paris", "france", "fr", "cdg"],
    },
    Place {
        timezone: "Europe/Berlin",
        language: "de-DE",
        latitude: 52.5200,
        longitude: 13.4050,
        tokens: &["berlin", "frankfurt", "germany", "de", "fra", "ber"],
    },
    Place {
        timezone: "Europe/Amsterdam",
        language: "nl-NL",
        latitude: 52.3676,
        longitude: 4.9041,
        tokens: &["amsterdam", "netherlands", "nl", "ams"],
    },
    // Proton VPN Free countries (verified against Proton's support
    // pages 2026-12-18): NL, JP, RO, PL, NO, CH, SG, MX, CA, US.
    Place {
        timezone: "Europe/Bucharest",
        language: "ro-RO",
        latitude: 44.4268,
        longitude: 26.1025,
        tokens: &["bucharest", "romania", "ro", "otp"],
    },
    Place {
        timezone: "Europe/Warsaw",
        language: "pl-PL",
        latitude: 52.2297,
        longitude: 21.0122,
        tokens: &["warsaw", "poland", "pl", "waw"],
    },
    Place {
        timezone: "Europe/Oslo",
        language: "nb-NO",
        latitude: 59.9139,
        longitude: 10.7522,
        tokens: &["oslo", "norway", "no", "osl"],
    },
    Place {
        timezone: "America/Mexico_City",
        language: "es-MX",
        latitude: 19.4326,
        longitude: -99.1332,
        tokens: &["mexico city", "mexico", "mx", "mex"],
    },
    Place {
        timezone: "Europe/Zurich",
        language: "de-CH",
        latitude: 47.3769,
        longitude: 8.5417,
        tokens: &["zurich", "switzerland", "ch", "zrh"],
    },
    Place {
        timezone: "Europe/Stockholm",
        language: "sv-SE",
        latitude: 59.3293,
        longitude: 18.0686,
        tokens: &["stockholm", "sweden", "se", "arn"],
    },
    Place {
        timezone: "Europe/Madrid",
        language: "es-ES",
        latitude: 40.4168,
        longitude: -3.7038,
        tokens: &["madrid", "spain", "es", "mad"],
    },
    Place {
        timezone: "Europe/Rome",
        language: "it-IT",
        latitude: 41.9028,
        longitude: 12.4964,
        tokens: &["rome", "milan", "italy", "it", "mxp"],
    },
    Place {
        timezone: "America/New_York",
        language: "en-US",
        latitude: 40.7128,
        longitude: -74.0060,
        tokens: &[
            "new york",
            "nyc",
            "jfk",
            "ewr",
            "ashburn",
            "iad",
            "united states",
            "usa",
            "us",
        ],
    },
    Place {
        timezone: "America/Chicago",
        language: "en-US",
        latitude: 41.8781,
        longitude: -87.6298,
        tokens: &["chicago", "ord", "dallas", "dal", "dfw"],
    },
    Place {
        timezone: "America/Denver",
        language: "en-US",
        latitude: 39.7392,
        longitude: -104.9903,
        tokens: &["denver", "den", "phoenix", "phx"],
    },
    Place {
        timezone: "America/Los_Angeles",
        language: "en-US",
        latitude: 34.0522,
        longitude: -118.2437,
        tokens: &[
            "los angeles",
            "lax",
            "san jose",
            "sjc",
            "seattle",
            "sea",
            "san francisco",
            "sfo",
        ],
    },
    Place {
        timezone: "America/Toronto",
        language: "en-CA",
        latitude: 43.6532,
        longitude: -79.3832,
        tokens: &["toronto", "canada", "ca", "yyz", "vancouver", "yvr"],
    },
    Place {
        timezone: "America/Sao_Paulo",
        language: "pt-BR",
        latitude: -23.5505,
        longitude: -46.6333,
        tokens: &["sao paulo", "brazil", "br", "gru"],
    },
    Place {
        timezone: "Africa/Johannesburg",
        language: "en-ZA",
        latitude: -26.2041,
        longitude: 28.0473,
        tokens: &["johannesburg", "south africa", "za", "jnb"],
    },
    Place {
        timezone: "UTC",
        language: "en-US",
        latitude: 0.0,
        longitude: 0.0,
        tokens: &["utc"],
    },
];

pub fn timezone_info(timezone: &str) -> Option<&'static Place> {
    PLACES.iter().find(|p| p.timezone == timezone)
}

/// Tokens that are also ordinary English words. In a profile *name*
/// they only count in their uppercase code form ("NO-FREE", "IN -
/// Mumbai"); lowercase/titlecase occurrences are prose ("My VPN -
/// Amsterdam" is Amsterdam, not Kuala Lumpur). In an endpoint host
/// they are structured codes and count as-is.
const AMBIGUOUS_TOKENS: &[&str] = &["in", "it", "my", "no", "per", "sea", "mad", "ber", "del"];

/// Detect the place a VPN profile points at, from its endpoint host
/// first (structured provider hostname, e.g. "sin-17.example") and
/// then its name ("SG - Laksa"). Tokens match on word boundaries so
/// "single" does not hit Singapore. When several places match, the
/// earliest mention wins — profile names put the exit first
/// ("Amsterdam via Singapore"), and the old PLACES-order scan let
/// Singapore beat every later-listed country regardless of the name.
pub fn detect_place(profile: &VpnProfileMeta) -> Option<&'static Place> {
    detect_in(&profile.endpoint_host, true).or_else(|| detect_in(&profile.name, false))
}

fn detect_in(text: &str, structured: bool) -> Option<&'static Place> {
    // (word, byte position, was-uppercase) in original case.
    let mut words: Vec<(String, usize, bool)> = Vec::new();
    let mut start: Option<usize> = None;
    for (i, c) in text.char_indices().chain([(text.len(), ' ')]) {
        if c.is_alphanumeric() {
            start.get_or_insert(i);
        } else if let Some(begin) = start.take() {
            let word = &text[begin..i];
            let uppercase =
                word.chars().any(|c| c.is_alphabetic()) && word.chars().all(|c| !c.is_lowercase());
            words.push((word.to_lowercase(), begin, uppercase));
        }
    }
    let lowered = text.to_lowercase();
    // Best match: earliest position, then longest token.
    let mut best: Option<(usize, usize, &'static Place)> = None;
    let mut consider = |pos: usize, token_len: usize, place: &'static Place| {
        let better = match best {
            None => true,
            Some((best_pos, best_len, _)) => {
                pos < best_pos || (pos == best_pos && token_len > best_len)
            }
        };
        if better {
            best = Some((pos, token_len, place));
        }
    };
    for place in PLACES {
        for token in place.tokens {
            if token.contains(' ') {
                if let Some(pos) = lowered.find(token) {
                    consider(pos, token.len(), place);
                }
            } else {
                for (word, pos, uppercase) in &words {
                    if word == token
                        && (structured || *uppercase || !AMBIGUOUS_TOKENS.contains(token))
                    {
                        consider(*pos, token.len(), place);
                    }
                }
            }
        }
    }
    best.map(|(_, _, place)| place)
}

/// What account pages will actually present right now.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveIsolation {
    /// None = system timezone (no spoof).
    pub timezone: Option<String>,
    pub language: Option<String>,
    /// "block" | "fake" | "system"
    pub geolocation: String,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub block_webrtc: bool,
    /// "granted" | "denied" | "prompt" for this account on muse.ai.
    /// Filled per account by the caller; `effective()` defaults both
    /// to "prompt" because it does not know the account.
    pub microphone: String,
    pub camera: String,
    /// Human-readable source, e.g. "Auto · SG - Laksa".
    pub source: String,
}

pub fn effective(
    settings: &IsolationSettings,
    // The route no longer influences Auto presentation: the selected
    // profile (or the neutral pair) applies on every route, so pages
    // cannot observe a fingerprint change when the VPN toggles.
    _route: &RoutePref,
    selected_profile: Option<&VpnProfileMeta>,
) -> EffectiveIsolation {
    let settings = settings.clone().sanitized();
    // Auto follows the *selected* VPN profile's country at all times,
    // including while the VPN is off / route is Direct. Presenting the
    // system timezone on Direct while the language (and the profile the
    // user is about to connect) says Singapore is exactly the
    // inconsistent fingerprint the owner caught in the leak test
    // (Asia/Jakarta + en-SG): timezone and language must always come
    // as a pair from the same profile. Auto NEVER presents the real
    // system timezone/language (owner's hard rule: no leak before
    // connecting, even with no profile at all) — with no profile, or
    // a profile/route whose country is unknown, Auto presents the
    // neutral built-in pair UTC + en-US until the user picks a
    // profile. System values appear only when the user explicitly
    // chooses System mode.
    let (auto_place, auto_source): (Option<&Place>, String) = match selected_profile {
        Some(profile) => match detect_place(profile) {
            Some(place) => (Some(place), format!("Auto · {}", profile.name)),
            None => (
                timezone_info("UTC"),
                "Auto · profile location unknown, neutral UTC".to_string(),
            ),
        },
        None => (
            timezone_info("UTC"),
            "Auto · no VPN profile yet, neutral UTC".to_string(),
        ),
    };

    let timezone = match settings.timezone_mode.as_str() {
        "system" => None,
        "custom" => Some(settings.custom_timezone.clone()),
        _ => auto_place.map(|p| p.timezone.to_string()),
    };
    let language = match settings.language_mode.as_str() {
        "system" => None,
        "custom" => Some(settings.custom_language.clone()),
        _ => auto_place.map(|p| p.language.to_string()),
    };
    let source = if settings.timezone_mode == "custom" || settings.language_mode == "custom" {
        "Custom".to_string()
    } else if settings.timezone_mode == "system" && settings.language_mode == "system" {
        "System values".to_string()
    } else {
        auto_source
    };

    // Fake coordinates follow the effective timezone's known city; if
    // we do not know coordinates for it, block instead of guessing.
    let (geolocation, latitude, longitude) = match settings.geolocation.as_str() {
        "system" => ("system".to_string(), None, None),
        "fake" => match timezone.as_deref().and_then(timezone_info) {
            Some(place) if place.timezone != "UTC" => (
                "fake".to_string(),
                Some(place.latitude),
                Some(place.longitude),
            ),
            _ => ("block".to_string(), None, None),
        },
        _ => ("block".to_string(), None, None),
    };

    EffectiveIsolation {
        timezone,
        language,
        geolocation,
        latitude,
        longitude,
        block_webrtc: settings.block_webrtc,
        microphone: "prompt".to_string(),
        camera: "prompt".to_string(),
        source,
    }
}

/// Monotonic config generation. The init script embedded in a
/// webview is frozen at creation time, while updates arrive later
/// via localStorage — and a stored config from a previous profile
/// (account slept through the switch, app restarted) must never win
/// over the fresher embedded one. Field bug v0.3.6: Tokyo profile
/// active, sidebar Asia/Tokyo, page still reported Asia/Singapore
/// because the stored SG config unconditionally overrode the
/// embedded Tokyo one. Generation decides: newer wins, either way.
fn next_generation() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static GEN: AtomicU64 = AtomicU64::new(0);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    // Seed from wall clock so generations stay comparable across
    // app restarts (stored config vs new embedded config), then
    // stay strictly increasing within the process.
    let mut current = GEN.load(Ordering::SeqCst);
    loop {
        let next = if current < now_ms {
            now_ms
        } else {
            current + 1
        };
        match GEN.compare_exchange(current, next, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => return next,
            Err(actual) => current = actual,
        }
    }
}

fn config_json(eff: &EffectiveIsolation) -> String {
    serde_json::json!({
        "gen": next_generation(),
        "timezone": eff.timezone,
        "language": eff.language,
        "geolocation": eff.geolocation,
        "latitude": eff.latitude,
        "longitude": eff.longitude,
        "blockWebrtc": eff.block_webrtc,
        "microphone": eff.microphone,
        "camera": eff.camera,
    })
    .to_string()
}

/// Script evaluated on an already-loaded page to update the isolation
/// config in place. The initialization script reads the same value
/// from localStorage on the next load, so a settings change survives
/// the reload that applies it — account webviews are never recreated
/// for this (see AGENTS.md, the 0x8007139F lesson).
pub fn update_script(eff: &EffectiveIsolation) -> String {
    let config = config_json(eff);
    format!(
        "try{{localStorage.setItem('__museDeckIsolation',{});window.__museDeckIsolation={config};}}catch(e){{}}",
        serde_json::to_string(&config).unwrap_or_else(|_| "\"{}\"".to_string()),
    )
}

/// Update + reload in ONE eval. Splitting them (eval, then a native
/// reload) races: the reload can win, the page re-reads the previous
/// profile's stored config, and the old timezone sticks — the other
/// half of the v0.3.6 field bug. Session cookies are untouched.
pub fn update_and_reload_script(eff: &EffectiveIsolation) -> String {
    format!(
        "{}try{{location.reload();}}catch(e){{}}",
        update_script(eff)
    )
}

/// Self-heal after a page load: if the page booted with a stale
/// config (stored config from a previous profile, missed update),
/// store the current one and reload exactly once per generation.
/// The page may already have reported the stale timezone at boot,
/// so a live-config patch alone is not enough.
pub fn reassert_script(eff: &EffectiveIsolation) -> String {
    let config = config_json(eff);
    format!(
        r#"try{{
  var want = {config};
  var have = window.__museDeckIsolation || {{}};
  if (have.timezone !== want.timezone || have.language !== want.language ||
      have.geolocation !== want.geolocation || have.blockWebrtc !== want.blockWebrtc) {{
    localStorage.setItem('__museDeckIsolation', JSON.stringify(want));
    window.__museDeckIsolation = want;
    var guard = '__museDeckIsolationReloaded';
    if (sessionStorage.getItem(guard) !== String(want.gen)) {{
      sessionStorage.setItem(guard, String(want.gen));
      location.reload();
    }}
  }} else {{
    localStorage.setItem('__museDeckIsolation', JSON.stringify(want));
    window.__museDeckIsolation = want;
  }}
}}catch(e){{}}"#
    )
}

/// Initialization script installed on every account/auth webview. Runs
/// before page scripts; hooks read the live config object so an
/// update + reload applies new values without recreating the webview.
pub fn init_script(eff: &EffectiveIsolation) -> String {
    format!(
        r#"(function(){{
  var embedded = {config};
  var cfg = embedded;
  try {{
    var storedRaw = localStorage.getItem('__museDeckIsolation');
    if (storedRaw) {{
      var stored = JSON.parse(storedRaw);
      // Newer generation wins. A stored config only overrides the
      // embedded one when it was pushed after this webview was
      // created; a leftover from a previous profile (account slept
      // through the switch, app restarted) loses to the embedded
      // current config instead of sticking forever.
      if (stored && typeof stored.gen === 'number' &&
          stored.gen > (embedded.gen || 0)) cfg = stored;
    }}
  }} catch (e) {{}}
  window.__museDeckIsolation = cfg;
  function conf() {{ return window.__museDeckIsolation || embedded; }}

  // --- Keyboard navigation that must work inside the account page.
  // WebView2 accelerator keys are not guaranteed for child webviews,
  // and the shell never sees keys typed into the account page, so
  // reload/back/forward are handled here as well as in the toolbar.
  try {{
    window.addEventListener('keydown', function (event) {{
      // Synthetic keydowns from page script must not reload,
      // navigate, or switch accounts.
      if (!event.isTrusted) return;
      var mod = event.ctrlKey || event.metaKey;
      if ((mod && (event.key === 'r' || event.key === 'R')) || event.key === 'F5') {{
        event.preventDefault();
        location.reload();
      }} else if (event.altKey && event.key === 'ArrowLeft') {{
        event.preventDefault();
        history.back();
      }} else if (event.altKey && event.key === 'ArrowRight') {{
        event.preventDefault();
        history.forward();
      }} else if (mod && /^[1-9]$/.test(event.key)) {{
        // Account switching: the shell never sees keys typed into
        // the account page and the page has no IPC, so signal via a
        // special path the Rust navigation handler intercepts,
        // denies, and turns into a switch. Nothing is ever loaded.
        event.preventDefault();
        location.assign('/__muse-deck-switch/' + event.key);
      }} else if (event.ctrlKey && event.key === 'Tab') {{
        event.preventDefault();
        location.assign('/__muse-deck-switch/' + (event.shiftKey ? 'prev' : 'next'));
      }}
    }}, true);
  }} catch (e) {{}}

  // --- Timezone / locale (Intl + Date).
  try {{
    var OrigDTF = Intl.DateTimeFormat;
    var explicit = new WeakMap();
    function DTF(locales, options) {{
      var c = conf();
      var opts = options ? Object.assign({{}}, options) : {{}};
      var hadTz = !!opts.timeZone;
      if (c.timezone && !hadTz) opts.timeZone = c.timezone;
      var loc = locales;
      if (c.language && (loc === undefined || loc === null)) loc = c.language;
      var instance = new OrigDTF(loc, opts);
      explicit.set(instance, hadTz);
      return instance;
    }}
    DTF.prototype = OrigDTF.prototype;
    DTF.supportedLocalesOf = OrigDTF.supportedLocalesOf.bind(OrigDTF);
    var origResolved = OrigDTF.prototype.resolvedOptions;
    OrigDTF.prototype.resolvedOptions = function () {{
      var result = origResolved.call(this);
      var c = conf();
      if (c.timezone && !explicit.get(this)) result.timeZone = c.timezone;
      if (c.language) result.locale = c.language;
      return result;
    }};
    Intl.DateTimeFormat = DTF;

    var partsFmt = {{}};
    function zonedParts(date, tz) {{
      var fmt = partsFmt[tz];
      if (!fmt) {{
        fmt = new OrigDTF('en-US', {{
          timeZone: tz, hourCycle: 'h23', weekday: 'short',
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit'
        }});
        partsFmt[tz] = fmt;
      }}
      var out = {{}};
      var parts = fmt.formatToParts(date);
      for (var i = 0; i < parts.length; i++) out[parts[i].type] = parts[i].value;
      return out;
    }}
    function offsetMinutes(date, tz) {{
      var p = zonedParts(date, tz);
      var asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
      return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
    }}
    var D = Date.prototype;
    var origGetTimezoneOffset = D.getTimezoneOffset;
    D.getTimezoneOffset = function () {{
      var c = conf();
      if (!c.timezone || isNaN(this.getTime())) return origGetTimezoneOffset.call(this);
      return -offsetMinutes(this, c.timezone);
    }};
    var getters = {{
      getFullYear: function (p) {{ return +p.year; }},
      getMonth: function (p) {{ return +p.month - 1; }},
      getDate: function (p) {{ return +p.day; }},
      getDay: function (p) {{ return ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(p.weekday); }},
      getHours: function (p) {{ return +p.hour % 24; }},
      getMinutes: function (p) {{ return +p.minute; }},
      getSeconds: function (p) {{ return +p.second; }}
    }};
    Object.keys(getters).forEach(function (name) {{
      var orig = D[name];
      D[name] = function () {{
        var c = conf();
        if (!c.timezone || isNaN(this.getTime())) return orig.call(this);
        return getters[name](zonedParts(this, c.timezone));
      }};
    }});
    ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'].forEach(function (name) {{
      var orig = D[name];
      D[name] = function (locales, options) {{
        var c = conf();
        var opts = options ? Object.assign({{}}, options) : {{}};
        if (c.timezone && !opts.timeZone) opts.timeZone = c.timezone;
        var loc = (locales === undefined || locales === null) && c.language ? c.language : locales;
        return orig.call(this, loc, opts);
      }};
    }});
    // toDateString/toTimeString/getYear read the system timezone
    // internally; leaving them native leaks the real offset next to
    // the spoofed getters above.
    var origToDateString = D.toDateString;
    D.toDateString = function () {{
      var c = conf();
      if (!c.timezone || isNaN(this.getTime())) return origToDateString.call(this);
      var p = zonedParts(this, c.timezone);
      var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      return p.weekday + ' ' + months[+p.month - 1] + ' ' + p.day + ' ' + p.year;
    }};
    var origToTimeString = D.toTimeString;
    D.toTimeString = function () {{
      var c = conf();
      if (!c.timezone || isNaN(this.getTime())) return origToTimeString.call(this);
      var p = zonedParts(this, c.timezone);
      var off = offsetMinutes(this, c.timezone);
      var sign = off >= 0 ? '+' : '-';
      var abs = Math.abs(off);
      var gmt = 'GMT' + sign + String(Math.floor(abs / 60)).padStart(2, '0') + String(abs % 60).padStart(2, '0');
      return String(+p.hour % 24).padStart(2, '0') + ':' + p.minute + ':' + p.second +
        ' ' + gmt + ' (' + c.timezone.replace(/_/g, ' ') + ')';
    }};
    var origGetYear = D.getYear;
    if (origGetYear) {{
      D.getYear = function () {{
        var c = conf();
        if (!c.timezone || isNaN(this.getTime())) return origGetYear.call(this);
        return +zonedParts(this, c.timezone).year - 1900;
      }};
    }}
    var origToString = D.toString;
    D.toString = function () {{
      var c = conf();
      if (!c.timezone || isNaN(this.getTime())) return origToString.call(this);
      var p = zonedParts(this, c.timezone);
      var off = offsetMinutes(this, c.timezone);
      var sign = off >= 0 ? '+' : '-';
      var abs = Math.abs(off);
      var gmt = 'GMT' + sign + String(Math.floor(abs / 60)).padStart(2, '0') + String(abs % 60).padStart(2, '0');
      var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      return p.weekday + ' ' + months[+p.month - 1] + ' ' + p.day + ' ' + p.year + ' ' +
        String(+p.hour % 24).padStart(2, '0') + ':' + p.minute + ':' + p.second + ' ' + gmt +
        ' (' + c.timezone.replace(/_/g, ' ') + ')';
    }};
  }} catch (e) {{}}

  // --- Language.
  try {{
    var origLanguage = Object.getOwnPropertyDescriptor(Navigator.prototype, 'language');
    Object.defineProperty(Navigator.prototype, 'language', {{
      configurable: true,
      get: function () {{
        var c = conf();
        return c.language || (origLanguage && origLanguage.get ? origLanguage.get.call(this) : 'en-US');
      }}
    }});
    Object.defineProperty(Navigator.prototype, 'languages', {{
      configurable: true,
      get: function () {{
        var c = conf();
        if (!c.language) return [navigator.language];
        var base = c.language.split('-')[0];
        return base === c.language ? [c.language] : [c.language, base];
      }}
    }});
  }} catch (e) {{}}

  // --- Geolocation: never the real position unless the user picked
  // System. Block is the default; Fake reports the VPN city's
  // coordinates. Native permission requests are also denied in Rust.
  try {{
    function geoError() {{
      return {{ code: 1, message: 'User denied Geolocation',
        PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }};
    }}
    function fakePosition(c) {{
      return {{
        coords: {{
          latitude: c.latitude, longitude: c.longitude, accuracy: 1000,
          altitude: null, altitudeAccuracy: null, heading: null, speed: null
        }},
        timestamp: Date.now()
      }};
    }}
    var origGeo = navigator.geolocation;
    var geo = {{
      getCurrentPosition: function (success, error) {{
        var c = conf();
        if (c.geolocation === 'system' && origGeo) return origGeo.getCurrentPosition(success, error);
        if (c.geolocation === 'fake' && typeof c.latitude === 'number') {{
          setTimeout(function () {{ success(fakePosition(c)); }}, 0);
          return;
        }}
        if (error) setTimeout(function () {{ error(geoError()); }}, 0);
      }},
      watchPosition: function (success, error) {{
        var c = conf();
        if (c.geolocation === 'system' && origGeo) return origGeo.watchPosition(success, error);
        if (c.geolocation === 'fake' && typeof c.latitude === 'number') {{
          setTimeout(function () {{ success(fakePosition(c)); }}, 0);
          return 0;
        }}
        if (error) setTimeout(function () {{ error(geoError()); }}, 0);
        return 0;
      }},
      clearWatch: function (id) {{ if (origGeo) origGeo.clearWatch(id); }}
    }};
    Object.defineProperty(Navigator.prototype, 'geolocation', {{
      configurable: true, get: function () {{ return geo; }}
    }});
  }} catch (e) {{}}

  // --- Permissions + media devices. Microphone/camera follow the
  // per-account decision the user made in the app prompt ("granted" /
  // "denied" / "prompt" in the config); the native permission handler
  // is the enforcement point and denies unknown requests while the
  // shell asks. Granting the mic never unblocks RTCPeerConnection
  // below, so voice input cannot become a WebRTC IP leak.
  try {{
    function permissionStatus(state) {{
      return Promise.resolve({{
        state: state, onchange: null,
        addEventListener: function () {{}}, removeEventListener: function () {{}},
        dispatchEvent: function () {{ return false; }}
      }});
    }}
    if (navigator.permissions && navigator.permissions.query) {{
      var origQuery = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = function (descriptor) {{
        var name = descriptor && descriptor.name;
        var c = conf();
        if (name === 'geolocation' && c.geolocation !== 'system') {{
          return permissionStatus(c.geolocation === 'fake' ? 'granted' : 'denied');
        }}
        if (name === 'microphone' || name === 'camera') {{
          return permissionStatus(c[name] || 'prompt');
        }}
        if (name === 'notifications') return permissionStatus('denied');
        return origQuery(descriptor);
      }};
    }}
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {{
      var origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = function (constraints) {{
        var c = conf();
        var wantsAudio = !!(constraints && constraints.audio);
        var wantsVideo = !!(constraints && constraints.video);
        if ((wantsAudio && c.microphone === 'denied') ||
            (wantsVideo && c.camera === 'denied')) {{
          return Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
        }}
        // Granted or not-yet-decided: let the native handler decide.
        // Unknown requests are denied there while the app prompts, so
        // the first click may fail and succeed after the user allows.
        return origGUM(constraints);
      }};
    }}
  }} catch (e) {{}}

  // --- WebRTC: blocked by default so no local/public IP can leak
  // around the route. Windows also disables non-proxied UDP at the
  // browser-args level; this covers macOS/Linux and is defense in
  // depth everywhere.
  try {{
    var OrigRTC = window.RTCPeerConnection;
    function BlockedRTC() {{
      if (conf().blockWebrtc) {{
        throw new DOMException('WebRTC is blocked by Muse Deck privacy isolation', 'NotAllowedError');
      }}
      return new (Function.prototype.bind.apply(OrigRTC, [null].concat([].slice.call(arguments))))();
    }}
    if (OrigRTC) {{
      BlockedRTC.prototype = OrigRTC.prototype;
      window.RTCPeerConnection = BlockedRTC;
      window.webkitRTCPeerConnection = BlockedRTC;
    }}
  }} catch (e) {{}}
}})();"#,
        config = config_json(eff)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(name: &str, host: &str) -> VpnProfileMeta {
        VpnProfileMeta {
            id: "p1".into(),
            name: name.into(),
            provider: "windscribe".into(),
            endpoint_host: host.into(),
            endpoint_port: 443,
            config_hash: None,
        }
    }

    #[test]
    fn detects_singapore_from_name_and_endpoint() {
        assert_eq!(
            detect_place(&profile("SG - Laksa", "sin-17.example.invalid"))
                .unwrap()
                .timezone,
            "Asia/Singapore"
        );
        assert_eq!(
            detect_place(&profile("My profile", "sg.example.invalid"))
                .unwrap()
                .timezone,
            "Asia/Singapore"
        );
        // Word boundaries: "single" must not match "sin"/"sg".
        assert!(detect_place(&profile("Single malt", "example.invalid")).is_none());
    }

    #[test]
    fn detect_place_prefers_earliest_mention_and_ignores_prose_codes() {
        // Earliest mention is the exit; PLACES order must not let
        // Singapore win over a name that leads with Amsterdam.
        assert_eq!(
            detect_place(&profile("Amsterdam via Singapore", "185.159.157.131"))
                .unwrap()
                .timezone,
            "Europe/Amsterdam"
        );
        // Ambiguous English words in prose are not country codes.
        assert_eq!(
            detect_place(&profile("My VPN - Amsterdam", "185.159.157.131"))
                .unwrap()
                .timezone,
            "Europe/Amsterdam"
        );
        assert_eq!(
            detect_place(&profile("Log in - NL", "185.159.157.131"))
                .unwrap()
                .timezone,
            "Europe/Amsterdam"
        );
        // Uppercase codes still count.
        assert_eq!(
            detect_place(&profile("NO-FREE#3", "185.159.157.131"))
                .unwrap()
                .timezone,
            "Europe/Oslo"
        );
        // Structured endpoint host beats a misleading name.
        assert_eq!(
            detect_place(&profile("Singapore", "nl-ams.example.invalid"))
                .unwrap()
                .timezone,
            "Europe/Amsterdam"
        );
    }

    #[test]
    fn detects_proton_free_countries() {
        // Proton Free server names look like "NL-FREE#123" /
        // "JP-FREE#45"; endpoints may be bare IPs, so the profile
        // name the user keeps matters. All ten free countries
        // (verified 2026-12-18) must resolve.
        for (name, tz) in [
            ("NL-FREE#123", "Europe/Amsterdam"),
            ("JP-FREE#45", "Asia/Tokyo"),
            ("RO-FREE#7", "Europe/Bucharest"),
            ("PL-FREE#9", "Europe/Warsaw"),
            ("NO-FREE#3", "Europe/Oslo"),
            ("CH-FREE#5", "Europe/Zurich"),
            ("SG-FREE#11", "Asia/Singapore"),
            ("MX-FREE#2", "America/Mexico_City"),
            ("CA-FREE#8", "America/Toronto"),
            ("US-FREE#21", "America/New_York"),
        ] {
            assert_eq!(
                detect_place(&profile(name, "185.159.157.131"))
                    .unwrap()
                    .timezone,
                tz,
                "{name}"
            );
        }
    }

    #[test]
    fn auto_follows_vpn_profile_and_falls_back_to_utc() {
        let settings = IsolationSettings::default();
        let sg = profile("SG - Laksa", "sin-17.example.invalid");
        let eff = effective(&settings, &RoutePref::Vpn, Some(&sg));
        assert_eq!(eff.timezone.as_deref(), Some("Asia/Singapore"));
        assert_eq!(eff.language.as_deref(), Some("en-SG"));
        assert_eq!(eff.geolocation, "block");

        let unknown = profile("Mystery", "example.invalid");
        let eff = effective(&settings, &RoutePref::Vpn, Some(&unknown));
        assert_eq!(eff.timezone.as_deref(), Some("UTC"));

        // Direct (VPN off) + Auto still follows the selected profile:
        // timezone and language stay a consistent pair instead of
        // leaking the system timezone next to a profile language
        // (owner's v0.3.0 leak-test screenshot: Asia/Jakarta + en-SG).
        let eff = effective(&settings, &RoutePref::Direct, Some(&sg));
        assert_eq!(eff.timezone.as_deref(), Some("Asia/Singapore"));
        assert_eq!(eff.language.as_deref(), Some("en-SG"));

        // Switching the selected profile switches the pair, VPN off too.
        let tokyo = profile("JP - Tokyo", "nrt.example.invalid");
        let eff = effective(&settings, &RoutePref::Direct, Some(&tokyo));
        assert_eq!(eff.timezone.as_deref(), Some("Asia/Tokyo"));
        assert_eq!(eff.language.as_deref(), Some("ja-JP"));

        // No profile at all: Auto still never presents the real
        // system pair — neutral UTC + en-US until a profile is picked.
        let eff = effective(&settings, &RoutePref::Direct, None);
        assert_eq!(eff.timezone.as_deref(), Some("UTC"));
        assert_eq!(eff.language.as_deref(), Some("en-US"));
        assert!(eff.source.contains("no VPN profile"));
        assert_eq!(eff.geolocation, "block");
        assert!(eff.block_webrtc);

        // A selected profile with an unknown location never leaks the
        // system pair, even on Direct.
        let eff = effective(&settings, &RoutePref::Direct, Some(&unknown));
        assert_eq!(eff.timezone.as_deref(), Some("UTC"));
        assert_eq!(eff.language.as_deref(), Some("en-US"));
    }

    #[test]
    fn custom_and_system_modes_and_fake_geo() {
        let mut settings = IsolationSettings {
            timezone_mode: "custom".into(),
            custom_timezone: "Australia/Sydney".into(),
            language_mode: "custom".into(),
            custom_language: "en-AU".into(),
            geolocation: "fake".into(),
            ..IsolationSettings::default()
        };
        let eff = effective(&settings, &RoutePref::Direct, None);
        assert_eq!(eff.timezone.as_deref(), Some("Australia/Sydney"));
        assert_eq!(eff.geolocation, "fake");
        assert!(eff.latitude.unwrap() < -33.0);

        settings.timezone_mode = "system".into();
        settings.language_mode = "system".into();
        let eff = effective(&settings, &RoutePref::Vpn, None);
        assert_eq!(eff.timezone, None);
        // Fake geo with a system timezone has no known city: block.
        assert_eq!(eff.geolocation, "block");
    }

    #[test]
    fn sanitizes_bad_settings() {
        let settings = IsolationSettings {
            timezone_mode: "bogus".into(),
            custom_timezone: "Mars/Olympus".into(),
            custom_language: "not a language!".into(),
            geolocation: "leak".into(),
            ..IsolationSettings::default()
        };
        let clean = settings.sanitized();
        assert_eq!(clean.timezone_mode, "auto");
        assert_eq!(clean.custom_timezone, "Asia/Singapore");
        assert_eq!(clean.custom_language, "en-SG");
        assert_eq!(clean.geolocation, "block");
    }

    #[test]
    fn script_carries_config_and_hooks() {
        let settings = IsolationSettings::default();
        let sg = profile("SG - Laksa", "sin-17.example.invalid");
        let eff = effective(&settings, &RoutePref::Vpn, Some(&sg));
        let script = init_script(&eff);
        assert!(script.contains("Asia/Singapore"));
        assert!(script.contains("en-SG"));
        assert!(script.contains("getTimezoneOffset"));
        assert!(script.contains("toDateString"));
        assert!(script.contains("toTimeString"));
        assert!(script.contains("RTCPeerConnection"));
        assert!(script.contains("geolocation"));
        assert!(script.contains("location.reload()"));
        // No system timezone name is embedded when spoofing.
        assert!(!script.contains("Asia/Jakarta"));
        let update = update_script(&eff);
        assert!(update.contains("__museDeckIsolation"));
        assert!(update.contains("Asia/Singapore"));
    }

    #[test]
    fn newer_generation_wins_over_stale_stored_config() {
        // v0.3.6 field bug: Tokyo profile active but the page kept
        // reporting Asia/Singapore from a stored config that
        // unconditionally overrode the embedded one.
        let settings = IsolationSettings::default();
        let sg = profile("SG - Laksa", "sin-17.example.invalid");
        let tokyo = profile("tokyo", "hnd-287.example.invalid");
        let sg_eff = effective(&settings, &RoutePref::Vpn, Some(&sg));
        let tokyo_eff = effective(&settings, &RoutePref::Vpn, Some(&tokyo));
        let gen_of = |script: &str| -> u64 {
            let start = script.find("\"gen\":").unwrap() + 6;
            script[start..]
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>()
                .parse()
                .unwrap()
        };
        let stored_sg = update_script(&sg_eff);
        let embedded_tokyo = init_script(&tokyo_eff);
        // Stored SG config pushed before this webview existed has a
        // lower generation than the embedded Tokyo config, so the
        // init script's newer-wins rule keeps Tokyo.
        assert!(gen_of(&embedded_tokyo) > gen_of(&stored_sg));
        assert!(embedded_tokyo.contains("stored.gen > (embedded.gen || 0)"));
        // An update pushed after creation wins over the embedded one.
        assert!(gen_of(&update_script(&tokyo_eff)) > gen_of(&embedded_tokyo));
        // Reload rides in the same eval as the config write (no race).
        let atomic = update_and_reload_script(&tokyo_eff);
        assert!(atomic.find("Asia/Tokyo").unwrap() < atomic.find("location.reload()").unwrap());
        // Reassert reloads once when the booted config is stale.
        let reassert = reassert_script(&tokyo_eff);
        assert!(reassert.contains("have.timezone !== want.timezone"));
        assert!(reassert.contains("location.reload()"));
    }
}
