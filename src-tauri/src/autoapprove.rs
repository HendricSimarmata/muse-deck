//! Per-account auto-approve for muse.ai approval cards.
//!
//! Off by default for every account. When the user turns it on for
//! one account (after an explicit warning), an approval card — a
//! visible Allow + Deny button pair inside one card container — is
//! clicked only when the site named on the card, the action
//! category derived from the card text, or the current chat is on
//! that account's trust list. Unknown cards are never clicked;
//! they surface in the decision inbox with one-tap trust buttons.
//! Checkout / purchase / payment / order / price cards are never
//! auto-clicked, even when trusted (see `is_checkout_text`).
//!
//! Trust decisions live here in Rust, never in the page: the init
//! script only detects cards and reports them over the same
//! intercepted-navigation signal channel as the radar
//! (`/__muse-deck-approve/…`, muse.ai hosts only, account bound
//! by the webview closure, zero IPC for account pages). The only
//! config pushed into the page is the on/off flag, so the script
//! stays silent while the feature is off; a page that forges the
//! flag or a card report gains nothing, because Rust re-checks
//! enabled/locked/route/sleeping, re-derives the category and the
//! checkout verdict from the reported card text, and the click
//! script it evals back re-finds the exact card by fingerprint,
//! re-verifies the visible pair, the reported text, and the
//! checkout guard before clicking Allow exactly once.
//!
//! Detection is heuristic — muse.ai exposes no approval API and
//! its real card DOM is not yet verified against this script. A
//! card that does not match the pair/container/context rules is
//! simply left for the user, which is the safe failure mode.

use serde::{Deserialize, Serialize};
use tauri::Url;

/// Path prefix the init script navigates to; intercepted in
/// `on_navigation` and never actually loaded.
pub const SIGNAL_PREFIX: &str = "/__muse-deck-approve/";

/// Trust-list caps per account and kind. Generous for real use,
/// small enough that a hand-edited state file cannot bloat the UI.
pub const TRUST_CAP: usize = 100;
/// Click-log cap across all accounts (oldest dropped).
pub const LOG_CAP: usize = 200;
/// Pending unknown cards kept per account.
pub const PENDING_CAP: usize = 20;
/// Card summary length kept for the inbox and the log.
pub const SUMMARY_CAP: usize = 240;

/// The fixed action categories a card can be classified into,
/// derived from card text by `category_for`. Anything that does
/// not match a category is unknown and therefore untrusted unless
/// its site or chat is trusted. Order in `CATEGORY_RULES` is the
/// priority when several keywords appear.
pub const CATEGORIES: &[&str] = &[
    "open-site",
    "send-email",
    "send-message",
    "post",
    "download",
    "upload",
    "connector",
    "device",
];

/// Keyword rules per category (English + Indonesian), matched on
/// word boundaries against the lowercased card text. Keep in sync
/// with `AutoApprove.kt` (Android) — a contract test compares the
/// keyword lists across Rust, Kotlin, and the page script.
const CATEGORY_RULES: &[(&str, &[&str])] = &[
    (
        "send-email",
        &["email", "e-mail", "surel", "gmail", "outlook"],
    ),
    (
        "send-message",
        &[
            "send a message",
            "send message",
            "kirim pesan",
            "mengirim pesan",
            "whatsapp",
            "telegram",
            "sms",
            "direct message",
            "pesan langsung",
        ],
    ),
    (
        "post",
        &[
            "post",
            "publish",
            "posting",
            "publikasikan",
            "unggah postingan",
            "memposting",
        ],
    ),
    (
        "download",
        &[
            "download",
            "unduh",
            "mengunduh",
            "save the file",
            "simpan file",
            "simpan berkas",
        ],
    ),
    (
        "upload",
        &[
            "upload",
            "unggah",
            "mengunggah",
            "attach",
            "lampirkan",
            "lampiran",
        ],
    ),
    (
        "connector",
        &[
            "connector",
            "konektor",
            "integration",
            "integrasi",
            "mcp",
            "plugin",
        ],
    ),
    (
        "device",
        &["device", "perangkat", "phone", "ponsel", "telepon genggam"],
    ),
    (
        "open-site",
        &[
            "open",
            "visit",
            "browse",
            "buka",
            "membuka",
            "kunjungi",
            "website",
            "situs",
            "web page",
            "halaman web",
        ],
    ),
];

/// Words that make a card a money card. A card containing any of
/// these (English or Indonesian) is never auto-clicked, trusted
/// or not. Keep in sync with `AutoApprove.kt` and the page
/// script's copy (defense in depth at click time).
pub const CHECKOUT_KEYWORDS: &[&str] = &[
    // English
    "checkout",
    "buy",
    "buying",
    "purchase",
    "purchasing",
    "pay",
    "paying",
    "payment",
    "paid",
    "order",
    "ordering",
    "price",
    "pricing",
    "cart",
    "billing",
    "invoice",
    "refund",
    "subscribe",
    "subscription",
    "credit card",
    "debit card",
    "bank transfer",
    "total due",
    "amount due",
    // Indonesian
    "beli",
    "membeli",
    "pembelian",
    "bayar",
    "membayar",
    "pembayaran",
    "harga",
    "keranjang",
    "tagihan",
    "langganan",
    "pesan sekarang",
    "kasir",
    "transaksi",
    "transfer uang",
    "transfer dana",
    "kartu kredit",
    "kartu debit",
];

/// Per-account auto-approve settings, stored on the account.
/// Everything defaults to off/empty: a state file written before
/// this feature, or a fresh account, can never auto-click.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoApproveConfig {
    pub enabled: bool,
    /// Smart mode (opt-in, default off): low-risk cards (open a
    /// site, download) auto-approve without a trust entry, so the
    /// user need not babysit. Destructive and money cards always
    /// gate; external sends/posts/uploads still need trust. DWYOR.
    pub smart: bool,
    /// The first-enable warning was shown and accepted. Enabling
    /// without it is refused by the command layer.
    pub warned: bool,
    pub trusted_sites: Vec<String>,
    pub trusted_categories: Vec<String>,
    pub trusted_chats: Vec<String>,
}

