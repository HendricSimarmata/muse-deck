mod ip;
mod route;
mod store;
mod tunnel;
mod wgconf;

use route::{Event, Phase, RouteMachine, RoutePref};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use store::{Account, Store, VpnProfileMeta, MANUAL_PASSWORD_KEY};
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, PermissionKind, PermissionResponse, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl, WindowBuilder};
use tauri_plugin_dialog::DialogExt;

const HOME_URL: &str = "https://muse.ai/";
const SIDEBAR_WIDTH: f64 = 320.0;
const TOPBAR_HEIGHT: f64 = 53.0;

#[derive(Clone, Copy)]
struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Default for Bounds {
    fn default() -> Self {
        Bounds {
            x: SIDEBAR_WIDTH,
            y: TOPBAR_HEIGHT,
            width: 960.0,
            height: 747.0,
        }
    }
}

struct AppState {
    store: Mutex<Store>,
    machine: Mutex<RouteMachine>,
    tunnel: Mutex<Option<tunnel::Tunnel>>,
    bounds: Mutex<Bounds>,
    public_ip: Mutex<Option<String>>,
    direct_ip: Mutex<Option<String>>,
    message: Mutex<Option<String>>,
    route_lock: Arc<Mutex<()>>,
    generation: AtomicU64,
    current_proxy: Mutex<Option<Url>>,
    /// True while a shell modal is open. Account webviews are native and
    /// layered above the shell, so they must stay hidden then or they
    /// cover the modal and swallow its clicks.
    modal_open: Mutex<bool>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    accounts: Vec<Account>,
    active_account_id: Option<String>,
    profiles: Vec<VpnProfileMeta>,
    selected_profile_id: Option<String>,
    route: RoutePref,
    phase: Phase,
    public_ip: Option<String>,
    direct_ip: Option<String>,
    message: Option<String>,
    encryption_available: bool,
    warnings: Vec<String>,
    theme: String,
    version: String,
}

fn snapshot(app: &AppHandle) -> Snapshot {
    let state = app.state::<AppState>();
    let phase = state.machine.lock().unwrap().phase;
    let public_ip = state.public_ip.lock().unwrap().clone();
    let direct_ip = state.direct_ip.lock().unwrap().clone();
    let message = state.message.lock().unwrap().clone();
    let store = state.store.lock().unwrap();
    Snapshot {
        accounts: store.state.accounts.clone(),
        active_account_id: store.state.active_account_id.clone(),
        profiles: store.state.profiles.clone(),
        selected_profile_id: store.state.selected_profile_id.clone(),
        route: store.state.route.clone(),
        phase,
        public_ip,
        direct_ip,
        message,
        encryption_available: store.encryption_available(),
        warnings: store.warnings.clone(),
        theme: store.state.theme.clone(),
        version: env!("CARGO_PKG_VERSION").to_string(),
    }
}

fn emit_state(app: &AppHandle) {
    let _ = app.emit("state-changed", snapshot(app));
}

fn toast(app: &AppHandle, text: &str) {
    let _ = app.emit("toast", text.to_string());
}

fn user_agent() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    }
    #[cfg(target_os = "macos")]
    {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    }
}

