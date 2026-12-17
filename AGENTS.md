# AGENTS.md — Muse Deck handoff

Read `docs/PRD.md` (scope) and `docs/BLUEPRINT.md` (architecture) first.
Everything in this repo is English: UI, docs, code comments, commits.

## Hard rules

- The VPN route is **global** for the whole app, never per account.
  Do not change this without the owner's decision.
- Fail-closed must not be weakened: while a VPN/manual route is desired
  but its public IP is not proven changed, the local forwarder
  (`src-tauri/src/forwarder.rs`) must stay in Blocked mode and account
  pages hidden. "Connected" only after tunnel health + IP proof.
- Never recreate account webviews to change the route. On Windows,
  never give any webview (shell, account, auth popup) a different proxy
  or browser args than the others: WebView2 rejects mismatched
  environment options in the shared user data folder with 0x8007139F.
  Route changes flip the forwarder upstream only. (Off Windows the
  shell stays proxy-free: data stores are separate and WebKitGTK would
  proxy the local shell page itself.)
- Private keys / `.conf` contents / proxy passwords never reach the
  frontend, logs, or git. `src-tauri/src/wgconf.rs` is the only config
  entry point; do not loosen its whitelist.
- The wireproxy binary never enters git. Version + SHA-256 are pinned in
  `scripts/fetch-wireproxy.mjs`; bumping the version means updating
  checksums from the official release and re-running tests.
- Never bundle anyone's VPN account/config. Providers that cannot offer
  manual WireGuard configs (ExpressVPN, PIA) stay labeled "not supported
  yet" until a real OpenVPN engine exists — no fake importers.
- Account webviews must keep zero Tauri IPC capability
  (`src-tauri/capabilities/default.json` is shell-only).
- Dialogs: never size/center a modal with grid `place-items: center`
  or a lone `dvh` cap — that clipped the import dialog footer
  off-screen on Windows twice (v0.1.0 covered, v0.1.2 below the
  window). Keep the scrollable flex backdrop + `margin: auto`, the
  `vh`→`dvh` fallback, the JS `innerHeight` clamp in `fitModal()`,
  the explicit `fit_shell` refit on resize, and long guide content
  collapsed in `<details>`. Smoke tests must click dialogs and prove
  footer buttons are inside the viewport.

## Verify before calling anything done

```bash
npm run typecheck && npm run build
cargo test --manifest-path src-tauri/Cargo.toml
npm run fetch:wireproxy
npm run tauri build   # installers for your OS; CI covers all three
```

Real Google sign-in and a real provider tunnel can only be proven by the
owner with their own accounts/configs. Report exactly what is proven vs
not; never claim an installer exists before the CI/release artifact does.
