//! VLESS / VMess share-link parsing and Xray client config generation.
//!
//! This is an *additional, optional* route next to the default
//! WireGuard VPN: the user pastes a `vless://` or `vmess://` link from
//! their own server/provider, the link text is stored in the encrypted
//! vault (it contains a UUID credential), and at connect time the
//! bundled Xray core runs it as a local SOCKS5 upstream for the
//! existing forwarder — so fail-closed, isolation, and the leak test
//! behave exactly like the WireGuard route.
//!
//! Supported: VLESS/VMess over TCP (incl. HTTP header camouflage),
//! WebSocket, gRPC, HTTPUpgrade, and XHTTP, with TLS, REALITY
//! (VLESS), or no security. VMess links are accepted both as the
//! classic base64 JSON (with or without the "v" version field) and
//! as vmess://uuid@host:port URLs. Anything else (KCP, QUIC, ...)
//! is refused with a plain-language message instead of being
//! half-supported. Implemented from the public share-link formats;
//! no third-party client code or text is copied.

use base64::Engine;
use serde_json::{json, Value};

/// A parsed share link. The UUID is a credential: this struct never
/// reaches the frontend or logs; only `summary()` metadata does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XrayLink {
    /// "vless" | "vmess"
    pub protocol: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    uuid: String,
    /// VMess alterId (0 for VLESS / AEAD VMess).
    alter_id: u32,
    /// VMess security cipher ("auto" for VLESS).
    cipher: String,
    /// VLESS flow, e.g. "xtls-rprx-vision" (empty when absent).
    flow: String,
    /// "tcp" | "ws" | "grpc" | "httpupgrade" | "xhttp"
    network: String,
    /// TCP header camouflage: "" | "http"
    header_type: String,
    grpc_service: String,
    grpc_authority: String,
    grpc_multi: bool,
    xhttp_mode: String,
    /// "tls" | "reality" | "none"
    security: String,
    sni: String,
    ws_host: String,
    ws_path: String,
    alpn: String,
    fingerprint: String,
    allow_insecure: bool,
    reality_public_key: String,
    reality_short_id: String,
    reality_spider_x: String,
}

impl XrayLink {
    /// Non-secret one-liner for the profile list, e.g.
    /// "VLESS · WebSocket + TLS". Never contains the UUID or link.
    pub fn summary(&self) -> String {
        let proto = if self.protocol == "vless" {
            "VLESS"
        } else {
            "VMess"
        };
        let net = match self.network.as_str() {
            "ws" => "WebSocket",
            "grpc" => "gRPC",
            "httpupgrade" => "HTTPUpgrade",
            "xhttp" => "XHTTP",
            _ if self.header_type == "http" => "TCP+HTTP header",
            _ => "TCP",
        };
        let sec = match self.security.as_str() {
            "tls" => {
                if self.allow_insecure {
                    "TLS (certificate check off in link)"
                } else {
                    "TLS"
                }
            }
            "reality" => "REALITY",
            _ => "no TLS",
        };
        format!("{proto} · {net} + {sec}")
    }
}

/// Bilingual user error. Backend messages historically were English
/// only; share-link errors are the first thing a new user of this
/// optional route sees, so they follow the app UI language.
fn err(lang: &str, en: &str, id: &str) -> String {
    if lang == "id" {
        id.to_string()
    } else {
        en.to_string()
    }
}

fn valid_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'))
        && !host.contains("..")
}

fn valid_uuid(text: &str) -> bool {
    uuid::Uuid::parse_str(text).is_ok()
}

/// Percent-decode a link fragment/query value. Invalid escapes are
/// kept literal instead of failing the whole link.
fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && (bytes[i + 1] as char).is_ascii_hexdigit()
            && (bytes[i + 2] as char).is_ascii_hexdigit()
        {
            let hex = &text[i + 1..i + 3];
            if let Ok(value) = u8::from_str_radix(hex, 16) {
                out.push(value);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Parse a pasted link. `lang` is the app UI language ("en" | "id")
/// used for refusal messages.
pub fn parse_link(text: &str, lang: &str) -> Result<XrayLink, String> {
    let text = text.trim();
    if text.len() > 8192 {
        return Err(err(
            lang,
            "That link is far too long to be a VLESS/VMess share link. Paste only the single link your provider gave you.",
            "Link itu terlalu panjang untuk link VLESS/VMess. Tempel hanya satu link dari provider kamu.",
        ));
    }
    if let Some(rest) = text.strip_prefix("vless://") {
        parse_vless(rest, lang)
    } else if let Some(rest) = text.strip_prefix("vmess://") {
        parse_vmess(rest, lang)
    } else {
        Err(err(
            lang,
            "That does not look like a VLESS or VMess link. It should start with vless:// or vmess:// — check you copied the whole link.",
            "Itu sepertinya bukan link VLESS atau VMess. Link-nya harus diawali vless:// atau vmess:// — cek lagi salinannya sudah utuh.",
        ))
    }
}

fn query_params(query: &str) -> Vec<(String, String)> {
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| match pair.split_once('=') {
            Some((key, value)) => (key.to_ascii_lowercase(), percent_decode(value)),
            None => (pair.to_ascii_lowercase(), String::new()),
        })
        .collect()
}

fn param<'a>(params: &'a [(String, String)], key: &str) -> Option<&'a str> {
    params
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
}