/// Hosts allowed to navigate inside an account webview: Muse itself and
/// the identity providers its sign-in flow redirects through.
fn navigation_allowed(url: &Url) -> bool {
    match url.scheme() {
        "about" | "data" | "blob" => return true,
        "https" => {}
        _ => return false,
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    const ALLOWED: &[&str] = &[
        "muse.ai",
        "accounts.google.com",
        "facebook.com",
        "appleid.apple.com",
        "login.microsoftonline.com",
        "meta.com",
        "instagram.com",
    ];
    ALLOWED
        .iter()
        .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

fn account_label(account_id: &str) -> String {
    format!("account-{account_id}")
}

fn profile_bytes(account: &Account) -> [u8; 16] {
    uuid::Uuid::parse_str(&account.profile_id)
        .map(|u| *u.as_bytes())
        .unwrap_or([0u8; 16])
}

fn apply_profile(
    builder: WebviewBuilder<tauri::Wry>,
    store: &Store,
    account: &Account,
) -> WebviewBuilder<tauri::Wry> {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let _ = store;
        builder.profile_identifier(profile_bytes(account))
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        builder.data_directory(store.account_data_dir(&account.id))
    }
}

fn download_destination(app: &AppHandle, url: &Url) -> std::path::PathBuf {
    let dir = app
        .path()
        .download_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    let raw_name = url
        .path_segments()
        .and_then(|mut s| s.next_back())
        .filter(|s| !s.is_empty())
        .unwrap_or("download")
        .to_string();
    let decoded = percent_decode(&raw_name);
    let safe: String = decoded
        .chars()
        .map(|c| {
            if c.is_control() || "/\\:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let safe = if safe.trim().is_empty() || safe == "." || safe == ".." {
        "download".to_string()
    } else {
        safe
    };
    let mut candidate = dir.join(&safe);
    let mut counter = 1;
    while candidate.exists() {
        let stem = std::path::Path::new(&safe)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "download".to_string());
        let ext = std::path::Path::new(&safe)
            .extension()
            .map(|s| format!(".{}", s.to_string_lossy()))
            .unwrap_or_default();
        candidate = dir.join(format!("{stem} ({counter}){ext}"));
        counter += 1;
    }
    candidate
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(byte) = u8::from_str_radix(hex, 16) {
                    out.push(byte);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// Build one account webview with the given proxy (None = direct).
fn create_account_webview(
    app: &AppHandle,
    account: &Account,
    proxy: Option<Url>,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let window = app
        .get_window("main")
        .ok_or_else(|| "Main window is gone.".to_string())?;
    let label = account_label(&account.id);
    if app.get_webview(&label).is_some() {
        return Ok(());
    }
    let start_url = account
        .last_url
        .as_deref()
        .and_then(|u| Url::parse(u).ok())
        .filter(|u| navigation_allowed(u))
        .unwrap_or_else(|| Url::parse(HOME_URL).unwrap());

    let account_id = account.id.clone();
    let app_popup = app.clone();
    let app_download = app.clone();
    let app_load = app.clone();
    let popup_account = account.clone();
    let popup_proxy = proxy.clone();

    let mut builder = WebviewBuilder::new(&label, WebviewUrl::External(start_url))
        .user_agent(user_agent())
        .on_navigation(move |url| {
            if navigation_allowed(url) {
                true
            } else {
                let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
                false
            }
        })
        .on_new_window(move |url, features| {
            if !navigation_allowed(&url) {
                let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
                return NewWindowResponse::Deny;
            }
            // Auth popup: same isolated profile and same proxy as the account.
            let auth_label = format!("auth-{}", uuid::Uuid::new_v4());
            let app_close = app_popup.clone();
            let account_label_for_reload = account_label(&popup_account.id);
            let auth_label_for_close = auth_label.clone();
            let mut window_builder = tauri::WebviewWindowBuilder::new(
                &app_popup,
                &auth_label,
                WebviewUrl::External(url),
            )
            .title("Sign in")
            .inner_size(520.0, 720.0)
            .user_agent(user_agent())
            .window_features(features)
            .on_navigation(move |url| {
                if url.host_str().map(|h| h == "muse.ai" || h.ends_with(".muse.ai")).unwrap_or(false) {
                    if let Some(win) = app_close.get_webview_window(&auth_label_for_close) {
                        let _ = win.close();
                    }
                    if let Some(webview) = app_close.get_webview(&account_label_for_reload) {
                        let _ = webview.reload();
                    }
                    return false;
                }
                if navigation_allowed(url) {
                    true
                } else {
                    let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
                    false
                }
            });
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            {
                window_builder = window_builder.profile_identifier(profile_bytes(&popup_account));
            }
            #[cfg(not(any(target_os = "windows", target_os = "macos")))]
            {
                let state = app_popup.state::<AppState>();
                let store = state.store.lock().unwrap();
                window_builder = window_builder.data_directory(store.account_data_dir(&popup_account.id));
            }
            if let Some(proxy_url) = &popup_proxy {
                window_builder = window_builder.proxy_url(proxy_url.clone());
            }
            match window_builder.build() {
                Ok(window) => NewWindowResponse::Create { window },
                Err(_) => NewWindowResponse::Deny,
            }
        })
        .on_download(move |_webview, event| match event {
            DownloadEvent::Requested { url, destination } => {
                *destination = download_destination(&app_download, &url);
                true
            }
            DownloadEvent::Finished { path, success, .. } => {
                if success {
                    if let Some(path) = path {
                        toast(&app_download, &format!("Downloaded to {}", path.display()));
                    }
                } else {
                    toast(&app_download, "Download failed.");
                }
                true
            }
            _ => true,
        })
        .on_permission_request(|_webview, kind| match kind {
            PermissionKind::ClipboardRead => PermissionResponse::Deny,
            _ => PermissionResponse::Deny,
        })
        .on_page_load(move |_webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                let url = payload.url().to_string();
                let state = app_load.state::<AppState>();
                let mut store = state.store.lock().unwrap();
                if let Some(account) = store.state.accounts.iter_mut().find(|a| a.id == account_id) {
                    if account.last_url.as_deref() != Some(url.as_str()) {
                        account.last_url = Some(url);
                        let _ = store.save_state();
                    }
                }
                drop(store);
                emit_state(&app_load);
            }
        });

    {
        let store = state.store.lock().unwrap();
        builder = apply_profile(builder, &store, account);
    }
    if let Some(proxy_url) = proxy {
        builder = builder.proxy_url(proxy_url);
    }

    let bounds = *state.bounds.lock().unwrap();
    let webview = window
        .add_child(
            builder,
            LogicalPosition::new(bounds.x, bounds.y),
            LogicalSize::new(bounds.width, bounds.height),
        )
        .map_err(|e| format!("Could not create the account view: {e}"))?;

    let active_id = {
        let store = state.store.lock().unwrap();
        store.state.active_account_id.clone()
    };
    let modal_open = *state.modal_open.lock().unwrap();
    if modal_open || active_id.as_deref() != Some(account.id.as_str()) {
        let _ = webview.hide();
    } else {
        let _ = webview.set_focus();
    }
    Ok(())
}

fn create_all_account_webviews(app: &AppHandle, proxy: Option<Url>) -> Result<(), String> {
    let accounts = {
        let state = app.state::<AppState>();
        let store = state.store.lock().unwrap();
        store.state.accounts.clone()
    };
    for account in &accounts {
        create_account_webview(app, account, proxy.clone())?;
    }
    Ok(())
}

/// Close every account webview. This is the fail-closed block: while no
/// account webview exists, no account traffic can leak on any route.
fn destroy_account_webviews(app: &AppHandle) {
    let accounts = {
        let state = app.state::<AppState>();
        let store = state.store.lock().unwrap();
        store.state.accounts.clone()
    };
    for account in &accounts {
        if let Some(webview) = app.get_webview(&account_label(&account.id)) {
            if let Ok(url) = webview.url() {
                if navigation_allowed(&url) {
                    let state = app.state::<AppState>();
                    let mut store = state.store.lock().unwrap();
                    if let Some(stored) = store.state.accounts.iter_mut().find(|a| a.id == account.id) {
                        stored.last_url = Some(url.to_string());
                    }
                    let _ = store.save_state();
                }
            }
            let _ = webview.close();
        }
    }
}

fn set_phase(app: &AppHandle, event: Event) -> Phase {
    let state = app.state::<AppState>();
    let phase = state.machine.lock().unwrap().apply(event);
    phase
}

fn set_message(app: &AppHandle, message: Option<String>) {
    let state = app.state::<AppState>();
    *state.message.lock().unwrap() = message;
}

/// Apply a route end to end. Runs on a blocking thread; serialized by
/// `route_lock`, with a generation check so a superseded attempt never
/// unblocks traffic.
fn apply_route(app: &AppHandle, pref: RoutePref, generation: u64) {
    let state = app.state::<AppState>();
    let superseded = |state: &AppState| state.generation.load(Ordering::SeqCst) != generation;

    // Persist the desired route first: a restart must restore (and block
    // on) the same route instead of silently going direct.
    {
        let mut store = state.store.lock().unwrap();
        store.state.route = pref.clone();
        let _ = store.save_state();
    }

    if pref.is_direct() {
        set_phase(app, Event::BeginDirect);
    } else {
        set_phase(app, Event::BeginConnect);
    }
    set_message(app, None);
    emit_state(app);

    // Block first: no account webview may load on the old route.
    destroy_account_webviews(app);

    let result: Result<(Option<Url>, Option<String>), String> = (|| {
        match &pref {
            RoutePref::Direct => {
                if let Some(mut tunnel) = state.tunnel.lock().unwrap().take() {
                    tunnel.stop();
                }
                let direct = ip::probe_public_ip(None).ok();
                if let Some(ip) = &direct {
                    *state.direct_ip.lock().unwrap() = Some(ip.clone());
                }
                Ok((None, direct))
            }
            RoutePref::Vpn => {
                let (profile_id, conf_text) = {
                    let store = state.store.lock().unwrap();
                    let Some(profile_id) = store.state.selected_profile_id.clone() else {
                        return Err("Import a WireGuard .conf profile first, then turn the VPN on.".to_string());
                    };
                    let Some(conf_text) = store.vault_get(&profile_id)? else {
                        return Err("The selected VPN profile is missing its config. Import it again.".to_string());
                    };
                    (profile_id, conf_text)
                };
                let _ = profile_id;
                let parsed = wgconf::parse_wireguard_conf(&conf_text).map_err(|e| e.0)?;

                // Baseline direct IP before the tunnel exists.
                if state.direct_ip.lock().unwrap().is_none() {
                    if let Ok(direct) = ip::probe_public_ip(None) {
                        *state.direct_ip.lock().unwrap() = Some(direct);
                    }
                }
                if superseded(&state) {
                    return Err("__superseded__".to_string());
                }
                if let Some(mut old) = state.tunnel.lock().unwrap().take() {
                    old.stop();
                }
                let socks_port = tunnel::pick_socks_port()?;
                let runtime_conf = wgconf::build_wireproxy_conf(&parsed, socks_port).map_err(|e| e.0)?;
                let runtime_dir = {
                    let store = state.store.lock().unwrap();
                    store.runtime_dir()
                };
                let mut tunnel = tunnel::Tunnel::start(app, &runtime_dir, &runtime_conf, socks_port)?;
                if superseded(&state) {
                    tunnel.stop();
                    return Err("__superseded__".to_string());
                }
                let proxy_url = format!("socks5://127.0.0.1:{socks_port}");
                let route_ip = match ip::probe_public_ip(Some(&proxy_url)) {
                    Ok(ip) => ip,
                    Err(e) => {
                        tunnel.stop();
                        return Err(format!("The tunnel is up but traffic does not flow through it yet. {e}"));
                    }
                };
                let direct_ip = state.direct_ip.lock().unwrap().clone();
                if !route::ip_proves_route_change(direct_ip.as_deref(), &route_ip) {
                    tunnel.stop();
                    return Err(format!(
                        "The public IP did not change ({route_ip}), so the VPN is not actually carrying traffic. Account traffic stays blocked."
                    ));
                }
                *state.tunnel.lock().unwrap() = Some(tunnel);
                let url = Url::parse(&proxy_url).map_err(|e| e.to_string())?;
                Ok((Some(url), Some(route_ip)))
            }
            RoutePref::Manual {
                proxy_type,
                host,
                port,
                username,
            } => {
                if let Some(mut tunnel) = state.tunnel.lock().unwrap().take() {
                    tunnel.stop();
                }
                if state.direct_ip.lock().unwrap().is_none() {
                    if let Ok(direct) = ip::probe_public_ip(None) {
                        *state.direct_ip.lock().unwrap() = Some(direct);
                    }
                }
                let password = {
                    let store = state.store.lock().unwrap();
                    store.vault_get(MANUAL_PASSWORD_KEY)?.unwrap_or_default()
                };
                let scheme = if proxy_type == "http" { "http" } else { "socks5" };
                let auth = if username.is_empty() {
                    String::new()
                } else {
                    format!(
                        "{}:{}@",
                        percent_encode(username),
                        percent_encode(&password)
                    )
                };
                let proxy_url = format!("{scheme}://{auth}{host}:{port}");
                let route_ip = ip::probe_public_ip(Some(&proxy_url))
                    .map_err(|e| format!("The manual proxy did not answer. {e}"))?;
                let direct_ip = state.direct_ip.lock().unwrap().clone();
                if !route::ip_proves_route_change(direct_ip.as_deref(), &route_ip) {
                    return Err(format!(
                        "The public IP did not change ({route_ip}) through this proxy. Account traffic stays blocked."
                    ));
                }
                let url = Url::parse(&proxy_url).map_err(|e| e.to_string())?;
                Ok((Some(url), Some(route_ip)))
            }
        }
    })();

    if superseded(&state) {
        // A newer route request is queued; leave traffic blocked for it.
        return;
    }

    match result {
        Ok((proxy, public_ip)) => {
            *state.current_proxy.lock().unwrap() = proxy.clone();
            *state.public_ip.lock().unwrap() = public_ip;
            if pref.is_direct() {
                set_phase(app, Event::DirectReady);
            } else {
                set_phase(app, Event::Verified);
            }
            set_message(app, None);
            emit_state(app);
            if let Err(e) = create_all_account_webviews(app, proxy) {
                set_message(app, Some(e));
            }
            emit_state(app);
        }
        Err(message) if message == "__superseded__" => {}
        Err(message) => {
            set_phase(app, Event::Failed);
            set_message(app, Some(message));
            emit_state(app);
        }
    }
}

fn percent_encode(s: &str) -> String {
    let mut out = String::new();
    for byte in s.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn request_route(app: AppHandle, pref: RoutePref) {
    let state = app.state::<AppState>();
    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let lock = state.route_lock.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock.lock().unwrap();
        apply_route(&app, pref, generation);
    });
}

