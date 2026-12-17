# Blueprint — Muse Deck

## Architecture

```
┌──────────────────────── Muse Deck (Rust / Tauri 2) ─────────────────────┐
│  Shell webview (local UI: sidebar + route card) — only IPC-capable view │
│  Account child webviews (muse.ai) — no Tauri IPC capability at all   │
│    isolation: profile_identifier (Windows/macOS) / data_directory (Linux)│
│    proxy: WebviewBuilder::proxy_url, set at creation time               │
│  Store: state.json (metadata) + vault.json (AES-256-GCM, key in OS      │
│         keychain via `keyring`; plaintext fallback is flagged loudly)   │
│  Route state machine (route.rs) + serialized, generation-checked apply  │
│  Tunnel manager ── spawn ──► wireproxy sidecar (userspace WireGuard)    │
│                                 ├─ SOCKS5 127.0.0.1:<random port>        │
│                                 └─ health 127.0.0.1:<port>/readyz        │
└──────────────────────────────────────────────────────────────────────────┘
Frontend: vanilla TypeScript + Vite, no framework. It never receives
private keys, config contents, or proxy passwords.
```

Key modules (`src-tauri/src/`):

- `wgconf.rs` — strict `.conf` parser (attribute whitelist, rejects
  `PostUp`/`Table`/etc., validates base64 32-byte keys, endpoints, CIDRs)
  and wireproxy config generator. Pure and unit-tested, with fixtures
  shaped like Windscribe/Surfshark/NordVPN/Mullvad/Proton configs.
- `route.rs` — pure route state machine. `Connected` is reachable only
  via `Verified` from `Connecting`; a stale `Verified` never unblocks.
- `store.rs` — atomic JSON writes, corrupt-file backup, vault encryption.
- `tunnel.rs` — sidecar lifecycle; runtime config written 0600 and deleted
  on stop; waits for `/readyz` (real pong through the tunnel).
- `ip.rs` — public-IP probing direct or through a proxy (ureq).
- `lib.rs` — window/webview management, commands, route application,
  tunnel monitor, navigation/download/permission policy.

## Why recreating webviews on toggle

Tauri/wry sets a webview's proxy at creation time; there is no supported
dynamic proxy switch. So a route change destroys account webviews and
recreates them with the new proxy. Profiles are persistent, so logins
survive; the last URL per account is restored. This also gives a clean
fail-closed block: while no account webview exists, no account traffic
can flow on any route.

## Route change sequence (fail-closed)

1. Persist the desired route (startup must restore and block on it).
2. Phase → Connecting; destroy account webviews (block).
3. VPN: probe direct IP baseline → start wireproxy → wait `/readyz` →
   probe public IP through the SOCKS5 → IP must differ from direct.
   Manual proxy: probe through the proxy, same proof.
   Direct: stop tunnel, probe direct IP.
4. Success → phase Connected/Off, recreate account webviews behind the
   verified proxy. Failure → phase Failed, webviews stay destroyed,
   plain-language reason, Retry / Use Direct actions.
5. Monitor thread checks tunnel health every 2s; 3 consecutive failures
   → destroy webviews, phase Failed, banner. Drafts in pages are lost on
   tunnel death by design — leaking would be worse; the banner says why.

Rapid toggles are serialized on a lock and generation-checked: a
superseded attempt stops its tunnel and never unblocks traffic.

## Webview policy

- Navigation allowlist: `muse.ai` (+ subdomains) and identity-provider
  hosts (Google, Facebook, Apple, Microsoft, Meta, Instagram). Everything
  else opens in the system browser.
- `window.open` popups to allowed hosts become a real window sharing the
  account's profile and proxy; navigating to muse.ai closes it and
  reloads the account.
- Downloads go to the OS Downloads folder with sanitized, de-duplicated
  filenames. Permissions are denied by default.
- Capabilities: `capabilities/default.json` grants IPC to the `shell`
  webview only. Account webviews match no capability and cannot call
  Tauri commands.

## Security notes

- Private keys exist only in: the user's `.conf`, the encrypted vault,
  the wireproxy runtime config (0600, deleted on stop), and Rust memory.
  Never in the frontend, logs, or git.
- SOCKS5 and health endpoints bind `127.0.0.1` on random ports.
- wireproxy is pinned (v1.1.3) and SHA-256-verified in
  `scripts/fetch-wireproxy.mjs`; the binary is gitignored and bundled as
  a Tauri sidecar (`externalBin`).
- Names are sanitized against path traversal and control characters.

## Build & release

- CI (`.github/workflows/ci.yml`): typecheck + frontend build, `cargo
  test`, and installer builds on Windows/macOS/Linux.
- Release (`.github/workflows/release.yml`): pushing a `v*` tag builds
  installers on all three OSes and publishes a GitHub Release with the
  assets plus `SHA256SUMS.txt`.
- macOS minimum 14.0 (required for webview proxy support); the
  `macos-proxy` Tauri feature is enabled for macOS targets only.

## Known limits

- Manual proxy authentication may be ignored by some system webviews
  (WebView2/WKWebView proxy auth support is limited); the UI warns.
- Google sign-in inside webviews is not guaranteed by Google; email
  sign-in is the fallback.
- Installers are unsigned in v0.1.