fn unsupported(lang: &str, what: &str) -> String {
    if lang == "id" {
        format!(
            "Link ini memakai {what}, yang belum didukung Muse Deck. Yang didukung: VLESS/VMess lewat TCP, WebSocket, gRPC, HTTPUpgrade, atau XHTTP dengan TLS, REALITY (VLESS), atau tanpa TLS. Minta link dengan pengaturan itu ke provider kamu."
        )
    } else {
        format!(
            "This link uses {what}, which Muse Deck does not support yet. Supported: VLESS/VMess over TCP, WebSocket, gRPC, HTTPUpgrade, or XHTTP with TLS, REALITY (VLESS), or no TLS. Ask your provider for a link with those settings."
        )
    }
}

fn parse_network(raw: &str, lang: &str) -> Result<String, String> {
    Ok(match raw {
        "tcp" | "raw" | "" => "tcp",
        "ws" => "ws",
        "grpc" => "grpc",
        "httpupgrade" => "httpupgrade",
        "xhttp" | "splithttp" => "xhttp",
        other => return Err(unsupported(lang, &format!("transport \"{other}\""))),
    }
    .to_string())
}

fn parse_vless(rest: &str, lang: &str) -> Result<XrayLink, String> {
    let (before_fragment, fragment) = match rest.split_once('#') {
        Some((before, name)) => (before, percent_decode(name)),
        None => (rest, String::new()),
    };
    let (authority, query) = match before_fragment.split_once('?') {
        Some((authority, query)) => (authority, query),
        None => (before_fragment, ""),
    };
    let (uuid, host_port) = authority.split_once('@').ok_or_else(|| {
        err(
            lang,
            "This VLESS link is missing its ID or server address. Copy the whole link again from your provider.",
            "Link VLESS ini kehilangan ID atau alamat servernya. Salin ulang link utuhnya dari provider kamu.",
        )
    })?;
    if !valid_uuid(uuid) {
        return Err(err(
            lang,
            "The ID inside this VLESS link is not a valid UUID. The link is probably truncated — copy it again in full.",
            "ID di dalam link VLESS ini bukan UUID yang valid. Link-nya mungkin kepotong — salin ulang secara utuh.",
        ));
    }
    let (host, port) = split_host_port(host_port, lang)?;
    let params = query_params(query);

    let encryption = param(&params, "encryption")
        .unwrap_or("none")
        .to_ascii_lowercase();
    if encryption != "none" {
        return Err(unsupported(lang, "VLESS encryption other than \"none\""));
    }
    let network = parse_network(
        &param(&params, "type").unwrap_or("tcp").to_ascii_lowercase(),
        lang,
    )?;
    let security = match param(&params, "security")
        .unwrap_or("none")
        .to_ascii_lowercase()
        .as_str()
    {
        "tls" => "tls",
        "reality" => "reality",
        "none" | "" => "none",
        other => return Err(unsupported(lang, &format!("security \"{other}\""))),
    }
    .to_string();
    if security == "reality" && !matches!(network.as_str(), "tcp" | "xhttp") {
        return Err(unsupported(
            lang,
            &format!("REALITY over {}", network.to_uppercase()),
        ));
    }
    let flow = param(&params, "flow").unwrap_or("").to_ascii_lowercase();
    if !flow.is_empty() && flow != "xtls-rprx-vision" {
        return Err(unsupported(lang, &format!("flow \"{flow}\"")));
    }
    if !flow.is_empty() && (network != "tcp" || security == "none") {
        return Err(err(
            lang,
            "This VLESS link combines a flow with WebSocket or no TLS, which cannot work. Ask your provider for a corrected link.",
            "Link VLESS ini menggabungkan flow dengan WebSocket atau tanpa TLS, dan itu tidak bisa jalan. Minta link yang benar ke provider kamu.",
        ));
    }
    // Xray itself refuses VLESS without TLS/REALITY to a public
    // server; refuse here with a clear reason instead of a dead
    // tunnel at connect time. Loopback/private dummies stay allowed.
    if security == "none" {
        let private = host == "localhost"
            || host
                .parse::<std::net::IpAddr>()
                .map(|ip| match ip {
                    std::net::IpAddr::V4(v4) => {
                        v4.is_private() || v4.is_loopback() || v4.is_link_local()
                    }
                    std::net::IpAddr::V6(v6) => v6.is_loopback(),
                })
                .unwrap_or(false);
        if !private {
            return Err(err(
                lang,
                "This VLESS link has no TLS or REALITY, which Xray refuses for a public server. Ask your provider for a TLS or REALITY link.",
                "Link VLESS ini tanpa TLS atau REALITY, dan Xray menolaknya untuk server publik. Minta link TLS atau REALITY ke provider kamu.",
            ));
        }
    }
    let reality_public_key = param(&params, "pbk").unwrap_or("").to_string();
    if security == "reality" && reality_public_key.is_empty() {
        return Err(err(
            lang,
            "This REALITY link is missing its public key (pbk). Copy the whole link again from your provider.",
            "Link REALITY ini kehilangan public key-nya (pbk). Salin ulang link utuhnya dari provider kamu.",
        ));
    }
    let header_type = match param(&params, "headertype")
        .unwrap_or("none")
        .to_ascii_lowercase()
        .as_str()
    {
        "none" | "" => String::new(),
        "http" if network == "tcp" => "http".to_string(),
        other => return Err(unsupported(lang, &format!("header camouflage \"{other}\""))),
    };

    validate_mode_and_fingerprint(
        param(&params, "mode").unwrap_or("auto"),
        param(&params, "fp").unwrap_or(""),
        lang,
    )?;
    Ok(XrayLink {
        protocol: "vless".to_string(),
        name: fragment,
        host,
        port,
        uuid: uuid.to_string(),
        alter_id: 0,
        cipher: "auto".to_string(),
        flow,
        network,
        header_type,
        grpc_service: param(&params, "servicename").unwrap_or("").to_string(),
        grpc_authority: param(&params, "authority").unwrap_or("").to_string(),
        grpc_multi: matches!(param(&params, "mode"), Some("multi")),
        xhttp_mode: param(&params, "mode").unwrap_or("auto").to_string(),
        security,
        sni: param(&params, "sni").unwrap_or("").to_string(),
        ws_host: param(&params, "host").unwrap_or("").to_string(),
        ws_path: {
            let path = param(&params, "path").unwrap_or("/");
            if path.is_empty() {
                "/".to_string()
            } else {
                path.to_string()
            }
        },
        alpn: param(&params, "alpn").unwrap_or("").to_string(),
        fingerprint: param(&params, "fp").unwrap_or("").to_string(),
        allow_insecure: matches!(param(&params, "allowinsecure"), Some("1" | "true")),
        reality_public_key,
        reality_short_id: param(&params, "sid").unwrap_or("").to_string(),
        reality_spider_x: param(&params, "spx").unwrap_or("").to_string(),
    })
}