// ---------------------------------------------------------------- commands

#[tauri::command]
fn get_snapshot(app: AppHandle) -> Snapshot {
    snapshot(&app)
}

#[tauri::command]
async fn set_route(app: AppHandle, pref: RoutePref) -> Result<Snapshot, String> {
    if let RoutePref::Manual { host, port, .. } = &pref {
        if host.trim().is_empty() || *port == 0 {
            return Err("Enter the proxy host and port first.".to_string());
        }
    }
    request_route(app.clone(), pref);
    Ok(snapshot(&app))
}

#[tauri::command]
async fn retry_route(app: AppHandle) -> Result<Snapshot, String> {
    let pref = {
        let state = app.state::<AppState>();
        let store = state.store.lock().unwrap();
        store.state.route.clone()
    };
    request_route(app.clone(), pref);
    Ok(snapshot(&app))
}

#[tauri::command]
async fn check_ip(app: AppHandle) -> Result<Snapshot, String> {
    let (phase, proxy) = {
        let state = app.state::<AppState>();
        let phase = state.machine.lock().unwrap().phase;
        let proxy = state.current_proxy.lock().unwrap().clone();
        (phase, proxy)
    };
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app_clone.state::<AppState>();
        match phase {
            Phase::Connected => {
                if let Some(proxy) = proxy {
                    if let Ok(ip) = ip::probe_public_ip(Some(proxy.as_str())) {
                        *state.public_ip.lock().unwrap() = Some(ip);
                    }
                }
            }
            Phase::Off => {
                if let Ok(ip) = ip::probe_public_ip(None) {
                    *state.direct_ip.lock().unwrap() = Some(ip.clone());
                    *state.public_ip.lock().unwrap() = Some(ip);
                }
            }
            _ => {}
        }
        emit_state(&app_clone);
    });
    Ok(snapshot(&app))
}

