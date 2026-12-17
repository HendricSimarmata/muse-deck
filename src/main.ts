import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { PROVIDERS, providerById } from "./providers";

interface Account {
  id: string;
  name: string;
  profileId: string;
  lastUrl: string | null;
}

interface VpnProfileMeta {
  id: string;
  name: string;
  provider: string;
  endpointHost: string;
  endpointPort: number;
}

type RoutePref =
  | { kind: "direct" }
  | { kind: "vpn" }
  | { kind: "manual"; proxyType: string; host: string; port: number; username: string };

interface IsolationSettings {
  timezoneMode: string;
  customTimezone: string;
  languageMode: string;
  customLanguage: string;
  geolocation: string;
  blockWebrtc: boolean;
}

interface EffectiveIsolation {
  timezone: string | null;
  language: string | null;
  geolocation: string;
  latitude: number | null;
  longitude: number | null;
  blockWebrtc: boolean;
  source: string;
}

const TIMEZONES = [
  "UTC", "Asia/Singapore", "Australia/Sydney", "Australia/Melbourne",
  "Australia/Perth", "Australia/Brisbane", "Pacific/Auckland", "Asia/Tokyo",
  "Asia/Seoul", "Asia/Hong_Kong", "Asia/Taipei", "Asia/Kuala_Lumpur",
  "Asia/Jakarta", "Asia/Bangkok", "Asia/Manila", "Asia/Ho_Chi_Minh",
  "Asia/Kolkata", "Asia/Dubai", "Europe/London", "Europe/Dublin",
  "Europe/Paris", "Europe/Berlin", "Europe/Amsterdam", "Europe/Zurich",
  "Europe/Stockholm", "Europe/Madrid", "Europe/Rome", "America/New_York",
  "America/Chicago", "America/Denver", "America/Los_Angeles",
  "America/Toronto", "America/Sao_Paulo", "Africa/Johannesburg",
];

const LANGUAGES = [
  "en-SG", "en-AU", "en-NZ", "en-GB", "en-US", "en-CA", "en-HK", "en-MY",
  "en-PH", "en-IN", "en-AE", "en-IE", "en-ZA", "id-ID", "ja-JP", "ko-KR",
  "zh-TW", "th-TH", "vi-VN", "fr-FR", "de-DE", "nl-NL", "de-CH", "sv-SE",
  "es-ES", "it-IT", "pt-BR",
];

interface Snapshot {
  accounts: Account[];
  activeAccountId: string | null;
  profiles: VpnProfileMeta[];
  selectedProfileId: string | null;
  route: RoutePref;
  phase: "off" | "connecting" | "connected" | "failed";
  publicIp: string | null;
  directIp: string | null;
  message: string | null;
  encryptionAvailable: boolean;
  warnings: string[];
  theme: string;
  version: string;
  isolation: IsolationSettings;
  effectiveIsolation: EffectiveIsolation;
  zoom: number;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let snapshot: Snapshot | null = null;
let connectingSince: number | null = null;
let connectingTimer: number | undefined;
let manualType = "socks5";
let toastTimer: number | undefined;

function toast(text: string) {
  const el = $("toast");
  el.textContent = text;
  el.classList.remove("hidden");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.add("hidden"), 4200);
}

function fail(error: unknown) {
  toast(typeof error === "string" ? error : "Something went wrong.");
}

// --------------------------------------------------------------- modal

interface ModalOptions {
  title: string;
  bodyHtml?: string;
  input?: { value: string; placeholder: string };
  okLabel?: string;
  cancelLabel?: string | null;
  wide?: boolean;
  /** Return false to keep the modal open (e.g. file picker cancelled). */
  onOk?: (value: string) => void | boolean | Promise<void | boolean>;
}

let modalOpen = false;

/**
 * Clamp the modal to the *measured* viewport in JS. CSS vh/dvh units
 * proved unreliable for this in the Windows webview (footer rendered
 * below the window), so the cap that matters is computed from
 * window.innerHeight and re-applied on every resize while open.
 */
function fitModal() {
  const modal = $("modal");
  modal.style.maxHeight = `${Math.max(240, window.innerHeight - 32)}px`;
  modal.style.maxWidth = `${Math.max(280, window.innerWidth - 32)}px`;
}