/// XHTTP mode and uTLS fingerprint values Xray accepts. Anything
/// else used to sail through parsing and kill the core at connect
/// time with a generic engine error.
fn validate_mode_and_fingerprint(mode: &str, fingerprint: &str, lang: &str) -> Result<(), String> {
    if !matches!(
        mode,
        "" | "auto" | "packet-up" | "stream-up" | "stream-one" | "multi"
    ) {
        return Err(unsupported(lang, &format!("mode \"{mode}\"")));
    }
    if !matches!(
        fingerprint,
        "" | "chrome"
            | "firefox"
            | "safari"
            | "ios"
            | "android"
            | "edge"
            | "360"
            | "qq"
            | "random"
            | "randomized"
    ) {
        return Err(unsupported(
            lang,
            &format!("TLS fingerprint \"{fingerprint}\""),
        ));
    }
    Ok(())
}

fn split_host_port(host_port: &str, lang: &str) -> Result<(String, u16), String> {
    let bad = || {
        err(
            lang,
            "The server address in this link does not look right (expected host:port). Copy the whole link again from your provider.",
            "Alamat server di link ini sepertinya salah (harusnya host:port). Salin ulang link utuhnya dari provider kamu.",
        )
    };
    // IPv6 literals arrive bracketed: [::1]:443
    let (host, port_text) = if let Some(stripped) = host_port.strip_prefix('[') {
        let (host, rest) = stripped.split_once(']').ok_or_else(bad)?;
        let port = rest.strip_prefix(':').ok_or_else(bad)?;
        (host.to_string(), port)
    } else {
        let (host, port) = host_port.rsplit_once(':').ok_or_else(bad)?;
        (host.to_string(), port)
    };
    if !valid_host(&host) {
        return Err(bad());
    }
    let port: u16 = port_text.parse().map_err(|_| bad())?;
    if port == 0 {
        return Err(bad());
    }
    Ok((host, port))
}

fn decode_base64_loose(text: &str) -> Option<Vec<u8>> {
    let cleaned: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    for engine in [
        &base64::engine::general_purpose::STANDARD,
        &base64::engine::general_purpose::URL_SAFE,
    ] {
        if let Ok(bytes) = engine.decode(&cleaned) {
            return Some(bytes);
        }
        // Links often drop padding.
        let mut padded = cleaned.clone();
        while !padded.len().is_multiple_of(4) {
            padded.push('=');
        }
        if let Ok(bytes) = engine.decode(&padded) {
            return Some(bytes);
        }
    }
    None
}