#[tauri::command]
async fn add_account(app: AppHandle, name: String) -> Result<Snapshot, String> {
    let account = {
        let state = app.state::<AppState>();
        let mut store = state.store.lock().unwrap();
        let account = Account {
            id: uuid::Uuid::new_v4().to_string(),
            name: wgconf::sanitize_name(&name, "Account"),
            profile_id: uuid::Uuid::new_v4().to_string(),
            last_url: None,
        };
        store.state.accounts.push(account.clone());
        store.state.active_account_id = Some(account.id.clone());
        store.save_state()?;
        account
    };
    let (allowed, proxy) = {
        let state = app.state::<AppState>();
        let allowed = state.machine.lock().unwrap().traffic_allowed();
        let proxy = state.current_proxy.lock().unwrap().clone();
        (allowed, proxy)
    };
    if allowed {
        // Hide others, create the new one visible.
        let accounts = {
            let state = app.state::<AppState>();
            let store = state.store.lock().unwrap();
            store.state.accounts.clone()
        };
        for other in &accounts {
            if other.id != account.id {
                if let Some(webview) = app.get_webview(&account_label(&other.id)) {
                    let _ = webview.hide();
                }
            }
        }
        create_account_webview(&app, &account, proxy)?;
    }
    emit_state(&app);
    Ok(snapshot(&app))
}

