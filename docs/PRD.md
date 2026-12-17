# PRD — Muse Deck

## Problem

People with several muse.ai accounts juggle browser profiles or log in/out
constantly. Separately, they may need those sessions to exit from a
different country (travel, region availability) without sending their whole
computer through a VPN.

## Product

A lightweight desktop app that:

1. Keeps many Muse accounts signed in side by side, each in a fully
   isolated browser profile, switchable instantly.
2. Routes the whole app — and only the app — through a built-in WireGuard
   VPN with one toggle. The route is global, never per account.
3. Never leaks: while a VPN/proxy route is desired but unverified, account
   traffic is blocked (fail-closed). "Connected" requires proof the public
   IP changed through the tunnel.

## Users

- Multi-account Muse users who want one window instead of many profiles.
- Travelers whose Muse access depends on exit country.
- Privacy-conscious users who want app-scoped VPN instead of system-wide.

## Scope v0.1 (desktop: Windows, macOS, Linux)

- Sidebar accounts: add / rename / delete (with confirmation; profile data
  deleted), instant switching, background accounts stay alive,
  reload / home / back / forward.
- Internet route card: VPN switch, profile picker, status
  (Off / Connecting / Connected + IP / Failed + reason), Direct and manual
  SOCKS5/HTTP proxy routes with the same fail-closed verification.
- Provider guides in the import dialog for every verified WireGuard
  provider; honest "OpenVPN only — not supported yet" entries for
  ExpressVPN and Private Internet Access; HMA marked unverified.
- Import many `.conf` profiles; rename/delete; strict parser; configs
  encrypted via OS keychain.
- Auth popups in the account's own profile; external links to the system
  browser; downloads to the Downloads folder; permissions denied by
  default.
- Dark/light/auto themes; plain-language English UI.
- Installers via GitHub Releases (Windows NSIS/MSI, macOS DMG, Linux
  AppImage/DEB) with SHA256SUMS.

## Non-goals v0.1

- Android/iOS (roadmap).
- OpenVPN (`.ovpn`) import — different engine; roadmap. The UI says so
  plainly instead of pretending.
- SSH tunnel route (roadmap).
- Per-account VPN locations (explicitly rejected: one global route).
- Bundling anyone's VPN account or config. Bring your own.
- Telemetry, accounts, or any server component.

## Success criteria

- Installer is a small fraction of an Electron build's size.
- Two accounts provably cannot see each other's cookies/storage.
- With the VPN on, account traffic exits at the VPN IP; with it off, at
  the real IP; during transitions and failures, account traffic does not
  flow at all.
- A non-technical user can import a Windscribe/Surfshark/NordVPN config
  and connect by following only the in-app guide.

## Risks

- Identity providers may refuse sign-in inside webviews. Mitigation:
  Chrome-like user agent, popups in-profile, email sign-in fallback,
  honest README note.
- Networks that block UDP break WireGuard. Mitigation: port-443 guidance,
  plain error, manual proxy route, OpenVPN on the roadmap.
- Tauri multi-webview is behind the `unstable` feature. Mitigation: pinned
  Tauri version via Cargo.lock, CI builds on all three OSes.
- Unsigned installers trigger SmartScreen/Gatekeeper. Mitigation: README
  instructions; code signing on the roadmap.