fn parse_vmess(rest: &str, lang: &str) -> Result<XrayLink, String> {
    // Newer providers emit vmess://uuid@host:port?params like VLESS
    // instead of base64 JSON. An '@' before any '?' marks that form.
    if rest.split('?').next().is_some_and(|a| a.contains('@')) {
        return parse_vmess_url(rest, lang);
    }
    let decoded = decode_base64_loose(rest.split('#').next().unwrap_or(rest).trim()).ok_or_else(|| {
        err(
            lang,
            "This VMess link could not be decoded. It is probably truncated — copy the whole link again from your provider.",
            "Link VMess ini tidak bisa dibaca. Kemungkinan kepotong — salin ulang link utuhnya dari provider kamu.",
        )
    })?;
    let value: Value = serde_json::from_slice(&decoded).map_err(|_| {
        err(
            lang,
            "This VMess link does not contain the expected settings. Copy the whole link again from your provider.",
            "Link VMess ini isinya tidak sesuai format. Salin ulang link utuhnya dari provider kamu.",
        )
    })?;
    let get = |key: &str| -> String {
        match value.get(key) {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => String::new(),
        }
    };
    let host = get("add");
    let port: u16 = get("port").parse().unwrap_or(0);
    let uuid = get("id");
    if !valid_host(&host) || port == 0 || !valid_uuid(&uuid) {
        return Err(err(
            lang,
            "This VMess link is missing a valid server address, port, or ID. Copy the whole link again from your provider.",
            "Link VMess ini kehilangan alamat server, port, atau ID yang valid. Salin ulang link utuhnya dari provider kamu.",
        ));
    }
    let network = parse_network(&get("net").to_ascii_lowercase(), lang)?;
    let header_type = match get("type").to_ascii_lowercase().as_str() {
        "" | "none" => String::new(),
        "http" if network == "tcp" => "http".to_string(),
        other => return Err(unsupported(lang, &format!("header camouflage \"{other}\""))),
    };
    let security = match get("tls").to_ascii_lowercase().as_str() {
        "tls" => "tls",
        "" | "none" => "none",
        other => return Err(unsupported(lang, &format!("security \"{other}\""))),
    }
    .to_string();
    let cipher = {
        let scy = get("scy").to_ascii_lowercase();
        if scy.is_empty() {
            "auto".to_string()
        } else {
            scy
        }
    };
    if !matches!(
        cipher.as_str(),
        "auto" | "aes-128-gcm" | "chacha20-poly1305" | "none" | "zero"
    ) {
        return Err(unsupported(lang, &format!("cipher \"{cipher}\"")));
    }
    let alter_id: u32 = {
        let raw = get("aid");
        if raw.is_empty() {
            0
        } else {
            raw.parse().map_err(|_| {
                err(
                    lang,
                    "This VMess link has an invalid alterId. Copy the whole link again from your provider.",
                    "Link VMess ini alterId-nya tidak valid. Salin ulang link utuhnya dari provider kamu.",
                )
            })?
        }
    };
    validate_mode_and_fingerprint(&get("mode"), &get("fp"), lang)?;
    let ws_path = {
        let path = get("path");
        if path.is_empty() {
            "/".to_string()
        } else {
            path
        }
    };
    Ok(XrayLink {
        protocol: "vmess".to_string(),
        name: get("ps"),
        host,
        port,
        uuid,
        alter_id,
        cipher,
        flow: String::new(),
        grpc_service: if network == "grpc" {
            get("path")
        } else {
            String::new()
        },
        grpc_authority: get("host"),
        grpc_multi: get("mode") == "multi",
        xhttp_mode: {
            let mode = get("mode");
            if mode.is_empty() {
                "auto".to_string()
            } else {
                mode
            }
        },
        network,
        header_type,
        security,
        sni: get("sni"),
        ws_host: get("host"),
        ws_path,
        alpn: get("alpn"),
        fingerprint: get("fp"),
        allow_insecure: matches!(get("allowInsecure").as_str(), "1" | "true")
            || value
                .get("allowInsecure")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
        reality_public_key: String::new(),
        reality_short_id: String::new(),
        reality_spider_x: String::new(),
    })
}

