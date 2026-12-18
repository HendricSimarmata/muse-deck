//! wireproxy sidecar management.
//!
//! wireproxy is a userspace WireGuard client that exposes the tunnel as a
//! SOCKS5 proxy on localhost. The binary is pinned and SHA-256 verified at
//! fetch time (`scripts/fetch-wireproxy.mjs`), bundled as a Tauri sidecar,
//! and never committed to git. The runtime config contains the private
//! key, so it is written with restricted permissions and deleted on stop.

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

/// Locate the bundled wireproxy binary across dev and packaged layouts.
pub fn wireproxy_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    if let Ok(from_env) = std::env::var("MUSE_DECK_WIREPROXY") {
        let p = PathBuf::from(from_env);
        if p.exists() {
            return Ok(p);
        }
    }
    let exe_name = if cfg!(windows) {
        "wireproxy.exe"
    } else {
        "wireproxy"
    };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(exe_name));
            candidates.push(dir.join("binaries").join(exe_name));
        }
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join(exe_name));
        candidates.push(resource_dir.join("binaries").join(exe_name));
    }
    // Dev layout: src-tauri/binaries/wireproxy-<target-triple>[.exe]
    let triple = env!("MUSE_DECK_TARGET_TRIPLE");
    let dev_name = if cfg!(windows) {
        format!("wireproxy-{triple}.exe")
    } else {
        format!("wireproxy-{triple}")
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
    Err(
        "The bundled VPN engine (wireproxy) was not found. Reinstall Muse Deck, or run `npm run fetch:wireproxy` in a source checkout."
            .to_string(),
    )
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
        std::fs::create_dir_all(runtime_dir).map_err(|e| e.to_string())?;
        let config_path = runtime_dir.join("wireproxy.conf");
        std::fs::write(&config_path, config_text).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&config_path, std::fs::Permissions::from_mode(0o600));
        }
        let health_port = free_port()?;
        let mut command = Command::new(&binary);
        command
            .arg("-c")
            .arg(&config_path)
            .arg("-i")
            .arg(format!("127.0.0.1:{health_port}"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command
            .spawn()
            .map_err(|e| format!("Could not start the VPN engine: {e}"))?;
        // Bind the sidecar's lifetime to ours before anything else:
        // every later exit path (quit, tray, crash) must take
        // wireproxy down with the app. On the error returns below,
        // dropping `job` kills the child even if kill() is missed.
        #[cfg(windows)]
        let job = assign_kill_on_close(&child);

        let deadline = Instant::now() + Duration::from_secs(25);
        loop {
            if let Ok(Some(status)) = child.try_wait() {
                let mut stderr = String::new();
                if let Some(mut pipe) = child.stderr.take() {
                    let _ = pipe.read_to_string(&mut stderr);
                }
                let _ = std::fs::remove_file(&config_path);
                return Err(format!(
                    "The VPN engine stopped immediately ({status}). {}",
                    first_line(&stderr)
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
    text.lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .chars()
        .take(200)
        .collect()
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

#[cfg(test)]
mod tests {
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