impl AutoApproveConfig {
    /// Repair a loaded/imported config: valid entries only,
    /// deduplicated, capped. `force_off` is for backup import —
    /// a crafted backup must not switch clicking on; the trust
    /// lists survive (inert until the user enables + warns).
    pub fn sanitized(mut self, force_off: bool) -> Self {
        if force_off {
            self.enabled = false;
            self.smart = false;
            self.warned = false;
        }
        self.trusted_sites = sanitize_list(self.trusted_sites, sanitize_site);
        self.trusted_categories = sanitize_list(self.trusted_categories, |raw| {
            let value = raw.trim().to_ascii_lowercase();
            CATEGORIES.contains(&value.as_str()).then_some(value)
        });
        self.trusted_chats = sanitize_list(self.trusted_chats, sanitize_chat);
        self
    }

    pub fn trust_list_mut(&mut self, kind: &str) -> Option<&mut Vec<String>> {
        match kind {
            "site" => Some(&mut self.trusted_sites),
            "category" => Some(&mut self.trusted_categories),
            "chat" => Some(&mut self.trusted_chats),
            _ => None,
        }
    }
}

fn sanitize_list(raw: Vec<String>, clean: impl Fn(&str) -> Option<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for entry in raw {
        if let Some(value) = clean(&entry) {
            if !out.contains(&value) {
                out.push(value);
            }
        }
        if out.len() >= TRUST_CAP {
            break;
        }
    }
    out
}

/// A trustable site: a bare lowercase host name with a dotted
/// suffix, no scheme/port/path, never muse.ai itself (trusting
/// Muse's own host would trust every card that mentions it).
pub fn sanitize_site(raw: &str) -> Option<String> {
    let host = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 || !host.contains('.') {
        return None;
    }
    if host == "muse.ai" || host.ends_with(".muse.ai") {
        return None;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return None;
    }
    for label in &labels {
        if label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        {
            return None;
        }
    }
    // The last label must look like a TLD, not a file extension or
    // a version number the card happened to mention.
    let tld = labels[labels.len() - 1];
    if tld.len() < 2
        || !tld.chars().all(|c| c.is_ascii_alphabetic())
        || matches!(
            tld,
            "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "svg"
                | "pdf"
                | "txt"
                | "md"
                | "zip"
                | "mp4"
                | "mp3"
                | "json"
                | "html"
        )
    {
        return None;
    }
    Some(host)
}

/// A trustable chat: the muse.ai path of one chat (e.g.
/// `/chat/abc123`). The bare home path is refused — trusting it
/// would trust every card shown on the home page.
pub fn sanitize_chat(raw: &str) -> Option<String> {
    let path = raw.trim();
    if path.len() < 2 || path.len() > 200 || !path.starts_with('/') {
        return None;
    }
    if path
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '?' || c == '#')
    {
        return None;
    }
    Some(path.to_string())
}

/// Validate one trust value for its kind. Returns the cleaned
/// value to store, or None when it must be refused.
pub fn sanitize_trust_value(kind: &str, raw: &str) -> Option<String> {
    match kind {
        "site" => sanitize_site(raw),
        "category" => {
            let value = raw.trim().to_ascii_lowercase();
            CATEGORIES.contains(&value.as_str()).then_some(value)
        }
        "chat" => sanitize_chat(raw),
        _ => None,
    }
}

/// One approval card as reported by the page script. `site` is
/// the first site the card names (may be empty); `chat` is filled
/// in by Rust from the webview's own URL, never trusted from the
/// page. `summary` is the card text (truncated); category and
/// checkout verdicts are re-derived from it here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardReport {
    pub fingerprint: String,
    #[serde(default)]
    pub site: String,
    #[serde(default)]
    pub summary: String,
}

impl CardReport {
    /// Clean a page-reported card: bounded, control-free summary;
    /// a site that does not sanitize or does not actually appear
    /// in the card text is dropped (a forged report cannot claim
    /// a trusted site the card never named).
    pub fn sanitized(mut self) -> Option<Self> {
        if self.fingerprint.is_empty()
            || self.fingerprint.len() > 32
            || !self
                .fingerprint
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-')
        {
            return None;
        }
        self.summary = self
            .summary
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(SUMMARY_CAP)
            .collect();
        if self.summary.is_empty() {
            return None;
        }
        self.site = sanitize_site(&self.site)
            .filter(|site| self.summary.to_ascii_lowercase().contains(site.as_str()))
            .unwrap_or_default();
        Some(self)
    }

    pub fn category(&self) -> Option<&'static str> {
        category_for(&self.summary, !self.site.is_empty())
    }

    pub fn is_checkout(&self) -> bool {
        is_checkout_text(&self.summary)
    }
}

/// Derive the fixed action category from card text. A card that
/// names a site but matches no keyword is "open-site" (the
/// common "Allow Muse to open example.com?" shape). No match at
/// all = unknown = untrusted by category.
pub fn category_for(text: &str, names_site: bool) -> Option<&'static str> {
    let lower = text.to_ascii_lowercase();
    for (category, keywords) in CATEGORY_RULES {
        if keywords.iter().any(|kw| contains_word(&lower, kw)) {
            return Some(category);
        }
    }
    if names_site {
        return Some("open-site");
    }
    None
}

/// Money-card guard: checkout/purchase/payment/order/price
/// wording in English or Indonesian, or a currency amount.
/// Checked before trust, so a trusted site/category/chat can
/// never auto-click a money card.
pub fn is_checkout_text(text: &str) -> bool {
    // Phrases that contain a keyword without meaning money.
    let lower = text
        .to_ascii_lowercase()
        .replace("in order to", " ")
        .replace("pay attention", " ");
    if CHECKOUT_KEYWORDS.iter().any(|kw| contains_word(&lower, kw)) {
        return true;
    }
    has_currency_amount(&lower)
}

