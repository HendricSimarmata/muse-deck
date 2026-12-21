<p align="center">
  <img src="assets/banner.svg" alt="Muse Deck — many Muse accounts, one window, one-click VPN" width="100%">
</p>

<p align="center">
  <a href="https://github.com/moccalatte/muse-deck/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/moccalatte/muse-deck"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Platforms: Windows, macOS, Linux, Android" src="https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-lightgrey">
  <a href="https://github.com/moccalatte/muse-deck/releases"><img alt="Total downloads" src="https://img.shields.io/github/downloads/moccalatte/muse-deck/total?style=flat-square"></a>
</p>

**Muse Deck** keeps several [muse.ai](https://muse.ai) accounts
signed in side by side, each in its own isolated profile (logins never
mix), and routes the whole app through a built-in VPN with one switch.
Only Muse Deck uses the VPN — your other apps and your system IP stay
untouched.

<p align="center">
  <img src="assets/screenshot.png" alt="Muse Deck window: ultra-compact account column with the global VPN toggle on the left, account page on the right" width="900">
</p>

## Download

One release page for every platform, with one `SHA256SUMS.txt`:
[github.com/moccalatte/muse-deck/releases/latest](https://github.com/moccalatte/muse-deck/releases/latest)

| Your device | File to download |
| --- | --- |
| Windows 10/11 | `Muse.Deck_<version>_x64-setup.exe` |
| macOS 14+ | `Muse.Deck_<version>_aarch64.dmg` (Apple Silicon) or `_x64.dmg` (Intel) |
| Linux x64 | `Muse.Deck_<version>_amd64.deb` or `.AppImage` |
| Android 8.0+ | `MuseDeck-<version>-android.apk` |

Installers are not code-signed yet, so your OS may warn once:
Windows **More info → Run anyway**, macOS right-click → **Open**,
Android allow your browser to install apps when asked. Installing
over an older version keeps your accounts.

On Android, Play Protect will warn because the APK is not from the
Play Store — that is normal for every sideloaded APK. Download only
from this repository's releases page, and check the file against
`SHA256SUMS.txt` if you want proof it is the real one.

## How to use (5 steps)

1. **Install and open Muse Deck.** Pick your language
   (English / Bahasa Indonesia) and follow the short tour.
2. **Add your accounts.** Sign in to the first one, then
   **+ Add account** for each extra account. Every account signs
   in separately and stays signed in. Click an account to switch;
   `Ctrl+1`…`Ctrl+9` also works.
3. **Import a VPN profile.** A VPN profile is a small `.conf`
   file from your VPN provider (it holds the keys to that VPN
   server — treat it like a password). Click **Import .conf**,
   pick your provider, follow the in-app guide. Once per
   location. Works with Windscribe, Surfshark, NordVPN, Mullvad,
   Proton VPN (free works), and more —
   [full provider list](docs/vpn-providers.md).
4. **Flip the VPN switch on.** Wait for **VPN connected** with
   your old IP → new IP. Account pages reload by themselves.
   Flip it off to go back to your normal connection.
5. **Done.** If the VPN ever drops, pages are blocked instead of
   loading on your real IP — the app reconnects by itself or
   tells you plainly what happened.

## Features

- **Multi-account, truly isolated** — cookies and storage never
  mix between accounts; switching is instant. Sleep accounts you
  are not using to save RAM; the login is kept.
- **Ultra-compact account column** — search, filter
  (All / Active / Sleep / Pinned), sort, pin favourites to the
  top, **Sleep idle accounts**, bulk sleep/wake. On desktop the
  column hides behind the ☰ button and the window can shrink to
  phone width; on Android the account hub is a full screen with
  search and fast-scroll.
- **Agent radar + decision inbox** — a coloured dot per account
  shows its state (working, done, waiting for your approval, or
  *possibly stuck* — a suspicion, not a verdict). The 🔔 inbox
  collects accounts that need you and jumps to them; approvals
  are only ever clicked by you, on the account page itself.
- **One-click built-in VPN** (WireGuard) — one switch for the
  whole app, every account shares the same exit IP. Configs are
  stored encrypted and never leave your device except to your
  VPN server.
- **Fail-closed** — while connecting or after a drop, pages stay
  blocked until the app proves your public IP really changed.
  Nothing silently falls back to your real IP.
- **Privacy isolation** — pages see the VPN location's timezone
  and language instead of your system's, even before the VPN
  connects. Geolocation is blocked by default; WebRTC (which can
  leak your real IP) is blocked, even while the microphone is
  in use. Microphone/camera ask first, per account.
- **Downloads that just work** — photos, videos, artifacts and
  files keep their real name and extension (never
  `download.bin`, never silently overwriting). On Android,
  long-press media to save or share; photos and videos land in
  the Gallery.
- **Other routes (optional)** — manual SOCKS5/HTTP proxy, a
  VLESS/VMess link, or an SSH tunnel to your own VPS, under
  **Other route options** with the same protection. WireGuard
  stays the simple default.
- **Folders + projects** — group accounts into collapsible
  folders, and keep side chats in projects on their own full
  page (its own menu entry / tab, with its own search). Start a
  **new side chat** from a project: pick the account, send your
  first message, and the chat is filed into the project by
  itself — no link to copy (pasting a muse.ai link still
  works). Clicking a saved chat wakes its account and opens the
  chat there.
- **Comforts** — sign-in e-mail autofill (never a stored
  password), optional session-cookie import, custom download
  folder, notifications with sound on by default, encrypted
  backup, optional app lock, tray + VPN hotkey, in-app update
  download with checksum verification, built-in leak test,
  dark/light themes, English / Bahasa Indonesia UI.

## Guides

- [VPN providers: where to get a `.conf`](docs/vpn-providers.md)
  — including why ExpressVPN/PIA (OpenVPN-only) are not supported
  yet and the split-tunneling workaround.
- [Relay on your own VPS](docs/relay-vps.md) — one command on a
  server you rent installs a relay and prints a config to
  import; no VPN subscription needed.
- [Relay in an agent container](docs/relay-container.md) — when
  you only have a container, not a full server.
- Release history: [CHANGELOG](CHANGELOG.md).

## FAQ

**Muse says I am in the wrong country / timezone.**
Your Muse account also stores its own timezone on Muse's side.
Tell that Muse "change my timezone to Asia/Tokyo" (your VPN
country), once per account. Muse Deck already makes the browser
report the VPN location.

**How do I save a photo, video or file Muse made?**
Tap Muse's download button, or long-press the photo/video
(Android) → **Save to phone** / **Save, then share…**. Photos go
to the Gallery (Pictures/Muse Deck), videos to the Gallery
(Movies/Muse Deck), other files to Downloads. If a download is
ever hard to reach, ask Muse to send a download link, or share
the file to Google Drive from **Settings → Downloads**.

**My VPN provider is ExpressVPN / PIA.**
They only offer OpenVPN configs, which Muse Deck cannot import
yet. Use their app with split tunneling for Muse Deck, or pick
a provider from the [list](docs/vpn-providers.md) — Proton VPN
free works.

**Does the VPN change my whole computer's IP?**
No. Only Muse Deck's traffic uses it. Other apps, your browser
and your system IP are untouched. On Android, only Muse Deck
enters the tunnel — but Android allows one active VPN at a
time, so it replaces your VPN app while it is on.

**Is my `.conf` file safe?**
It is stored encrypted (OS keychain on desktop, Android
Keystore on phone), never shown in the app, never logged, and
only used to connect to your VPN server. Treat the file itself
like a password and never send it to anyone.

## Privacy & security

No telemetry, no analytics, no account with us. Your Muse
logins live in each account's isolated profile on your device.
The only network calls Muse Deck itself makes are your VPN
tunnel, an exit-IP check, and an update check against GitHub
Releases (which you can turn off).

## Build from source

Desktop is Tauri 2 (Rust core, system webview); Android is
Kotlin in [`android/`](android/). See `docs/BLUEPRINT.md` for
the architecture and `AGENTS.md` for the hard rules.

## Disclaimer

Muse Deck is an independent open-source project, not affiliated
with Meta. Use it in line with the terms of the services you
access through it.

## License

[MIT](LICENSE)
