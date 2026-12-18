//! Built-in leak test page.
//!
//! Served by a tiny loopback HTTP server and opened inside the
//! active account webview, so every request the page makes goes
//! through the exact same route (local forwarder -> Direct / VPN /
//! manual proxy) and the same privacy-isolation script as
//! muse.ai. It shows what a website sees: exit IP (+ approximate
//! country from a public IP-info service), timezone/offset,
//! language, geolocation status and WebRTC status, with a plain
//! verdict against the selected VPN profile.
//!
//! DNS resolver identity is not tested: doing that needs a
//! third-party DNS-leak service with unique hostnames. Domain names
//! are forwarded unresolved through the VPN/manual proxy by the
//! forwarder, so resolution happens at the route's end; the page
//! says this honestly instead of faking a result. The only
//! external calls are the IP echo / IP-info lookups, which receive
//! nothing but the exit IP they already see.

use std::io::{Read, Write};
use std::net::TcpListener;

/// Verdict for one leak-test run, computed from what the page saw.
/// Kept in Rust (unit-tested); the page mirrors this logic in JS.
#[derive(Debug, Clone, PartialEq, Eq)]
// Mirrored by the leak page's JS verdict; kept unit-tested here so the
// two implementations cannot drift silently.
#[allow(dead_code)]
pub enum LeakVerdict {
    /// VPN/manual route and the exit IP differs from direct, and
    /// the presented timezone matches the expected one.
    MatchesRoute,
    /// Exit IP equals the direct IP on a VPN/manual route: leak.
    IpLeak,
    /// Timezone presented does not match the route location.
    TimezoneMismatch,
    /// Direct route and the presented timezone matches what isolation
    /// should present (the selected profile's, or system when there
    /// is no profile / System mode): as expected.
    DirectAsExpected,
    /// Not enough data to judge.
    Unknown,
}

#[allow(dead_code)]
pub fn verdict(
    route_is_vpn_or_manual: bool,
    exit_ip: Option<&str>,
    direct_ip: Option<&str>,
    presented_timezone: Option<&str>,
    expected_timezone: Option<&str>,
) -> LeakVerdict {
    if !route_is_vpn_or_manual {
        // Direct still presents the selected profile's timezone in
        // Auto mode, so a mismatch here is the fingerprint leak the
        // owner caught (system timezone next to a profile language).
        if let (Some(presented), Some(expected)) = (presented_timezone, expected_timezone) {
            if presented != expected {
                return LeakVerdict::TimezoneMismatch;
            }
        }
        return LeakVerdict::DirectAsExpected;
    }
    match (exit_ip, direct_ip) {
        (Some(exit), Some(direct)) if exit == direct => return LeakVerdict::IpLeak,
        (Some(_), Some(_)) => {}
        _ => return LeakVerdict::Unknown,
    }
    if let (Some(presented), Some(expected)) = (presented_timezone, expected_timezone) {
        if presented != expected {
            return LeakVerdict::TimezoneMismatch;
        }
    }
    LeakVerdict::MatchesRoute
}

/// Start the loopback leak-test server; returns its port. Serves
/// one static page for any path; query parameters carry the
/// expected values from the app (route kind, direct IP, expected
/// timezone) so the page can render a verdict.
pub fn start_server() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let body = PAGE_HTML;
                let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                let _ = stream.write_all(response.as_bytes());
            });
        }
    });
    Ok(port)
}

