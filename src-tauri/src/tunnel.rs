//! Sidecar tunnel engines: wireproxy (WireGuard, the default route)
//! and Xray (optional VLESS/VMess route), plus the `Engine` enum the
//! route state machine holds regardless of which one is running.
//!
//! wireproxy is a userspace WireGuard client that exposes the tunnel as a
//! SOCKS5 proxy on localhost. Both binaries are pinned and SHA-256
//! verified at fetch time (`scripts/fetch-wireproxy.mjs`,
//! `scripts/fetch-xray.mjs`), bundled as Tauri sidecars, and never
//! committed to git. Runtime configs contain credentials, so they are
//! written with restricted permissions and deleted on stop.

use std::io::Read;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub struct Tunnel {
    child: Child,
    #[allow(dead_code)] // kept for diagnostics
    pub socks_port: u16,
    pub health_port: u16,
    config_path: PathBuf,
    /// Windows job object with kill-on-close: if Muse Deck exits or
    /// crashes without running `stop()` (tray Quit, process kill),
    /// the OS terminates wireproxy with it. An orphaned sidecar
    /// keeps `wireproxy.exe` locked, which made the next installer
    /// fail with "Error opening file for writing" (v0.1.6 field
    /// bug). Dropped after the child is reaped in `stop()`.
    #[cfg(windows)]
    job: Option<JobHandle>,
}

/// Owning wrapper for a Windows job-object HANDLE.
#[cfg(windows)]
struct JobHandle(windows_sys::Win32::Foundation::HANDLE);

// SAFETY: the handle is only closed on drop and passed to
// AssignProcessToJobObject once at spawn; both are safe from any
// thread, and the Tunnel lives behind a Mutex.
#[cfg(windows)]
unsafe impl Send for JobHandle {}

#[cfg(windows)]
impl Drop for JobHandle {
    fn drop(&mut self) {
        // SAFETY: handle came from CreateJobObjectW and is closed
        // exactly once, here.
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

/// Put `child` in a kill-on-close job object. Best-effort: if the
/// job cannot be created or assigned, the tunnel still runs and
/// `stop()`/Drop remain the cleanup path.
#[cfg(windows)]
fn assign_kill_on_close(child: &Child) -> Option<JobHandle> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    // SAFETY: null name/attributes create an unnamed job; the info
    // struct is fully initialized before the call; the child handle
    // is valid while `child` is alive.
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return None;
        }
        let handle = JobHandle(job);
        // No Default impl in windows-sys; all-zero is the documented
        // "no limits" state, then we set the one flag we want.
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let set = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if set == 0 {
            return None;
        }
        if AssignProcessToJobObject(job, child.as_raw_handle() as _) == 0 {
            return None;
        }
        Some(handle)
    }
}

fn free_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    drop(listener);
    Ok(port)
}

/// Write a runtime config (contains credentials) to a fresh,
/// uniquely named file created with owner-only permissions.
/// The old fixed name (`wireproxy.conf`) let a reconnect overwrite
/// the config of a still-running engine, let `stop()` delete the
/// next engine's file, and followed a pre-planted symlink; the
/// write-then-chmod order also left a window with default perms.
fn write_secret_config(
    runtime_dir: &Path,
    prefix: &str,
    extension: &str,
    contents: &str,
) -> Result<PathBuf, String> {
    use std::io::Write;
    std::fs::create_dir_all(runtime_dir).map_err(|e| e.to_string())?;
    for _ in 0..16 {
        let path = runtime_dir.join(format!(
            "{prefix}-{}.{extension}",
            uuid::Uuid::new_v4().simple()
        ));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&path) {
            Ok(mut file) => {
                if let Err(e) = file.write_all(contents.as_bytes()) {
                    drop(file);
                    let _ = std::fs::remove_file(&path);
                    return Err(e.to_string());
                }
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("Could not create the route engine config file.".to_string())
}

/// Delete engine configs a crash left behind. They contain
/// credentials; stop() removes its own file, but a killed app
/// cannot, and the next start must not leave last session's
/// private key sitting in the runtime folder forever. Only our
/// own uniquely-named config files are touched.
pub fn cleanup_stale_configs(runtime_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(runtime_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let ours = (name.starts_with("wireproxy-") && name.ends_with(".conf"))
            || (name.starts_with("xray-") && name.ends_with(".json"));
        if ours {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Drain a sidecar pipe on a thread, keeping only the first
/// non-empty line (bounded) for error reporting. Stdout/stderr were
/// piped but never read while the engine ran: once the OS pipe
/// buffer filled (a chatty engine over a long session), the sidecar
/// blocked on write and the tunnel silently stalled.
fn drain_pipe<R: Read + Send + 'static>(
    mut pipe: R,
) -> (
    std::sync::Arc<std::sync::Mutex<String>>,
    std::thread::JoinHandle<()>,
) {
    let shared_line = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let sink = shared_line.clone();
    let handle = std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut captured = String::new();
        loop {
            match pipe.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if captured.len() < 512 {
                        captured.push_str(&String::from_utf8_lossy(&buf[..n]));
                        let line = first_line(&captured);
                        if !line.is_empty() {
                            *sink.lock().unwrap() = line;
                        }
                    }
                }
            }
        }
    });
    (shared_line, handle)
}

