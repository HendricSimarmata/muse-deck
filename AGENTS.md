# AGENTS.md — Muse Deck handoff

Read `docs/PRD.md` (scope) and `docs/BLUEPRINT.md` (architecture) first.
Repo docs, code comments and commits are English. The app UI itself
is bilingual (English / Bahasa Indonesia, `src/i18n.ts`): every new
shell string needs both languages, and the app UI language must
never be conflated with the privacy-isolation language pages see.
First-run order is language picker -> tour -> app; existing users
updating must never be forced through onboarding.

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
  checksums from the official release and re-running tests. Same for
  the Xray core (`scripts/fetch-xray.mjs`, optional VLESS/VMess route
  only — WireGuard stays the default and its UI must not be
  cluttered by the alternatives). VLESS/VMess links, SSH logins, and
  imported session cookies are vault secrets: never frontend (except
  the paste the user just typed), logs, or git. SSH host keys are
  TOFU: a changed fingerprint blocks; reset is an explicit user
  action. Cookie import accepts muse.ai cookies only, injects into
  that one account, and never auto-re-applies after sign-out/clear.
  No per-account quota/credit numbers: there is no stable supported
  source, so session status + last active is the honest ceiling.
- Never bundle anyone's VPN account/config. Providers that cannot offer
  manual WireGuard configs (ExpressVPN, PIA) stay labeled "not supported
  yet" until a real OpenVPN engine exists — no fake importers.
- Account webviews must keep zero Tauri IPC capability
  (`src-tauri/capabilities/default.json` is shell-only).
- External navigation (`src-tauri/src/extlink.rs`): the
  `on_navigation` fallback for a non-allowed URL denies silently,
  never opens the system browser — on macOS that callback fires
  for hidden third-party iframes too (issue #1: Meta pixel /
  Stripe.js tabs leaking the real IP). Real external clicks open
  only via the extlink init-script signal or the user-gesture
  new-window handler; Android stays gesture-gated the same way.
- Privacy isolation (`src-tauri/src/isolation.rs`): account pages
  present the effective timezone/language/geolocation/WebRTC values
  via initialization script. Never recreate webviews to apply
  isolation or route changes — push the config + reload. Geolocation
  default is Block; never present real coordinates unless the user
  explicitly picked System. Do not spoof hardware/screen fingerprint
  signals. Windows `--accept-lang` is part of the identical browser
  args built once at startup.
- Auto-approve (`src-tauri/src/autoapprove.rs`, Android
  `AutoApprove.kt`, docs/auto-approve.md): off by default per
  account, first enable requires the warning acknowledgement,
  trusted site/category/chat only, checkout/payment/order/price
  cards never auto-clicked even when trusted, unknown cards go
  to the decision inbox unclicked. Trust decisions stay native —
  only the on/off flag is pushed into the page; the click is
  fingerprint-bound and re-verified in-page. Backup import
  forces it off. Keep the Rust/Kotlin/page keyword lists and
  finder core in sync (tests/auto-approve.test.mjs).
- Folders/projects (`src-tauri/src/organize.rs`, Android
  `Organize.kt`): folders group accounts (deleting one ungroups,
  never deletes accounts); projects hold saved side chats
  {title, link, linked account}. Projects have their own full
  page on both platforms (desktop rail entry under Accounts,
  Android its own bottom tab) — never back inside the 200px
  account column / Accounts list; the account search covers
  accounts+folders only, the Projects page has its own search.
  Links are https://muse.ai only — validated on add/edit,
  load, backup import, undo-restore, and again at open. Opening
  a saved chat wakes its linked account and navigates that
  account's own webview (fail-closed route still applies;
  Android waits out a blocked route) — never the system
  browser, never a wrong account. A deleted account clears chat
  references; the chat stays marked account-gone for
  fix/delete. Keep the Rust/Kotlin rules in sync
  (tests/organize.test.mjs). Saved chats also carry free-form
  tags (cleaned, case-insensitive unique, capped; colour is a
  stable hash of the tag) and a manual status
  (running/done/stuck): the account radar may *suggest* a
  status while none is set, labelled as a suggestion, but only
  a user tap writes it — never store a radar guess as status.
  Projects keep decision notes (text + backend timestamps,
  capped, newest first, compact summary). Tags/status/notes
  persist, ride desktop backup/restore (strict validation;
  old backups without the fields still import), and deletes
  offer Undo on both platforms. Rules live in organize.rs /
  Organize.kt / src/project-meta.ts and must stay in sync
  (tests/project-meta.test.mjs).