/// vmess://uuid@host:port?security=tls&type=ws&host=..&path=..#name
fn parse_vmess_url(rest: &str, lang: &str) -> Result<XrayLink, String> {
    let (before_fragment, fragment) = match rest.split_once('#') {
        Some((before, name)) => (before, percent_decode(name)),
        None => (rest, String::new()),
    };
    let (authority, query) = match before_fragment.split_once('?') {
        Some((authority, query)) => (authority, query),
        None => (before_fragment, ""),
    };
    let (uuid, host_port) = authority.split_once('@').ok_or_else(|| {
        err(
            lang,
            "This VMess link is missing its ID or server address. Copy the whole link again from your provider.",
            "Link VMess ini kehilangan ID atau alamat servernya. Salin ulang link utuhnya dari provider kamu.",
        )
    })?;
    if !valid_uuid(uuid) {
        return Err(err(
            lang,
            "The ID inside this VMess link is not a valid UUID. The link is probably truncated — copy it again in full.",
            "ID di dalam link VMess ini bukan UUID yang valid. Link-nya mungkin kepotong — salin ulang secara utuh.",
        ));
    }
    let (host, port) = split_host_port(host_port, lang)?;
    let params = query_params(query);
    let network = parse_network(
        &param(&params, "type").unwrap_or("tcp").to_ascii_lowercase(),
        lang,
    )?;
    let security = match param(&params, "security")
        .unwrap_or("none")
        .to_ascii_lowercase()
        .as_str()
    {
        "tls" => "tls",
        "none" | "" => "none",
        other => return Err(unsupported(lang, &format!("security \"{other}\""))),
    }
    .to_string();
    let header_type = match param(&params, "headertype")
        .unwrap_or("none")
        .to_ascii_lowercase()
        .as_str()
    {
        "none" | "" => String::new(),
        "http" if network == "tcp" => "http".to_string(),
        other => return Err(unsupported(lang, &format!("header camouflage \"{other}\""))),
    };
    let cipher = param(&params, "encryption")
        .or_else(|| param(&params, "scy"))
        .unwrap_or("auto")
        .to_ascii_lowercase();
    if !matches!(
        cipher.as_str(),
        "auto" | "aes-128-gcm" | "chacha20-poly1305" | "none" | "zero"
    ) {
        return Err(unsupported(lang, &format!("cipher \"{cipher}\"")));
    }
    validate_mode_and_fingerprint(
        param(&params, "mode").unwrap_or("auto"),
        param(&params, "fp").unwrap_or(""),
        lang,
    )?;
    Ok(XrayLink {
        protocol: "vmess".to_string(),
        name: fragment,
        host,
        port,
        uuid: uuid.to_string(),
        alter_id: param(&params, "aid")
            .and_then(|v| v.parse().ok())
            .unwrap_or(0),
        cipher,
        flow: String::new(),
        grpc_service: param(&params, "servicename").unwrap_or("").to_string(),
        grpc_authority: param(&params, "authority").unwrap_or("").to_string(),
        grpc_multi: matches!(param(&params, "mode"), Some("multi")),
        xhttp_mode: param(&params, "mode").unwrap_or("auto").to_string(),
        network,
        header_type,
        security,
        sni: param(&params, "sni").unwrap_or("").to_string(),
        ws_host: param(&params, "host").unwrap_or("").to_string(),
        ws_path: {
            let path = param(&params, "path").unwrap_or("/");
            if path.is_empty() {
                "/".to_string()
            } else {
                path.to_string()
            }
        },
        alpn: param(&params, "alpn").unwrap_or("").to_string(),
        fingerprint: param(&params, "fp").unwrap_or("").to_string(),
        allow_insecure: matches!(param(&params, "allowinsecure"), Some("1" | "true")),
        reality_public_key: String::new(),
        reality_short_id: String::new(),
        reality_spider_x: String::new(),
    })
}