/// Locate a bundled sidecar binary across dev and packaged layouts.
/// `name` is "wireproxy" or "xray"; `MUSE_DECK_<NAME>` may point at a
/// local build for smoke tests.
pub fn sidecar_path(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    use tauri::Manager;
    let env_key = format!("MUSE_DECK_{}", name.to_ascii_uppercase());
    if let Ok(from_env) = std::env::var(&env_key) {
        let p = PathBuf::from(from_env);
        if p.exists() {
            return Ok(p);
        }
    }
    let exe_name = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(&exe_name));
            candidates.push(dir.join("binaries").join(&exe_name));
        }
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join(&exe_name));
        candidates.push(resource_dir.join("binaries").join(&exe_name));
    }
    // Dev layout: src-tauri/binaries/wireproxy-<target-triple>[.exe]
    let triple = env!("MUSE_DECK_TARGET_TRIPLE");
    let dev_name = if cfg!(windows) {
        format!("{name}-{triple}.exe")
    } else {
        format!("{name}-{triple}")
    };
    candidates.push(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("binaries")
            .join(dev_name),
    );
    for candidate in &candidates {
        if candidate.exists() {
            return Ok(candidate.clone());
        }
    }
    Err(format!(
        "The bundled route engine ({name}) was not found. Reinstall Muse Deck, or run `npm run fetch:{name}` in a source checkout."
    ))
}

pub fn wireproxy_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    sidecar_path(app, "wireproxy")
}

impl Tunnel {
    /// Start wireproxy with the given generated config text and wait until
    /// its health endpoint reports the tunnel alive (`/readyz` 200), which
    /// requires a real pong through the WireGuard tunnel.
    pub fn start(
        app: &tauri::AppHandle,
        runtime_dir: &Path,
        config_text: &str,
        socks_port: u16,
    ) -> Result<Tunnel, String> {
        let binary = wireproxy_path(app)?;
        let config_path = write_secret_config(runtime_dir, "wireproxy", "conf", config_text)?;
        let health_port = free_port()?;
        let mut command = Command::new(&binary);
        command
            .arg("-c")
            .arg(&config_path)
            .arg("-i")
            .arg(format!("127.0.0.1:{health_port}"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Go sidecars otherwise keep a generous heap resident
            // (tens of MB in Task Manager for a tiny tunnel).
            .env("GOMEMLIMIT", "32MiB")
            .env("GOGC", "50");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(e) => {
                let _ = std::fs::remove_file(&config_path);
                return Err(format!("Could not start the VPN engine: {e}"));
            }
        };
        // Drain both pipes for the engine's whole life (see
        // drain_pipe); stdout is discarded, stderr's first line is
        // kept for the immediate-exit error below.
        if let Some(stdout) = child.stdout.take() {
            let _ = drain_pipe(stdout);
        }
        let stderr_line = child.stderr.take().map(drain_pipe);
        // Bind the sidecar's lifetime to ours before anything else:
        // every later exit path (quit, tray, crash) must take
        // wireproxy down with the app. On the error returns below,
        // dropping `job` kills the child even if kill() is missed.
        #[cfg(windows)]
        let job = assign_kill_on_close(&child);

        let deadline = Instant::now() + Duration::from_secs(25);
        loop {
            if let Ok(Some(status)) = child.try_wait() {
                // Child is dead, so its stderr pipe is at EOF and
                // the drain thread finishes promptly.
                let detail = match stderr_line {
                    Some((line, handle)) => {
                        let _ = handle.join();
                        line.lock().unwrap().clone()
                    }
                    None => String::new(),
                };
                let _ = std::fs::remove_file(&config_path);
                return Err(format!(
                    "The VPN engine stopped immediately ({status}). {detail}"
                ));
            }
            if health_ready(health_port) {
                return Ok(Tunnel {
                    child,
                    socks_port,
                    health_port,
                    config_path,
                    #[cfg(windows)]
                    job,
                });
            }
            if Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_file(&config_path);
                return Err(
                    "The VPN tunnel did not come up within 25 seconds. Check that this network allows UDP, or try another location/port in your provider config."
                        .to_string(),
                );
            }
            std::thread::sleep(Duration::from_millis(300));
        }
    }

    /// The wireproxy process itself is gone: proof the tunnel died.
    pub fn process_exited(&mut self) -> bool {
        !matches!(self.child.try_wait(), Ok(None))
    }

