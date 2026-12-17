<p align="center">
  <img src="assets/banner.svg" alt="Muse Deck — many Muse accounts, one window, one-click VPN" width="100%">
</p>

<p align="center">
  <a href="https://github.com/moccalatte/muse-deck/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/moccalatte/muse-deck"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Platforms: Windows, macOS, Linux" src="https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey">
  <img alt="Built with Rust and Tauri" src="https://img.shields.io/badge/built%20with-Rust%20%2B%20Tauri-orange">
</p>

**Muse Deck** keeps several [muse.ai](https://muse.ai) accounts signed in side by side — each in its own isolated browser profile — and routes the whole app through a built-in WireGuard VPN with a single toggle. Only Muse Deck's traffic uses the VPN; your system IP and every other app stay untouched.

It is a native Rust app (Tauri 2 + your OS webview), so the installer is a few megabytes instead of the hundreds an Electron build ships.

<p align="center">
  <img src="assets/screenshot.png" alt="Muse Deck window: account sidebar with the global VPN toggle on the left, account page on the right" width="900">
</p>

## Features

- **Multi-account, truly isolated** — add as many accounts as you like; cookies, storage, and cache never mix between them (WebView2 named profiles on Windows, `WKWebsiteDataStore` on macOS, per-account data directories on Linux). Switching is instant and background accounts stay signed in.
- **One-click built-in VPN** — import a WireGuard `.conf` once, then flip one switch. The VPN is global for the whole app: every account shares the same exit IP, and switching accounts never changes it.
- **Fail-closed, always** — while the VPN connects (or if it drops), account pages are blocked instead of loading on your real IP. "Connected" only appears after the app proves your public IP actually changed through the tunnel.
- **Bring your own VPN** — works with any provider that offers manual WireGuard configs (see the table below). Your config is stored encrypted with your OS keychain and never leaves your machine except to your VPN server.
- **Manual proxy too** — SOCKS5/HTTP proxy route, or plain Direct, with the same fail-closed verification.
- **Lightweight** — Rust core, system webview, no bundled Chromium. Dark/light/auto themes, plain-language UI.
- **Privacy isolation** — account pages present the VPN location's timezone and language (Auto), or your custom choice, instead of your system values. Geolocation is blocked by default (or faked to the VPN city), and WebRTC is blocked so no IP can leak around the route.

## What's new in 0.1.4

- **Privacy isolation (new sidebar section).** A Singapore exit IP no longer sits next to an Asia/Jakarta browser timezone: with **Auto** (the default), account pages present the selected VPN profile's timezone and language — detected from the profile name/endpoint, falling back to UTC when unknown. **Custom** lets you pick any listed timezone/language; **System** turns the spoof off. Geolocation is **blocked by default**, can be faked to the VPN city, or set to System. WebRTC is blocked by default. Changing a setting reloads account pages with the new values.
  - Honest limits: this covers the browser-visible signals (Intl/Date timezone, `navigator.language`, geolocation, WebRTC; on Windows the Accept-Language header too, applied at app start). It cannot change the **timezone stored on your Muse account itself** — change that in each account's Muse settings. Hardware/screen fingerprint signals are deliberately not spoofed: inconsistent values are easier to detect than honest ones.
- **Fixed: reload that silently did nothing.** The toolbar reload now falls back through native reload → JS reload → navigate, and shows a "Reloading…" toast. Ctrl+R / F5 and Alt+←/→ now also work while the account page has focus.
- **Fixed: account page could cover the toolbar or clip the composer.** Account-view bounds are now clamped in Rust inside the window and below the toolbar, and re-measured after resize/maximize/DPI changes, so nav buttons always receive clicks and the page bottom is never cut off. A page-zoom control (− / % / + in the toolbar, Ctrl+±/0) helps the Muse composer fit narrow windows, and the sidebar is denser so it fits a 900×600 window.
- **Audit fixes:** importing the same `.conf` twice is now refused with a clear message; oversized/wrong files are rejected up front; switching VPN profile while connected reconnects in the backend (no caller can forget); the exit IP is re-verified every minute while connected (sleep/resume, silent tunnel death → blocked, never leaked); manual proxy hosts are validated; sign-in popups are clamped to the window.

## What's new in 0.1.3

- **Fixed (again, properly): the import dialog could still extend below the window on Windows**, with its Cancel / Choose .conf buttons unreachable and the body refusing to scroll — windowed or maximized. The dialog layout no longer relies on CSS viewport units or grid centering: it is height-clamped in JS from the measured window size, centers with `margin: auto` inside a scrollable backdrop, and the shell webview is explicitly refit to the window on every resize/DPI change.
- **The import dialog is compact now**: provider, status, and profile name up front; the step-by-step provider guide is collapsed behind "How to get the .conf" and can no longer push the buttons off-screen.
- **Single instance**: launching Muse Deck again focuses the running app instead of opening a second copy that could overwrite your saved profiles/accounts.
- Saved state is harder to lose: unreadable state files now warn loudly instead of silently resetting, and state writes retry on filesystems that refuse rename-over-existing. Diagnostics (click the version note) now include the shell viewport size.

## What's new in 0.1.2

- **Fixed: turning the VPN on could leave the account page stuck on "Preparing your account…" forever** (Windows error `0x8007139F`). Account webviews are no longer recreated when the route changes — account pages now use one fixed local forwarder, and toggling the VPN just flips where that forwarder sends traffic. Pages reload in place; logins survive.
- **Fixed: the import dialog could be cut off** in small windows. Dialogs now cap at the viewport height, scroll their body, and always keep their buttons visible.
- Route errors always come with a working **Try again / Use Direct** exit, and a long "Connecting…" surfaces those actions instead of freezing.
- QUIC/WebRTC UDP is disabled on Windows so account traffic cannot bypass the route.

## What's new in 0.1.1

- **Fixed: dialogs could be covered by the account page** (import, add/rename/delete account) and their buttons were unclickable on Windows. Account views now hide while a dialog is open and come back when it closes.
- **Fixed: a disabled dialog button could stay disabled** in the next dialog.
- Import is more forgiving: the file picker opens in front of the app, errors show inside the dialog, and you can **paste the config text** instead if the picker misbehaves. Configs with Windows line endings (CRLF), a BOM, or inline comments now parse.
- Toasts moved over the sidebar so the account page cannot hide them; Escape closes dialogs; click the version note in the sidebar for copyable diagnostics (safe to share, no keys).

## Download

Grab the installer for your OS from the [latest release](https://github.com/moccalatte/muse-deck/releases/latest):

| OS | File |
| --- | --- |
| Windows 10/11 x64 | `Muse.Deck_<version>_x64-setup.exe` (~5 MB, or the `.msi`) |
| macOS 14+ (Apple Silicon & Intel) | `Muse.Deck_<version>_aarch64.dmg` / `Muse.Deck_<version>_x64.dmg` (~6 MB) |
| Linux x64 | `Muse.Deck_<version>_amd64.deb` (~7 MB) or `.AppImage` (~90 MB, bundles WebKitGTK) |

Verify your download against `SHA256SUMS.txt` in the same release:

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
```

> Installers are not code-signed yet, so Windows SmartScreen / macOS Gatekeeper may warn on first launch. On Windows choose **More info → Run anyway**; on macOS right-click the app and choose **Open**.

## Quick start

1. **Install and open Muse Deck.** Sign in to your first account. Use **+ Add account** for more; each one signs in separately.
2. **Import a VPN profile.** Click **Import .conf**, pick your provider, and follow the short guide shown in the app (details below). You only do this once per location.
3. **Flip the VPN switch.** Status goes `Connecting… → VPN connected`, showing your old IP → new IP. Account pages reload automatically. Flip it off to go back to Direct.

That's it. No system-wide VPN, no admin rights, no TUN adapter.

## VPN providers

WireGuard configs use one standard format — an `[Interface]` section and a `[Peer]` section — so the same importer works for every provider that offers manual WireGuard downloads. Providers differ only in values (DNS, MTU, endpoint, port). **A `.conf` file contains your private key: treat it like a password, never share it or commit it to a repository.**

Verified against each provider's official help pages (December 2026):

| Provider | Manual WireGuard `.conf` | How to get it |
| --- | --- | --- |
| **Windscribe** | ✅ Paid plans | My Account → Config Generator → WireGuard → pick location, port **443** → Download Config. [Guide](https://windscribe.com/knowledge-base/articles/where-do-i-access-my-wireguard-configs) |
| **Surfshark** | ✅ | Account → VPN → Manual setup → WireGuard → generate key pair → Locations → download `.conf`. [Guide](https://support.surfshark.com/hc/en-us/articles/12672238950290-How-to-set-up-WireGuard-on-FRITZ-Box) |
| **NordVPN** | ✅ | Nord Account → NordVPN → Advanced Settings → Set up NordVPN manually → pick a server → WireGuard → Download config. [Guide](https://support.nordvpn.com/hc/en-us/articles/19617516982929-How-to-find-various-server-configuration-files-for-NordVPN) |
| **Mullvad** | ✅ | Log in → WireGuard configuration generator → download. [FAQ](https://mullvad.net/en/help/faq) |
| **Proton VPN** | ✅ (free plan too) | account.protonvpn.com → Downloads → WireGuard configuration → Create → Download. [Guide](https://protonvpn.com/support/wireguard-configurations) |
| **IVPN** | ✅ | Client Area → config generator → download zip, extract the `.conf`. [Guide](https://www.ivpn.net/setup/windows-10-wireguard) |
| **AirVPN** | ✅ | Config Generator → Generate → download/extract the `.conf`. [Guide](https://airvpn.org/ios/wireguard/appstore/) |
| **hide.me** | ✅ | Member Area → WireGuard → Generate keys → choose server → Download. [Guide](https://hide.me/en/help/fritzbox-wireguard-vpn-client-hide-me/) |
| **IPVanish** | ✅ | Account → WireGuard tab → choose location → Generate. [Guide](https://support.ipvanish.com/hc/en-us/articles/32069446435099-WireGuard-Linux-command-line-setup) |
| **PrivadoVPN** | ✅ Premium | Admin area → Dashboard → Manual Configuration → WireGuard → Download. [Guide](https://support.prvd.me/kb/article/1130-how-to-generate-a-wireguard-or-openvpn-configuration-file-for-manual-setups/) |
| **PureVPN** | ✅ | Member Area → Manual Configuration → download, then connect within 30 minutes (configs expire). [Guide](https://support.purevpn.com/mac-manual-/how-to-setup-wireguard-on-mac) |
| **VPN Unlimited** | ✅ | User Office → VPN Unlimited → Manage → Manual Configurations → WireGuard → Generate. [Guide](https://home.kpsl.co/help/manuals/wireguard/mac) |
| **Any other** | ✅ if it offers one | Download a standard WireGuard `.conf` from your provider and import it. |
| **ExpressVPN** | ❌ OpenVPN only | ExpressVPN offers no manual WireGuard configs; WireGuard exists only in its own apps. See below. |
| **Private Internet Access** | ❌ | PIA provides no standalone WireGuard config files. See below. |
| **HMA** | ⚠️ Unverified | We could not verify manual WireGuard downloads from HMA's official pages. If your account offers a `.conf`, import it as "Any other". |

### ExpressVPN / PIA / other OpenVPN-only providers

OpenVPN (`.ovpn`) is a different format and a different engine; Muse Deck does not import it yet — an OpenVPN engine is on the [roadmap](#roadmap). Until then, two honest options:

1. Run your provider's app with **split tunneling** set to route only Muse Deck, and leave Muse Deck itself on **Direct**. Your other apps keep their normal IP.
2. Use a provider from the ✅ list above for the built-in one-click VPN.

## How it works

```
┌──────────────────────── Muse Deck (Rust / Tauri) ───────────────────────┐
│  Shell webview (sidebar, VPN card) — the only webview with IPC access    │
│  Account webviews (muse.ai) — isolated profiles, zero IPC access     │
│      account pages use one fixed local SOCKS5 forwarder; the route     │
│      switch flips its upstream, webviews are never recreated:           │
│        Direct ─► forwarder ─────────────► your normal connection       │
│        VPN ────► forwarder ─► wireproxy (userspace WireGuard) ─► 🌐     │
│        Manual ─► forwarder ─────────────► your SOCKS5/HTTP proxy       │
└──────────────────────────────────────────────────────────────────────────┘
```

- The tunnel engine is [wireproxy](https://github.com/windtf/wireproxy) (ISC-licensed, userspace WireGuard), pinned to a specific version and SHA-256-verified at build time, bundled as a sidecar. It binds SOCKS5 to `127.0.0.1` on a random port — nothing is exposed to your network.
- Toggling the route first sets the forwarder to **Blocked** (every connection refused, live connections aborted, pages hidden), brings the tunnel up, waits for its health check, and probes the public IP **through** the tunnel. Only after the IP is proven changed does the forwarder switch upstream and pages reload. If anything fails, pages stay blocked with a plain-language reason and a Try again / Use Direct exit. Domain names are forwarded unresolved through the VPN/manual proxy, so DNS does not leak locally; UDP/QUIC is refused/disabled so it cannot bypass the route.
- Imported configs are parsed strictly (attribute whitelist; script/routing keys like `PostUp` are rejected) and stored AES-256-GCM-encrypted with a key in your OS keychain. The private key never reaches the frontend, logs, or this repo.
- Public-IP checks go to small echo services (api.ipify.org and fallbacks), never to muse.ai.

## Build from source

Requirements: Rust (stable), Node.js 20+, and the [Tauri system dependencies](https://v2.tauri.app/start/prerequisites/) for your OS.

```bash
git clone https://github.com/moccalatte/muse-deck.git
cd muse-deck
npm install
npm run fetch:wireproxy   # pinned + SHA-256-verified tunnel engine
npm run tauri dev         # run in development
npm run tauri build       # build installers for your OS
```

Tests:

```bash
cargo test --manifest-path src-tauri/Cargo.toml
npm run typecheck
```

## Roadmap

- Android version
- OpenVPN engine (ExpressVPN, PIA, and other `.ovpn` providers)
- SSH tunnel route
- Update notifications from GitHub Releases
- Code-signed installers

## FAQ

**Does the VPN change my whole computer's IP?**
No. Only Muse Deck's own traffic goes through the tunnel. Browsers and other apps keep your normal IP.

**Is the VPN per account?**
No — one global switch for the whole app, by design. Every account shares the exit IP; switching accounts never changes it.

**What happens if the VPN drops mid-session?**
Account traffic is blocked immediately (fail-closed) with a banner explaining why. Reconnect or switch to Direct; nothing silently falls back to your real IP.

**My network blocks UDP. Will it work?**
WireGuard runs over UDP. If your network blocks UDP entirely, the tunnel will fail to connect and the app will say so while keeping traffic blocked. Try a config on port 443 (Windscribe offers this), another network, or the manual proxy route.

**Why does Muse still guess my real city?**
Two signals can give you away, and Muse Deck handles one of them. The browser signals (timezone, language, geolocation, WebRTC) are covered by Privacy isolation above. The other is the timezone/locale stored on your Muse account on Muse's servers — no app can change that for you. Open each account's Muse settings and set its timezone to match your VPN location (or wherever you want to appear). Also note: anything you told Muse in chat is in its memory regardless of IP or timezone.

**Google sign-in inside the app?**
Sign-in popups open in the same isolated profile as the account. If a provider ever refuses sign-in inside a webview, use Muse's email sign-in instead.

**Do you collect telemetry?**
No. No analytics, no accounts, no servers of ours. The only outbound calls are muse.ai itself, your VPN server, and the public-IP echo check.

## Disclaimer

Muse Deck is an independent open-source tool. It is not affiliated with Meta, Muse, Gebang Studio, or any VPN provider named here. You need your own Muse account(s) and your own VPN subscription; use them within each service's terms.

## License

[MIT](LICENSE) © Muse Deck contributors. The bundled wireproxy binary is ISC-licensed by its authors.
