<p align="center">
  <img src="assets/banner.svg" alt="Muse Deck — many Muse accounts, one window, one-click VPN" width="100%">
</p>

<p align="center">
  <a href="https://github.com/moccalatte/muse-deck/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/moccalatte/muse-deck"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Platforms: Windows, macOS, Linux, Android" src="https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-lightgrey">
  <a href="https://github.com/moccalatte/muse-deck/releases"><img alt="Total downloads" src="https://img.shields.io/github/downloads/moccalatte/muse-deck/total?style=flat-square"></a>
</p>

**Muse Deck** keeps several [muse.ai](https://muse.ai) accounts signed in side by side, each in its own isolated profile (logins never mix), and routes the whole app through a built-in VPN with one switch. Only Muse Deck uses the VPN — your other apps and your system IP stay untouched.

<p align="center">
  <img src="assets/screenshot.png" alt="Muse Deck window: account sidebar with the global VPN toggle on the left, account page on the right" width="900">
</p>

## Download

Everything is in this one repository's
[releases](https://github.com/moccalatte/muse-deck/releases/latest) —
desktop and Android, same page:

| Your device | File to download |
| --- | --- |
| Windows 10/11 | `Muse.Deck_<version>_x64-setup.exe` |
| macOS 14+ | `Muse.Deck_<version>_aarch64.dmg` (Apple Silicon) or `_x64.dmg` (Intel) |
| Linux x64 | `Muse.Deck_<version>_amd64.deb` or `.AppImage` |
| Android 8.0+ | `MuseDeck-<version>-android.apk` |

Installers are not code-signed yet, so your OS may warn once:
Windows **More info → Run anyway**, macOS right-click → **Open**,
Android allow your browser to install apps when asked (normal
for APKs outside the Play Store; you can turn it off again in
Settings → Apps → Special access → Install unknown apps).
Installing over an older version keeps your accounts.

> **Android, one-time:** the signing key changed after v0.2.4.
> v0.2.4 installs normally, but the next Android release (v0.2.5+)
> will not install over it — uninstall Muse Deck once, install
> the new APK, sign in again. After that, updates are normal.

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

Each account row is small on purpose: avatar, name, a status
line (**Signed in / Not signed in**), a green **On/Off** switch
(**On** = awake, **Off** = sleeping to save RAM, login kept),
and a **…** menu (E-mail autofill, Cookie, Rename, Delete).

## Features

- **Multi-account, truly isolated** — cookies and storage never
  mix between accounts; switching is instant.
- **One-click built-in VPN** (WireGuard, the standard modern VPN
  protocol) — one switch for the whole app, every account shares
  the same exit IP. Configs are stored encrypted in your OS
  keychain and never leave your device except to your VPN server.
- **Fail-closed** — while connecting or after a drop, pages stay
  blocked until the app proves your public IP really changed.
  Nothing silently falls back to your real IP.
- **Privacy isolation** — pages see the VPN location's timezone
  and language instead of your system's; geolocation is blocked
  by default and WebRTC (a browser feature that can leak your
  real IP) is blocked, even while the microphone is in use.
  Microphone/camera ask first, per account.
- **Other routes (optional)** — manual SOCKS5/HTTP proxy, a
  VLESS/VMess link, or an SSH tunnel to your own VPS, tucked
  under **Other route options** with the same protection.
  WireGuard stays the simple default.
- **Comforts** — sleep accounts to save RAM, sign-in e-mail
  autofill (never a stored password), optional session-cookie
  import, custom download folder, notifications for app events
  (never chat content), encrypted backup, optional app lock,
  tray + VPN hotkey, update check with **Skip this version**,
  built-in leak test, dark/light themes.

## Guides

- [VPN providers: where to get a `.conf`](docs/vpn-providers.md)
  — including why ExpressVPN/PIA (OpenVPN-only) are not supported
  yet and the split-tunneling workaround.
- [Relay on your own VPS](docs/relay-vps.md) — one command on a
  server you rent (pick the country) installs a relay and prints
  a config to import; no VPN subscription needed.
- [Relay in an agent container](docs/relay-container.md) — when
  you only have a container, not a full server: what can work,
  and when it honestly cannot.
- Release history: [CHANGELOG](CHANGELOG.md).

## FAQ

**Does the VPN change my whole computer's IP?**
No. Only Muse Deck's traffic uses it.

**Is the VPN per account?**
No — one switch for the whole app, by design.

**The VPN dropped. Did my real IP leak?**
No. Pages block immediately and the app reconnects a few times,
still blocked, or shows a plain-language error with
Try again / Use Direct.

**My profile says "Needs re-import".**
Profiles stored by v0.1.4 or older used a key that did not
survive restarts. Click **Re-import .conf**, pick the same file
once; from v0.1.5 on it sticks.

**Muse still guesses my real city.**
Muse Deck covers browser signals (timezone, language,
geolocation, WebRTC). The timezone stored on your Muse account
itself lives on Muse's servers — set it in each account's Muse
settings. Anything you told Muse in chat is remembered
regardless of IP.

**Windows says the installer is unrecognized.**
Installers are not code-signed yet. Verify the file against
`SHA256SUMS.txt` in the release, then **More info → Run anyway**.

**My network blocks UDP.**
WireGuard needs UDP. Try a config on port 443 (Windscribe offers
this), another network, or the manual proxy route.

**Google sign-in inside the app?**
Sign-in popups open in the account's own profile. If a provider
refuses sign-in inside a webview, use Muse's e-mail sign-in.

**Where is my per-account quota/credits?**
Muse offers no supported way for other apps to read it, so Muse
Deck shows session status and last-active time instead of
inventing numbers.

**Are Muse artifacts safe inside Muse Deck?**
Yes — they render inside the account's isolated view under the
same route and isolation; they cannot reach other accounts or
the app's controls. A link that opens a non-Muse site goes to
your system browser, outside the VPN route, like any browser.

**The window failed to start. Where do I look?**
`startup-error.txt` in the app data folder (the app points at
it). It contains no account data or secrets.

## Privacy & security

No telemetry, no analytics, no servers of ours. The only
outbound calls are muse.ai itself, your VPN server, and a
public-IP check. Your VPN config, links, and cookies are stored
encrypted on your device and never sent anywhere else.

## Build from source

Desktop: Rust (stable) + Node.js 20+ +
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
git clone https://github.com/moccalatte/muse-deck.git
cd muse-deck
npm install
npm run fetch:engines   # pinned, checksum-verified VPN engines
npm run tauri dev
```

Android: `cd android && ./gradlew assembleDebug` (JDK 17 +
Android SDK 35). Release signing comes only from CI secrets.

## Disclaimer

Muse Deck is an independent open-source tool, not affiliated
with Meta, Muse, or any VPN provider named here. You need your
own Muse account(s) and VPN subscription; use them within each
service's terms.

## License

[MIT](LICENSE). Bundled engines: wireproxy (ISC) and Xray core
(MPL-2.0), pinned and checksum-verified at build time.

---

## Bahasa Indonesia (ringkas)

**Muse Deck** menyimpan beberapa akun [muse.ai](https://muse.ai)
sekaligus — tiap akun terpisah total, login tidak tercampur — dan
seluruh aplikasi lewat VPN bawaan dengan satu saklar. Hanya Muse
Deck yang memakai VPN; aplikasi lain dan IP sistemmu tidak berubah.

**Unduh** semua dari satu halaman
[rilis](https://github.com/moccalatte/muse-deck/releases/latest):
Windows `…_x64-setup.exe`, macOS `….dmg`, Linux `.deb`/`.AppImage`,
Android `MuseDeck-<versi>-android.apk`. Installer belum
ditandatangani resmi, jadi OS mungkin memperingatkan sekali:
Windows **More info → Run anyway**, macOS klik kanan → **Open**,
Android izinkan browser memasang aplikasi saat diminta.
Khusus Android: kunci tanda tangan berganti sesudah v0.2.4 —
rilis berikutnya perlu copot aplikasi sekali lalu pasang lagi
(login ulang), sesudah itu pembaruan normal.

**Cara pakai:** 1) Pasang dan buka, pilih bahasa, ikuti tur
singkat. 2) Masuk akun pertama, **+ Tambah akun** untuk akun
lainnya. 3) **Impor .conf** — file kecil dari penyedia VPN-mu
(perlakukan seperti password); panduan per penyedia ada di
[dokumen provider](docs/vpn-providers.md), Proton VPN gratis
bisa. 4) Nyalakan saklar VPN, tunggu **VPN terhubung** dengan IP
lama → IP baru. 5) Selesai — kalau VPN putus, halaman diblokir
(bukan bocor ke IP asli) dan aplikasi menyambung lagi sendiri.

Tiap baris akun kecil: avatar, nama, status (**Sudah login /
Belum login**), switch hijau **On/Off** (On = bangun, Off =
tidur hemat RAM, login tetap tersimpan), dan menu **…** (Email,
Cookie, Ganti nama, Hapus). Panduan lain:
[relay di VPS sendiri](docs/relay-vps.md),
[relay di container agent](docs/relay-container.md),
riwayat rilis di [CHANGELOG](CHANGELOG.md).

**Privasi:** tanpa telemetri/analitik, tanpa server kami. Yang
keluar hanya muse.ai, server VPN-mu, dan cek IP publik. Config
VPN tersimpan terenkripsi di perangkatmu.