    /// wireproxy's `/readyz`: an ICMP pong from the CheckAlive
    /// target arrived recently. False does *not* prove the tunnel
    /// died — providers may drop/rate-limit ICMP while TCP traffic
    /// flows fine (v0.1.4 field bug: "tunnel dropped" ~1 minute
    /// after connecting, on repeat). Callers must cross-check with
    /// a TCP probe before dropping the route on this alone.
    pub fn pong_ready(&self) -> bool {
        health_ready(self.health_port)
    }

    pub fn stop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        // Close the job only after the child is reaped, so
        // kill-on-close never races a half-stopped sidecar.
        #[cfg(windows)]
        drop(self.job.take());
        let _ = std::fs::remove_file(&self.config_path);
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.stop();
    }
}

fn first_line(text: &str) -> String {
    // Engine stderr reaches the UI error message; a config parse
    // error must never echo key material back with it.
    text.lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .map(|line| {
            let lower = line.to_ascii_lowercase();
            if ["privatekey", "presharedkey", "password", "uuid"]
                .iter()
                .any(|marker| lower.contains(marker))
            {
                "The engine rejected its config.".to_string()
            } else {
                line.chars().take(200).collect()
            }
        })
        .unwrap_or_default()
}

fn health_ready(port: u16) -> bool {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_millis(800))
        .timeout_read(Duration::from_millis(800))
        .build();
    match agent.get(&format!("http://127.0.0.1:{port}/readyz")).call() {
        Ok(response) => response.status() == 200,
        Err(ureq::Error::Status(_, _)) => false,
        Err(_) => false,
    }
}

pub fn pick_socks_port() -> Result<u16, String> {
    free_port()
}

/// Xray core sidecar for the optional VLESS/VMess route. Same
/// lifetime rules as wireproxy: kill-on-close job on Windows, config
/// (which contains the link UUID) restricted and deleted on stop.
pub struct XrayTunnel {
    child: Child,
    #[allow(dead_code)] // kept for diagnostics
    pub socks_port: u16,
    config_path: PathBuf,
    #[cfg(windows)]
    job: Option<JobHandle>,
}

impl XrayTunnel {
    /// Start Xray with the generated JSON config and wait until its
    /// loopback SOCKS5 inbound accepts connections. That only proves
    /// the core is up; the caller still proves the public IP changed
    /// through it before unblocking account traffic.
    pub fn start(
        app: &tauri::AppHandle,
        runtime_dir: &Path,
        config_json: &str,
        socks_port: u16,
    ) -> Result<XrayTunnel, String> {
        let binary = sidecar_path(app, "xray")?;
        let config_path = write_secret_config(runtime_dir, "xray", "json", config_json)?;
        let mut command = Command::new(&binary);
        command
            .arg("run")
            .arg("-c")
            .arg(&config_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Go sidecars otherwise keep a generous heap resident
            // (tens of MB in Task Manager for a tiny tunnel).
            .env("GOMEMLIMIT", "32MiB")
            .env("GOGC", "50");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(e) => {
                let _ = std::fs::remove_file(&config_path);
                return Err(format!("Could not start the Xray engine: {e}"));
            }
        };
        if let Some(stdout) = child.stdout.take() {
            let _ = drain_pipe(stdout);
        }
        let stderr_line = child.stderr.take().map(drain_pipe);
        #[cfg(windows)]
        let job = assign_kill_on_close(&child);

        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if let Ok(Some(status)) = child.try_wait() {
                // Child is dead, so its stderr pipe is at EOF and
                // the drain thread finishes promptly.
                let detail = match stderr_line {
                    Some((line, handle)) => {
                        let _ = handle.join();
                        line.lock().unwrap().clone()
                    }
                    None => String::new(),
                };
                let _ = std::fs::remove_file(&config_path);
                return Err(format!(
                    "The Xray engine stopped immediately ({status}). {detail}"
                ));
            }
            if std::net::TcpStream::connect(("127.0.0.1", socks_port)).is_ok() {
                return Ok(XrayTunnel {
                    child,
                    socks_port,
                    config_path,
                    #[cfg(windows)]
                    job,
                });
            }
            if Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_file(&config_path);
                return Err(
                    "The Xray engine did not come up within 15 seconds. Check the link and try again."
                        .to_string(),
                );
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    pub fn process_exited(&mut self) -> bool {
        !matches!(self.child.try_wait(), Ok(None))
    }

    pub fn stop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        #[cfg(windows)]
        drop(self.job.take());
        let _ = std::fs::remove_file(&self.config_path);
    }
}