/**
 * The account page is a native child webview layered above this shell, so
 * anything drawn in the shell over the account pane (modal, toast) would
 * be covered and unclickable. While a modal is open the native account
 * webviews are hidden; closing the modal restores the active one.
 */
async function setNativeViewsHiddenForModal(open: boolean) {
  try {
    await invoke("set_modal_open", { open });
  } catch {
    // Best effort: the modal still works in the sidebar area.
  }
}

function showModal(options: ModalOptions) {
  const backdrop = $("modal-backdrop");
  const modal = $("modal");
  const input = $<HTMLInputElement>("modal-input");
  $("modal-title").textContent = options.title;
  $("modal-body").innerHTML = options.bodyHtml ?? "";
  modal.classList.toggle("wide", Boolean(options.wide));
  if (options.input) {
    input.classList.remove("hidden");
    input.value = options.input.value;
    input.placeholder = options.input.placeholder;
  } else {
    input.classList.add("hidden");
    input.value = "";
  }
  const ok = $<HTMLButtonElement>("modal-ok");
  const cancel = $<HTMLButtonElement>("modal-cancel");
  // Always reset button state: a previous modal (e.g. import with an
  // unsupported provider) must never leave OK disabled for the next one.
  ok.disabled = false;
  ok.style.opacity = "1";
  cancel.disabled = false;
  ok.textContent = options.okLabel ?? "OK";
  if (options.cancelLabel === null) {
    cancel.classList.add("hidden");
  } else {
    cancel.classList.remove("hidden");
    cancel.textContent = options.cancelLabel ?? "Cancel";
  }
  // Explicit <summary> toggling inside dialogs: native details
  // toggling proved unreliable in the Linux webview smoke test
  // (sidebar details toggled, modal summaries did not), so do not
  // depend on the native behaviour for the guide/paste expanders.
  // Delegated, because some dialog content (the provider guide) is
  // rendered after showModal returns.
  $("modal-body").onclick = (event) => {
    const summary = (event.target as HTMLElement).closest("summary");
    if (!summary) return;
    event.preventDefault();
    const details = summary.parentElement as HTMLDetailsElement | null;
    if (details) details.open = !details.open;
  };
  modalOpen = true;
  backdrop.classList.remove("hidden");
  fitModal();
  window.addEventListener("resize", fitModal);
  $("modal-body").scrollTop = 0;
  backdrop.scrollTop = 0;
  void setNativeViewsHiddenForModal(true);
  if (options.input) input.focus();

  const close = () => {
    if (!modalOpen) return;
    modalOpen = false;
    backdrop.classList.add("hidden");
    window.removeEventListener("resize", fitModal);
    ok.onclick = null;
    cancel.onclick = null;
    backdrop.onclick = null;
    document.onkeydown = null;
    void setNativeViewsHiddenForModal(false);
  };
  cancel.onclick = close;
  backdrop.onclick = (event) => {
    if (event.target === backdrop) close();
  };
  document.onkeydown = (event) => {
    if (event.key === "Escape") close();
  };
  ok.onclick = async () => {
    if (ok.disabled) return;
    const value = input.value;
    const wasDisabled = ok.disabled;
    ok.disabled = true;
    cancel.disabled = true;
    try {
      const keepOpen = (await options.onOk?.(value)) === false;
      if (keepOpen) {
        ok.disabled = wasDisabled;
        cancel.disabled = false;
        return;
      }
      close();
    } catch (error) {
      // Show the error inside the modal (visible, copyable) instead of
      // only a toast that the native account view could cover.
      const text = typeof error === "string" ? error : "Something went wrong.";
      let errorEl = document.getElementById("modal-error");
      if (!errorEl) {
        errorEl = document.createElement("p");
        errorEl.id = "modal-error";
        errorEl.className = "modal-error";
        $("modal-body").appendChild(errorEl);
      }
      errorEl.textContent = text;
      ok.disabled = wasDisabled;
      cancel.disabled = false;
      fail(error);
    }
  };
  input.onkeydown = (event) => {
    if (event.key === "Enter") ok.click();
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// --------------------------------------------------------------- render

function applyTheme(theme: string) {
  const dark =
    theme === "dark" ||
    (theme === "auto" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.querySelectorAll<HTMLButtonElement>(".theme-seg").forEach((button) => {
    button.classList.toggle("active", button.dataset.theme === theme);
  });
}

function render(snap: Snapshot) {
  snapshot = snap;
  applyTheme(snap.theme);
  $("version-note").textContent = `Muse Deck v${snap.version} · Rust + Tauri`;

  const dot = $("route-dot");
  const status = $("route-status");
  const ipLine = $("route-ip");
  const message = $("route-message");
  const vpnSwitch = $<HTMLButtonElement>("vpn-switch");
  const banner = $("banner");
  const placeholderTitle = $("placeholder-title");
  const placeholderText = $("placeholder-text");
  const routeActions = $("route-actions");

  const vpnDesired = snap.route.kind === "vpn";
  vpnSwitch.setAttribute("aria-checked", String(vpnDesired && snap.phase !== "failed"));

  banner.classList.add("hidden");
  banner.classList.remove("fail");
  routeActions.classList.add("hidden");

  // Never leave "Connecting…" without an exit: if it runs long, surface
  // Try again / Use Direct even before the backend gives up.
  if (snap.phase === "connecting") {
    if (connectingSince === null) {
      connectingSince = Date.now();
      window.clearTimeout(connectingTimer);
      connectingTimer = window.setTimeout(() => {
        if (snapshot) render(snapshot);
      }, 46000);
    }
  } else {
    connectingSince = null;
    window.clearTimeout(connectingTimer);
  }
  const connectingTooLong =
    snap.phase === "connecting" &&
    connectingSince !== null &&
    Date.now() - connectingSince > 45000;
  message.classList.remove("fail");
  message.textContent = snap.message ?? "";

  if (snap.phase === "off") {
    dot.className = "dot dot-off";
    status.textContent = "Direct";
    ipLine.innerHTML = snap.publicIp
      ? `Public IP <strong>${escapeHtml(snap.publicIp)}</strong>`
      : "Public IP check unavailable right now. Tap the IP chip to retry.";
    placeholderTitle.textContent = "Preparing your account…";
    placeholderText.textContent = "One moment.";
  } else if (snap.phase === "connecting") {
    dot.className = "dot dot-busy";
    status.textContent = snap.route.kind === "manual" ? "Connecting proxy…" : "Connecting VPN…";
    ipLine.textContent = "Account traffic is blocked until the new IP is verified.";
    placeholderTitle.textContent = "Connecting…";
    placeholderText.textContent =
      "Account pages are paused so nothing can leak on your real IP. They reload automatically once the new IP is proven.";
    if (connectingTooLong) {
      routeActions.classList.remove("hidden");
      message.textContent =
        "This is taking longer than usual. You can keep waiting, try again, or switch to Direct.";
    }
  } else if (snap.phase === "connected") {
    dot.className = "dot dot-on";
    status.textContent = snap.route.kind === "manual" ? "Proxy connected" : "VPN connected";
    ipLine.innerHTML =
      snap.directIp && snap.publicIp
        ? `<span class="from">${escapeHtml(snap.directIp)}</span> → <strong>${escapeHtml(snap.publicIp)}</strong>`
        : snap.publicIp
          ? `Public IP <strong>${escapeHtml(snap.publicIp)}</strong>`
          : "";
    placeholderTitle.textContent = "Preparing your account…";
    placeholderText.textContent = "One moment.";
  } else {
    dot.className = "dot dot-fail";
    status.textContent = "Blocked — route failed";
    ipLine.textContent = "Account traffic stays blocked. Nothing leaked.";
    message.classList.add("fail");
    banner.textContent =
      snap.message ?? "The route failed. Account traffic is blocked (fail-closed).";
    banner.classList.remove("hidden");
    banner.classList.add("fail");
    routeActions.classList.remove("hidden");
    placeholderTitle.textContent = "Traffic blocked";
    placeholderText.textContent =
      "The VPN/proxy route could not be verified, so account pages stay closed instead of loading on your real IP. Try again, pick another profile, or switch to Direct.";
  }

  // Any visible route error gets a working exit, whatever the phase.
  if (snap.message && snap.phase !== "connecting") {
    routeActions.classList.remove("hidden");
  }

  $("ip-chip").textContent = snap.publicIp ? `IP: ${snap.publicIp}` : "IP: …";
  $("crypto-warning").classList.toggle("hidden", snap.encryptionAvailable);
  $("warnings").innerHTML = snap.warnings
    .filter((w) => !w.includes("keychain"))
    .map((w) => `<p class="note note-warn">${escapeHtml(w)}</p>`)
    .join("");

  // Profiles
  const select = $<HTMLSelectElement>("profile-select");
  select.innerHTML = "";
  if (snap.profiles.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No VPN profile yet";
    select.appendChild(option);
  }
  for (const profile of snap.profiles) {
    const option = document.createElement("option");
    option.value = profile.id;
    option.textContent = `${profile.name} · ${providerById(profile.provider).name}`;
    option.selected = profile.id === snap.selectedProfileId;
    select.appendChild(option);
  }

  const profileList = $("profile-list");
  profileList.innerHTML = "";
  for (const profile of snap.profiles) {
    const li = document.createElement("li");
    li.innerHTML = `
      <span class="p-name">${escapeHtml(profile.name)}</span>
      <span class="p-meta">${escapeHtml(profile.endpointHost)}:${profile.endpointPort}</span>
      <button class="mini-btn" data-action="rename">Rename</button>
      <button class="mini-btn danger" data-action="delete">Delete</button>`;
    li.querySelector('[data-action="rename"]')?.addEventListener("click", () => {
      showModal({
        title: "Rename VPN profile",
        input: { value: profile.name, placeholder: "Profile name" },
        okLabel: "Save",
        onOk: async (value) => {
          await invoke("rename_profile", { profileId: profile.id, name: value });
        },
      });
    });
    li.querySelector('[data-action="delete"]')?.addEventListener("click", () => {
      showModal({
        title: "Delete this VPN profile?",
        bodyHtml: `<p>“${escapeHtml(profile.name)}” and its stored config will be removed from this device.</p>`,
        okLabel: "Delete",
        onOk: async () => {
          await invoke("delete_profile", { profileId: profile.id });
        },
      });
    });
    profileList.appendChild(li);
  }

  // Accounts
  const accountList = $("account-list");
  accountList.innerHTML = "";
  for (const account of snap.accounts) {
    const li = document.createElement("li");
    li.className = account.id === snap.activeAccountId ? "active" : "";
    const initial = escapeHtml(account.name.trim().charAt(0).toUpperCase() || "A");
    li.innerHTML = `
      <span class="avatar">${initial}</span>
      <span class="account-name">${escapeHtml(account.name)}</span>
      <span class="account-actions">
        <button class="mini-btn" data-action="rename">Rename</button>
        <button class="mini-btn danger" data-action="delete">Delete</button>
      </span>`;
    li.addEventListener("click", async (event) => {
      if ((event.target as HTMLElement).closest("button")) return;
      try {
        await invoke("switch_account", { accountId: account.id });
      } catch (error) {
        fail(error);
      }
    });
    li.querySelector('[data-action="rename"]')?.addEventListener("click", () => {
      showModal({
        title: "Rename account",
        input: { value: account.name, placeholder: "Account name" },
        okLabel: "Save",
        onOk: async (value) => {
          await invoke("rename_account", { accountId: account.id, name: value });
        },
      });
    });
    li.querySelector('[data-action="delete"]')?.addEventListener("click", () => {
      showModal({
        title: "Delete this account?",
        bodyHtml: `<p>“${escapeHtml(account.name)}” will be removed and its isolated login data on this device will be deleted. This cannot be undone.</p>`,
        okLabel: "Delete",
        onOk: async () => {
          await invoke("delete_account", { accountId: account.id });
        },
      });
    });
    accountList.appendChild(li);
  }

  const active = snap.accounts.find((a) => a.id === snap.activeAccountId);
  const urlPill = $("url-pill");
  const urlText = active?.lastUrl ?? "muse.ai";
  urlPill.textContent = urlText.replace(/^https:\/\//, "");
  urlPill.title = urlText;

  // Privacy isolation controls (do not fight the user while editing).
  const iso = snap.isolation;
  const eff = snap.effectiveIsolation;
  const setSelect = (id: string, value: string) => {
    const el = $<HTMLSelectElement>(id);
    if (document.activeElement !== el) el.value = value;
  };
  setSelect("iso-tz-mode", iso.timezoneMode);
  setSelect("iso-tz-custom", iso.customTimezone);
  setSelect("iso-lang-mode", iso.languageMode);
  setSelect("iso-lang-custom", iso.customLanguage);
  setSelect("iso-geo", iso.geolocation);
  const webrtc = $<HTMLInputElement>("iso-webrtc");
  if (document.activeElement !== webrtc) webrtc.checked = iso.blockWebrtc;
  $("iso-tz-custom").classList.toggle("hidden", iso.timezoneMode !== "custom");
  $("iso-lang-custom").classList.toggle("hidden", iso.languageMode !== "custom");
  const effTz = eff.timezone ?? "system timezone";
  const effLang = eff.language ?? "system language";
  $("privacy-summary").textContent = `· ${effTz}`;
  $("iso-effective").textContent =
    `Pages currently see: ${effTz} · ${effLang} · location ${eff.geolocation}` +
    `${eff.blockWebrtc ? " · WebRTC blocked" : ""} (${eff.source}). ` +
    "Changing a setting reloads account pages.";
  $("zoom-reset").textContent = `${Math.round(snap.zoom * 100)}%`;

  // Prefill manual proxy form from saved route (never the password).
  if (snap.route.kind === "manual") {
    manualType = snap.route.proxyType === "http" ? "http" : "socks5";
    updateManualSegments();
    const host = $<HTMLInputElement>("manual-host");
    const port = $<HTMLInputElement>("manual-port");
    const user = $<HTMLInputElement>("manual-user");
    if (document.activeElement !== host) host.value = snap.route.host;
    if (document.activeElement !== port) port.value = String(snap.route.port);
    if (document.activeElement !== user) user.value = snap.route.username;
  }
}

// --------------------------------------------------------------- actions

function updateManualSegments() {
  $("manual-type-socks5").classList.toggle("active", manualType === "socks5");
  $("manual-type-http").classList.toggle("active", manualType === "http");
}

async function setRoute(pref: RoutePref) {
  try {
    await invoke("set_route", { pref });
  } catch (error) {
    fail(error);
  }
}

function providerGuideHtml(providerId: string): string {
  const provider = providerById(providerId);
  const badge =
    provider.status === "wireguard"
      ? '<span class="badge badge-ok">WireGuard .conf supported</span>'
      : provider.status === "openvpn-only"
        ? '<span class="badge badge-no">OpenVPN only — not supported yet</span>'
        : '<span class="badge badge-no">Not verified</span>';
  const steps =
    provider.steps.length > 0
      ? `<ol>${provider.steps.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ol>`
      : "";
  const note = provider.note ? `<p class="provider-note">${escapeHtml(provider.note)}</p>` : "";
  const link = provider.guideUrl
    ? `<p><a href="#" id="provider-guide-link">Open the official ${escapeHtml(provider.name)} guide</a></p>`
    : "";
  // The step-by-step guide lives in a closed <details>: it is long, and
  // it must never decide the modal's height or push the footer buttons
  // off-screen. Only the status badge shows up front.
  return `<p>${badge}</p>
    <details id="import-guide-details">
      <summary>How to get the .conf</summary>
      ${steps}${note}${link}
      <p class="provider-note">A .conf file contains your private key — treat it like a password. Muse Deck stores it encrypted with your OS keychain and never sends it anywhere except your VPN server.</p>
    </details>`;
}

function showImportFlow() {
  const options = PROVIDERS.map(
    (p) =>
      `<option value="${p.id}">${escapeHtml(p.name)}${p.status === "wireguard" ? "" : " — not supported yet"}</option>`,
  ).join("");
  showModal({
    title: "Import a VPN profile",
    wide: true,
    bodyHtml: `
      <label class="field-label" for="import-provider">Provider</label>
      <select id="import-provider">${options}</select>
      <div id="import-guide"></div>
      <label class="field-label" for="import-name">Profile name</label>
      <input id="import-name" type="text" placeholder="e.g. Australia — Sydney" autocomplete="off">
      <details id="import-paste-box">
        <summary>File picker not working? Paste the config instead</summary>
        <label class="field-label" for="import-paste">Paste the whole .conf contents</label>
        <textarea id="import-paste" rows="6" spellcheck="false" autocomplete="off" placeholder="[Interface]&#10;PrivateKey = …"></textarea>
        <p class="provider-note">Pasted configs go through the same strict parser and encrypted storage. The text is never logged.</p>
      </details>
    `,
    okLabel: "Choose .conf file…",
    onOk: async () => {
      const providerId = $<HTMLSelectElement>("import-provider").value;
      const provider = providerById(providerId);
      if (provider.status !== "wireguard") {
        toast(`${provider.name} cannot be imported yet — see the note in the guide.`);
        return false;
      }
      const name =
        $<HTMLInputElement>("import-name").value.trim() || `${provider.name} profile`;
      const pasted = $<HTMLTextAreaElement>("import-paste").value.trim();
      if (pasted) {
        await invoke("import_profile_text", { provider: providerId, name, text: pasted });
        toast("VPN profile imported. Flip the VPN switch to connect.");
        return;
      }
      const path = await invoke<string | null>("pick_conf_file");
      if (!path) {
        toast("No file chosen — import cancelled.");
        return false;
      }
      await invoke("import_profile", { provider: providerId, name, path });
      toast("VPN profile imported. Flip the VPN switch to connect.");
    },
  });
  const select = $<HTMLSelectElement>("import-provider");
  const guide = $("import-guide");
  const update = () => {
    guide.innerHTML = providerGuideHtml(select.value);
    const link = document.getElementById("provider-guide-link");
    link?.addEventListener("click", async (event) => {
      event.preventDefault();
      const url = providerById(select.value).guideUrl;
      if (url) {
        try {
          await invoke("open_external", { url });
        } catch (error) {
          fail(error);
        }
      }
    });
    const okButton = $<HTMLButtonElement>("modal-ok");
    okButton.disabled = providerById(select.value).status !== "wireguard";
    okButton.style.opacity = okButton.disabled ? "0.45" : "1";
  };
  select.addEventListener("change", update);
  update();
  const paste = $<HTMLTextAreaElement>("import-paste");
  paste.addEventListener("input", () => {
    $<HTMLButtonElement>("modal-ok").textContent = paste.value.trim()
      ? "Import pasted config"
      : "Choose .conf file…";
  });
}

function showDiagnostics() {
  const snap = snapshot;
  const lines = [
    `Muse Deck v${snap?.version ?? "?"}`,
    `Route: ${snap?.route.kind ?? "?"} · phase: ${snap?.phase ?? "?"}`,
    `Accounts: ${snap?.accounts.length ?? 0} · VPN profiles: ${snap?.profiles.length ?? 0}`,
    `Encryption available: ${snap?.encryptionAvailable ? "yes" : "no"}`,
    `Shell viewport: ${window.innerWidth}x${window.innerHeight} @${window.devicePixelRatio}x`,
    `Isolation: tz=${snap?.effectiveIsolation.timezone ?? "system"} lang=${snap?.effectiveIsolation.language ?? "system"} geo=${snap?.effectiveIsolation.geolocation ?? "?"} webrtcBlocked=${snap?.effectiveIsolation.blockWebrtc ?? "?"} (${snap?.effectiveIsolation.source ?? "?"})`,
    `Zoom: ${snap ? Math.round(snap.zoom * 100) : "?"}%`,
    `Public IP shown: ${snap?.publicIp ?? "unknown"}`,
    `Last message: ${snap?.message ?? "none"}`,
    ...(snap?.warnings.map((w) => `Warning: ${w}`) ?? []),
  ];
  showModal({
    title: "Diagnostics",
    wide: true,
    bodyHtml: `<p>Safe to share when reporting a bug — no keys or configs included.</p>
      <pre id="diagnostics-text" class="diagnostics">${escapeHtml(lines.join("\n"))}</pre>`,
    okLabel: "Copy diagnostics",
    onOk: async () => {
      await navigator.clipboard.writeText(lines.join("\n"));
      toast("Diagnostics copied.");
    },
  });
}

function wireEvents() {
  $<HTMLButtonElement>("vpn-switch").addEventListener("click", async () => {
    if (!snapshot) return;
    if (snapshot.route.kind === "vpn" && snapshot.phase !== "failed") {
      await setRoute({ kind: "direct" });
    } else {
      if (snapshot.profiles.length === 0) {
        showImportFlow();
        return;
      }
      await setRoute({ kind: "vpn" });
    }
  });

  $<HTMLSelectElement>("profile-select").addEventListener("change", async (event) => {
    const profileId = (event.target as HTMLSelectElement).value;
    if (!profileId) return;
    try {
      await invoke("select_profile", { profileId });
      if (snapshot?.route.kind === "vpn") {
        await setRoute({ kind: "vpn" });
      }
    } catch (error) {
      fail(error);
    }
  });

  $("version-note").addEventListener("click", showDiagnostics);
  $("version-note").title = "Click for diagnostics (safe to share)";
  $("version-note").style.cursor = "pointer";
  $("import-profile").addEventListener("click", showImportFlow);
  $("profile-help").addEventListener("click", showImportFlow);
  $("route-retry").addEventListener("click", async () => {
    try {
      await invoke("retry_route");
    } catch (error) {
      fail(error);
    }
  });
  $("route-direct").addEventListener("click", () => setRoute({ kind: "direct" }));

  $("manual-type-socks5").addEventListener("click", () => {
    manualType = "socks5";
    updateManualSegments();
  });
  $("manual-type-http").addEventListener("click", () => {
    manualType = "http";
    updateManualSegments();
  });
  $("manual-apply").addEventListener("click", async () => {
    const host = $<HTMLInputElement>("manual-host").value.trim();
    const port = Number($<HTMLInputElement>("manual-port").value);
    const username = $<HTMLInputElement>("manual-user").value.trim();
    const password = $<HTMLInputElement>("manual-pass").value;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      toast("Enter a valid proxy host and port (1–65535).");
      return;
    }
    try {
      if (password) {
        await invoke("set_manual_password", { password });
        $<HTMLInputElement>("manual-pass").value = "";
      }
      await setRoute({ kind: "manual", proxyType: manualType, host, port, username });
    } catch (error) {
      fail(error);
    }
  });

  $("add-account").addEventListener("click", () => {
    const count = (snapshot?.accounts.length ?? 0) + 1;
    showModal({
      title: "Add account",
      bodyHtml: "<p>The new account gets its own isolated login. Sign in after it opens.</p>",
      input: { value: `Account ${count}`, placeholder: "Account name" },
      okLabel: "Add",
      onOk: async (value) => {
        await invoke("add_account", { name: value });
      },
    });
  });

  document.querySelectorAll<HTMLButtonElement>(".theme-seg").forEach((button) => {
    button.addEventListener("click", async () => {
      try {
        await invoke("set_theme", { theme: button.dataset.theme ?? "auto" });
      } catch (error) {
        fail(error);
      }
    });
  });

  for (const [id, action] of [
    ["nav-back", "back"],
    ["nav-forward", "forward"],
    ["nav-reload", "reload"],
    ["nav-home", "home"],
  ] as const) {
    $(id).addEventListener("click", async () => {
      try {
        await invoke("nav_action", { action });
      } catch (error) {
        fail(error);
      }
    });
  }

  $("ip-chip").addEventListener("click", async () => {
    try {
      await invoke("check_ip");
      toast("Checking public IP…");
    } catch (error) {
      fail(error);
    }
  });

  // Privacy isolation controls.
  const tzCustom = $<HTMLSelectElement>("iso-tz-custom");
  for (const tz of TIMEZONES) {
    const option = document.createElement("option");
    option.value = tz;
    option.textContent = tz.replaceAll("_", " ");
    tzCustom.appendChild(option);
  }
  const langCustom = $<HTMLSelectElement>("iso-lang-custom");
  for (const lang of LANGUAGES) {
    const option = document.createElement("option");
    option.value = lang;
    option.textContent = lang;
    langCustom.appendChild(option);
  }
  const applyIsolation = async () => {
    if (!snapshot) return;
    const settings: IsolationSettings = {
      timezoneMode: $<HTMLSelectElement>("iso-tz-mode").value,
      customTimezone: tzCustom.value,
      languageMode: $<HTMLSelectElement>("iso-lang-mode").value,
      customLanguage: langCustom.value,
      geolocation: $<HTMLSelectElement>("iso-geo").value,
      blockWebrtc: $<HTMLInputElement>("iso-webrtc").checked,
    };
    // Show/hide custom pickers immediately, before the round-trip.
    tzCustom.classList.toggle("hidden", settings.timezoneMode !== "custom");
    langCustom.classList.toggle("hidden", settings.languageMode !== "custom");
    try {
      await invoke("set_isolation", { settings });
      toast("Privacy isolation updated — account pages reloaded.");
    } catch (error) {
      fail(error);
    }
  };
  for (const id of ["iso-tz-mode", "iso-tz-custom", "iso-lang-mode", "iso-lang-custom", "iso-geo", "iso-webrtc"]) {
    $(id).addEventListener("change", applyIsolation);
  }

  // Page zoom: helps the Muse composer fit in narrow windows.
  const applyZoom = async (zoom: number) => {
    try {
      await invoke("set_zoom", { zoom: Math.min(1.5, Math.max(0.5, zoom)) });
    } catch (error) {
      fail(error);
    }
  };
  $("zoom-in").addEventListener("click", () => applyZoom((snapshot?.zoom ?? 1) + 0.1));
  $("zoom-out").addEventListener("click", () => applyZoom((snapshot?.zoom ?? 1) - 0.1));
  $("zoom-reset").addEventListener("click", () => applyZoom(1));

  // Keyboard navigation in the shell. Keys typed into the account
  // page are handled by the account init script (Ctrl+R / F5 /
  // Alt+arrows); the shell never receives those.
  document.addEventListener("keydown", async (event) => {
    const mod = event.ctrlKey || event.metaKey;
    const target = event.target as HTMLElement;
    const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
    if (modalOpen) return;
    if ((mod && (event.key === "r" || event.key === "R")) || event.key === "F5") {
      event.preventDefault();
      try { await invoke("nav_action", { action: "reload" }); } catch (error) { fail(error); }
    } else if (event.altKey && event.key === "ArrowLeft") {
      event.preventDefault();
      try { await invoke("nav_action", { action: "back" }); } catch (error) { fail(error); }
    } else if (event.altKey && event.key === "ArrowRight") {
      event.preventDefault();
      try { await invoke("nav_action", { action: "forward" }); } catch (error) { fail(error); }
    } else if (mod && !typing && (event.key === "+" || event.key === "=")) {
      event.preventDefault();
      applyZoom((snapshot?.zoom ?? 1) + 0.1);
    } else if (mod && !typing && event.key === "-") {
      event.preventDefault();
      applyZoom((snapshot?.zoom ?? 1) - 0.1);
    } else if (mod && !typing && event.key === "0") {
      event.preventDefault();
      applyZoom(1);
    }
  });

  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => {
      if (snapshot) applyTheme(snapshot.theme);
    });

  // Keep the native account webview glued to the placeholder pane.
  const host = $("view-host");
  let boundsQueued = false;
  const sendBounds = () => {
    if (boundsQueued) return;
    boundsQueued = true;
    requestAnimationFrame(async () => {
      boundsQueued = false;
      const rect = host.getBoundingClientRect();
      try {
        await invoke("set_view_bounds", {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
        });
      } catch {
        // Bounds are best-effort; the next resize retries.
      }
    });
  };
  new ResizeObserver(sendBounds).observe(host);
  window.addEventListener("resize", sendBounds);
  window.addEventListener("focus", sendBounds);
  document.addEventListener("visibilitychange", sendBounds);
  // Rust asks for a re-measure after window resize/DPI/maximize,
  // transitions ResizeObserver can miss.
  void listen("refit-bounds", sendBounds);
  sendBounds();
}

async function main() {
  wireEvents();
  await listen<Snapshot>("state-changed", (event) => render(event.payload));
  await listen<string>("toast", (event) => toast(event.payload));
  const initial = await invoke<Snapshot>("get_snapshot");
  render(initial);
}

main().catch(fail);