#[tauri::command]
async fn switch_account(app: AppHandle, account_id: String) -> Result<Snapshot, String> {
    let accounts = {
        let state = app.state::<AppState>();
        let mut store = state.store.lock().unwrap();
        if !store.state.accounts.iter().any(|a| a.id == account_id) {
            return Err("That account no longer exists.".to_string());
        }
        store.state.active_account_id = Some(account_id.clone());
        store.save_state()?;
        store.state.accounts.clone()
    };
    let modal_open = *app.state::<AppState>().modal_open.lock().unwrap();
    for account in &accounts {
        if let Some(webview) = app.get_webview(&account_label(&account.id)) {
            if account.id == account_id && !modal_open {
                let bounds = *app.state::<AppState>().bounds.lock().unwrap();
                let _ = webview.set_position(LogicalPosition::new(bounds.x, bounds.y));
                let _ = webview.set_size(LogicalSize::new(bounds.width, bounds.height));
                let _ = webview.show();
                let _ = webview.set_focus();
            } else {
                let _ = webview.hide();
            }
        }
    }
    emit_state(&app);
    Ok(snapshot(&app))
}

#[tauri::command]
async fn rename_account(app: AppHandle, account_id: String, name: String) -> Result<Snapshot, String> {
    let state = app.state::<AppState>();
    let mut store = state.store.lock().unwrap();
    let Some(account) = store.state.accounts.iter_mut().find(|a| a.id == account_id) else {
        return Err("That account no longer exists.".to_string());
    };
    account.name = wgconf::sanitize_name(&name, "Account");
    store.save_state()?;
    drop(store);
    emit_state(&app);
    Ok(snapshot(&app))
}