/// `Rp 50.000`, `$12`, `USD 9`, `50 ribu`, `2 juta`, `10 dollars`.
fn has_currency_amount(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    for marker in ["rp", "idr", "usd", "eur", "sgd", "$", "€", "£"] {
        let mut from = 0;
        while let Some(pos) = lower[from..].find(marker) {
            let start = from + pos;
            let before_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
            let rest = lower[start + marker.len()..].trim_start();
            if before_ok && rest.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                return true;
            }
            from = start + marker.len();
        }
    }
    for unit in ["ribu", "juta", "dollar", "dollars", "dolar"] {
        let mut from = 0;
        while let Some(pos) = lower[from..].find(unit) {
            let start = from + pos;
            let before = lower[..start].trim_end();
            if before.chars().last().is_some_and(|c| c.is_ascii_digit())
                && contains_word(lower, unit)
            {
                return true;
            }
            from = start + unit.len();
        }
    }
    false
}

/// Word-boundary substring check on already-lowercased text.
/// Boundaries are non-alphanumeric, so "buyer" does not match
/// "buy" and "harga" does not match inside a longer word.
fn contains_word(lower: &str, needle: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut from = 0;
    while let Some(pos) = lower[from..].find(needle) {
        let start = from + pos;
        let end = start + needle.len();
        let before_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        let after_ok = end >= bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        from = start + 1;
    }
    false
}

/// Destructive/irreversible keywords: always gate, even trusted
/// or smart. EN + ID, word-boundary matched like checkout.
pub fn is_destructive_text(text: &str) -> bool {
    const WORDS: &[&str] = &[
        "delete",
        "erase",
        "remove permanently",
        "destroy",
        "format",
        "uninstall",
        "revoke",
        "wipe",
        "drop table",
        "terminate",
        "password",
        "credential",
        "secret key",
        "api key",
        "hapus permanen",
        "menghapus",
        "hapus semua",
        "cabut akses",
        "kata sandi",
        "kredensial",
        "kunci rahasia",
    ];
    let lower = text.to_lowercase();
    WORDS.iter().any(|w| contains_word(&lower, w))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchedBy {
    Site,
    Category,
    Chat,
    Smart,
}

impl MatchedBy {
    pub fn as_str(&self) -> &'static str {
        match self {
            MatchedBy::Site => "site",
            MatchedBy::Category => "category",
            MatchedBy::Chat => "chat",
            MatchedBy::Smart => "smart",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Trusted and not a money card: click Allow once.
    Click(MatchedBy),
    /// Enabled but not trusted (or a money card): leave the card
    /// alone and surface it in the decision inbox.
    Pending { checkout: bool },
    /// Feature off, or a gate (locked / route blocked / sleeping
    /// / unknown account) is closed: do nothing at all.
    Ignore,
}

/// The whole trust decision, pure and unit-tested. `gates_open`
/// is computed by the caller from live app state (account awake,
/// app unlocked, route traffic allowed).
pub fn decide(
    config: &AutoApproveConfig,
    gates_open: bool,
    card: &CardReport,
    chat_path: &str,
) -> Decision {
    if !config.enabled || !gates_open {
        return Decision::Ignore;
    }
    if card.is_checkout() || is_destructive_text(&card.summary) {
        return Decision::Pending {
            checkout: card.is_checkout(),
        };
    }
    if !card.site.is_empty() && config.trusted_sites.contains(&card.site) {
        return Decision::Click(MatchedBy::Site);
    }
    if let Some(category) = card.category() {
        if config
            .trusted_categories
            .iter()
            .any(|trusted| trusted == category)
        {
            return Decision::Click(MatchedBy::Category);
        }
    }
    if !chat_path.is_empty()
        && config
            .trusted_chats
            .iter()
            .any(|trusted| trusted == chat_path)
    {
        return Decision::Click(MatchedBy::Chat);
    }
    // Smart tier: only plainly low-risk categories auto-approve.
    // External/destructive/money already gated above or by trust.
    if config.smart && matches!(card.category(), Some("open-site") | Some("download")) {
        return Decision::Click(MatchedBy::Smart);
    }
    Decision::Pending { checkout: false }
}

/// An unknown (or money) card waiting in the decision inbox.
/// Memory only: after a restart the page re-reports cards that
/// are still on screen.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingCard {
    pub account_id: String,
    pub fingerprint: String,
    pub site: String,
    pub category: Option<String>,
    pub chat: String,
    pub summary: String,
    pub checkout: bool,
    pub first_seen: u64,
}

/// One auto-click, recorded after the page confirms the click.
/// Stored locally, capped at `LOG_CAP`, viewable and clearable
/// in the account sheet.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub ts: u64,
    pub account_id: String,
    #[serde(default)]
    pub site: String,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub chat: String,
    #[serde(default)]
    pub summary: String,
    /// "site" | "category" | "chat"
    #[serde(default)]
    pub matched_by: String,
}

impl LogEntry {
    pub fn sanitized(mut self) -> Option<Self> {
        if self.account_id.is_empty() || self.account_id.len() > 128 {
            return None;
        }
        self.site = sanitize_site(&self.site).unwrap_or_default();
        self.category = self.category.filter(|c| CATEGORIES.contains(&c.as_str()));
        self.chat = sanitize_chat(&self.chat).unwrap_or_default();
        self.summary = self
            .summary
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect::<String>()
            .chars()
            .take(SUMMARY_CAP)
            .collect();
        if !matches!(
            self.matched_by.as_str(),
            "site" | "category" | "chat" | "smart"
        ) {
            self.matched_by = String::new();
        }
        Some(self)
    }
}

/// Append to the click log, dropping the oldest beyond the cap.
pub fn push_log(log: &mut Vec<LogEntry>, entry: LogEntry) {
    log.push(entry);
    if log.len() > LOG_CAP {
        let excess = log.len() - LOG_CAP;
        log.drain(..excess);
    }
}

