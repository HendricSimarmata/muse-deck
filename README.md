<p align="center">
  <img src="assets/banner.svg" alt="Muse Deck — many Muse accounts, one window, one-click VPN" width="100%">
</p>

<p align="center">
  <a href="https://github.com/moccalatte/muse-deck/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/moccalatte/muse-deck"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Platforms: Windows, macOS, Linux, Android" src="https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-lightgrey">
  <img alt="Built with Rust and Tauri" src="https://img.shields.io/badge/built%20with-Rust%20%2B%20Tauri-orange">
  <a href="https://github.com/moccalatte/muse-deck/releases"><img alt="Total downloads" src="https://img.shields.io/github/downloads/moccalatte/muse-deck/total?style=flat-square"></a>
</p>

**Muse Deck** keeps several [muse.ai](https://muse.ai) accounts signed in side by side — each in its own isolated browser profile — and routes the whole app through a built-in WireGuard VPN with a single toggle. Only Muse Deck's traffic uses the VPN; your system IP and every other app stay untouched.

It is a native Rust app (Tauri 2 + your OS webview), so the installer is a few megabytes instead of the hundreds an Electron build ships.

<p align="center">
  <img src="assets/screenshot.png" alt="Muse Deck window: account sidebar with the global VPN toggle on the left, account page on the right" width="900">
</p>

## Features

- **Multi-account, truly isolated** — add as many accounts as you like; cookies, storage, and cache never mix between them (WebView2 named profiles on Windows, `WKWebsiteDataStore` on macOS, per-account data directories on Linux). Switching is instant and background accounts stay signed in.
- **One-click built-in VPN** — import a WireGuard `.conf` once, then flip one switch. The VPN is global for the whole app: every account shares the same exit IP, and switching accounts never changes it.
- **Fail-closed, always** — while the VPN connects (or if it drops), account pages are blocked instead of loading on your real IP. "Connected" only appears after the app proves your public IP actually changed through the tunnel. A confirmed drop auto-reconnects a few times with backoff, still blocked throughout.
- **Bring your own VPN** — works with any provider that offers manual WireGuard configs (see the table below), including Proton VPN Free. Your config is stored encrypted with your OS keychain and never leaves your machine except to your VPN server.
- **Privacy isolation** — account pages present the VPN location's timezone and language (Auto), or your custom choice, instead of your system values. Geolocation is blocked by default (or faked to the VPN city), and WebRTC is blocked so no IP can leak around the route.
- **Manual proxy too** — SOCKS5/HTTP proxy route, or plain Direct, with the same fail-closed verification.
- **Other route options (optional)** — collapsed under the Internet route card so WireGuard stays the clear default: paste a **VLESS/VMess link** (TCP/WebSocket + TLS, REALITY, or no TLS) run by the bundled, checksum-verified Xray core, or open an **SSH tunnel to your own VPS** (password or key file, host-key fingerprint remembered on first connect and a changed key blocks the route). Links and logins are stored encrypted; both routes get the same fail-closed IP proof, isolation, and leak test as WireGuard.
- **Sleep accounts to save RAM** — each account row has an **On/Off** switch (green = On/awake); **Off** closes an account's webview and frees its memory (measured: a whole web process, hundreds of MB, disappears); the login stays in its isolated profile, **On** (or clicking the account) reopens it through the same route and isolation with no sign-in again. Sleeping survives restarts. Each account also shows a small **Signed in / Not signed in / Not opened yet** status, honestly derived from the last page seen — Muse Deck cannot verify a session without opening the account.
- **Account comforts** — one compact account list (avatar, name, small status, On/Off switch, "…" menu for E-mail/Cookie/Rename/Delete), a tidy-up view that flags possible duplicates and accounts that may need sign-in (a guess from the last page seen — Muse offers no stable quota/credits API for other apps, so no invented numbers; session status and last-active time are shown instead), per-account sign-in e-mail autofill (e-mail field only, never a stored Muse password), optional import of your own session cookie (encrypted per account, injected only there, deletable any time — treat it like the account key it is), Ctrl+1…9 / Ctrl+Tab account switching, a custom download folder, and system notifications with optional sound for app events (route drop/reconnect, update available, download finished — never chat content).
- **Update card with a memory** — Download / Later / **Skip this version**; a skipped release stays quiet, the next one is offered again, and a manual check always answers. Startup panel/webview failures are written to `startup-error.txt` in the app data folder, and the UI points at that file.
- **Built-in leak test** — one click opens a test page inside the account pane (same route, same isolation) showing exit IP + approximate location, presented timezone/language, geolocation and WebRTC status, with a plain verdict against the selected profile.
- **Encrypted backup** — export accounts, VPN profiles and settings to one password-encrypted file (Argon2id + AES-256-GCM) and import it on another machine. Muse sign-in sessions are not included; you sign in again after importing.
- **Optional app lock** — password/PIN lock (off by default) with auto-lock after idle, lock hotkey, escalating delays after wrong attempts, and account traffic blocked while locked. No recovery: forgetting it means resetting app data.
- **Tray, hotkey, update check** — tray menu with route status, global hotkey to toggle the VPN (default Ctrl+Alt+V, changeable/off), optional close-to-tray, and a polite update check against GitHub Releases that never downloads anything by itself.
- **Comfortable window** — page zoom (− / % / +, Ctrl+±/0) so the Muse composer fits narrow windows, reload/back/forward/home that work from toolbar and keyboard, dark/light/auto themes, plain-language UI.
- **Lightweight** — Rust core, system webview, no bundled Chromium; installers grew in v0.1.8 because the optional Xray core is bundled (tens of MB); the app itself stays a native Rust binary with no bundled Chromium.

Release history lives in the [CHANGELOG](CHANGELOG.md).

## Download

Grab the installer for your OS from the [latest release](https://github.com/moccalatte/muse-deck/releases/latest):

| OS | File |
| --- | --- |
| Windows 10/11 x64 | `Muse.Deck_<version>_x64-setup.exe` (or the `.msi`) |
| macOS 14+ (Apple Silicon & Intel) | `Muse.Deck_<version>_aarch64.dmg` / `Muse.Deck_<version>_x64.dmg` |
| Linux x64 | `Muse.Deck_<version>_amd64.deb` or `.AppImage` (bundles WebKitGTK) |
| Android 8.0+ (phone/tablet) | `MuseDeck-<version>-android.apk` (in the same release) |

Everything — desktop installers and the Android APK — is in this
one repository's releases. There is no separate Android download
page to hunt for.

Verify your download against `SHA256SUMS.txt` in the same release:

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
```

> Installers are not code-signed yet, so Windows SmartScreen / macOS Gatekeeper may warn on first launch. On Windows choose **More info → Run anyway**; on macOS right-click the app and choose **Open**. Installing over an older version keeps your accounts and profiles — on Windows the installer closes a running Muse Deck (including its tray icon and VPN engine) by itself, so you do not need to quit the app first.

### Install the Android APK (step by step)

1. On your phone, open the
   [latest release](https://github.com/moccalatte/muse-deck/releases/latest)
   and download `MuseDeck-<version>-android.apk`.
2. Tap the downloaded file. Android will ask whether your browser
   (or Files app) may install apps — choose **Allow** for that app
   only. This is normal for any APK installed outside the Play
   Store; you can turn the permission off again afterwards in
   Android Settings → Apps → Special access → Install unknown apps.
3. Tap **Install**, then **Open**. Pick your language, follow the
   short tour, sign in, import a WireGuard `.conf`, flip the VPN
   switch. Android asks once for VPN permission — that is the
   built-in tunnel; only Muse Deck's own traffic uses it, your
   other apps keep their normal IP.
4. Updating: download the newer APK from the same page and install
   it over the old one; accounts and profiles stay.

> **One-time signing change (please read):** the Android signing
> key changed after v0.2.4. The v0.2.4 APK installs normally, but
> the **next** Android release is signed with the new key, so
> Android will refuse to install it over v0.2.4 ("app not
> installed" / signature mismatch). Uninstall Muse Deck once,
> then install the new APK — you will sign in to your accounts
> again. After that one time, updates install over the old
> version as usual.

### Pasang APK Android (langkah demi langkah)

1. Di HP, buka
   [rilis terbaru](https://github.com/moccalatte/muse-deck/releases/latest)
   lalu unduh `MuseDeck-<versi>-android.apk`.
2. Ketuk file hasil unduhan. Android akan bertanya apakah browser
   (atau aplikasi Files) boleh memasang aplikasi — pilih
   **Izinkan/Allow** untuk aplikasi itu saja. Ini normal untuk APK
   di luar Play Store; izinnya bisa dimatikan lagi sesudahnya di
   Pengaturan Android → Aplikasi → Akses khusus → Instal aplikasi
   tidak dikenal.
3. Ketuk **Install**, lalu **Open/Buka**. Pilih bahasa, ikuti tur
   singkatnya, masuk akun, impor `.conf` WireGuard, nyalakan
   saklar VPN. Android meminta izin VPN sekali — itu tunnel
   bawaannya; hanya trafik Muse Deck yang memakainya, aplikasi
   lain tetap IP biasa.
4. Memperbarui: unduh APK yang lebih baru dari halaman yang sama
   dan pasang menimpa yang lama; akun dan profil tetap ada.

> **Perubahan tanda tangan sekali saja (tolong dibaca):** kunci
> tanda tangan Android berganti sesudah v0.2.4. APK v0.2.4 terpasang
> normal, tetapi rilis Android **berikutnya** ditandatangani kunci
> baru, jadi Android menolak memasangnya menimpa v0.2.4 ("aplikasi
> tidak terpasang" / tanda tangan tidak cocok). Copot Muse Deck
> sekali, lalu pasang APK barunya — kamu masuk akun lagi. Sesudah
> sekali itu, pembaruan terpasang menimpa seperti biasa.

## Quick start

1. **Install and open Muse Deck.** Sign in to your first account. Use **+ Add account** for more; each one signs in separately.
2. **Import a VPN profile.** Click **Import .conf**, pick your provider, and follow the short guide shown in the app (details below). You only do this once per location.
3. **Flip the VPN switch.** Status goes `Connecting… → VPN connected`, showing your old IP → new IP. Account pages reload automatically. Flip it off to go back to Direct.

That's it. No system-wide VPN, no admin rights, no TUN adapter.

## Step-by-step guide (new options in 0.1.8)

WireGuard is still the default and the simplest path. Everything
below is optional and tucked away so it does not get in the way.

### Use a VLESS/VMess link or an SSH tunnel instead of WireGuard

1. Get a `vless://…` or `vmess://…` link from your provider, or
   the SSH login of a VPS you own. (No server yet? See
   [relay on your own VPS](docs/relay-vps.md) or
   [relay in an agent container](docs/relay-container.md).)
2. In the sidebar, open **Internet route → Other route options**.
3. **Link:** paste the whole link, give it a name, click
   **Add link**, then **Use** next to it.
4. **SSH:** fill host, port (usually 22), and username; choose
   password or key file; click **Add SSH tunnel**, then **Use**.
   The first connect remembers the server's fingerprint; if it
   ever changes, Muse Deck blocks the route and warns you — only
   reset it if you know why it changed.
5. Wait for the status to show your old IP → new IP. If the route
   fails, pages stay blocked (never silently on your real IP) and
   you can go back with **Use Direct** or the WireGuard switch.

### E-mail autofill, cookie import, shortcuts, downloads, notifications

1. **E-mail autofill:** on an account card click **E-mail**, type
   the sign-in e-mail, **Save**. Next time the login page opens,
   the e-mail field is filled for you; you still type the
   password yourself. Muse Deck never stores your Muse password.
   Pause or remove it in the same dialog.
2. **Cookie import (advanced):** on an account card click
   **Cookie**, read the warning, paste your own Muse session
   cookie, **Save & apply**. A cookie is the key to the account —
   never share it, and delete the stored copy in the same dialog
   when you no longer need it.
3. **Switch accounts fast:** `Ctrl+1`…`Ctrl+9` jumps to an
   account, `Ctrl+Tab` / `Ctrl+Shift+Tab` cycles.
4. **Compact account list:** one small row per account — avatar,
   name, small status, an **On/Off** switch, and a **…** menu
   (E-mail, Cookie, Rename, Delete). **Tidy up** lists possible
   duplicates and accounts that may need sign-in; nothing is
   deleted until you click.
5. **Download folder:** in **App** settings, **Choose folder…**
   picks where downloads land; **Use default** goes back to your
   OS Downloads folder.
6. **Notifications:** in **App** settings, turn system
   notifications (and optionally sound) on or off. They only cover
   app events — route drop/reconnect, update available, download
   finished — never chat content.
7. **Sleep an account:** flip its switch to **Off** to free RAM;
   flip it **On** (or click the account) to reopen it — no sign-in
   again.
   The small status line says **Signed in**, **Not signed in**, or
   **Not opened yet** based on the last page seen.
8. **Skip an update:** when the update card appears, **Skip this
   version** hides that release for good; the next release is
   offered again. A manual **Check for updates** always answers.

### Panduan langkah demi langkah (Bahasa Indonesia)

WireGuard tetap bawaan dan cara paling sederhana. Semua di bawah
ini opsional dan disembunyikan rapi supaya tidak mengganggu.

1. **Link VLESS/VMess atau tunnel SSH:** buka **Internet route →
   Other route options**. Tempel link `vless://…`/`vmess://…`,
   beri nama, **Add link**, lalu **Use**. Untuk SSH: isi host,
   port (biasanya 22), username, pilih password atau file kunci,
   **Add SSH tunnel**, lalu **Use**. Koneksi pertama mengingat
   fingerprint server; kalau berubah, rute diblokir dan kamu
   diperingatkan — reset hanya kalau kamu tahu sebabnya. Belum
   punya server? Lihat [relay di VPS sendiri](docs/relay-vps.md)
   atau [relay di container agent](docs/relay-container.md).
2. **Autofill e-mail:** di kartu akun klik **E-mail**, isi e-mail
   login, **Save**. Halaman login berikutnya e-mailnya terisi
   sendiri; password tetap kamu ketik sendiri. Muse Deck tidak
   pernah menyimpan password Muse kamu.
3. **Impor cookie (lanjutan):** di kartu akun klik **Cookie**,
   baca peringatannya, tempel cookie sesi Muse milikmu, **Save &
   apply**. Cookie adalah kunci akun — jangan dibagikan, dan hapus
   salinan tersimpannya di dialog yang sama bila tak perlu lagi.
4. **Pindah akun cepat:** `Ctrl+1`…`Ctrl+9` lompat ke akun,
   `Ctrl+Tab` / `Ctrl+Shift+Tab` bergilir.
5. **Daftar akun ringkas + perapian:** satu baris kecil per akun —
   avatar, nama, status kecil, switch **On/Off**, dan menu **…**
   (Email, Cookie, Ganti nama, Hapus). **Tidy up** menampilkan
   kemungkinan duplikat dan akun yang mungkin perlu login lagi;
   tidak ada yang dihapus sebelum kamu klik.
6. **Folder download:** di pengaturan **App**, **Choose folder…**
   memilih tujuan download; **Use default** kembali ke folder
   Downloads bawaan OS.
7. **Notifikasi:** di pengaturan **App**, nyalakan/matikan
   notifikasi sistem (dan suara bila mau). Hanya untuk kejadian
   aplikasi — rute putus/sambung lagi, update tersedia, download
   selesai — bukan isi chat.
8. **Tidurkan akun:** geser switch-nya ke **Off** untuk hemat RAM;
   geser **On** (atau klik akunnya) untuk membuka lagi — tanpa
   login ulang. Status kecilnya berbunyi **Sudah login**, **Belum
   login**, atau **Belum dibuka** dari halaman terakhir yang
   terlihat.
9. **Lewati update:** saat kartu update muncul, **Skip this
   version** menyembunyikan rilis itu selamanya; rilis berikutnya
   ditawarkan lagi. **Check for updates** manual selalu menjawab.

## VPN providers

WireGuard configs use one standard format — an `[Interface]` section and a `[Peer]` section — so the same importer works for every provider that offers manual WireGuard downloads. Providers differ only in values (DNS, MTU, endpoint, port). **A `.conf` file contains your private key: treat it like a password, never share it or commit it to a repository.**

Verified against each provider's official help pages (December 2026):

| Provider | Manual WireGuard `.conf` | How to get it |
| --- | --- | --- |
| **Windscribe** | ✅ Paid plans | My Account → Config Generator → WireGuard → pick location, port **443** → Download Config. [Guide](https://windscribe.com/knowledge-base/articles/where-do-i-access-my-wireguard-configs) |
| **Surfshark** | ✅ | Account → VPN → Manual setup → WireGuard → generate key pair → Locations → download `.conf`. [Guide](https://support.surfshark.com/hc/en-us/articles/12672238950290-How-to-set-up-WireGuard-on-FRITZ-Box) |
| **NordVPN** | ✅ | Nord Account → NordVPN → Advanced Settings → Set up NordVPN manually → pick a server → WireGuard → Download config. [Guide](https://support.nordvpn.com/hc/en-us/articles/19617516982929-How-to-find-various-server-configuration-files-for-NordVPN) |
| **Mullvad** | ✅ | Log in → WireGuard configuration generator → download. [FAQ](https://mullvad.net/en/help/faq) |
| **Proton VPN** | ✅ Free works too (verified 18 Dec 2026) | account.protonvpn.com → Downloads → WireGuard configuration → Create → Download. Free: servers in 10 countries (NL, JP, RO, PL, NO, CH, SG, MX, CA, US), 1 device at a time, VPN Accelerator only (NetShield/Moderate NAT/Secure Core/port forwarding are paid). [Guide](https://protonvpn.com/support/wireguard-configurations) |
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

## Privacy isolation

A VPN exit IP in Singapore next to a browser timezone of Asia/Jakarta is an obvious mismatch. The **Privacy isolation** section in the sidebar controls what account pages see:

- **Timezone / language** — **Auto** (default) follows the selected VPN profile's location, detected from the profile name/endpoint (keep the country in the name, e.g. `NL-FREE` or `SG - Laksa`); unknown locations fall back to UTC. **Custom** lets you pick any listed timezone/language; **System** turns the spoof off. On Direct, Auto presents system values instead of inventing a mismatch.
- **Geolocation** — **blocked by default**, can be faked to the VPN city, or set to System (real location, explicit opt-in only).
- **WebRTC** — blocked by default so no IP can leak around the route, including while the microphone is in use.
- **Microphone / camera** — pages must ask first. The first voice/camera attempt shows an in-app prompt (**Allow once** / **Always allow for this account** / **Block**); after allowing, tap the mic again. Always/Block decisions are stored per account and site and can be revoked in the Privacy isolation section. Only `muse.ai` may prompt; sign-in provider pages cannot. Notifications stay denied.

Honest limits: this covers the browser-visible signals (Intl/Date timezone, `navigator.language`, geolocation, WebRTC; on Windows the Accept-Language header too, applied at app start). It cannot change the **timezone stored on your Muse account itself** — change that in each account's Muse settings. Hardware/screen fingerprint signals are deliberately not spoofed: inconsistent values are easier to detect than honest ones.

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
│        Xray ───► forwarder ─► Xray core (VLESS/VMess, optional) ─► 🌐 │
│        SSH ────► forwarder ─► SSH tunnel to your VPS (optional) ─► 🌐 │
└──────────────────────────────────────────────────────────────────────────┘
```

- The tunnel engine is [wireproxy](https://github.com/windtf/wireproxy) (ISC-licensed, userspace WireGuard), pinned to a specific version and SHA-256-verified at build time, bundled as a sidecar. It binds SOCKS5 to `127.0.0.1` on a random port — nothing is exposed to your network.
- Toggling the route first sets the forwarder to **Blocked** (every connection refused, live connections aborted, pages hidden), brings the tunnel up, waits for its health check, and probes the public IP **through** the tunnel. Only after the IP is proven changed does the forwarder switch upstream and pages reload. If anything fails, pages stay blocked with a plain-language reason and a Try again / Use Direct exit. Domain names are forwarded unresolved through the VPN/manual proxy, so DNS does not leak locally; UDP/QUIC is refused/disabled so it cannot bypass the route.
- Imported configs are parsed strictly (attribute whitelist; script/routing keys like `PostUp` are rejected) and stored AES-256-GCM-encrypted with a key in your OS keychain (Windows Credential Manager / macOS Keychain / Linux Secret Service). The private key never reaches the frontend, logs, or this repo.
- Public-IP checks go to small echo services (api.ipify.org and fallbacks), never to muse.ai. No telemetry, no analytics, no servers of ours.

## Build from source

Requirements: Rust (stable), Node.js 20+, and the [Tauri system dependencies](https://v2.tauri.app/start/prerequisites/) for your OS.

```bash
git clone https://github.com/moccalatte/muse-deck.git
cd muse-deck
npm install
npm run fetch:engines     # pinned + SHA-256-verified wireproxy + Xray engines
npm run tauri dev         # run in development
npm run tauri build       # build installers for your OS
```

Tests:

```bash
cargo test --manifest-path src-tauri/Cargo.toml
npm run typecheck
```

## Roadmap

- OpenVPN engine (ExpressVPN, PIA, and other `.ovpn` providers)
- Code-signed installers

## FAQ

**Does the VPN change my whole computer's IP?**
No. Only Muse Deck's own traffic goes through the tunnel. Browsers and other apps keep your normal IP.

**Is the VPN per account?**
No — one global switch for the whole app, by design. Every account shares the exit IP; switching accounts never changes it.

**What happens if the VPN drops mid-session?**
Account traffic is blocked immediately (fail-closed) and the app auto-reconnects a few times with backoff, still blocked throughout. If it cannot reconnect, you get a plain-language error with Try again / Use Direct. Nothing silently falls back to your real IP.

**My profile says "Needs re-import" after updating. Why?**
Versions up to 0.1.4 stored the vault key in a mock keychain that did not persist, so configs stored by those versions can no longer be decrypted. Click **Re-import .conf** on the profile and pick the same file once — from 0.1.5 on, the real OS keychain is used and profiles survive restarts. A saved manual-proxy password likewise needs re-entering once.

**Why does Muse still guess my real city?**
Two signals can give you away, and Muse Deck handles one of them. The browser signals (timezone, language, geolocation, WebRTC) are covered by Privacy isolation above. The other is the timezone/locale stored on your Muse account on Muse's servers — no app can change that for you. Open each account's Muse settings and set its timezone to match your VPN location (or wherever you want to appear). Also note: anything you told Muse in chat is in its memory regardless of IP or timezone.

**Windows says the installer is unrecognized. Is it safe?**
Installers are not code-signed yet, so SmartScreen warns on first launch. Verify the download against `SHA256SUMS.txt` in the release, then choose **More info → Run anyway**. On macOS, right-click the app and choose **Open**.

**My network blocks UDP. Will it work?**
WireGuard runs over UDP. If your network blocks UDP entirely, the tunnel will fail to connect and the app will say so while keeping traffic blocked. Try a config on port 443 (Windscribe offers this), another network, or the manual proxy route.

**Google sign-in inside the app?**
Sign-in popups open in the same isolated profile as the account. If a provider ever refuses sign-in inside a webview, use Muse's email sign-in instead.

**My VLESS/VMess link was rejected. Why?**
Muse Deck accepts VLESS/VMess over TCP or WebSocket, with TLS,
REALITY, or no TLS. Other transports (gRPC, XHTTP, mKCP…),
camouflage header types, and VLESS encryption other than `none`
are refused with a message naming what is unsupported — ask your
provider for a WebSocket+TLS or REALITY link instead.

**SSH says the host key changed and blocks me.**
That is the protection working: the server presented a different
key than the one remembered on first connect. If you rebuilt the
server yourself, use **Reset host key** on the profile and connect
again; if you did not, treat it as a possible interception and do
not connect.

**Where is my per-account quota/credits?**
Muse offers no stable, supported way for other apps to read an
account's quota, so Muse Deck shows session status and last-active
time instead of inventing numbers.

**The app window/panel failed to start. Where do I look?**
Muse Deck writes `startup-error.txt` into its app data folder and
shows a note pointing at it. Send that file (it contains no
account data or secrets) when reporting the problem.

**Are Muse artifacts safe inside Muse Deck?**
Artifacts render inside the account's isolated webview, under the
same route and privacy isolation as the account page. Verified
with a local artifact-like page: sandboxed iframe scripts and
buttons work, downloads save through Muse Deck's download folder,
geolocation is denied by default, microphone/camera only ever
prompt for muse.ai itself (never silently granted), and the
page cannot call Muse Deck's app commands (IPC is shell-only;
invoke from an account page is denied) or reach another account's
profile. One honest limit: a link that opens a new window to a
non-Muse site is handed to your **system browser**, which is
outside Muse Deck's route — treat such links like links in any
browser.

**Can I run my own relay server?**
Yes — one command on a Linux VPS you own installs WireGuard or
VLESS and prints a config to import: see
[docs/relay-vps.md](docs/relay-vps.md). Only have an agent
container? [docs/relay-container.md](docs/relay-container.md)
explains when that can work and when it honestly cannot.

**Do you collect telemetry?**
No. No analytics, no accounts, no servers of ours. The only outbound calls are muse.ai itself, your VPN server, and the public-IP echo check.

## Disclaimer

Muse Deck is an independent open-source tool. It is not affiliated with Meta, Muse, Gebang Studio, or any VPN provider named here. You need your own Muse account(s) and your own VPN subscription; use them within each service's terms.

## License

[MIT](LICENSE) © Muse Deck contributors. The bundled wireproxy binary is ISC-licensed by its authors; the bundled Xray core is MPL-2.0 by the XTLS project.