#[tauri::command]
async fn delete_account(app: AppHandle, account_id: String) -> Result<Snapshot, String> {
    let (removed, next_active) = {
        let state = app.state::<AppState>();
        let mut store = state.store.lock().unwrap();
        let Some(index) = store.state.accounts.iter().position(|a| a.id == account_id) else {
            return Err("That account no longer exists.".to_string());
        };
        let removed = store.state.accounts.remove(index);
        if store.state.active_account_id.as_deref() == Some(account_id.as_str()) {
            store.state.active_account_id =
                store.state.accounts.first().map(|a| a.id.clone());
        }
        let next = store.state.active_account_id.clone();
        store.save_state()?;
        (removed, next)
    };
    if let Some(webview) = app.get_webview(&account_label(&account_id)) {
        let _ = webview.close();
    }
    // Delete the isolated browser profile data.
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let _ = app.remove_profile(profile_bytes(&removed)).await;
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let state = app.state::<AppState>();
        let dir = {
            let store = state.store.lock().unwrap();
            store.account_data_dir(&account_id)
        };
        let _ = std::fs::remove_dir_all(dir);
    }
    if let Some(next) = next_active {
        let _ = switch_account(app.clone(), next).await;
    }
    emit_state(&app);
    Ok(snapshot(&app))
}

/// Hide account webviews while a shell modal is open (they are native
/// views layered above the shell and would cover the modal), restore the
/// active account when it closes.
#[tauri::command]
async fn set_modal_open(app: AppHandle, open: bool) -> Result<(), String> {
    let (accounts, active_id, bounds) = {
        let state = app.state::<AppState>();
        *state.modal_open.lock().unwrap() = open;
        let bounds = *state.bounds.lock().unwrap();
        let store = state.store.lock().unwrap();
        (
            store.state.accounts.clone(),
            store.state.active_account_id.clone(),
            bounds,
        )
    };
    for account in &accounts {
        if let Some(webview) = app.get_webview(&account_label(&account.id)) {
            if !open && active_id.as_deref() == Some(account.id.as_str()) {
                let _ = webview.set_position(LogicalPosition::new(bounds.x, bounds.y));
                let _ = webview.set_size(LogicalSize::new(bounds.width, bounds.height));
                let _ = webview.show();
            } else {
                let _ = webview.hide();
            }
        }
    }
    Ok(())
}

fn import_profile_inner(
    app: &AppHandle,
    provider: String,
    name: String,
    text: String,
) -> Result<Snapshot, String> {
    let parsed = wgconf::parse_wireguard_conf(&text).map_err(|e| e.0)?;
    let summary = wgconf::summarize(&parsed);
    let profile = VpnProfileMeta {
        id: uuid::Uuid::new_v4().to_string(),
        name: wgconf::sanitize_name(&name, "VPN profile"),
        provider: wgconf::sanitize_name(&provider, "WireGuard"),
        endpoint_host: summary.endpoint_host,
        endpoint_port: summary.endpoint_port,
    };
    {
        let state = app.state::<AppState>();
        let mut store = state.store.lock().unwrap();
        store.vault_put(&profile.id, &text)?;
        store.state.profiles.push(profile.clone());
        store.state.selected_profile_id = Some(profile.id.clone());
        store.save_state()?;
    }
    if !summary.full_tunnel {
        toast(
            app,
            "Note: this config does not route all traffic (AllowedIPs is not 0.0.0.0/0).",
        );
    }
    emit_state(app);
    Ok(snapshot(app))
}

#[tauri::command]
async fn import_profile(
    app: AppHandle,
    provider: String,
    name: String,
    path: String,
) -> Result<Snapshot, String> {
    let text = std::fs::read_to_string(&path)
        .map_err(|e| format!("Could not read that file: {e}"))?;
    import_profile_inner(&app, provider, name, text)
}

/// Paste fallback for when the native file picker misbehaves. Same strict
/// parser and encrypted storage; the text is never logged.
#[tauri::command]
async fn import_profile_text(
    app: AppHandle,
    provider: String,
    name: String,
    text: String,
) -> Result<Snapshot, String> {
    if text.trim().is_empty() {
        return Err("Paste the whole .conf contents first.".to_string());
    }
    import_profile_inner(&app, provider, name, text)
}

#[tauri::command]
async fn select_profile(app: AppHandle, profile_id: String) -> Result<Snapshot, String> {
    let state = app.state::<AppState>();
    let mut store = state.store.lock().unwrap();
    if !store.state.profiles.iter().any(|p| p.id == profile_id) {
        return Err("That profile no longer exists.".to_string());
    }
    store.state.selected_profile_id = Some(profile_id);
    store.save_state()?;
    drop(store);
    emit_state(&app);
    Ok(snapshot(&app))
}