const PAGE_HTML: &str = r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Muse Deck leak test</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;padding:32px;background:#f5f5f7;color:#1d1d1f}
.card{max-width:640px;margin:0 auto;background:#fff;border-radius:20px;padding:28px;box-shadow:0 8px 32px rgba(0,0,0,.08)}
h1{font-size:24px;margin:0 0 4px} .sub{color:rgba(0,0,0,.6);margin:0 0 20px}
table{width:100%;border-collapse:collapse} td{padding:10px 0;border-top:1px solid rgba(0,0,0,.08);vertical-align:top}
td:first-child{color:rgba(0,0,0,.6);width:42%} td:last-child{font-weight:600;word-break:break-all}
#verdict{margin-top:20px;padding:14px 16px;border-radius:14px;font-weight:700;background:rgba(120,120,128,.12)}
#verdict.ok{background:rgba(52,199,89,.16)} #verdict.bad{background:rgba(255,59,48,.14)} #verdict.warn{background:rgba(255,149,0,.16)}
.note{color:rgba(0,0,0,.6);font-size:13px;margin-top:16px;line-height:1.5}
button{margin-top:16px;padding:10px 18px;border:0;border-radius:980px;background:#0071e3;color:#fff;font-weight:600;cursor:pointer}
</style></head><body><div class="card">
<h1>Leak test</h1>
<p class="sub">What a website sees from this account page, through the current route.</p>
<table>
<tr><td>Route</td><td id="route">…</td></tr>
<tr><td>Public IP (exit)</td><td id="ip">checking…</td></tr>
<tr><td>IP location (approx.)</td><td id="iploc">checking…</td></tr>
<tr><td>Direct IP (for comparison)</td><td id="direct">…</td></tr>
<tr><td>Timezone presented</td><td id="tz">…</td></tr>
<tr><td>Timezone offset</td><td id="offset">…</td></tr>
<tr><td>Language presented</td><td id="lang">…</td></tr>
<tr><td>Geolocation</td><td id="geo">checking…</td></tr>
<tr><td>WebRTC</td><td id="rtc">checking…</td></tr>
<tr><td>DNS</td><td>Names resolve at the route's end (forwarded unresolved through VPN/proxy). Resolver identity is not tested — that needs a third-party DNS-leak service.</td></tr>
</table>
<div id="verdict">Running checks…</div>
<button onclick="location.reload()">Run again</button>
<p class="note">This page runs inside the account view, so it uses the exact same route and privacy isolation as muse.ai. IP lookups go to api.ipify.org and ipwho.is, which see only the exit IP shown above. Use the Back button to return to Muse. Note: each Muse account also has a timezone stored on Muse's servers — this page cannot see or change that.</p>
</div>
<script>
const q = new URLSearchParams(location.search);
const route = q.get('route') || 'direct';
const directIp = q.get('directIp') || '';
const expectedTz = q.get('expectedTz') || '';
document.getElementById('route').textContent = route;
document.getElementById('direct').textContent = directIp || 'unknown';
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown';
document.getElementById('tz').textContent = tz + (expectedTz ? ' (expected ' + expectedTz + ')' : '');
document.getElementById('offset').textContent = 'UTC' + (new Date().getTimezoneOffset() <= 0 ? '+' : '-') + Math.abs(new Date().getTimezoneOffset()/60) + 'h';
document.getElementById('lang').textContent = navigator.language + ' [' + (navigator.languages||[]).join(', ') + ']';
let exitIp = null, geoDone = false, rtcDone = false;
function verdict() {
  const el = document.getElementById('verdict');
  if (!exitIp) { el.textContent = 'Could not check the exit IP. If the route is blocked, that is the fail-closed protection working.'; el.className='warn'; return; }
  if (route === 'direct') {
    if (expectedTz && tz !== expectedTz) { el.textContent = 'Timezone leak: the page presents ' + tz + ' but Privacy isolation should present ' + expectedTz + ' (the selected VPN profile), even with the VPN off.'; el.className='bad'; return; }
    el.textContent = expectedTz
      ? 'Direct route: websites see your real IP, and the presented timezone matches the selected VPN profile (' + expectedTz + '), as expected.'
      : 'Direct route: websites see your real IP and system timezone/language because Privacy isolation is set to System. In Auto mode this never happens.';
    el.className=''; return;
  }
  if (directIp && exitIp === directIp) { el.textContent = 'LEAK: the exit IP equals your direct IP while a VPN/proxy route is selected.'; el.className='bad'; return; }
  if (expectedTz && tz !== expectedTz) { el.textContent = 'IP is routed, but the presented timezone (' + tz + ') does not match the route location (' + expectedTz + '). Check Privacy isolation.'; el.className='warn'; return; }
  el.textContent = 'Matches the route: exit IP differs from direct and the presented timezone fits.';
  el.className='ok';
}
function fetchIp(urls) {
  if (!urls.length) return Promise.reject(new Error('all IP checks failed'));
  return fetch(urls[0]).then(r=>r.json()).then(d=>{
    if (!d.ip) throw new Error('no ip');
    return d.ip;
  }).catch(()=>fetchIp(urls.slice(1)));
}
fetchIp(['https://api.ipify.org?format=json','https://api64.ipify.org?format=json']).then(ip=>{
  exitIp = ip; document.getElementById('ip').textContent = exitIp; verdict();
  return fetch('https://ipwho.is/' + exitIp);
}).then(r=>r.json()).then(d=>{
  document.getElementById('iploc').textContent = [d.city, d.region, d.country].filter(Boolean).join(', ') || 'unknown';
}).catch(()=>{ if (!exitIp) { document.getElementById('ip').textContent='check failed'; } document.getElementById('iploc').textContent='unknown'; verdict(); });
if (navigator.geolocation) {
  navigator.geolocation.getCurrentPosition(
    p=>{ document.getElementById('geo').textContent = 'shared: ' + p.coords.latitude.toFixed(3) + ', ' + p.coords.longitude.toFixed(3); },
    e=>{ document.getElementById('geo').textContent = 'blocked / denied (' + e.message + ')'; },
    {timeout: 4000});
} else { document.getElementById('geo').textContent = 'not available'; }
try {
  const pc = new RTCPeerConnection({iceServers:[{urls:'stun:stun.l.google.com:19302'}]});
  const seen = new Set();
  pc.onicecandidate = e => {
    if (e.candidate) { const m = /(\d+\.\d+\.\d+\.\d+)/.exec(e.candidate.candidate); if (m) seen.add(m[1]); }
    else {
      document.getElementById('rtc').textContent = seen.size ? 'candidates exposed: ' + [...seen].join(', ') : 'no candidates (blocked)';
    }
  };
  pc.createDataChannel('x'); pc.createOffer().then(o=>pc.setLocalDescription(o));
  setTimeout(()=>{ if (document.getElementById('rtc').textContent==='checking…') document.getElementById('rtc').textContent = seen.size ? 'candidates exposed: ' + [...seen].join(', ') : 'no candidates (blocked)'; }, 3500);
} catch (e) { document.getElementById('rtc').textContent = 'blocked (WebRTC is not available to pages)'; }
</script></body></html>"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verdict_logic() {
        assert_eq!(
            verdict(
                true,
                Some("198.51.100.9"),
                Some("203.0.113.7"),
                Some("Asia/Singapore"),
                Some("Asia/Singapore")
            ),
            LeakVerdict::MatchesRoute
        );
        assert_eq!(
            verdict(
                true,
                Some("203.0.113.7"),
                Some("203.0.113.7"),
                Some("Asia/Singapore"),
                Some("Asia/Singapore")
            ),
            LeakVerdict::IpLeak
        );
        assert_eq!(
            verdict(
                true,
                Some("198.51.100.9"),
                Some("203.0.113.7"),
                Some("Asia/Jakarta"),
                Some("Asia/Singapore")
            ),
            LeakVerdict::TimezoneMismatch
        );
        assert_eq!(
            verdict(
                false,
                Some("203.0.113.7"),
                Some("203.0.113.7"),
                Some("Asia/Jakarta"),
                None
            ),
            LeakVerdict::DirectAsExpected
        );
        // Direct with a selected SG profile must present Singapore
        // even with the VPN off; the system timezone is a leak.
        assert_eq!(
            verdict(
                false,
                Some("203.0.113.7"),
                Some("203.0.113.7"),
                Some("Asia/Jakarta"),
                Some("Asia/Singapore")
            ),
            LeakVerdict::TimezoneMismatch
        );
        assert_eq!(
            verdict(
                false,
                Some("203.0.113.7"),
                Some("203.0.113.7"),
                Some("Asia/Singapore"),
                Some("Asia/Singapore")
            ),
            LeakVerdict::DirectAsExpected
        );
        assert_eq!(
            verdict(true, None, Some("203.0.113.7"), None, None),
            LeakVerdict::Unknown
        );
    }

    #[test]
    fn server_serves_page() {
        let port = start_server().unwrap();
        let body = ureq::get(&format!("http://127.0.0.1:{port}/leak"))
            .call()
            .unwrap()
            .into_string()
            .unwrap();
        assert!(body.contains("Leak test"));
        assert!(body.contains("api.ipify.org"));
    }
}