pub fn sanitize_log(raw: Vec<LogEntry>) -> Vec<LogEntry> {
    let mut out: Vec<LogEntry> = raw.into_iter().filter_map(LogEntry::sanitized).collect();
    if out.len() > LOG_CAP {
        let excess = out.len() - LOG_CAP;
        out.drain(..excess);
    }
    out
}

/// One signal from the page script.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Signal {
    Card(CardReport),
    Clicked(String),
    ClickMissed(String),
    Gone(String),
}

pub fn is_signal(url: &Url) -> bool {
    url.path().starts_with(SIGNAL_PREFIX)
}

/// Parse `/__muse-deck-approve/<kind>?d=<percent-encoded JSON>`.
/// Exact kinds only; the payload is size-bounded before decoding.
pub fn parse_signal(url: &Url) -> Option<Signal> {
    let kind = url.path().strip_prefix(SIGNAL_PREFIX)?;
    if !matches!(kind, "card" | "clicked" | "click-missed" | "gone") {
        return None;
    }
    let query = url.query()?;
    if query.len() > 4096 {
        return None;
    }
    let encoded = query.split('&').find_map(|pair| pair.strip_prefix("d="))?;
    let decoded = percent_decode(encoded)?;
    if kind == "card" {
        let card: CardReport = serde_json::from_str(&decoded).ok()?;
        card.sanitized().map(Signal::Card)
    } else {
        #[derive(Deserialize)]
        struct FingerprintOnly {
            fingerprint: String,
        }
        let parsed: FingerprintOnly = serde_json::from_str(&decoded).ok()?;
        let fp = parsed.fingerprint;
        if fp.is_empty()
            || fp.len() > 32
            || !fp.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        {
            return None;
        }
        Some(match kind {
            "clicked" => Signal::Clicked(fp),
            "click-missed" => Signal::ClickMissed(fp),
            _ => Signal::Gone(fp),
        })
    }
}

fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                let hex = raw.get(i + 1..i + 3)?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                i += 3;
            }
            // No '+'-as-space: the page encodes with
            // encodeURIComponent, where a literal '+' stays '+'
            // and a space is %20.
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