#[tauri::command]
async fn rename_profile(app: AppHandle, profile_id: String, name: String) -> Result<Snapshot, String> {
    let state = app.state::<AppState>();
    let mut store = state.store.lock().unwrap();
    let Some(profile) = store.state.profiles.iter_mut().find(|p| p.id == profile_id) else {
        return Err("That profile no longer exists.".to_string());
    };
    profile.name = wgconf::sanitize_name(&name, "VPN profile");
    store.save_state()?;
    drop(store);
    emit_state(&app);
    Ok(snapshot(&app))
}

#[tauri::command]
async fn delete_profile(app: AppHandle, profile_id: String) -> Result<Snapshot, String> {
    {
        let state = app.state::<AppState>();
        let mut store = state.store.lock().unwrap();
        store.state.profiles.retain(|p| p.id != profile_id);
        if store.state.selected_profile_id.as_deref() == Some(profile_id.as_str()) {
            store.state.selected_profile_id =
                store.state.profiles.first().map(|p| p.id.clone());
        }
        store.vault_remove(&profile_id)?;
        store.save_state()?;
    }
    emit_state(&app);
    Ok(snapshot(&app))
}

#[tauri::command]
async fn set_manual_password(app: AppHandle, password: String) -> Result<Snapshot, String> {
    let state = app.state::<AppState>();
    let mut store = state.store.lock().unwrap();
    if password.is_empty() {
        store.vault_remove(MANUAL_PASSWORD_KEY)?;
    } else {
        store.vault_put(MANUAL_PASSWORD_KEY, &password)?;
    }
    drop(store);
    Ok(snapshot(&app))
}

#[tauri::command]
async fn set_theme(app: AppHandle, theme: String) -> Result<Snapshot, String> {
    let state = app.state::<AppState>();
    let mut store = state.store.lock().unwrap();
    store.state.theme = match theme.as_str() {
        "light" | "dark" => theme,
        _ => "auto".to_string(),
    };
    store.save_state()?;
    drop(store);
    emit_state(&app);
    Ok(snapshot(&app))
}

#[tauri::command]
async fn set_view_bounds(
    app: AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let bounds = Bounds {
        x,
        y,
        width: width.max(50.0),
        height: height.max(50.0),
    };
    {
        let state = app.state::<AppState>();
        *state.bounds.lock().unwrap() = bounds;
    }
    let active_id = {
        let state = app.state::<AppState>();
        let store = state.store.lock().unwrap();
        store.state.active_account_id.clone()
    };
    if let Some(active_id) = active_id {
        if let Some(webview) = app.get_webview(&account_label(&active_id)) {
            let _ = webview.set_position(LogicalPosition::new(bounds.x, bounds.y));
            let _ = webview.set_size(LogicalSize::new(bounds.width, bounds.height));
        }
    }
    Ok(())
}

#[tauri::command]
async fn nav_action(app: AppHandle, action: String) -> Result<(), String> {
    let active_id = {
        let state = app.state::<AppState>();
        let store = state.store.lock().unwrap();
        store.state.active_account_id.clone()
    };
    let Some(active_id) = active_id else {
        return Ok(());
    };
    let Some(webview) = app.get_webview(&account_label(&active_id)) else {
        return Ok(());
    };
    match action.as_str() {
        "back" => {
            let _ = webview.eval("history.back()");
        }
        "forward" => {
            let _ = webview.eval("history.forward()");
        }
        "reload" => {
            let _ = webview.reload();
        }
        "home" => {
            let _ = webview.navigate(Url::parse(HOME_URL).unwrap());
        }
        _ => {}
    }
    Ok(())
}

#[tauri::command]
async fn pick_conf_file(app: AppHandle) -> Result<Option<String>, String> {
    // Non-blocking picker with an explicit parent window so the dialog
    // reliably comes to the front on Windows instead of opening behind
    // the account webview.
    let (tx, rx) = std::sync::mpsc::channel::<Option<String>>();
    let mut builder = app
        .dialog()
        .file()
        .set_title("Choose a WireGuard .conf file")
        .add_filter("WireGuard config", &["conf", "txt"]);
    if let Some(window) = app.get_window("main") {
        builder = builder.set_parent(&window);
    }
    builder.pick_file(move |file| {
        let path = file.and_then(|f| f.into_path().ok()).map(|p| p.to_string_lossy().to_string());
        let _ = tx.send(path);
    });
    tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or(None))
        .await
        .map_err(|e| format!("File picker failed: {e}"))
}

#[tauri::command]
async fn open_external(url: String) -> Result<(), String> {
    let parsed = Url::parse(&url).map_err(|e| e.to_string())?;
    if parsed.scheme() != "https" {
        return Err("Only https links can be opened.".to_string());
    }
    tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string())
}