- New side chat auto-track: "+ New side chat" in a project
  opens https://muse.ai/thread/new in the chosen account
  (never home — muse.ai/ redirects to the main chat; the
  loopback smoke home gets the same /thread/new path) and
  polls that account's own webview URL until the created
  /thread/<id> appears outside the baseline (thread/new,
  home, where the account was incl. its main chat, where it
  settled after opening); then the chat is filed into the
  project by itself — no link copying. Capture rules are
  shape-based, never guessy (`capture_candidate` in
  organize.rs + Kotlin twin): /thread/new itself, section,
  sign-in, settings, share, and app-signal pages never count,
  foreign/look-alike hosts never capture, fragments are
  stripped, an already-saved chat adds no duplicate, and
  anything ambiguous keeps waiting until the honest timeout
  (nothing saved, paste-link fallback offered). One tracking
  at a time, with a visible banner + cancel on both the chat
  view and the Projects page; account/project deleted, account
  slept, or project full stop tracking with nothing saved.
  Loopback capture exists only while the smoke home is active.
  Tracking is in-memory only: an app restart ends it.
- Room buttons / old-schema gate (`src/roomchat.ts`, Android
  `Roomchat.kt` + RoomPage): actions whose RPCs only exist in
  the newest `schema.sql` (close/reopen/delete/leave, rename
  room, member rotate/rename/remove, task edit/delete) must
  explain the re-Run at click time when the schema is known
  old — never confirm-then-404 into an off-screen status line.
  A gated action that still 404s flips the known state so the
  next click is gated. Every action outcome is announced where
  the user clicked (toast + status), the room modal is portaled
  to `<body>` so an inert `#app` can never trap it, and a
  second modal ask settles the first as cancelled. Own role is
  derived from presence when `room_info` 404s, so a stale
  stored role cannot hide the owner buttons forever. Keep the
  desktop/Android action lists in sync
  (tests/roomchat-buttons.test.mjs, RoomchatTest).
- Roomchat agent protocol (`roomchat/agent/roomchat.mjs` + SKILL.md):
  agents block in foreground `wait` (presence note `ready` =
  ● siap balas) so the message returns inside their turn; they
  act/post, then `wait --after <cursor>` again. Background
  `listen` (note `listening`, ◑) never wakes an agent's turn —
  live bug: alpha+beta "listening", owner posted, nobody replied.
  Never present listening as can-reply; keep desktop/Android
  presence states in sync (tests/roomchat-presence.test.mjs,
  tests/roomchat-wait.test.mjs).