/// Shared page-side card finder. The same core runs on desktop
/// (transport = intercepted navigation) and Android (transport =
/// the per-account JS bridge); only the `send` function and the
/// baked seed differ. A contract test compares the core across
/// this file and `AutoApprove.kt`.
///
/// Rules that keep a fake card in chat history from being
/// clicked: real visible enabled buttons, an Allow + Deny pair
/// inside one bounded container with approval wording, never
/// inside a `role="log"` transcript, never the page body.
const PAGE_CORE: &str = r#"
  var ALLOW = /^(allow|approve|accept|always allow|allow once|izinkan|setujui|terima|selalu izinkan)\b/;
  var DENY = /^(deny|reject|decline|tolak|batalkan)\b/;
  var CONTEXT = /(allow|approve|permission|izinkan|setujui|persetujuan)/;
  var CHECKOUT = /(^|[^a-z0-9])(checkout|buy|buying|purchase|purchasing|pay|paying|payment|paid|order|ordering|price|pricing|cart|billing|invoice|refund|subscribe|subscription|credit card|debit card|bank transfer|total due|amount due|beli|membeli|pembelian|bayar|membayar|pembayaran|harga|keranjang|tagihan|langganan|pesan sekarang|kasir|transaksi|transfer uang|transfer dana|kartu kredit|kartu debit)([^a-z0-9]|$)/;
  var CURRENCY = /(^|[^a-z0-9])(rp|idr|usd|eur|sgd|\$|€|£)\s?[0-9]|[0-9]\s?(ribu|juta|dollars?|dolar)([^a-z0-9]|$)/;

  function visible(el) {
    if (!el || el.disabled) return false;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false;
    if (!el.getClientRects || !el.getClientRects().length) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return false;
    var style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' &&
      Number(style.opacity) !== 0;
  }

  function label(el) {
    var raw = (el.getAttribute && (el.getAttribute('aria-label') ||
      el.getAttribute('title'))) || el.innerText || el.textContent || '';
    return raw.trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function normalize(text) {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  function isCheckout(text) {
    var lower = (' ' + text.toLowerCase() + ' ')
      .replace(/in order to/g, ' ')
      .replace(/pay attention/g, ' ');
    return CHECKOUT.test(lower) || CURRENCY.test(lower);
  }

  function fingerprint(text) {
    var h1 = 0x811c9dc5, h2 = 0x01000193;
    var s = text.toLowerCase() + '|' + location.pathname;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    function hex(n) {
      var out = (n >>> 0).toString(16);
      while (out.length < 8) out = '0' + out;
      return out;
    }
    return hex(h1) + hex(h2);
  }

  function siteIn(text) {
    var lower = text.toLowerCase();
    var re = /([a-z0-9-]+(?:\.[a-z0-9-]+)+)/g;
    var match;
    while ((match = re.exec(lower)) !== null) {
      var host = match[1].replace(/\.+$/, '');
      var labels = host.split('.');
      var tld = labels[labels.length - 1];
      if (labels.length < 2 || tld.length < 2) continue;
      if (!/^[a-z]+$/.test(tld)) continue;
      if (host === 'muse.ai' || host.endsWith('.muse.ai')) continue;
      if (/^(png|jpg|jpeg|gif|webp|svg|pdf|txt|md|zip|mp4|mp3|json|html)$/.test(tld)) continue;
      var bad = false;
      for (var i = 0; i < labels.length; i++) {
        if (!labels[i] || labels[i].charAt(0) === '-' ||
            labels[i].charAt(labels[i].length - 1) === '-') bad = true;
      }
      if (!bad) return host;
    }
    return '';
  }

  // Find approval cards: a visible Allow button whose smallest
  // ancestor container also holds a visible Deny button, with
  // bounded card text and approval wording. One entry per card.
  function findCards() {
    var buttons = document.querySelectorAll('button, [role="button"]');
    var cards = [];
    var seenContainers = [];
    for (var i = 0; i < buttons.length && i < 600; i++) {
      var allowBtn = buttons[i];
      if (!visible(allowBtn)) continue;
      var text = label(allowBtn);
      if (!text || text.length > 40 || !ALLOW.test(text)) continue;
      if (allowBtn.closest && allowBtn.closest('[role="log"]')) continue;
      var node = allowBtn.parentElement;
      var container = null;
      var denyBtn = null;
      for (var depth = 0; node && depth < 10; depth++) {
        if (node === document.body || node === document.documentElement) break;
        var inner = node.querySelectorAll('button, [role="button"]');
        if (inner.length > 8) break;
        var found = null;
        for (var j = 0; j < inner.length; j++) {
          if (inner[j] === allowBtn || !visible(inner[j])) continue;
          var denyText = label(inner[j]);
          if (denyText && denyText.length <= 40 && DENY.test(denyText)) {
            found = inner[j];
            break;
          }
        }
        if (found) {
          container = node;
          denyBtn = found;
          break;
        }
        node = node.parentElement;
      }
      if (!container || !denyBtn) continue;
      if (seenContainers.indexOf(container) >= 0) continue;
      if (container.closest && container.closest('[role="log"]')) continue;
      var cardText = normalize(container.innerText || container.textContent || '');
      if (cardText.length < 10 || cardText.length > 4000) continue;
      if (!CONTEXT.test(cardText.toLowerCase())) continue;
      seenContainers.push(container);
      cards.push({
        container: container,
        allowBtn: allowBtn,
        text: cardText,
        fingerprint: fingerprint(cardText)
      });
      if (cards.length >= 5) break;
    }
    return cards;
  }
"#;

/// Init script for account webviews (never sign-in popups).
/// `enabled_seed` is baked at webview creation; the live value
/// lives in localStorage and is force-written by `update_script`
/// on every toggle, because webviews outlive setting changes.
/// The flag only gates scanning/reporting — Rust re-checks the
/// stored setting before any click, so a forged flag is inert.
pub fn init_script(enabled_seed: bool, allow_loopback: bool) -> String {
    let loopback_check = if allow_loopback {
        " || host === '127.0.0.1' || host === 'localhost'"
    } else {
        ""
    };
    format!(
        r#"(function () {{
  var host = location.hostname.toLowerCase();
  if (!(host === 'muse.ai' || host.endsWith('.muse.ai'){loopback_check})) return;
  var seed = {enabled_seed};
  try {{
    if (localStorage.getItem('__museDeckAutoApprove') === null) {{
      localStorage.setItem('__museDeckAutoApprove', seed ? '1' : '0');
    }}
  }} catch (e) {{}}
  if (window.__museDeckAutoApproveInstalled) return;
  window.__museDeckAutoApproveInstalled = true;
  window.__museDeckAutoApproveClicked = window.__museDeckAutoApproveClicked || {{}};
{PAGE_CORE}
  function enabled() {{
    try {{
      return localStorage.getItem('__museDeckAutoApprove') === '1';
    }} catch (e) {{
      return false;
    }}
  }}

  function send(kind, payload) {{
    try {{
      location.assign('/__muse-deck-approve/' + kind + '?d=' +
        encodeURIComponent(JSON.stringify(payload)));
    }} catch (e) {{}}
  }}

  var lastSentAt = {{}};
  var present = {{}};

  function scan() {{
    if (!enabled()) {{
      present = {{}};
      return;
    }}
    if (document.readyState !== 'complete') return;
    var cards;
    try {{ cards = findCards(); }} catch (e) {{ return; }}
    var now = Date.now();
    var stillPresent = {{}};
    // Signals ride intercepted navigations: several assigns in
    // one tick would replace each other and only the last card
    // would arrive, so dispatch them staggered.
    var queue = [];
    for (var i = 0; i < cards.length; i++) {{
      var card = cards[i];
      stillPresent[card.fingerprint] = true;
      if (window.__museDeckAutoApproveClicked[card.fingerprint]) continue;
      var last = lastSentAt[card.fingerprint] || 0;
      // Re-report a card that is still waiting every 20s, so a
      // trust change, unlock, or route restore takes effect
      // without a page reload. Rust deduplicates.
      if (now - last < 20000) continue;
      lastSentAt[card.fingerprint] = now;
      queue.push(['card', {{
        fingerprint: card.fingerprint,
        site: siteIn(card.text),
        summary: card.text.slice(0, 240)
      }}]);
    }}
    for (var fp in present) {{
      if (!stillPresent[fp]) queue.push(['gone', {{ fingerprint: fp }}]);
    }}
    present = stillPresent;
    queue.forEach(function (item, index) {{
      setTimeout(function () {{ send(item[0], item[1]); }}, index * 350);
    }});
  }}

  window.__museDeckAutoApproveScan = scan;
  setInterval(scan, 1500);
  setTimeout(scan, 800);
}})();
"#
    )
}

/// Push a toggle/trust change into a loaded page without
/// recreating the webview: force-write the flag, then scan now
/// so a waiting trusted card proceeds immediately.
pub fn update_script(enabled: bool, allow_loopback: bool) -> String {
    let loopback_check = if allow_loopback {
        " || h === '127.0.0.1' || h === 'localhost'"
    } else {
        ""
    };
    let value = if enabled { "1" } else { "0" };
    format!(
        "try {{ var h = location.hostname.toLowerCase(); \
         if (h === 'muse.ai' || h.endsWith('.muse.ai'){loopback_check}) {{ \
           localStorage.setItem('__museDeckAutoApprove', '{value}'); \
           if (window.__museDeckAutoApproveScan) window.__museDeckAutoApproveScan(); \
         }} }} catch (e) {{}}"
    )
}