// ------------------------------------------------------------------- setup

fn monitor_loop(app: AppHandle) {
    std::thread::spawn(move || {
        let mut failures = 0u32;
        let mut tick = 0u64;
        loop {
            std::thread::sleep(std::time::Duration::from_secs(2));
            tick += 1;
            let state = app.state::<AppState>();
            let phase = state.machine.lock().unwrap().phase;

            // Tunnel health: 3 consecutive failures (~6s) = tunnel died.
            if phase == Phase::Connected {
                let alive = {
                    let mut tunnel_guard = state.tunnel.lock().unwrap();
                    match tunnel_guard.as_mut() {
                        Some(tunnel) => tunnel.is_alive(),
                        None => true, // manual proxy route has no tunnel to watch
                    }
                };
                if alive {
                    failures = 0;
                } else {
                    failures += 1;
                    if failures >= 3 {
                        failures = 0;
                        if let Some(mut tunnel) = state.tunnel.lock().unwrap().take() {
                            tunnel.stop();
                        }
                        set_phase(&app, Event::Failed);
                        set_message(
                            &app,
                            Some(
                                "The VPN tunnel dropped. Account traffic is blocked so nothing leaks on your real IP. Reconnect or switch to Direct."
                                    .to_string(),
                            ),
                        );
                        destroy_account_webviews(&app);
                        emit_state(&app);
                        continue;
                    }
                }
            }

            // Keep the URL pill and last_url fresh for SPA navigations.
            if tick % 2 == 0 && state.machine.lock().unwrap().traffic_allowed() {
                let active_id = {
                    let store = state.store.lock().unwrap();
                    store.state.active_account_id.clone()
                };
                if let Some(active_id) = active_id {
                    if let Some(webview) = app.get_webview(&account_label(&active_id)) {
                        if let Ok(url) = webview.url() {
                            if navigation_allowed(&url) {
                                let url = url.to_string();
                                let mut changed = false;
                                {
                                    let mut store = state.store.lock().unwrap();
                                    if let Some(account) =
                                        store.state.accounts.iter_mut().find(|a| a.id == active_id)
                                    {
                                        if account.last_url.as_deref() != Some(url.as_str()) {
                                            account.last_url = Some(url);
                                            changed = true;
                                        }
                                    }
                                    if changed {
                                        let _ = store.save_state();
                                    }
                                }
                                if changed {
                                    emit_state(&app);
                                }
                            }
                        }
                    }
                }
            }
        }
    });
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .expect("app data dir must exist");
            let mut store = Store::load(data_dir);
            if store.state.accounts.is_empty() {
                let account = Account {
                    id: uuid::Uuid::new_v4().to_string(),
                    name: "Account 1".to_string(),
                    profile_id: uuid::Uuid::new_v4().to_string(),
                    last_url: None,
                };
                store.state.active_account_id = Some(account.id.clone());
                store.state.accounts.push(account);
                let _ = store.save_state();
            }
            let initial_route = store.state.route.clone();
            app.manage(AppState {
                store: Mutex::new(store),
                machine: Mutex::new(RouteMachine::default()),
                tunnel: Mutex::new(None),
                bounds: Mutex::new(Bounds::default()),
                public_ip: Mutex::new(None),
                direct_ip: Mutex::new(None),
                message: Mutex::new(None),
                route_lock: Arc::new(Mutex::new(())),
                generation: AtomicU64::new(0),
                current_proxy: Mutex::new(None),
                modal_open: Mutex::new(false),
            });

            let window = WindowBuilder::new(app, "main")
                .title("Muse Deck")
                .inner_size(1280.0, 800.0)
                .min_inner_size(900.0, 600.0)
                .build()?;
            let shell = WebviewBuilder::new("shell", WebviewUrl::App("index.html".into()))
                .auto_resize();
            window.add_child(
                shell,
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(1280.0, 800.0),
            )?;

            monitor_loop(app.handle().clone());
            // Restore the last route before any account page loads. If it
            // was VPN/manual, account webviews only appear after the route
            // is verified (fail-closed startup).
            request_route(app.handle().clone(), initial_route);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_snapshot,
            set_route,
            retry_route,
            check_ip,
            add_account,
            switch_account,
            rename_account,
            delete_account,
            set_modal_open,
            import_profile,
            import_profile_text,
            select_profile,
            rename_profile,
            delete_profile,
            set_manual_password,
            set_theme,
            set_view_bounds,
            nav_action,
            pick_conf_file,
            open_external,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Muse Deck");
}

// Keep HashMap import used by snapshot helpers on all platforms.
#[allow(dead_code)]
fn _unused(_: HashMap<String, String>) {}