impl Drop for XrayTunnel {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Whichever route engine is currently running. The route machine,
/// monitor, and fail-closed logic treat them uniformly; only
/// wireproxy has an ICMP pong signal, the others rely on process
/// exit + periodic exit-IP re-verification.
pub enum Engine {
    Wireproxy(Tunnel),
    Xray(XrayTunnel),
    Ssh(crate::sshroute::SshTunnel),
}

impl Engine {
    pub fn stop(&mut self) {
        match self {
            Engine::Wireproxy(tunnel) => tunnel.stop(),
            Engine::Xray(tunnel) => tunnel.stop(),
            Engine::Ssh(tunnel) => tunnel.stop(),
        }
    }

    pub fn process_exited(&mut self) -> bool {
        match self {
            Engine::Wireproxy(tunnel) => tunnel.process_exited(),
            Engine::Xray(tunnel) => tunnel.process_exited(),
            Engine::Ssh(tunnel) => tunnel.process_exited(),
        }
    }

    pub fn pong_ready(&self) -> bool {
        match self {
            Engine::Wireproxy(tunnel) => tunnel.pong_ready(),
            // No ICMP signal exists for these engines; "ready" here
            // means "no suspicion", and the periodic exit-IP probe
            // remains the cross-check.
            Engine::Xray(_) | Engine::Ssh(_) => true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_config_is_unique_and_owner_only() {
        let dir = std::env::temp_dir().join(format!("muse-deck-tunnel-{}", uuid::Uuid::new_v4()));
        let first = write_secret_config(&dir, "wireproxy", "conf", "secret-a").unwrap();
        let second = write_secret_config(&dir, "wireproxy", "conf", "secret-b").unwrap();
        assert_ne!(first, second);
        assert_eq!(std::fs::read_to_string(&first).unwrap(), "secret-a");
        assert_eq!(std::fs::read_to_string(&second).unwrap(), "secret-b");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&first).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_engine_configs_are_cleaned_up() {
        let dir = std::env::temp_dir().join(format!("muse-deck-tunnel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("wireproxy-abc.conf"), "secret").unwrap();
        std::fs::write(dir.join("xray-abc.json"), "secret").unwrap();
        std::fs::write(dir.join("keep.txt"), "keep").unwrap();
        cleanup_stale_configs(&dir);
        assert!(!dir.join("wireproxy-abc.conf").exists());
        assert!(!dir.join("xray-abc.json").exists());
        assert!(dir.join("keep.txt").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn drain_pipe_captures_first_line_and_never_blocks_writer() {
        // Far more than an OS pipe buffer: the writer must finish
        // even though only the first line is kept.
        let (reader, mut writer) = std::io::pipe().unwrap();
        let (line, handle) = drain_pipe(reader);
        use std::io::Write;
        writer.write_all(b"engine failed to start\n").unwrap();
        writer.write_all(&vec![b'x'; 512 * 1024]).unwrap();
        drop(writer);
        handle.join().unwrap();
        assert_eq!(line.lock().unwrap().as_str(), "engine failed to start");
    }

    #[test]
    fn stderr_detail_never_echoes_secrets() {
        assert_eq!(
            first_line("PrivateKey = abcdef\n"),
            "The engine rejected its config."
        );
        assert_eq!(
            first_line("\n  bind: address in use \n"),
            "bind: address in use"
        );
    }

    /// The NSIS hooks are the only thing standing between an upgrade
    /// over a running copy and the raw "Error opening file for
    /// writing ... Abort/Retry/Ignore" dialog (v0.1.6 field bug).
    /// Windows behaviour itself is proven on a real machine, but the
    /// contract — both hooks present, only install-folder processes
    /// targeted, plain-language fallback — is pinned here so a
    /// refactor cannot silently drop it.
    #[test]
    fn installer_hooks_close_running_app_before_extract() {
        let hooks = include_str!("../windows/installer-hooks.nsh");
        assert!(hooks.contains("!macro NSIS_HOOK_PREINSTALL"));
        assert!(hooks.contains("!macro NSIS_HOOK_PREUNINSTALL"));
        // Both binaries that can hold install files open.
        assert!(hooks.contains("muse-deck.exe"));
        assert!(hooks.contains("wireproxy.exe"));
        assert!(hooks.contains("xray.exe"));
        // Scoped to the install folder: another app's wireproxy
        // must never be killed.
        assert!(hooks.contains("StartsWith($$dir"));
        assert!(hooks.contains("MUSE_DECK_INSTALL_DIRS"));
        // Graceful first, force only after a wait.
        assert!(hooks.contains("CloseMainWindow"));
        assert!(hooks.contains("Stop-Process"));
        // Failure speaks human, not file paths.
        assert!(hooks.contains("Close Muse Deck (including its tray icon), then click Retry."));
        // And the config actually wires the hooks in.
        let config = include_str!("../tauri.conf.json");
        assert!(config.contains("\"installerHooks\":\"windows/installer-hooks.nsh\""));
    }
}