/// Click script eval'd by Rust after a trusted decision. It
/// re-finds the exact card by fingerprint, re-verifies the
/// visible Allow+Deny pair, that the reported summary really is
/// part of the card text, and the checkout + destructive guards
/// on the full card text, then clicks Allow once and confirms
/// back. A card that changed or vanished is a miss, never a
/// guess. The destructive re-check lives here, outside
/// `PAGE_CORE`: Rust only ever saw the 240-char summary, so
/// destructive wording past that cap (or added after the report)
/// must still gate at click time. Keep the word list in sync
/// with `is_destructive_text`.
pub fn click_script(fingerprint: &str, summary: &str, allow_loopback: bool) -> String {
    let loopback_check = if allow_loopback {
        " || host === '127.0.0.1' || host === 'localhost'"
    } else {
        ""
    };
    let fp_json = serde_json::to_string(fingerprint).unwrap_or_else(|_| "\"\"".into());
    // Compare on a prefix: the summary is truncated at 240 chars.
    let probe: String = summary.chars().take(120).collect();
    let probe_json = serde_json::to_string(&probe).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function () {{
  var host = location.hostname.toLowerCase();
  if (!(host === 'muse.ai' || host.endsWith('.muse.ai'){loopback_check})) return;
  window.__museDeckAutoApproveClicked = window.__museDeckAutoApproveClicked || {{}};
{PAGE_CORE}
  function send(kind, payload) {{
    try {{
      location.assign('/__muse-deck-approve/' + kind + '?d=' +
        encodeURIComponent(JSON.stringify(payload)));
    }} catch (e) {{}}
  }}
  var DESTRUCTIVE = /(^|[^a-z0-9])(delete|erase|remove permanently|destroy|format|uninstall|revoke|wipe|drop table|terminate|password|credential|secret key|api key|hapus permanen|menghapus|hapus semua|cabut akses|kata sandi|kredensial|kunci rahasia)([^a-z0-9]|$)/;
  function isDestructive(text) {{ return DESTRUCTIVE.test(text.toLowerCase()); }}
  var target = {fp_json};
  var probe = {probe_json};
  if (window.__museDeckAutoApproveClicked[target]) return;
  var cards;
  try {{ cards = findCards(); }} catch (e) {{ return; }}
  for (var i = 0; i < cards.length; i++) {{
    var card = cards[i];
    if (card.fingerprint !== target) continue;
    if (probe && card.text.indexOf(probe) < 0) break;
    if (isCheckout(card.text)) break;
    if (isDestructive(card.text)) break;
    window.__museDeckAutoApproveClicked[target] = true;
    card.allowBtn.click();
    send('clicked', {{ fingerprint: target }});
    return;
  }}
  send('click-missed', {{ fingerprint: target }});
}})();
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(enabled: bool) -> AutoApproveConfig {
        AutoApproveConfig {
            enabled,
            smart: false,
            warned: true,
            trusted_sites: vec!["example.com".to_string()],
            trusted_categories: vec!["download".to_string()],
            trusted_chats: vec!["/chat/abc".to_string()],
        }
    }

    fn card(summary: &str) -> CardReport {
        CardReport {
            fingerprint: "abc123".to_string(),
            site: site_of(summary),
            summary: summary.to_string(),
        }
        .sanitized()
        .unwrap()
    }

    fn site_of(summary: &str) -> String {
        // Mirror the page script's first-site extraction loosely
        // for tests: first dotted token that sanitizes.
        summary
            .split_whitespace()
            .map(|token| {
                token.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '-')
            })
            .find_map(sanitize_site)
            .unwrap_or_default()
    }

    #[test]
    fn default_is_fully_off() {
        let config = AutoApproveConfig::default();
        assert!(!config.enabled);
        assert!(!config.warned);
        assert!(config.trusted_sites.is_empty());
        assert!(config.trusted_categories.is_empty());
        assert!(config.trusted_chats.is_empty());
        // Even a card that would match an (empty) trust list and
        // open gates is ignored while off.
        let card = card("Allow Muse to open example.com? Allow Deny");
        assert_eq!(decide(&config, true, &card, "/chat/abc"), Decision::Ignore);
    }

    #[test]
    fn trusted_site_category_and_chat_click() {
        let config = config(true);
        assert_eq!(
            decide(
                &config,
                true,
                &card("Allow Muse to open example.com? Allow Deny"),
                "/chat/other"
            ),
            Decision::Click(MatchedBy::Site)
        );
        assert_eq!(
            decide(
                &config,
                true,
                &card("Allow Muse to download the report file? Allow Deny"),
                "/chat/other"
            ),
            Decision::Click(MatchedBy::Category)
        );
        assert_eq!(
            decide(
                &config,
                true,
                &card("Allow Muse to do something new? Allow Deny"),
                "/chat/abc"
            ),
            Decision::Click(MatchedBy::Chat)
        );
    }

    #[test]
    fn smart_auto_approves_low_risk_only() {
        let mut config = config(true);
        config.smart = true;
        config.trusted_sites.clear();
        config.trusted_categories.clear();
        config.trusted_chats.clear();
        // Low risk: open site / download click without trust.
        assert_eq!(
            decide(
                &config,
                true,
                &card("Allow Muse to open example.org? Allow Deny"),
                "/chat/x"
            ),
            Decision::Click(MatchedBy::Smart)
        );
        // External send/post/upload still gate without trust.
        for text in [
            "Allow Muse to send a message to the group? Allow Deny",
            "Allow Muse to post this update? Allow Deny",
            "Allow Muse to upload the file? Allow Deny",
        ] {
            assert_eq!(
                decide(&config, true, &card(text), "/chat/x"),
                Decision::Pending { checkout: false },
                "{text}"
            );
        }
        // Destructive + money always gate, even smart/trusted.
        config.trusted_sites = vec!["example.com".to_string()];
        for text in [
            "Allow Muse to delete all files on example.com? Allow Deny",
            "Allow Muse to open example.com checkout, price Rp150.000? Allow Deny",
            "Izinkan Muse menghapus semua data? Allow Deny",
        ] {
            assert!(
                matches!(
                    decide(&config, true, &card(text), "/chat/x"),
                    Decision::Pending { .. }
                ),
                "{text}"
            );
        }
        // Smart off by default.
        assert!(!AutoApproveConfig::default().smart);
    }

    #[test]
    fn unknown_card_is_pending_never_clicked() {
        let config = config(true);
        assert_eq!(
            decide(
                &config,
                true,
                &card("Allow Muse to open unknown-site.example.org? Allow Deny"),
                "/chat/other"
            ),
            Decision::Pending { checkout: false }
        );
        // Trust is per account: another account's empty lists do
        // not inherit this account's trust.
        let other = AutoApproveConfig {
            enabled: true,
            warned: true,
            ..Default::default()
        };
        assert_eq!(
            decide(
                &other,
                true,
                &card("Allow Muse to open example.com? Allow Deny"),
                "/chat/abc"
            ),
            Decision::Pending { checkout: false }
        );
    }

    #[test]
    fn closed_gates_never_click() {
        // Locked app, blocked route, sleeping account: the caller
        // folds all of these into gates_open = false.
        let config = config(true);
        let card = card("Allow Muse to open example.com? Allow Deny");
        assert_eq!(decide(&config, false, &card, "/chat/abc"), Decision::Ignore);
    }

    #[test]
    fn checkout_never_clicks_even_when_trusted() {
        let config = config(true);
        for summary in [
            "Allow Muse to complete checkout on example.com? Allow Deny",
            "Allow Muse to buy this item on example.com? Allow Deny",
            "Allow Muse to pay for the order on example.com? Allow Deny",
            "Allow Muse to download the invoice from example.com? Allow Deny",
            "Izinkan Muse membeli barang di example.com? Izinkan Tolak",
            "Izinkan Muse membayar tagihan di example.com? Izinkan Tolak",
            "Allow Muse to open example.com, total Rp 150.000? Allow Deny",
            "Allow Muse to open example.com for $12? Allow Deny",
            "Izinkan Muse membuka example.com seharga 50 ribu? Izinkan Tolak",
            "Allow Muse to subscribe on example.com? Allow Deny",
            "Allow Muse to place the order in the cart? Allow Deny",
            "Izinkan Muse checkout di example.com? Izinkan Tolak",
        ] {
            assert_eq!(
                decide(&config, true, &card(summary), "/chat/abc"),
                Decision::Pending { checkout: true },
                "{summary}"
            );
        }
    }

    #[test]
    fn checkout_false_friends_stay_clickable() {
        // "in order to" / "pay attention" / "buyer" are not money.
        assert!(!is_checkout_text(
            "Allow Muse to open example.com in order to read it"
        ));
        assert!(!is_checkout_text(
            "Allow Muse to pay attention to example.com"
        ));
        assert!(!is_checkout_text(
            "Allow Muse to open buyer-guide.example.com"
        ));
        assert!(!is_checkout_text("Izinkan Muse membuka example.com"));
    }

    #[test]
    fn categories_are_derived_from_card_text() {
        let cases = [
            ("Allow Muse to open example.com?", Some("open-site")),
            ("Izinkan Muse membuka situs berita?", Some("open-site")),
            (
                "Allow Muse to send an email to the team?",
                Some("send-email"),
            ),
            ("Izinkan Muse mengirim surel?", Some("send-email")),
            (
                "Allow Muse to send a message on WhatsApp?",
                Some("send-message"),
            ),
            ("Izinkan Muse kirim pesan ke grup?", Some("send-message")),
            ("Allow Muse to post this update?", Some("post")),
            ("Izinkan Muse posting pengumuman?", Some("post")),
            ("Allow Muse to download the file?", Some("download")),
            ("Izinkan Muse mengunduh berkas?", Some("download")),
            ("Allow Muse to unduh the file?", Some("download")),
            ("Allow Muse to upload the photo?", Some("upload")),
            ("Izinkan Muse unggah foto?", Some("upload")),
            ("Allow Muse to use the Gmail connector?", Some("send-email")),
            ("Allow Muse to use this connector?", Some("connector")),
            ("Izinkan Muse memakai konektor ini?", Some("connector")),
            ("Allow Muse to access your device?", Some("device")),
            ("Izinkan Muse mengakses perangkat?", Some("device")),
            ("Allow Muse to do something entirely new?", None),
        ];
        for (text, want) in cases {
            assert_eq!(category_for(text, false), want, "{text}");
        }
        // A named site with no keyword is an open-site card.
        assert_eq!(
            category_for("Allow Muse to use example.com?", true),
            Some("open-site")
        );
        for category in CATEGORIES {
            assert!(sanitize_trust_value("category", category).is_some());
        }
        assert!(sanitize_trust_value("category", "everything").is_none());
    }

    #[test]
    fn site_and_chat_validation() {
        assert_eq!(
            sanitize_site("Example.COM."),
            Some("example.com".to_string())
        );
        for bad in [
            "",
            "example",
            "https://example.com",
            "example.com/path",
            "example.com:8080",
            "muse.ai",
            "www.muse.ai",
            "report.pdf",
            "-bad.example.com",
            "bad..example.com",
            "exam ple.com",
        ] {
            assert_eq!(sanitize_site(bad), None, "{bad}");
        }
        assert_eq!(
            sanitize_chat("/chat/abc-123"),
            Some("/chat/abc-123".to_string())
        );
        for bad in ["", "/", "chat/abc", "/chat/a b", "/chat/abc?x=1"] {
            assert_eq!(sanitize_chat(bad), None, "{bad}");
        }
    }

    #[test]
    fn forged_site_claim_is_dropped() {
        // The report claims a trusted site the card text never
        // names: the site is dropped, so site trust cannot fire.
        let forged = CardReport {
            fingerprint: "abc123".to_string(),
            site: "example.com".to_string(),
            summary: "Allow Muse to do something else? Allow Deny".to_string(),
        }
        .sanitized()
        .unwrap();
        assert_eq!(forged.site, "");
        assert_eq!(
            decide(&config(true), true, &forged, "/chat/other"),
            Decision::Pending { checkout: false }
        );
    }

    #[test]
    fn sanitized_config_caps_and_force_off() {
        let raw = AutoApproveConfig {
            enabled: true,
            smart: true,
            warned: true,
            trusted_sites: vec![
                "example.com".to_string(),
                "EXAMPLE.com".to_string(),
                "muse.ai".to_string(),
                "not a site".to_string(),
            ],
            trusted_categories: vec!["download".to_string(), "everything".to_string()],
            trusted_chats: vec!["/chat/abc".to_string(), "/".to_string()],
        };
        let cleaned = raw.clone().sanitized(false);
        assert!(cleaned.enabled);
        assert_eq!(cleaned.trusted_sites, vec!["example.com".to_string()]);
        assert_eq!(cleaned.trusted_categories, vec!["download".to_string()]);
        assert_eq!(cleaned.trusted_chats, vec!["/chat/abc".to_string()]);
        // Backup import: clicking can never arrive switched on.
        let imported = raw.sanitized(true);
        assert!(!imported.enabled);
        assert!(!imported.warned);
        assert_eq!(imported.trusted_sites.len(), 1);
    }

    #[test]
    fn log_is_capped_and_sanitized() {
        let mut log = Vec::new();
        for i in 0..(LOG_CAP + 5) {
            push_log(
                &mut log,
                LogEntry {
                    ts: i as u64,
                    account_id: "a1".to_string(),
                    site: "example.com".to_string(),
                    category: Some("open-site".to_string()),
                    chat: "/chat/abc".to_string(),
                    summary: "Allow Muse to open example.com?".to_string(),
                    matched_by: "site".to_string(),
                },
            );
        }
        assert_eq!(log.len(), LOG_CAP);
        assert_eq!(log[0].ts, 5);
        let cleaned = sanitize_log(vec![LogEntry {
            ts: 1,
            account_id: "a1".to_string(),
            site: "muse.ai".to_string(),
            category: Some("everything".to_string()),
            chat: "/".to_string(),
            summary: "x".repeat(500),
            matched_by: "forged".to_string(),
        }]);
        assert_eq!(cleaned[0].site, "");
        assert_eq!(cleaned[0].category, None);
        assert_eq!(cleaned[0].chat, "");
        assert_eq!(cleaned[0].summary.chars().count(), SUMMARY_CAP);
        assert_eq!(cleaned[0].matched_by, "");
        // "smart" is a real matched_by the click path writes; the
        // sanitizer must not blank it on load/backup.
        let smart = sanitize_log(vec![LogEntry {
            matched_by: "smart".to_string(),
            ..cleaned[0].clone()
        }]);
        assert_eq!(smart[0].matched_by, "smart");
    }

    #[test]
    fn signal_parsing_is_strict() {
        let payload = "%7B%22fingerprint%22%3A%22abc123%22%2C%22site%22%3A%22example.com%22%2C%22summary%22%3A%22Allow%20Claude%20to%20open%20example.com%3F%20Allow%20Deny%22%7D";
        let url = Url::parse(&format!(
            "https://muse.ai/__muse-deck-approve/card?d={payload}"
        ))
        .unwrap();
        assert!(is_signal(&url));
        match parse_signal(&url) {
            Some(Signal::Card(card)) => {
                assert_eq!(card.site, "example.com");
            }
            other => panic!("expected card, got {other:?}"),
        }
        for raw in [
            "https://muse.ai/__muse-deck-approve/card",
            "https://muse.ai/__muse-deck-approve/card?d=not-json",
            "https://muse.ai/__muse-deck-approve/enable?d=%7B%7D",
            "https://muse.ai/__muse-deck-approve/clicked?d=%7B%22fingerprint%22%3A%22a%20b%22%7D",
            "https://muse.ai/chat/abc",
        ] {
            assert_eq!(parse_signal(&Url::parse(raw).unwrap()), None, "{raw}");
        }
        let clicked = Url::parse(
            "https://muse.ai/__muse-deck-approve/clicked?d=%7B%22fingerprint%22%3A%22abc123%22%7D",
        )
        .unwrap();
        assert_eq!(
            parse_signal(&clicked),
            Some(Signal::Clicked("abc123".to_string()))
        );
        // encodeURIComponent leaves a literal '+' alone; decoding
        // it as a space corrupts summaries like "C++" and the
        // click probe then misses the card.
        let plus = Url::parse(
            "https://muse.ai/__muse-deck-approve/card?d=%7B%22fingerprint%22%3A%22abc123%22%2C%22site%22%3A%22example.com%22%2C%22summary%22%3A%22Allow%20C++%20on%20example.com%3F%20Allow%20Deny%22%7D",
        )
        .unwrap();
        match parse_signal(&plus) {
            Some(Signal::Card(card)) => assert!(card.summary.contains("C++"), "{}", card.summary),
            other => panic!("expected card, got {other:?}"),
        }
    }

    #[test]
    fn scripts_carry_the_guards() {
        let init = init_script(false, false);
        assert!(init.contains("/__muse-deck-approve/"));
        assert!(init.contains("role=\"log\""), "transcript exclusion");
        assert!(init.contains("var seed = false"));
        assert!(!init.contains("127.0.0.1"), "no loopback in production");
        let smoke = init_script(true, true);
        assert!(smoke.contains("127.0.0.1"));
        assert!(smoke.contains("var seed = true"));
        let update = update_script(true, false);
        assert!(update.contains("__museDeckAutoApprove', '1'"));
        assert!(!update.contains("127.0.0.1"));
        let click = click_script("abc123", "Allow Muse to open example.com?", false);
        assert!(click.contains("isCheckout(card.text)"));
        // Destructive wording past the 240-char summary cap must
        // still gate at click time, on the full card text.
        assert!(click.contains("isDestructive(card.text)"));
        assert!(click.contains("delete"));
        assert!(click.contains("hapus permanen"));
        assert!(click.contains("__museDeckAutoApproveClicked[target] = true"));
        // Every native checkout keyword is also in the page copy.
        for keyword in CHECKOUT_KEYWORDS {
            assert!(init.contains(keyword), "page script missing {keyword}");
        }
    }
}