/// Build the Xray client config: one SOCKS5 inbound on loopback (the
/// forwarder's upstream) and one VLESS/VMess outbound. DNS for target
/// domains is resolved by the remote server (the forwarder forwards
/// domain names), so no local resolver leaks the destination.
pub fn build_xray_config(link: &XrayLink, socks_port: u16) -> Value {
    let user = if link.protocol == "vless" {
        json!({
            "id": link.uuid,
            "encryption": "none",
            "flow": link.flow,
        })
    } else {
        json!({
            "id": link.uuid,
            "alterId": link.alter_id,
            "security": link.cipher,
        })
    };
    let mut stream = json!({
        "network": link.network,
        "security": link.security,
    });
    match link.network.as_str() {
        "ws" => {
            let mut ws = json!({ "path": link.ws_path });
            if !link.ws_host.is_empty() {
                ws["host"] = json!(link.ws_host);
            }
            stream["wsSettings"] = ws;
        }
        "grpc" => {
            let mut grpc = json!({
                "serviceName": link.grpc_service,
                "multiMode": link.grpc_multi,
            });
            if !link.grpc_authority.is_empty() {
                grpc["authority"] = json!(link.grpc_authority);
            }
            stream["grpcSettings"] = grpc;
        }
        "httpupgrade" => {
            let mut upgrade = json!({ "path": link.ws_path });
            if !link.ws_host.is_empty() {
                upgrade["host"] = json!(link.ws_host);
            }
            stream["httpupgradeSettings"] = upgrade;
        }
        "xhttp" => {
            let mut xhttp = json!({
                "path": link.ws_path,
                "mode": link.xhttp_mode,
            });
            if !link.ws_host.is_empty() {
                xhttp["host"] = json!(link.ws_host);
            }
            stream["xhttpSettings"] = xhttp;
        }
        _ if link.header_type == "http" => {
            let mut request = json!({ "path": [link.ws_path] });
            if !link.ws_host.is_empty() {
                request["headers"] = json!({ "Host": [link.ws_host] });
            }
            stream["tcpSettings"] = json!({
                "header": { "type": "http", "request": request }
            });
        }
        _ => {}
    }
    match link.security.as_str() {
        "tls" => {
            let server_name = if !link.sni.is_empty() {
                link.sni.clone()
            } else if !link.ws_host.is_empty() {
                link.ws_host.clone()
            } else {
                link.host.clone()
            };
            let mut tls = json!({
                "serverName": server_name,
                "allowInsecure": link.allow_insecure,
            });
            if !link.alpn.is_empty() {
                tls["alpn"] = json!(link
                    .alpn
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>());
            }
            if !link.fingerprint.is_empty() {
                tls["fingerprint"] = json!(link.fingerprint);
            }
            stream["tlsSettings"] = tls;
        }
        "reality" => {
            let server_name = if link.sni.is_empty() {
                link.host.clone()
            } else {
                link.sni.clone()
            };
            let mut reality = json!({
                "serverName": server_name,
                "fingerprint": if link.fingerprint.is_empty() { "chrome".to_string() } else { link.fingerprint.clone() },
                "publicKey": link.reality_public_key,
                "shortId": link.reality_short_id,
            });
            if !link.reality_spider_x.is_empty() {
                reality["spiderX"] = json!(link.reality_spider_x);
            }
            stream["realitySettings"] = reality;
        }
        _ => {}
    }
    json!({
        "log": { "loglevel": "warning" },
        "inbounds": [{
            "listen": "127.0.0.1",
            "port": socks_port,
            "protocol": "socks",
            "settings": { "auth": "noauth", "udp": false }
        }],
        "outbounds": [{
            "protocol": link.protocol,
            "settings": {
                "vnext": [{
                    "address": link.host,
                    "port": link.port,
                    "users": [user]
                }]
            },
            "streamSettings": stream
        }]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const UUID: &str = "b831381d-6324-4d53-ad4f-8cda48b30811";

    #[test]
    fn vless_ws_tls_link_parses_and_builds_config() {
        let link = format!(
            "vless://{UUID}@example.com:443?encryption=none&security=tls&type=ws&host=cdn.example.com&path=%2Fws&sni=cdn.example.com#My%20Server"
        );
        let parsed = parse_link(&link, "en").unwrap();
        assert_eq!(parsed.protocol, "vless");
        assert_eq!(parsed.name, "My Server");
        assert_eq!(parsed.host, "example.com");
        assert_eq!(parsed.port, 443);
        assert_eq!(parsed.summary(), "VLESS · WebSocket + TLS");
        let config = build_xray_config(&parsed, 10808);
        assert_eq!(config["inbounds"][0]["port"], 10808);
        assert_eq!(config["inbounds"][0]["listen"], "127.0.0.1");
        let outbound = &config["outbounds"][0];
        assert_eq!(outbound["protocol"], "vless");
        assert_eq!(outbound["settings"]["vnext"][0]["address"], "example.com");
        assert_eq!(
            outbound["streamSettings"]["wsSettings"]["path"], "/ws",
            "percent-decoded path reaches Xray"
        );
        assert_eq!(
            outbound["streamSettings"]["tlsSettings"]["serverName"],
            "cdn.example.com"
        );
        assert_eq!(
            outbound["streamSettings"]["tlsSettings"]["allowInsecure"],
            false
        );
    }

    #[test]
    fn vless_reality_tcp_link_parses() {
        let link = format!(
            "vless://{UUID}@203.0.113.7:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.microsoft.com&fp=chrome&pbk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&sid=ab12&type=tcp#Reality"
        );
        let parsed = parse_link(&link, "id").unwrap();
        assert_eq!(parsed.summary(), "VLESS · TCP + REALITY");
        let config = build_xray_config(&parsed, 10809);
        let reality = &config["outbounds"][0]["streamSettings"]["realitySettings"];
        assert_eq!(reality["serverName"], "www.microsoft.com");
        assert_eq!(reality["shortId"], "ab12");
        assert_eq!(
            config["outbounds"][0]["settings"]["vnext"][0]["users"][0]["flow"],
            "xtls-rprx-vision"
        );
    }

    #[test]
    fn vmess_ws_tls_link_parses() {
        let payload = json!({
            "v": "2", "ps": "VM Server", "add": "vm.example.com", "port": "443",
            "id": UUID, "aid": "0", "scy": "auto", "net": "ws", "type": "none",
            "host": "vm.example.com", "path": "/ray", "tls": "tls",
            "sni": "vm.example.com"
        })
        .to_string();
        let link = format!(
            "vmess://{}",
            base64::engine::general_purpose::STANDARD.encode(payload)
        );
        let parsed = parse_link(&link, "en").unwrap();
        assert_eq!(parsed.protocol, "vmess");
        assert_eq!(parsed.name, "VM Server");
        assert_eq!(parsed.summary(), "VMess · WebSocket + TLS");
        let config = build_xray_config(&parsed, 10810);
        assert_eq!(config["outbounds"][0]["protocol"], "vmess");
        assert_eq!(
            config["outbounds"][0]["settings"]["vnext"][0]["users"][0]["alterId"],
            0
        );
    }

    #[test]
    fn vmess_minimal_tcp_no_tls_parses() {
        let payload = json!({
            "ps": "plain", "add": "192.0.2.5", "port": 10086, "id": UUID,
            "aid": 0, "net": "tcp", "tls": ""
        })
        .to_string();
        let link = format!(
            "vmess://{}",
            base64::engine::general_purpose::STANDARD.encode(payload)
        );
        let parsed = parse_link(&link, "en").unwrap();
        assert_eq!(parsed.summary(), "VMess · TCP + no TLS");
    }

    #[test]
    fn vmess_invalid_mode_and_fingerprint_rejected_at_import() {
        // Used to pass import and kill Xray at connect time with a
        // generic engine error.
        let payload = json!({
            "ps": "bad", "add": "vm.example.com", "port": "443",
            "id": UUID, "aid": "0", "net": "xhttp", "mode": "turbo",
            "tls": "tls"
        })
        .to_string();
        let link = format!(
            "vmess://{}",
            base64::engine::general_purpose::STANDARD.encode(payload)
        );
        assert!(parse_link(&link, "en").is_err());
        let url_form =
            format!("vmess://{UUID}@vm.example.com:443?security=tls&type=ws&fp=netscape");
        assert!(parse_link(&url_form, "en").is_err());
    }

    #[test]
    fn broader_transports_and_vmess_forms_parse() {
        // gRPC + TLS, serviceName carried through.
        let grpc = parse_link(
            &format!("vless://{UUID}@example.com:443?security=tls&type=grpc&serviceName=GunService&sni=example.com"),
            "en",
        )
        .unwrap();
        assert_eq!(grpc.summary(), "VLESS · gRPC + TLS");
        let config = build_xray_config(&grpc, 10811);
        assert_eq!(
            config["outbounds"][0]["streamSettings"]["grpcSettings"]["serviceName"],
            "GunService"
        );
        // HTTPUpgrade and XHTTP.
        for (kind, label, key) in [
            ("httpupgrade", "HTTPUpgrade", "httpupgradeSettings"),
            ("xhttp", "XHTTP", "xhttpSettings"),
        ] {
            let parsed = parse_link(
                &format!("vless://{UUID}@example.com:443?security=tls&type={kind}&host=cdn.example.com&path=%2Fup"),
                "en",
            )
            .unwrap();
            assert_eq!(parsed.summary(), format!("VLESS · {label} + TLS"));
            let config = build_xray_config(&parsed, 10812);
            assert_eq!(config["outbounds"][0]["streamSettings"][key]["path"], "/up");
        }
        // TCP + HTTP header camouflage.
        let header = parse_link(
            &format!("vless://{UUID}@example.com:443?security=tls&type=tcp&headerType=http&host=www.example.com&path=%2F"),
            "en",
        )
        .unwrap();
        assert_eq!(header.summary(), "VLESS · TCP+HTTP header + TLS");
        let config = build_xray_config(&header, 10813);
        assert_eq!(
            config["outbounds"][0]["streamSettings"]["tcpSettings"]["header"]["type"],
            "http"
        );
        // VMess URL form (no base64), and base64 without "v" field.
        let url_form = parse_link(
            &format!("vmess://{UUID}@vm.example.com:443?security=tls&type=ws&host=vm.example.com&path=%2Fray#VM%20URL"),
            "en",
        )
        .unwrap();
        assert_eq!(url_form.name, "VM URL");
        assert_eq!(url_form.summary(), "VMess · WebSocket + TLS");
        let payload = json!({
            "ps": "no-version", "add": "vm.example.com", "port": "443",
            "id": UUID, "aid": "0", "net": "grpc", "path": "GunService",
            "host": "vm.example.com", "tls": "tls"
        })
        .to_string();
        let no_v = parse_link(
            &format!(
                "vmess://{}",
                base64::engine::general_purpose::STANDARD.encode(payload)
            ),
            "en",
        )
        .unwrap();
        assert_eq!(no_v.summary(), "VMess · gRPC + TLS");
        let config = build_xray_config(&no_v, 10814);
        assert_eq!(
            config["outbounds"][0]["streamSettings"]["grpcSettings"]["serviceName"],
            "GunService"
        );
    }

    #[test]
    fn broken_and_unsupported_links_are_refused_in_both_languages() {
        // Not a link at all.
        assert!(parse_link("https://example.com", "en")
            .unwrap_err()
            .contains("vless://"));
        assert!(parse_link("https://example.com", "id")
            .unwrap_err()
            .contains("bukan link"));
        // Truncated UUID.
        let bad = "vless://not-a-uuid@example.com:443?security=tls&type=ws";
        assert!(parse_link(bad, "en").unwrap_err().contains("UUID"));
        assert!(parse_link(bad, "id").unwrap_err().contains("UUID"));
        // Unsupported transport is named, not silently accepted.
        let kcp = format!("vless://{UUID}@example.com:443?security=tls&type=kcp");
        let message = parse_link(&kcp, "en").unwrap_err();
        assert!(message.contains("kcp"), "{message}");
        assert!(parse_link(&kcp, "id").unwrap_err().contains("kcp"));
        // REALITY without its public key.
        let reality = format!("vless://{UUID}@example.com:443?security=reality&type=tcp");
        assert!(parse_link(&reality, "en")
            .unwrap_err()
            .contains("public key"));
        // Garbage VMess payload.
        assert!(parse_link("vmess://!!!not-base64!!!", "en").is_err());
        // Summary must never leak the credential.
        let ok = parse_link(
            &format!("vless://{UUID}@example.com:443?security=tls&type=ws"),
            "en",
        )
        .unwrap();
        assert!(!ok.summary().contains(UUID));
    }
    /// End-to-end against a local dummy Xray server: our generated
    /// client config must actually carry traffic. Skips honestly
    /// when the sidecar binary has not been fetched (CI fetches it
    /// before running tests, so there it always runs).
    #[test]
    fn xray_client_config_carries_traffic_locally() {
        use std::io::{Read, Write};
        let triple = env!("MUSE_DECK_TARGET_TRIPLE");
        let binary = std::env::var("MUSE_DECK_XRAY")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| {
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("binaries")
                    .join(format!("xray-{triple}"))
            });
        if !binary.exists() {
            eprintln!("skipping: xray binary not fetched at {}", binary.display());
            return;
        }
        // Local HTTP target.
        let http = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let http_port = http.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = http.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(b"HTTP/1.0 200 OK\r\nContent-Length: 5\r\n\r\nhello");
            }
        });
        let server_port = crate::tunnel::pick_socks_port().unwrap();
        let socks_port = crate::tunnel::pick_socks_port().unwrap();
        let dir = std::env::temp_dir().join(format!("muse-deck-xray-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // Dummy VLESS-over-WebSocket server (no TLS on loopback).
        let server_config = json!({
            "log": { "loglevel": "warning" },
            "inbounds": [{
                "listen": "127.0.0.1", "port": server_port, "protocol": "vless",
                "settings": { "clients": [{ "id": UUID }], "decryption": "none" },
                "streamSettings": { "network": "ws", "wsSettings": { "path": "/ws" } }
            }],
            "outbounds": [{
                "protocol": "freedom",
                // Xray blocks private-IP targets by default; the
                // dummy target is loopback, so allow it here only.
                "settings": { "finalRules": [{ "action": "allow" }] }
            }]
        });
        let server_path = dir.join("server.json");
        std::fs::write(&server_path, server_config.to_string()).unwrap();
        let mut server = std::process::Command::new(&binary)
            .args(["run", "-c"])
            .arg(&server_path)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        // Client config from the real parser + builder.
        let link = format!(
            "vless://{UUID}@127.0.0.1:{server_port}?encryption=none&security=none&type=ws&path=%2Fws#dummy"
        );
        let parsed = parse_link(&link, "en").unwrap();
        let client_config = build_xray_config(&parsed, socks_port);
        let client_path = dir.join("client.json");
        std::fs::write(&client_path, client_config.to_string()).unwrap();
        let mut client = std::process::Command::new(&binary)
            .args(["run", "-c"])
            .arg(&client_path)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        // Wait for both cores, then speak SOCKS5. The server must
        // accept before the client dials it or the first CONNECT
        // fails spuriously.
        for port in [server_port, socks_port] {
            let mut up = false;
            for _ in 0..50 {
                if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                    up = true;
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
            assert!(up, "xray port {port} never came up");
        }
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", socks_port)).unwrap();
        stream
            .set_read_timeout(Some(std::time::Duration::from_secs(10)))
            .unwrap();
        stream.write_all(&[5, 1, 0]).unwrap();
        let mut greeting = [0u8; 2];
        stream.read_exact(&mut greeting).unwrap();
        assert_eq!(greeting, [5, 0]);
        let mut request = vec![5, 1, 0, 1, 127, 0, 0, 1];
        request.extend_from_slice(&http_port.to_be_bytes());
        stream.write_all(&request).unwrap();
        let mut reply = [0u8; 10];
        stream.read_exact(&mut reply).unwrap();
        assert_eq!(reply[1], 0, "SOCKS CONNECT through Xray should succeed");
        stream
            .write_all(b"GET / HTTP/1.0\r\nHost: x\r\n\r\n")
            .unwrap();
        // Read until the body arrives; do not wait for EOF, which
        // the WebSocket transport may not propagate promptly.
        let mut response = String::new();
        let mut chunk = [0u8; 512];
        while !response.contains("hello") {
            let n = stream.read(&mut chunk).unwrap();
            assert!(n > 0, "connection closed before body: {response}");
            response.push_str(&String::from_utf8_lossy(&chunk[..n]));
        }
        let _ = client.kill();
        let _ = client.wait();
        let _ = server.kill();
        let _ = server.wait();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