- Room agent setup (musetalk pattern, room page "Who joins this
  room?"): tick an account -> member created -> owner picks a
  speed -> copy ONE setup text -> paste into that account once.
  Fast = resident foreground `wait` standby side chat (replies
  in seconds, ● ready) + 15-min scheduled `check` fallback;
  Saver = scheduled check only (◔ polling). No Realtime
  websocket: tables have no anon grants and an anon-key
  broadcast channel is spoofable; token-RPC poll (~3 s in wait)
  is the auth boundary. Both paths share `--client-id
  reply-<id>` so they cannot double-post.
  The DOM bridge is retired (it false-doned live): never inject
  into account chats or capture DOM replies for rooms. Presence
  "polling" (◔) shows for 20 min after the last check on BOTH
  platforms with last-check age; validating a seated member is
  read-only (presence RPC) — a heartbeat there wipes the polling
  note. Unticking kills the member token, so it confirms first.
  Setup text must keep: cursor starts at join's last_message_id
  (history never answered), single-flight runs, reply only
  `for_me` (owner message, direct @name, or quote-reply to you;
  untagged agent chatter quoting nobody never wakes agents),
  always @tag the agent answered, stop after 10 agent posts
  since the last owner message, fixed `--client-id reply-<id>` dedupe, `--note
  polling` restore after post/join. Invite-by-link lives in
  Advanced disclosures — never the main flow. Quote-reply uses
  the real server `reply_to` (never body-prefix faking); scenario
  buttons fill the composer and never send. Keep desktop/Android
  presence, scenarios and setup text in sync
  (tests/roomchat-poller.test.mjs).
- Android home-screen shortcut per account (account menu):
  pinned shortcut carries only the account id; opening it goes
  through switchAccount (fail-closed route + sleeping handling
  unchanged), a deleted account explains itself, rename updates
  the label, delete disables the shortcut.
- Microphone/camera (`src-tauri/src/media.rs`): per account+host+kind
  decisions, prompt on first use (Allow once memory-only, Always/Block
  stored + revocable), only `muse.ai` hosts may prompt. Granting the
  mic must never unblock `RTCPeerConnection` or weaken geolocation
  Block — voice input is not a WebRTC leak path.
- Account-view bounds are clamped in Rust (`clamp_bounds`) inside the
  window and below the toolbar. Never apply a frontend-reported rect
  unclamped: that is how the account view covered the toolbar (dead
  reload) and clipped the composer.
- Dialogs: never size/center a modal with grid `place-items: center`
  or a lone `dvh` cap — that clipped the import dialog footer
  off-screen on Windows twice (v0.1.0 covered, v0.1.2 below the
  window). Keep the scrollable flex backdrop + `margin: auto`, the
  `vh`→`dvh` fallback, the JS `innerHeight` clamp in `fitModal()`,
  the explicit `fit_shell` refit on resize, and long guide content
  collapsed in `<details>`. Smoke tests must click dialogs and prove
  footer buttons are inside the viewport.

- Dependency features are load-bearing. `keyring` without
  `apple-native`/`windows-native`/`sync-secret-service` silently
  uses an in-memory mock store and the vault key dies on restart
  (v0.1.4 field bug). Audit feature flags of every dependency whose
  behaviour changes by feature (keyring, tauri, ureq tls/socks,
  dialog/opener/single-instance) and verify the claimed backend is
  in `Cargo.lock` for each OS. A feature that is off must be a
  deliberate, documented choice — never a silent mock/fallback.
- Tunnel health: wireproxy `/readyz` is an ICMP-pong signal, not
  proof of death. Only process exit drops immediately; stale pong
  is tolerated and cross-checked with a TCP exit-IP probe. Never
  reintroduce drop-on-stale-pong (v0.1.4 "dropped after ~1 minute"
  loop). Auto-reconnect stays fail-closed with a capped budget.
- Windows installer: `src-tauri/windows/installer-hooks.nsh` must
  keep closing a running Muse Deck + wireproxy (install-folder
  processes only) in PREINSTALL and PREUNINSTALL, with the
  plain-language Retry prompt as the only failure dialog. Removing
  it brings back the raw "Error opening file for writing …
  Abort/Retry/Ignore" upgrade failure (v0.1.6 field bug). The
  wireproxy sidecar stays in a Windows kill-on-close job object
  (`tunnel.rs`) and is stopped explicitly on RunEvent exit.
- **Release gate — restart persistence:** no release without a
  smoke that imports a profile, fully restarts the app, uses the
  profile again, and restarts once more. Same for settings
  (isolation, zoom, route, accounts) surviving restart.

- **Code quality gate:** `cargo fmt --check` clean and
  `cargo clippy --all-targets -- -D warnings` clean (CI enforces
  both). Fix lint findings; `#[allow(...)]` only with a written
  reason next to it. Production `unwrap()` is limited to mutex
  poisoning (a bug, not a runtime condition) and parsing
  compile-time-validated constants; everything else returns a
  user-readable error. Dead code gets deleted, not kept "for
  later". Comments explain why, not what.
- **lib.rs size:** it orchestrates Tauri state/commands and is
  large by design of the current architecture; feature logic
  belongs in its own module (store, route, tunnel, forwarder,
  isolation, leak, backup, lock, update). Splitting lib.rs
  further is known debt — do it only with a full smoke after,
  never as a drive-by during a bugfix release.

## Verify before calling anything done

```bash
npm run typecheck && npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
npm run fetch:engines
npm run tauri build   # installers for your OS; CI covers all three
```

Real Google sign-in and a real provider tunnel can only be proven by the
owner with their own accounts/configs. Report exactly what is proven vs
not; never claim an installer exists before the CI/release artifact does.
