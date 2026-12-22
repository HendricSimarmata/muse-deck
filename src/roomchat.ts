// Room & broadcast — full page.
// Many rooms can be saved on this device; one is open at a time.
// Supabase config is saved explicitly (Save button + connection
// test) in localStorage; members only ever see an invite link.
// All room access goes through token-validating RPCs — never anon
// table reads, never the service_role/secret key. Member invite
// links the owner created here are kept locally so they can be
// copied again; the server only stores token hashes, so a link
// made on another device cannot be shown here (rotate instead).
// The agent stream is one chat box, polled incrementally by
// message id so new messages append without scroll jumps.
// Broadcast injects into On accounts one at a time.
import { invoke } from "@tauri-apps/api/core";
import { t } from "./i18n";

export interface RoomEntry {
  room: string; token: string; name: string; title: string;
  mode: string; role: string; closed: boolean;
  links: Record<string, string>;
}
export interface RoomStore {
  url: string; anon: string; rooms: RoomEntry[];
  active: string; lastName: string;
}
export interface MemberInfo {
  name: string; role: string; online: boolean; revoked: boolean;
  // Presence note: "listening" only while an agent's listen loop
  // is actually running. Joining once heartbeats online with an
  // empty note, so online alone must never read as "can reply".
  note: string; lastSeenAt: string | null;
}
interface RawMember {
  name: string; role?: string; online?: boolean; revoked?: boolean;
  note?: string | null; last_seen_at?: string | null;
}
interface RoomInfo {
  title?: string; mode?: string; closed?: boolean; role?: string;
  turn?: string | null; designated?: string | null; members?: RawMember[];
}

/** Normalize one member row from room_info or presence (both
 *  carry note/last_seen_at; older room_info rows may omit them). */
export function parseMember(m: RawMember): MemberInfo {
  return {
    name: m.name, role: m.role || "", online: !!m.online,
    revoked: !!m.revoked,
    note: typeof m.note === "string" ? m.note : "",
    lastSeenAt: typeof m.last_seen_at === "string" && m.last_seen_at
      ? m.last_seen_at : null,
  };
}

/** Fill note/lastSeenAt from presence rows when room_info came
 *  from a schema older than those fields (absent, not empty):
 *  presence has carried them all along, so the label stays
 *  honest before the owner re-Runs schema.sql. */
export function mergePresenceNotes(
  members: MemberInfo[], presence: RawMember[],
): MemberInfo[] {
  const byName = new Map(presence.map((p) => [p.name, parseMember(p)]));
  return members.map((m) => {
    const p = byName.get(m.name);
    return p ? { ...m, note: p.note, lastSeenAt: p.lastSeenAt } : m;
  });
}

export type MemberPresence = "ready" | "listening" | "online" | "offline";

/** The honest four states: "ready" only while an agent blocks in
 *  foreground `wait` (its next message lands in its turn, so it
 *  will reply); "listening" is a detached background loop that may
 *  never wake the agent — live bug: both showed listening, nobody
 *  replied. A stale note on an offline member is just offline. */
export function memberPresence(
  m: Pick<MemberInfo, "online" | "note" | "revoked">,
): MemberPresence {
  if (!m.online || m.revoked) return "offline";
  const note = m.note.trim();
  return note === "ready" ? "ready" : note === "listening" ? "listening" : "online";
}

export function memberPresenceMark(p: MemberPresence): string {
  return p === "ready" ? "●" : p === "listening" ? "◑" : p === "online" ? "◐" : "○";
}

/** Relative "last seen" bucket for an offline member, or null
 *  when there is no usable timestamp. */
export function lastSeenAgo(
  lastSeenAt: string | null, nowMs: number = Date.now(),
): { unit: "justNow" | "minutes" | "hours" | "days"; n: number } | null {
  if (!lastSeenAt) return null;
  const then = Date.parse(lastSeenAt);
  if (!Number.isFinite(then)) return null;
  const mins = Math.floor((nowMs - then) / 60000);
  if (mins < 1) return { unit: "justNow", n: 0 };
  if (mins < 60) return { unit: "minutes", n: mins };
  const hours = Math.floor(mins / 60);
  if (hours < 24) return { unit: "hours", n: hours };
  return { unit: "days", n: Math.floor(hours / 24) };
}

/** Localized honest label: "listening", "online — not listening
 *  yet", or "offline · last seen …" when a timestamp exists. */
export function memberPresenceLabel(m: MemberInfo): string {
  const p = memberPresence(m);
  if (p === "ready") return t("roomReady");
  if (p === "listening") return t("roomListening");
  if (p === "online") return t("roomOnlineNotListening");
  const ago = lastSeenAgo(m.lastSeenAt);
  if (!ago) return t("roomOffline");
  const seen = ago.unit === "justNow" ? t("roomLastSeenJustNow")
    : ago.unit === "minutes" ? t("roomLastSeenMinutes", { n: ago.n })
    : ago.unit === "hours" ? t("roomLastSeenHours", { n: ago.n })
    : t("roomLastSeenDays", { n: ago.n });
  return `${t("roomOffline")} · ${seen}`;
}

/** Bridge member name from an account name: room names allow
 *  [A-Za-z0-9_.-]; anything else becomes "-". Never empty. */
export function bridgeMemberName(accountName: string): string {
  const cleaned = accountName.trim().replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "").replace(/-+$/, "").slice(0, 64);
  return cleaned || "agent";
}

/** A room message triggers the bridge unless a bridged member
 *  wrote it (their own replies must never retrigger — loop). */
export function shouldBridgeTrigger(
  from: string, bridgedNames: string[],
): boolean {
  return !bridgedNames.includes(from);
}

/** @mention picks responders (Hermes group-chat concept): a
 *  message naming bridged members asks only them; no mention
 *  asks everyone seated. An email-like a@Name never counts. */
export function mentionedBridgeNames(
  body: string, names: string[],
): string[] {
  if (/(^|[^A-Za-z0-9_.-])@(all|everyone)(?![A-Za-z0-9_.-])/i.test(body)) {
    return [...names];
  }
  return names.filter((name) =>
    new RegExp(`(^|[^A-Za-z0-9_.-])@${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_.-])`, "i")
      .test(body));
}

/** A bridged account may pass instead of posting filler. */
export function bridgeReplyIsPass(reply: string): boolean {
  return /^pass\.?$/i.test(reply.trim());
}

/** Prompt injected into the account's own chat. Recent room
 *  context + the new message; reply text only, it is posted
 *  verbatim to the room. */
export function bridgePrompt(
  roomTitle: string, memberName: string,
  context: Array<{ from: string; body: string }>,
  message: { from: string; body: string },
): string {
  const lines = context.slice(-8)
    .map((m) => `${m.from}: ${m.body}`).join("\n");
  return `[Room chat "${roomTitle}" — you are "${memberName}"]\n` +
    (lines ? `Recent messages:\n${lines}\n` : "") +
    `New message from ${message.from}: ${message.body}\n` +
    `Reply as ${memberName} with only your reply text (it will be posted to the room verbatim). ` +
    `If you have nothing useful to add, reply with exactly PASS.`;
}

interface RoomMedia {
  id: string; kind: string; mime: string; name: string;
  size: number; sha256: string;
}
interface RoomMessage {
  id: number; from: string; body: string; created_at?: string;
  media?: RoomMedia | null;
}

// Media transfer mirrors roomchat/supabase/schema.sql: 512 KiB
// chunks through token-validated RPCs, no public storage bucket.
export const MEDIA_CHUNK = 512 * 1024;
const MEDIA_TYPES: Record<string, { kind: string; mime: string; maxMb: number }> = {
  png: { kind: "image", mime: "image/png", maxMb: 8 },
  jpg: { kind: "image", mime: "image/jpeg", maxMb: 8 },
  jpeg: { kind: "image", mime: "image/jpeg", maxMb: 8 },
  webp: { kind: "image", mime: "image/webp", maxMb: 8 },
  gif: { kind: "image", mime: "image/gif", maxMb: 8 },
  mp4: { kind: "video", mime: "video/mp4", maxMb: 25 },
  webm: { kind: "video", mime: "video/webm", maxMb: 25 },
  mov: { kind: "video", mime: "video/quicktime", maxMb: 25 },
};

/** Client-side pre-check; the server re-validates everything
 *  (type, size, sha256, magic bytes) before a message exists. */
export function validateMediaFile(
  name: string, type: string, size: number,
): { kind: string; mime: string } | { error: string } {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const byExt = MEDIA_TYPES[ext];
  const byMime = Object.values(MEDIA_TYPES).find((v) => v.mime === type);
  const found = byExt ?? byMime;
  if (size <= 0) return { error: "roomMediaBadType" };
  if (!found) {
    // Any other file is allowed as a generic attachment (25 MB).
    if (size > 25 * 1024 * 1024) return { error: "roomMediaTooBigVideo" };
    return { kind: "file", mime: type || "application/octet-stream" };
  }
  if (size > found.maxMb * 1024 * 1024) {
    return { error: found.kind === "image" ? "roomMediaTooBigImage" : "roomMediaTooBigVideo" };
  }
  return { kind: found.kind, mime: found.mime };
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
interface RoomTask { id: number; title: string; status: string; assignee?: string | null }
const LS = "muse-deck.roomchat";
const LS_PROMPTS = "muse-deck.prompts";
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TASK_STATUSES = ["open", "doing", "blocked", "done"];

const entryKey = (e: Pick<RoomEntry, "room" | "name">) => `${e.room}\n${e.name}`;
const displayTitle = (e: RoomEntry) => e.title.trim() || e.room;

/** Accept both store shapes: the old single-room config
 *  {url, anon, room, token, name, mode} migrates to a one-room
 *  list; the current shape is validated field by field so a
 *  half-written value can never crash the page. */
export function migrateRoomStore(raw: unknown): RoomStore {
  const empty: RoomStore = { url: "", anon: "", rooms: [], active: "", lastName: "" };
  if (!raw || typeof raw !== "object") return empty;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const store: RoomStore = {
    url: str(r.url), anon: str(r.anon), rooms: [],
    active: str(r.active), lastName: str(r.lastName),
  };
  if (Array.isArray(r.rooms)) {
    for (const item of r.rooms) {
      if (!item || typeof item !== "object") continue;
      const e = item as Record<string, unknown>;
      if (!str(e.room) || !str(e.token) || !str(e.name)) continue;
      const links: Record<string, string> = {};
      if (e.links && typeof e.links === "object") {
        for (const [k, v] of Object.entries(e.links as Record<string, unknown>)) {
          if (typeof v === "string" && v) links[k] = v;
        }
      }
      store.rooms.push({
        room: str(e.room), token: str(e.token), name: str(e.name),
        title: str(e.title), mode: str(e.mode) || "parallel",
        role: str(e.role), closed: e.closed === true, links,
      });
    }
  } else if (str(r.room) && str(r.token)) {
    // Old single-room config: keep the room, it becomes the list.
    store.rooms.push({
      room: str(r.room), token: str(r.token),
      name: str(r.name) || "Owner", title: "",
      mode: str(r.mode) || "parallel", role: "", closed: false, links: {},
    });
  }
  if (!store.rooms.some((e) => entryKey(e) === store.active)) {
    store.active = store.rooms.length ? entryKey(store.rooms[0]) : "";
  }
  if (!store.lastName && store.rooms.length) store.lastName = store.rooms[0].name;
  return store;
}

function loadStore(): RoomStore {
  try { return migrateRoomStore(JSON.parse(localStorage.getItem(LS) || "{}")); }
  catch { return migrateRoomStore(null); }
}
function $(id: string) { return document.getElementById(id) as HTMLElement; }
function input(id: string) { return $(id) as HTMLInputElement; }
function select(id: string) { return $(id) as HTMLSelectElement; }
function esc(s: string) { return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!)); }

/** Normalize what people actually paste: trailing slash, a copied
 *  /rest/v1 suffix, or a dashboard URL. Returns "" when unusable. */
export function normalizeSupabaseUrl(raw: string): string {
  let v = raw.trim().replace(/\/+$/, "");
  v = v.replace(/\/rest\/v1$/, "").replace(/\/+$/, "");
  const dash = v.match(/supabase\.com\/dashboard\/project\/([a-z0-9]+)/i);
  if (dash) return `https://${dash[1]}.supabase.co`;
  if (/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(v)) return v;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(v)) return v; // local dev / tests
  return "";
}

/** The secret/service_role key must never enter this app. */
export function isSecretKey(key: string): boolean {
  const k = key.trim();
  if (k.startsWith("sb_secret_")) return true;
  const parts = k.split(".");
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
      if (payload?.role === "service_role") return true;
    } catch { /* not a JWT we can read; length check still applies */ }
  }
  return false;
}

class RpcError extends Error {
  constructor(public status: number, public detail: string) { super(detail); }
}

/** A 404 from PostgREST on an RPC means the function is not in
 *  the database: the schema there is older than this app. That
 *  gets one plain instruction instead of a raw PostgREST error. */
export function isSchemaOutdated(e: unknown): boolean {
  return e instanceof RpcError &&
    (e.status === 404 || /could not find the function|pgrst202|schema cache/i.test(e.detail));
}
function friendly(e: unknown): string {
  if (isSchemaOutdated(e)) return t("roomSchemaOutdated");
  return e instanceof Error ? e.message : String(e);
}

async function rpc(store: RoomStore, fn: string, body: Record<string, unknown>) {
  let res: Response;
  try {
    res = await fetch(`${store.url.replace(/\/$/, "")}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { apikey: store.anon, ...(store.anon.startsWith("sb_") ? {} : { Authorization: `Bearer ${store.anon}` }), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new RpcError(0, t("roomNetFail", { error: String(e instanceof Error ? e.message : e) }));
  }
  const text = await res.text();
  if (!res.ok) {
    let detail = text;
    try { detail = (JSON.parse(text) as { message?: string }).message || text; } catch { /* keep raw */ }
    throw new RpcError(res.status, detail.replace(/^roomchat:\s*/, ""));
  }
  try { return JSON.parse(text); } catch { return null; }
}

function rand(n = 24) {
  const a = new Uint8Array(n); crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function initRoomchat(getAccounts: () => Array<{ id: string; name: string; sleeping: boolean }>, toast: (m: string) => void) {
  const store = loadStore();
  let members: MemberInfo[] = [];
  let tasks: RoomTask[] = [];
  let info: RoomInfo | null = null;
  let schemaOutdated = false;
  let lastInfoTry = 0;
  let lastMessageId = 0;
  let pollBusy = false;
  let broadcastBusy = false;
  let lastHeartbeat = 0;
  let connState: "off" | "saved" | "ok" | "bad" = store.url && store.anon ? "saved" : "off";
  // Last values pushed into the rename/mode/designated controls.
  // Polling must never clobber what the user is typing/selecting:
  // a control is only re-synced while it still holds the value we
  // last put there (or when the open room changed).
  let syncedFor = "";
  let syncedTitle = "";
  let syncedMode = "";
  let syncedDesignated = "";
  let membersSig = "";
  let tasksSig = "";
  let roomListSig = "";

  const persist = () => localStorage.setItem(LS, JSON.stringify(store));
  const active = (): RoomEntry | null =>
    store.rooms.find((e) => entryKey(e) === store.active) ?? null;
  // Bridge config lives up here: member rendering needs it to
  // show honest presence for seated accounts.
  interface BridgeCfg {
    on: boolean; accountIds: string[]; cursor: number;
    memberNames: Record<string, string>;
  }
  const LS_BRIDGE = "muse-deck.roomchat.bridge";
  const loadBridge = (): Record<string, BridgeCfg> => {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_BRIDGE) || "{}") as
        Record<string, Partial<BridgeCfg>>;
      const out: Record<string, BridgeCfg> = {};
      for (const [k, v] of Object.entries(raw)) {
        out[k] = {
          on: v?.on === true,
          accountIds: Array.isArray(v?.accountIds)
            ? v.accountIds.filter((x): x is string => typeof x === "string") : [],
          cursor: typeof v?.cursor === "number" ? v.cursor : 0,
          memberNames: v?.memberNames && typeof v.memberNames === "object"
            ? Object.fromEntries(Object.entries(v.memberNames)
              .filter(([, n]) => typeof n === "string")) : {},
        };
      }
      return out;
    } catch { return {}; }
  };
  const bridgeCfg = (entry: RoomEntry): BridgeCfg =>
    loadBridge()[entryKey(entry)] ||
    { on: false, accountIds: [], cursor: 0, memberNames: {} };
  const saveBridge = (entry: RoomEntry, cfg: BridgeCfg) => {
    const all = loadBridge(); all[entryKey(entry)] = cfg;
    localStorage.setItem(LS_BRIDGE, JSON.stringify(all));
  };
  /** Accounts seated in this room right now (bridge on). */
  const seatedAccounts = (entry: RoomEntry) => {
    const cfg = bridgeCfg(entry);
    return cfg.on
      ? getAccounts().filter((a) => cfg.accountIds.includes(a.id)) : [];
  };
  const auth = (e: RoomEntry) => ({ p_room: e.room, p_name: e.name, p_token: e.token });
  const role = () => info?.role || active()?.role || "";
  const isClosed = () => info?.closed ?? active()?.closed ?? false;
  const status = (m: string) => { $("room-status").textContent = m; };
  const saveStatus = (m: string) => { $("room-save-status").textContent = m; };
  /** Action outcomes must be visible where the user clicked: the
   *  status line sits at the top of a long page, far from the
   *  danger row, so a failure written only there reads as a dead
   *  button. Toast it as well. */
  const announce = (m: string) => { status(m); toast(m); };
  /** Close/reopen/delete/leave/rename/member-admin/task-edit RPCs
   *  only exist in the newest schema.sql. On an old schema those
   *  buttons must say so at click time instead of opening a confirm
   *  modal whose RPC then 404s into the off-screen status line. */
  const schemaGate = (): boolean => {
    if (!schemaOutdated) return false;
    announce(t("roomSchemaOutdated"));
    return true;
  };
  /** A gated action that still 404s (schema state was unknown or
   *  stale) flips the known state so the next click is gated and
   *  the warning banner shows. */
  const noteActionError = (e: unknown) => {
    if (isSchemaOutdated(e)) { schemaOutdated = true; renderAll(); }
    announce(friendly(e));
  };
  const roleLabel = (r: string) =>
    t(r === "owner" ? "roomRoleOwner" : r === "agent" ? "roomRoleAgent"
      : r === "observer" ? "roomRoleObserver" : "roomRoleUnknown");
  const modeLabel = (m: string) =>
    t(m === "chain" ? "roomModeChain" : m === "single" ? "roomModeSingle" : "roomModeParallel");

  function inviteLink(entry: RoomEntry, name: string, token: string): string {
    return `musedeck://room?room=${encodeURIComponent(entry.room)}&name=${encodeURIComponent(name)}&token=${encodeURIComponent(token)}&url=${encodeURIComponent(store.url)}&anon=${encodeURIComponent(store.anon)}`;
  }
  /** A stored link names its member; after a rename the same
   *  token keeps working under the new name. */
  function relinkName(link: string, newName: string): string {
    try {
      const u = new URL(link);
      u.searchParams.set("name", newName);
      return u.toString();
    } catch { return link; }
  }
  async function copyText(link: string) {
    try { await navigator.clipboard.writeText(link); }
    catch { input("room-invite").select(); document.execCommand("copy"); }
  }
  function showInvite(name: string, link: string) {
    const adv = document.getElementById("room-advanced") as HTMLDetailsElement | null;
    if (adv) adv.open = true;
    input("room-invite").value = link;
    $("room-invite-title").textContent = t("roomLinkFor", { name });
    $("room-invite-result").classList.remove("hidden");
  }
  function clearInvite() {
    input("room-invite").value = "";
    $("room-invite-title").textContent = "";
    $("room-invite-result").classList.add("hidden");
  }
  function busy(id: string, on: boolean, label?: string) {
    const b = $(id) as HTMLButtonElement;
    b.disabled = on;
    if (label) b.textContent = label;
  }

  // ---- confirm / edit modal ------------------------------------
  let modalResolve: ((v: string | null) => void) | null = null;
  let modalOpener: HTMLElement | null = null;
  function closeModal(value: string | null) {
    $("room-modal-backdrop").classList.add("hidden");
    const resolve = modalResolve;
    modalResolve = null;
    modalOpener?.focus();
    modalOpener = null;
    resolve?.(value);
  }
  /** Resolves the typed value ("" for a plain confirm), or null
   *  when cancelled. Destructive actions always go through here. */
  function askModal(opts: {
    title: string; body: string; confirmLabel: string;
    danger?: boolean; inputLabel?: string; inputValue?: string; inputMax?: number;
  }): Promise<string | null> {
    // A second ask while one is open must settle the first as
    // cancelled; overwriting modalResolve left its handler awaiting
    // forever, which read as a dead button.
    if (modalResolve) closeModal(null);
    // The backdrop lives inside #app in index.html, and main.ts
    // makes #app inert while any other overlay (tour, inbox,
    // sheet, lock, picker) is open — an inert room modal is
    // visible but unclickable. Portal it to <body>, like every
    // other overlay, so it can never be trapped that way.
    const backdrop = $("room-modal-backdrop");
    if (backdrop.parentElement !== document.body) {
      document.body.appendChild(backdrop);
    }
    modalOpener = document.activeElement as HTMLElement;
    $("room-modal-title").textContent = opts.title;
    $("room-modal-body").textContent = opts.body;
    const wrap = $("room-modal-input-wrap");
    wrap.classList.toggle("hidden", !opts.inputLabel);
    if (opts.inputLabel) {
      $("room-modal-input-label").textContent = opts.inputLabel;
      input("room-modal-input").value = opts.inputValue ?? "";
      input("room-modal-input").maxLength = opts.inputMax ?? 200;
    }
    const confirm = $("room-modal-confirm") as HTMLButtonElement;
    confirm.textContent = opts.confirmLabel;
    confirm.className = `btn ${opts.danger ? "btn-danger" : "btn-primary"}`;
    // Register the resolver before showing/focusing: a focus or
    // key handler firing in between must find a live modal.
    const promise = new Promise<string | null>((resolve) => {
      modalResolve = resolve;
    });
    backdrop.classList.remove("hidden");
    (opts.inputLabel ? input("room-modal-input") : confirm).focus();
    if (opts.inputLabel) input("room-modal-input").select();
    return promise;
  }
  $("room-modal-cancel").addEventListener("click", () => closeModal(null));
  $("room-modal-confirm").addEventListener("click", () =>
    closeModal($("room-modal-input-wrap").classList.contains("hidden")
      ? "" : input("room-modal-input").value));
  $("room-modal-backdrop").addEventListener("click", (e) => {
    if (e.target === $("room-modal-backdrop")) closeModal(null);
  });
  document.addEventListener("keydown", (e) => {
    if (!modalResolve) return;
    if (e.key === "Escape") closeModal(null);
    if (e.key === "Enter" && document.activeElement === input("room-modal-input")) {
      e.preventDefault();
      closeModal(input("room-modal-input").value);
    }
  });

  // ---- rendering -------------------------------------------------
  function renderConn() {
    const pill = $("room-conn-pill");
    pill.textContent = t(connState === "ok" ? "roomConnPillOk" : connState === "saved" ? "roomConnPillSaved" : connState === "bad" ? "roomConnPillBad" : "roomConnPillOff");
    pill.className = `room-pill room-pill-${connState}`;
  }

  function renderRoomList() {
    const sig = JSON.stringify(store.rooms.map((e) => [entryKey(e), e.title, e.role, e.mode, e.closed])) + store.active;
    if (sig === roomListSig) return;
    roomListSig = sig;
    const box = $("room-list");
    if (!store.rooms.length) {
      box.innerHTML = `<p class="note room-empty-note">${esc(t("roomNoRooms"))}</p>`;
      return;
    }
    box.innerHTML = store.rooms.map((e) => {
      const isActive = entryKey(e) === store.active;
      return `<button class="room-item${isActive ? " active" : ""}" type="button" data-room-key="${esc(entryKey(e))}" aria-current="${isActive}">` +
        `<span class="room-item-title">${esc(displayTitle(e))}</span>` +
        `<span class="room-item-meta">${esc(t("roomYouAre", { name: e.name }))}` +
        `${e.role ? ` · ${esc(roleLabel(e.role))}` : ""} · ${esc(modeLabel(e.mode).split(" — ")[0])}` +
        `${e.closed ? ` · <span class="room-badge room-badge-closed">${esc(t("roomClosedBadge"))}</span>` : ""}` +
        `${isActive ? ` · <span class="room-badge">${esc(t("roomOpenNow"))}</span>` : ""}</span></button>`;
    }).join("");
    box.querySelectorAll<HTMLButtonElement>("[data-room-key]").forEach((b) =>
      b.addEventListener("click", () => {
        if (b.dataset.roomKey === store.active) return;
        store.active = b.dataset.roomKey ?? "";
        persist();
        resetRoomView();
        renderAll();
        void poll(true);
      }));
  }

  function fillMemberSelect(id: string, noneLabel: string, excludeObserver: boolean) {
    const sel = select(id);
    const keep = sel.value;
    const names = members.filter((m) => !m.revoked && (!excludeObserver || m.role !== "observer"))
      .map((m) => m.name);
    const sig = names.join("\n");
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.innerHTML = `<option value="">${esc(noneLabel)}</option>` +
        names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("");
    }
    if (names.includes(keep)) sel.value = keep;
  }

  function renderCurrent() {
    const entry = active();
    $("room-current-empty").classList.toggle("hidden", !!entry);
    $("room-current-body").classList.toggle("hidden", !entry);
    const nonOwner = !!entry && !!role() && role() !== "owner";
    document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(".room-owner-only")
      .forEach((el) => { el.disabled = !entry || nonOwner; });
    if (!entry) { renderComposer(); return; }
    $("room-current-name").textContent = displayTitle(entry);
    $("room-current-meta").textContent = t("roomCurrentMeta", {
      name: entry.name, role: roleLabel(role()), mode: modeLabel(entry.mode),
    });
    const turnBits: string[] = [];
    if (entry.mode === "chain" && info?.turn) turnBits.push(t("roomTurnNow", { name: info.turn }));
    if (entry.mode === "single" && info?.designated) turnBits.push(t("roomDesignatedNow", { name: info.designated }));
    $("room-turn").textContent = turnBits.join(" · ");
    const warn = $("room-schema-warn");
    warn.classList.toggle("hidden", !schemaOutdated);
    if (schemaOutdated) warn.textContent = t("roomSchemaOutdated");
    $("room-closed-note").classList.toggle("hidden", !isClosed());
    const ownerNote = $("room-owner-note");
    ownerNote.classList.toggle("hidden", !nonOwner);
    if (nonOwner) ownerNote.textContent = t("roomOwnerOnlyNote", { role: roleLabel(role()) });
    const rename = input("room-rename-input");
    const modeSel = select("room-mode");
    fillMemberSelect("room-designated", t("roomDesignatedNone"), true);
    const designated = select("room-designated");
    if (syncedFor !== entryKey(entry)) {
      syncedFor = entryKey(entry);
      syncedTitle = entry.title;
      syncedMode = entry.mode;
      syncedDesignated = info?.designated ?? "";
      rename.value = syncedTitle;
      modeSel.value = syncedMode;
      designated.value = syncedDesignated;
    } else {
      if (rename.value === syncedTitle && entry.title !== syncedTitle) {
        rename.value = entry.title;
        syncedTitle = entry.title;
      }
      if (modeSel.value === syncedMode && entry.mode !== syncedMode) {
        modeSel.value = entry.mode;
        syncedMode = entry.mode;
      }
      const wantDesignated = info?.designated ?? "";
      if (designated.value === syncedDesignated && wantDesignated !== syncedDesignated &&
          [...designated.options].some((o) => o.value === wantDesignated)) {
        designated.value = wantDesignated;
        syncedDesignated = wantDesignated;
      }
    }
    ($("room-leave-btn") as HTMLButtonElement).disabled = role() === "owner";
    $("room-leave-note").classList.toggle("hidden", role() !== "owner");
    $("room-close-btn").classList.toggle("hidden", isClosed());
    $("room-reopen-btn").classList.toggle("hidden", !isClosed());
    renderComposer();
  }

  function renderComposer() {
    const entry = active();
    const observer = role() === "observer";
    const blocked = !entry || isClosed() || observer;
    ($("room-input") as HTMLTextAreaElement).disabled = blocked;
    ($("room-send") as HTMLButtonElement).disabled = blocked || mediaUploading;
    ($("room-attach") as HTMLButtonElement).disabled = blocked || mediaUploading;
    ($("room-attach-remove") as HTMLButtonElement).disabled = mediaUploading;
    const note = $("room-composer-note");
    note.classList.toggle("hidden", !blocked || !entry);
    if (entry && isClosed()) note.textContent = t("roomClosedNote");
    else if (entry && observer) note.textContent = t("roomObserverNote");
    const taskBlocked = !entry || isClosed() || observer;
    input("room-task-input").disabled = taskBlocked;
    select("room-task-assignee").disabled = taskBlocked;
    ($("room-task-add") as HTMLButtonElement).disabled = taskBlocked;
  }

  function renderMembers() {
    const entry = active();
    // Minute bucket in the sig so an offline member's relative
    // "last seen" keeps ticking while the room is polled.
    const advOpen = (document.getElementById("room-advanced") as HTMLDetailsElement | null)?.open ?? false;
    const sig = JSON.stringify([members, entry ? entry.name : "", role(),
      entry ? Object.keys(entry.links).sort() : [], advOpen,
      entry ? seatedAccounts(entry).map((a) => [a.id, a.sleeping]) : [],
      Math.floor(Date.now() / 60000)]);
    if (sig === membersSig) return;
    membersSig = sig;
    const box = $("room-member-list");
    // Seated bridge accounts are ready by construction (the app
    // itself answers); server presence lags up to a heartbeat.
    const seatedByName = new Map(entry
      ? seatedAccounts(entry).map((a) => [bridgeNameFor(entry, a.name, a.id), a]) : []);
    const presenceOf = (m: MemberInfo): MemberPresence => {
      const seated = seatedByName.get(m.name);
      if (seated) return seated.sleeping ? "offline" : "ready";
      if (entry && m.name === entry.name) return "ready";
      return memberPresence(m);
    };
    $("room-members").textContent = members.filter((m) => !m.revoked)
      .map((m) => `${memberPresenceMark(presenceOf(m))} ${m.name}`)
      .join("   ");
    fillMemberSelect("room-task-assignee", t("roomTaskAssigneeNone"), false);
    fillMemberSelect("room-designated", t("roomDesignatedNone"), true);
    if (!entry || !members.length) {
      box.innerHTML = `<p class="note room-empty-note">${esc(t("roomNoMembers"))}</p>`;
      return;
    }
    const ownerControls = role() === "owner" || !role();
    box.innerHTML = members.map((m) => {
      const hasLink = !!entry.links[m.name];
      const seated = seatedByName.get(m.name);
      const label = m.revoked ? t("roomRevoked")
        : seated ? `${roleLabel(m.role)} · ${seated.sleeping ? t("roomBridgeSleepingWarn") : bridgeAskingNow.has(`${entryKey(entry)}\n${m.name}`) ? t("roomBridgeAsking", { name: m.name }) : t("roomBridgeReady")}`
        : m.name === entry.name ? `${roleLabel(m.role)} · ${t("roomYouHere")}`
        : `${roleLabel(m.role)} · ${memberPresenceLabel(m)}`;
      // Link actions are advanced-only: the main flow is the
      // checkboxes, and Salin link rows confused first-time users.
      const actions: string[] = [];
      if (!advOpen) {
        return `<div class="room-member-row${m.revoked ? " revoked" : ""}">` +
          `<span class="room-member-main"><span aria-hidden="true">${memberPresenceMark(presenceOf(m))}</span> ` +
          `<strong>${esc(m.name)}</strong>${m.name === entry.name ? ` <span class="room-badge">${esc(t("roomYouBadge"))}</span>` : ""}` +
          `<span class="room-member-meta">${esc(label)}</span></span></div>`;
      }
      if (hasLink && !m.revoked) {
        actions.push(`<button class="mini-btn" type="button" data-member-action="copy" data-member="${esc(m.name)}">${esc(t("roomCopyLink"))}</button>`);
      }
      if (!m.revoked && (ownerControls || m.name === entry.name)) {
        actions.push(`<button class="mini-btn" type="button" data-member-action="rotate" data-member="${esc(m.name)}">${esc(t("roomRotate"))}</button>`);
        actions.push(`<button class="mini-btn" type="button" data-member-action="rename" data-member="${esc(m.name)}">${esc(t("roomRenameMember"))}</button>`);
        if (ownerControls && m.name !== entry.name) {
          actions.push(`<button class="mini-btn danger" type="button" data-member-action="remove" data-member="${esc(m.name)}">${esc(t("roomRemoveMember"))}</button>`);
        }
      }
      return `<div class="room-member-row${m.revoked ? " revoked" : ""}">` +
        `<span class="room-member-main"><span aria-hidden="true">${memberPresenceMark(presenceOf(m))}</span> ` +
        `<strong>${esc(m.name)}</strong>${m.name === entry.name ? ` <span class="room-badge">${esc(t("roomYouBadge"))}</span>` : ""}` +
        `<span class="room-member-meta">${esc(label)}` +
        `${!hasLink && !m.revoked ? ` · ${esc(t("roomNoLinkStored"))}` : ""}</span></span>` +
        (actions.length ? `<span class="room-member-actions">${actions.join("")}</span>` : "") +
        `</div>`;
    }).join("");
  }

  function renderTasks() {
    const entry = active();
    const blocked = !entry || isClosed() || role() === "observer";
    const sig = JSON.stringify([tasks, blocked]);
    if (sig === tasksSig) return;
    tasksSig = sig;
    const box = $("room-tasks");
    if (!entry || !tasks.length) {
      box.innerHTML = `<p class="note room-empty-note">${esc(t("roomTaskEmpty"))}</p>`;
      return;
    }
    box.innerHTML = tasks.map((x) =>
      `<div class="room-task">` +
      `<span class="room-task-title${x.status === "done" ? " done" : ""}">${x.status === "done" ? "✓" : "○"} ${esc(x.title)}` +
      `${x.assignee ? ` <small>· ${esc(x.assignee)}</small>` : ""}</span>` +
      `<select class="room-task-status" data-task-status="${x.id}" ${blocked ? "disabled" : ""} aria-label="${esc(t("roomTasks"))}">` +
      TASK_STATUSES.map((s) => `<option value="${s}"${s === x.status ? " selected" : ""}>${esc(t(`roomTaskStatus${s[0].toUpperCase()}${s.slice(1)}`))}</option>`).join("") +
      `</select>` +
      `<button class="mini-btn" type="button" data-task-edit="${x.id}" ${blocked ? "disabled" : ""}>${esc(t("roomTaskEdit"))}</button>` +
      `<button class="mini-btn danger" type="button" data-task-delete="${x.id}" ${blocked ? "disabled" : ""}>${esc(t("roomTaskDelete"))}</button>` +
      `</div>`).join("");
  }

  function renderChatHead() {
    const entry = active();
    $("room-chat-title-text").textContent = entry
      ? `${t("roomStepChat")} — ${displayTitle(entry)}` : t("roomStepChat");
  }

  function renderAll() {
    renderConn();
    renderRoomList();
    renderCurrent();
    renderMembers();
    renderTasks();
    renderChatHead();
    renderBridge();
  }

  function resetRoomView() {
    clearMediaCache();
    if (attached) clearAttachment();
    members = []; tasks = []; info = null;
    membersSig = ""; tasksSig = ""; roomListSig = "";
    lastMessageId = 0; lastHeartbeat = 0; lastInfoTry = 0;
    clearInvite();
    const adv = document.getElementById("room-advanced") as HTMLDetailsElement | null;
    if (adv) adv.open = false;
    const entry = active();
    $("room-messages").innerHTML =
      `<p class="note room-empty">${esc(t(entry ? "roomEmptyChat" : "roomChatNoRoom"))}</p>`;
    $("room-members").textContent = "";
  }

  // ---- Supabase setup (Save + test, unchanged contract) ----------
  function fillSupabaseFields() {
    input("room-url").value = store.url;
    input("room-anon").value = store.anon;
    input("room-new-name").value = store.lastName;
  }
  fillSupabaseFields();
  ($("room-setup") as HTMLDetailsElement).open = !(store.url && store.anon);
  saveStatus(store.url && store.anon ? t("roomSaved") : t("roomNotSet"));

  // Typing in step 1 is NOT saved until Save — say so plainly.
  for (const id of ["room-url", "room-anon"]) {
    input(id).addEventListener("input", () => {
      const dirty = input("room-url").value.trim() !== store.url || input("room-anon").value.trim() !== store.anon;
      saveStatus(dirty ? t("roomUnsaved") : store.url ? t("roomSaved") : t("roomNotSet"));
    });
  }

  /** Validate step-1 fields; returns an error string or null. */
  function readSupabase(persistAfter: boolean): string | null {
    const url = normalizeSupabaseUrl(input("room-url").value);
    const anon = input("room-anon").value.trim();
    if (!url) return t("roomBadUrl");
    if (isSecretKey(anon)) return t("roomSecretKey");
    if (anon.length < 20) return t("roomBadKey");
    store.url = url; store.anon = anon;
    input("room-url").value = url;
    if (persistAfter) persist();
    return null;
  }

  async function testConnection(): Promise<boolean> {
    const err = readSupabase(true);
    if (err) { saveStatus(err); connState = "bad"; renderConn(); return false; }
    saveStatus(t("roomTesting"));
    try {
      // Dummy auth: a live schema answers "invalid room, name, or
      // token". The message — not the HTTP status — proves the key
      // and schema are live. 404 = schema not run at all.
      await rpc(store, "roomchat_presence", { p_room: "roomchat-connection-test", p_name: "test", p_token: "test" });
      connState = "ok"; saveStatus(t("roomConnected"));
    } catch (e) {
      if (e instanceof RpcError && e.detail.includes("invalid room, name, or token")) {
        connState = "ok"; saveStatus(t("roomConnected"));
      } else if (e instanceof RpcError && (e.status === 400 || e.status === 403)) {
        connState = "ok"; saveStatus(t("roomConnected"));
      } else if (e instanceof RpcError && e.status === 404) {
        connState = "bad"; saveStatus(t("roomSchemaMissing"));
      } else if (e instanceof RpcError && e.status === 401) {
        connState = "bad"; saveStatus(t("roomKeyWrong", { code: e.status }));
      } else {
        connState = "bad"; saveStatus(friendly(e));
      }
    }
    renderConn();
    return connState === "ok";
  }

  $("room-save").addEventListener("click", async () => {
    const err = readSupabase(true);
    if (err) { saveStatus(err); connState = "bad"; renderConn(); return; }
    connState = "saved"; renderConn();
    saveStatus(t("roomSaved"));
    toast(t("roomSaved"));
    // Step 1 is done once it connects: fold it away so the rooms
    // are what the eye lands on. The summary reopens it any time.
    if (await testConnection()) ($("room-setup") as HTMLDetailsElement).open = false;
    void poll(true);
  });
  $("room-test").addEventListener("click", () => { void testConnection(); });
  $("room-show-key").addEventListener("click", () => {
    const field = input("room-anon");
    const show = field.type === "password";
    field.type = show ? "text" : "password";
    $("room-show-key").textContent = t(show ? "roomHide" : "roomShow");
  });

  // ---- create / join ----------------------------------------------
  $("room-create").addEventListener("click", async () => {
    const err = readSupabase(true);
    if (err) { status(err); saveStatus(err); ($("room-setup") as HTMLDetailsElement).open = true; return; }
    const title = input("room-new-title").value.trim().slice(0, 200);
    const name = input("room-new-name").value.trim();
    if (!name) { status(t("roomNameRequired")); input("room-new-name").focus(); return; }
    if (!NAME_RE.test(name)) { status(t("roomBadName")); input("room-new-name").focus(); return; }
    const mode = select("room-new-mode").value;
    busy("room-create", true, t("roomCreating"));
    try {
      const slug = "room-" + rand(4);
      const data = await rpc(store, "roomchat_create_room",
        { p_slug: slug, p_title: title, p_mode: mode, p_owner_name: name }) as
        { token: string; title?: string; mode?: string };
      const entry: RoomEntry = {
        room: slug, token: data.token, name,
        title: data.title ?? title, mode: data.mode ?? mode,
        role: "owner", closed: false, links: {},
      };
      entry.links[name] = inviteLink(entry, name, data.token);
      store.rooms.push(entry);
      store.active = entryKey(entry);
      store.lastName = name;
      persist();
      input("room-new-title").value = "";
      resetRoomView();
      connState = "ok";
      renderAll();
      status(t("roomCreated", { title: displayTitle(entry) }));
      void poll(true);
    } catch (e) { status(friendly(e)); }
    finally { busy("room-create", false, t("roomCreate")); }
  });

  $("room-join").addEventListener("click", async () => {
    const link = input("room-join-link").value.trim();
    let u: URL;
    try { u = new URL(link); } catch { status(t("roomBadInvite")); return; }
    const room = u.searchParams.get("room") || "";
    const token = u.searchParams.get("token") || "";
    const name = u.searchParams.get("name") || store.lastName;
    if (u.protocol !== "musedeck:" || !room || !token || !name) {
      status(t("roomBadInvite")); return;
    }
    const url = normalizeSupabaseUrl(u.searchParams.get("url") || "") || store.url;
    const anon = u.searchParams.get("anon") || store.anon;
    if (!url || !anon) { status(t("roomNeedSupabase")); return; }
    // Snapshot so a bad link cannot leave a dead room in the list.
    const snapshot = JSON.stringify(store);
    store.url = url; store.anon = anon;
    let entry = store.rooms.find((e) => e.room === room && e.name === name);
    if (!entry) {
      entry = { room, token, name, title: "", mode: "parallel", role: "", closed: false, links: {} };
      store.rooms.push(entry);
    }
    entry.token = token;
    entry.links[name] = link;
    store.active = entryKey(entry);
    store.lastName = name;
    persist();
    fillSupabaseFields();
    resetRoomView();
    renderAll();
    busy("room-join", true, t("roomWorking"));
    try {
      const joined = await rpc(store, "roomchat_join", auth(entry)) as
        { title?: string; mode?: string; role?: string };
      if (joined?.title !== undefined) entry.title = joined.title;
      if (joined?.mode) entry.mode = joined.mode;
      if (joined?.role) entry.role = joined.role;
      entry.closed = false;
      persist();
      input("room-join-link").value = "";
      connState = "ok";
      roomListSig = "";
      renderAll();
      status(t("roomJoined", { title: displayTitle(entry), name: entry.name }));
      void poll(true);
    } catch (e) {
      const restored = migrateRoomStore(JSON.parse(snapshot));
      store.url = restored.url; store.anon = restored.anon;
      store.rooms = restored.rooms; store.active = restored.active;
      store.lastName = restored.lastName;
      persist();
      fillSupabaseFields();
      resetRoomView();
      renderAll();
      status(friendly(e));
    } finally { busy("room-join", false, t("roomJoin")); }
  });
  input("room-join-link").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); $("room-join").click(); }
  });

  // ---- current-room actions ---------------------------------------
  async function removeActiveLocally(message: string) {
    const entry = active();
    if (!entry) return;
    const allBridge = loadBridge();
    delete allBridge[entryKey(entry)];
    localStorage.setItem(LS_BRIDGE, JSON.stringify(allBridge));
    store.rooms = store.rooms.filter((e) => entryKey(e) !== entryKey(entry));
    store.active = store.rooms.length ? entryKey(store.rooms[0]) : "";
    persist();
    resetRoomView();
    renderAll();
    announce(message);
    void poll(true);
  }

  $("room-rename-btn").addEventListener("click", async () => {
    const entry = active();
    if (!entry) { status(t("roomNeedRoom")); return; }
    if (schemaGate()) return;
    const title = input("room-rename-input").value.trim().slice(0, 200);
    busy("room-rename-btn", true, t("roomWorking"));
    try {
      await rpc(store, "roomchat_rename_room", { ...auth(entry), p_title: title });
      entry.title = title;
      if (info) info.title = title;
      persist();
      roomListSig = "";
      renderAll();
      announce(t("roomRenamed", { title: displayTitle(entry) }));
    } catch (e) { noteActionError(e); }
    finally { busy("room-rename-btn", false, t("roomRenameBtn")); renderCurrent(); }
  });

  $("room-mode-apply").addEventListener("click", async () => {
    const entry = active();
    if (!entry) { status(t("roomNeedRoom")); return; }
    const mode = select("room-mode").value;
    busy("room-mode-apply", true, t("roomWorking"));
    try {
      await rpc(store, "roomchat_set_mode", {
        ...auth(entry), p_mode: mode,
        p_designated_name: select("room-designated").value || null,
      });
      entry.mode = mode;
      persist();
      roomListSig = "";
      renderAll();
      status(t("roomModeApplied", { mode: modeLabel(mode) }));
      void poll(true);
    } catch (e) { status(friendly(e)); }
    finally { busy("room-mode-apply", false, t("roomModeApply")); renderCurrent(); }
  });

  $("room-close-btn").addEventListener("click", async () => {
    const entry = active();
    if (!entry) { status(t("roomNeedRoom")); return; }
    if (schemaGate()) return;
    const yes = await askModal({
      title: t("roomConfirmCloseTitle"), body: t("roomConfirmCloseBody"),
      confirmLabel: t("roomCloseBtn"),
    });
    if (yes === null) return;
    try {
      await rpc(store, "roomchat_close_room", auth(entry));
      saveBridge(entry, { ...bridgeCfg(entry), on: false });
      entry.closed = true;
      if (info) info.closed = true;
      persist();
      roomListSig = ""; tasksSig = "";
      renderAll();
      announce(t("roomClosedDone"));
    } catch (e) { noteActionError(e); }
  });

  $("room-reopen-btn").addEventListener("click", async () => {
    const entry = active();
    if (!entry) { status(t("roomNeedRoom")); return; }
    if (schemaGate()) return;
    busy("room-reopen-btn", true, t("roomWorking"));
    try {
      await rpc(store, "roomchat_reopen_room", auth(entry));
      entry.closed = false;
      if (info) info.closed = false;
      persist();
      roomListSig = ""; tasksSig = "";
      renderAll();
      announce(t("roomReopenedDone"));
      void poll(true);
    } catch (e) { noteActionError(e); }
    finally { busy("room-reopen-btn", false, t("roomReopenBtn")); renderCurrent(); }
  });

  $("room-delete-btn").addEventListener("click", async () => {
    const entry = active();
    if (!entry) { status(t("roomNeedRoom")); return; }
    if (schemaGate()) return;
    const title = displayTitle(entry);
    const yes = await askModal({
      title: t("roomConfirmDeleteTitle"),
      body: t("roomConfirmDeleteBody", { title }),
      confirmLabel: t("roomDeleteBtn"), danger: true,
    });
    if (yes === null) return;
    try {
      await rpc(store, "roomchat_delete_room", auth(entry));
      await removeActiveLocally(t("roomDeletedDone", { title }));
    } catch (e) { noteActionError(e); }
  });

  $("room-leave-btn").addEventListener("click", async () => {
    const entry = active();
    if (!entry) { status(t("roomNeedRoom")); return; }
    if (schemaGate()) return;
    const title = displayTitle(entry);
    const yes = await askModal({
      title: t("roomConfirmLeaveTitle"),
      body: t("roomConfirmLeaveBody", { title }),
      confirmLabel: t("roomLeaveBtn"), danger: true,
    });
    if (yes === null) return;
    try {
      await rpc(store, "roomchat_leave", auth(entry));
      await removeActiveLocally(t("roomLeftDone", { title }));
    } catch (e) { noteActionError(e); }
  });

  // ---- members ------------------------------------------------------
  async function addMember() {
    const entry = active();
    if (!entry) { status(t("roomNeedRoom")); return; }
    const name = input("room-member-name").value.trim();
    if (!name) { status(t("roomMemberNameRequired")); input("room-member-name").focus(); return; }
    if (!NAME_RE.test(name)) { status(t("roomBadName")); input("room-member-name").focus(); return; }
    // Honest duplicate error, never a silent auto-rename: the name
    // the owner typed is the name that gets the link, or nothing.
    if (members.some((m) => m.name === name && !m.revoked)) {
      clearInvite();
      status(t("roomNameTaken", { name }));
      return;
    }
    // Clear the previous member's link first: a stale link left on
    // screen after a failed invite reads as success for the wrong
    // member. Failure must show failure, not old data.
    clearInvite();
    busy("room-invite-member", true, t("roomMakingLink"));
    status(t("roomMakingLink"));
    try {
      const data = await rpc(store, "roomchat_add_member", {
        ...auth(entry), p_member_name: name,
        p_role: select("room-member-role").value,
      }) as { token: string; name?: string };
      if (!data?.token) throw new Error(t("roomBadName"));
      const link = inviteLink(entry, name, data.token);
      entry.links[name] = link;
      persist();
      membersSig = "";
      showInvite(name, link);
      await copyText(link);
      toast(t("roomCopied"));
      input("room-member-name").value = "";
      status(t("roomLinkFor", { name }));
      renderMembers();
      void poll(true);
    } catch (e) {
      clearInvite();
      const msg = e instanceof Error ? e.message : String(e);
      status(/already exists/i.test(msg)
        ? t("roomNameTaken", { name })
        : t("roomLinkFailed", { name, error: friendly(e) }));
    } finally { busy("room-invite-member", false, t("roomAddMemberBtn")); renderCurrent(); }
  }
  $("room-invite-member").addEventListener("click", () => { void addMember(); });
  input("room-member-name").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); void addMember(); }
  });
  $("room-copy").addEventListener("click", async () => {
    const link = input("room-invite").value.trim();
    if (!link) { status(t("roomNeedRoom")); return; }
    await copyText(link);
    toast(t("roomCopied"));
  });

  $("room-member-list").addEventListener("click", async (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-member-action]");
    const entry = active();
    if (!btn || !entry) return;
    const name = btn.dataset.member ?? "";
    const action = btn.dataset.memberAction;
    // Copy works on any schema; rotate/rename/remove are new RPCs.
    if (action !== "copy" && schemaGate()) return;
    try {
      if (action === "copy") {
        const link = entry.links[name];
        if (!link) { status(t("roomNoLinkStored")); return; }
        showInvite(name, link);
        await copyText(link);
        toast(t("roomCopied"));
        status(t("roomLinkFor", { name }));
      } else if (action === "rotate") {
        const yes = await askModal({
          title: t("roomConfirmRotateTitle", { name }),
          body: t("roomConfirmRotateBody", { name }),
          confirmLabel: t("roomRotate"), danger: true,
        });
        if (yes === null) return;
        const data = await rpc(store, "roomchat_rotate_token",
          { ...auth(entry), p_member_name: name }) as
          { token?: string; new_token?: string } | string;
        const token = typeof data === "string" ? data : data?.token || data?.new_token || "";
        if (!token) throw new Error(t("roomLinkFailed", { name, error: "no token returned" }));
        const link = inviteLink(entry, name, token);
        entry.links[name] = link;
        if (name === entry.name) entry.token = token;
        persist();
        showInvite(name, link);
        await copyText(link);
        toast(t("roomCopied"));
        status(t("roomRotateDone", { name }));
      } else if (action === "rename") {
        const typed = await askModal({
          title: t("roomRenameMemberTitle", { name }),
          body: t("roomBadName"),
          confirmLabel: t("roomRenameMember"),
          inputLabel: t("roomNewNameLabel"), inputValue: name, inputMax: 64,
        });
        if (typed === null) return;
        const newName = typed.trim();
        if (!NAME_RE.test(newName)) { status(t("roomBadName")); return; }
        if (newName === name) return;
        if (members.some((m) => m.name === newName && !m.revoked)) {
          status(t("roomNameTaken", { name: newName }));
          return;
        }
        await rpc(store, "roomchat_rename_member",
          { ...auth(entry), p_member_name: name, p_new_name: newName });
        if (entry.links[name]) {
          entry.links[newName] = relinkName(entry.links[name], newName);
          delete entry.links[name];
        }
        if (name === entry.name) {
          entry.name = newName;
          store.active = entryKey(entry);
          store.lastName = newName;
        }
        members = members.map((m) => (m.name === name ? { ...m, name: newName } : m));
        persist();
        membersSig = ""; roomListSig = "";
        renderAll();
        status(t("roomMemberRenamed", { old: name, name: newName }));
        void poll(true);
      } else if (action === "remove") {
        const yes = await askModal({
          title: t("roomConfirmRemoveTitle", { name }),
          body: t("roomConfirmRemoveBody", { name }),
          confirmLabel: t("roomRemoveMember"), danger: true,
        });
        if (yes === null) return;
        await rpc(store, "roomchat_remove_member",
          { ...auth(entry), p_member_name: name });
        delete entry.links[name];
        members = members.filter((m) => m.name !== name);
        persist();
        membersSig = "";
        renderAll();
        status(t("roomMemberRemoved", { name }));
        void poll(true);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/already exists/i.test(msg)) {
        announce(t("roomNameTaken", { name: input("room-modal-input").value.trim() || name }));
      } else {
        noteActionError(e);
      }
    }
  });

  // ---- task board ---------------------------------------------------
  async function addTask() {
    const entry = active();
    if (!entry) { status(t("roomNeedRoom")); return; }
    const title = input("room-task-input").value.trim();
    if (!title) { status(t("roomTaskTitleRequired")); input("room-task-input").focus(); return; }
    busy("room-task-add", true, t("roomWorking"));
    try {
      await rpc(store, "roomchat_task_create", {
        ...auth(entry), p_title: title, p_detail: "",
        p_assignee_name: select("room-task-assignee").value || null,
      });
      input("room-task-input").value = "";
      status(t("roomTaskSaved"));
      void poll(true);
    } catch (e) { status(friendly(e)); }
    finally { busy("room-task-add", false, t("roomTaskAdd")); renderComposer(); }
  }
  $("room-task-add").addEventListener("click", () => { void addTask(); });
  input("room-task-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); void addTask(); }
  });

  $("room-tasks").addEventListener("change", async (ev) => {
    const sel = (ev.target as HTMLElement).closest<HTMLSelectElement>("[data-task-status]");
    const entry = active();
    if (!sel || !entry) return;
    try {
      await rpc(store, "roomchat_task_update", {
        ...auth(entry), p_task_id: Number(sel.dataset.taskStatus),
        p_status: sel.value, p_assignee_name: null,
      });
      status(t("roomTaskSaved"));
      void poll(true);
    } catch (e) {
      status(friendly(e));
      tasksSig = "";
      renderTasks();
    }
  });

  $("room-tasks").addEventListener("click", async (ev) => {
    const entry = active();
    if (!entry) return;
    const editBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-task-edit]");
    const delBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-task-delete]");
    if ((editBtn || delBtn) && schemaGate()) return;
    try {
      if (editBtn) {
        const task = tasks.find((x) => x.id === Number(editBtn.dataset.taskEdit));
        if (!task) return;
        const typed = await askModal({
          title: t("roomEditTaskTitle"), body: "",
          confirmLabel: t("roomSave"),
          inputLabel: t("roomTaskTitleLabel"), inputValue: task.title, inputMax: 300,
        });
        if (typed === null) return;
        const title = typed.trim();
        if (!title) { status(t("roomTaskTitleRequired")); return; }
        if (title === task.title) return;
        await rpc(store, "roomchat_task_edit", {
          ...auth(entry), p_task_id: task.id, p_title: title,
          p_detail: null, p_assignee_name: null, p_clear_assignee: false,
        });
        status(t("roomTaskSaved"));
        void poll(true);
      } else if (delBtn) {
        const task = tasks.find((x) => x.id === Number(delBtn.dataset.taskDelete));
        if (!task) return;
        const yes = await askModal({
          title: t("roomConfirmTaskDeleteTitle"),
          body: t("roomConfirmTaskDeleteBody", { title: task.title }),
          confirmLabel: t("roomTaskDelete"), danger: true,
        });
        if (yes === null) return;
        await rpc(store, "roomchat_task_delete",
          { ...auth(entry), p_task_id: task.id });
        tasks = tasks.filter((x) => x.id !== task.id);
        tasksSig = "";
        renderTasks();
        announce(t("roomTaskDeleted"));
        void poll(true);
      }
    } catch (e) { noteActionError(e); }
  });

  // ---- chat stream + polling -----------------------------------------
  // ---- media in the stream ---------------------------------------
  // Bytes arrive chunk by chunk after token auth and become a blob
  // URL. URLs are cached per media id for this room view and all
  // revoked when the room changes, so a long session cannot leak
  // blob memory room after room.
  interface CachedMedia { url: string; name: string }
  const mediaCache = new Map<string, CachedMedia>();
  const mediaInflight = new Map<string, Promise<CachedMedia>>();
  let mediaGen = 0;

  function clearMediaCache() {
    mediaGen += 1;
    for (const cached of mediaCache.values()) URL.revokeObjectURL(cached.url);
    mediaCache.clear();
    mediaInflight.clear();
  }

  async function fetchMedia(entry: RoomEntry, media: RoomMedia): Promise<CachedMedia> {
    const hit = mediaCache.get(media.id);
    if (hit) return hit;
    const pending = mediaInflight.get(media.id);
    if (pending) return pending;
    const gen = mediaGen;
    const job = (async (): Promise<CachedMedia> => {
      const chunks = Math.ceil(media.size / MEDIA_CHUNK);
      const parts: Uint8Array[] = [];
      let total = 0;
      for (let seq = 0; seq < chunks; seq++) {
        const chunk = await rpc(store, "roomchat_media_get_chunk", {
          ...auth(entry), p_media_id: media.id, p_seq: seq,
        }) as { data_b64: string };
        const bytes = b64ToBytes(chunk.data_b64);
        parts.push(bytes);
        total += bytes.length;
      }
      if (total !== media.size) {
        throw new Error(`size ${total}/${media.size}`);
      }
      const blob = new Blob(parts as BlobPart[], { type: media.mime });
      const sha = await sha256Hex(await blob.arrayBuffer());
      if (sha !== media.sha256) throw new Error("sha256 mismatch");
      const url = URL.createObjectURL(blob);
      if (gen !== mediaGen) {
        // Room changed while downloading: do not keep the bytes.
        URL.revokeObjectURL(url);
        throw new Error(t("roomMediaLoading"));
      }
      const cached = { url, name: media.name };
      mediaCache.set(media.id, cached);
      return cached;
    })();
    mediaInflight.set(media.id, job);
    try {
      return await job;
    } finally {
      mediaInflight.delete(media.id);
    }
  }

  function renderMediaInto(entry: RoomEntry, media: RoomMedia, box: HTMLElement) {
    box.innerHTML = "";
    const note = document.createElement("span");
    note.className = "room-media-note";
    note.textContent = `${t("roomMediaLoading")} ${media.name} (${formatBytes(media.size)})`;
    box.appendChild(note);
    void fetchMedia(entry, media).then((cached) => {
      if (!box.isConnected) return;
      box.innerHTML = "";
      if (media.kind === "video") {
        const video = document.createElement("video");
        video.controls = true;
        video.preload = "metadata";
        video.playsInline = true;
        video.src = cached.url;
        box.appendChild(video);
      } else {
        const img = document.createElement("img");
        img.alt = media.name;
        img.loading = "lazy";
        img.src = cached.url;
        box.appendChild(img);
      }
      const meta = document.createElement("span");
      meta.className = "room-media-note";
      meta.textContent = `${media.name} · ${formatBytes(media.size)}`;
      box.appendChild(meta);
      const download = document.createElement("button");
      download.className = "mini-btn";
      download.type = "button";
      download.textContent = t("roomMediaDownload", { name: media.name });
      download.addEventListener("click", () => {
        // Real name + extension from the server-normalized meta,
        // never a generic download.bin.
        const a = document.createElement("a");
        a.href = cached.url;
        a.download = cached.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
      });
      box.appendChild(download);
    }).catch((e: unknown) => {
      if (!box.isConnected) return;
      box.innerHTML = "";
      const fail = document.createElement("span");
      fail.className = "room-media-note";
      fail.textContent = t("roomMediaLoadFail", { error: friendly(e) });
      box.appendChild(fail);
      const retry = document.createElement("button");
      retry.className = "mini-btn";
      retry.type = "button";
      retry.textContent = t("roomMediaRetry");
      retry.addEventListener("click", () => renderMediaInto(entry, media, box));
      box.appendChild(retry);
    });
  }

  function appendMessages(entry: RoomEntry, messages: RoomMessage[]) {
    const box = $("room-messages");
    if (!messages.length) return;
    box.querySelector(".room-empty")?.remove();
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    for (const m of messages) {
      const time = m.created_at ? new Date(m.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
      const row = document.createElement("div");
      row.className = `room-msg${m.from === entry.name ? " room-msg-own" : ""}`;
      row.innerHTML = `<div class="room-msg-head"><strong>${esc(m.from)}</strong><span>${esc(time)}</span></div>` +
        (m.body ? `<div class="room-msg-body">${esc(m.body)}</div>` : "");
      if (m.media) {
        row.dataset.mediaId = m.media.id;
        const mediaBox = document.createElement("div");
        mediaBox.className = "room-msg-media";
        row.appendChild(mediaBox);
        renderMediaInto(entry, m.media, mediaBox);
      }
      box.appendChild(row);
      lastMessageId = Math.max(lastMessageId, m.id);
      const recent = recentByRoom.get(entryKey(entry)) || [];
      recent.push(m);
      if (recent.length > 50) recent.splice(0, recent.length - 50);
      recentByRoom.set(entryKey(entry), recent);
      const bcfg = bridgeCfg(entry);
      if (bcfg.on && m.id > bcfg.cursor && m.body) {
        if (bridgeShouldTrigger(entry, m)) {
          queueBridge(entry, m);
        }
      }
    }
    while (box.children.length > 300) {
      const first = box.firstElementChild as HTMLElement | null;
      const trimmedId = first?.dataset.mediaId;
      if (trimmedId && mediaCache.has(trimmedId)) {
        URL.revokeObjectURL(mediaCache.get(trimmedId)!.url);
        mediaCache.delete(trimmedId);
      }
      first?.remove();
    }
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  async function poll(force = false) {
    const entry = active();
    if (pollBusy || !store.url || !store.anon || !entry) return;
    if (!force && !bridgeCfg(entry).on && $("panel-room").classList.contains("hidden")) return;
    pollBusy = true;
    const stillActive = () => active() === entry;
    try {
      // Room info drives title/mode/closed/role/turn/members. On an
      // old schema it 404s: say so plainly (re-run schema.sql) and
      // fall back to presence so chat keeps working meanwhile.
      if (!schemaOutdated || force || Date.now() - lastInfoTry > 30000) {
        lastInfoTry = Date.now();
        try {
          const data = await rpc(store, "roomchat_room_info", auth(entry)) as RoomInfo;
          if (!stillActive()) return;
          info = data;
          schemaOutdated = false;
          if (data.title !== undefined) entry.title = data.title;
          if (data.mode) entry.mode = data.mode;
          if (data.role) entry.role = data.role;
          if (data.closed !== undefined) entry.closed = data.closed;
          if (Array.isArray(data.members)) {
            members = data.members.map(parseMember);
            // room_info from a schema older than note/last_seen_at
            // omits the fields entirely: without them every online
            // agent would read "not listening yet", even one whose
            // listen loop is running. Presence has the fields, so
            // merge them in until the owner re-Runs schema.sql.
            if (data.members.some((m) => m.note === undefined)) {
              try {
                const pres = await rpc(store, "roomchat_presence",
                  auth(entry)) as { members: RawMember[] };
                if (!stillActive()) return;
                members = mergePresenceNotes(members, pres.members || []);
              } catch { /* keep room_info labels; next poll retries */ }
            }
          }
          persist();
          roomListSig = "";
        } catch (e) {
          if (!stillActive()) return;
          if (isSchemaOutdated(e)) {
            schemaOutdated = true;
            const pres = await rpc(store, "roomchat_presence", auth(entry)) as
              { members: RawMember[] };
            if (!stillActive()) return;
            members = (pres.members || []).map(parseMember);
            // Presence knows our own role even on the old schema.
            // Without this, a stale stored role (e.g. "agent" from
            // before a re-join as owner) disabled the owner buttons
            // forever, because room_info is the only other source
            // and it is exactly what 404s here.
            const self = members.find((m) => m.name === entry.name);
            if (self?.role && self.role !== entry.role) {
              entry.role = self.role;
              persist();
              roomListSig = "";
            }
          } else throw e;
        }
      }
      // Incremental: only messages after the last id we rendered,
      // so a busy room never replays its first 50 forever.
      for (let page = 0; page < 5; page++) {
        const checked = await rpc(store, "roomchat_check",
          { ...auth(entry), p_after_id: lastMessageId, p_limit: 100 }) as
          { messages: RoomMessage[]; mode?: string; closed?: boolean };
        if (!stillActive()) return;
        appendMessages(entry, checked.messages || []);
        if (checked.mode && checked.mode !== entry.mode) { entry.mode = checked.mode; persist(); roomListSig = ""; }
        if (checked.closed !== undefined && checked.closed !== entry.closed) {
          entry.closed = checked.closed; persist(); roomListSig = "";
        }
        if (!checked.messages || checked.messages.length < 100) break;
      }
      // Presence goes stale after 90s server-side; watching the
      // room counts as online, so heartbeat while polling.
      if (Date.now() - lastHeartbeat > 30000) {
        lastHeartbeat = Date.now();
        await rpc(store, "roomchat_heartbeat",
          { ...auth(entry), p_status: "online", p_note: "" }).catch(() => {});
      }
      void bridgeHeartbeatAll();
      const taskData = await rpc(store, "roomchat_task_list",
        { ...auth(entry), p_status: null }) as { tasks: RoomTask[] };
      if (!stillActive()) return;
      tasks = taskData.tasks || [];
      if (connState !== "ok") connState = "ok";
      renderAll();
    } catch {
      // Polling stays quiet; explicit actions surface errors. The
      // pill still tells the truth that the stream is not live.
      if (connState === "ok") { connState = "saved"; renderConn(); }
    } finally { pollBusy = false; }
  }

  // ---- attach + send media ---------------------------------------
  interface Attachment {
    file: File; kind: string; mime: string;
    previewUrl: string; clientId: string;
  }
  let attached: Attachment | null = null;
  let mediaUploading = false;

  function clearAttachment() {
    if (attached) URL.revokeObjectURL(attached.previewUrl);
    attached = null;
    input("room-attach-input").value = "";
    $("room-attach-preview").classList.add("hidden");
    $("room-attach-thumb").innerHTML = "";
    ($("room-attach-progress") as HTMLProgressElement).classList.add("hidden");
    $("room-attach-status").textContent = "";
    renderComposer();
  }

  function showAttachment(file: File, kind: string, mime: string) {
    if (attached) URL.revokeObjectURL(attached.previewUrl);
    const previewUrl = URL.createObjectURL(file);
    attached = { file, kind, mime, previewUrl, clientId: rand(12) };
    const thumb = $("room-attach-thumb");
    thumb.innerHTML = "";
    if (kind === "video") {
      const video = document.createElement("video");
      video.controls = true;
      video.preload = "metadata";
      video.playsInline = true;
      video.src = previewUrl;
      thumb.appendChild(video);
    } else if (kind === "file") {
      const span = document.createElement("span");
      span.textContent = "📄";
      thumb.appendChild(span);
    } else {
      const img = document.createElement("img");
      img.alt = file.name;
      img.src = previewUrl;
      thumb.appendChild(img);
    }
    $("room-attach-name").textContent = file.name;
    $("room-attach-size").textContent = formatBytes(file.size);
    $("room-attach-status").textContent = "";
    ($("room-attach-progress") as HTMLProgressElement).classList.add("hidden");
    $("room-attach-preview").classList.remove("hidden");
    renderComposer();
    ($("room-input") as HTMLTextAreaElement).focus();
  }

  $("room-attach").addEventListener("click", () => input("room-attach-input").click());
  input("room-attach-input").addEventListener("change", () => {
    const file = input("room-attach-input").files?.[0];
    if (!file) return;
    const verdict = validateMediaFile(file.name, file.type, file.size);
    if ("error" in verdict) {
      status(t(verdict.error));
      input("room-attach-input").value = "";
      return;
    }
    status("");
    showAttachment(file, verdict.kind, verdict.mime);
  });
  $("room-attach-remove").addEventListener("click", () => {
    if (!mediaUploading) clearAttachment();
  });

  async function sendMedia(entry: RoomEntry, caption: string) {
    const current = attached;
    if (!current) return;
    mediaUploading = true;
    renderComposer();
    const progress = $("room-attach-progress") as HTMLProgressElement;
    progress.classList.remove("hidden");
    progress.value = 0;
    try {
      const buf = await current.file.arrayBuffer();
      const sha = await sha256Hex(buf);
      const begin = await rpc(store, "roomchat_media_begin", {
        ...auth(entry),
        p_kind: current.kind, p_mime: current.mime,
        p_file_name: current.file.name, p_size: current.file.size,
        p_sha256: sha, p_caption: caption, p_client_id: current.clientId,
      }) as { duplicate?: boolean; upload_id?: string; next_seq?: number };
      if (!begin.duplicate) {
        const bytes = new Uint8Array(buf);
        const chunks = Math.ceil(bytes.length / MEDIA_CHUNK);
        // Resume: the server tells us the first missing chunk, so a
        // retry after a network drop does not re-upload everything.
        for (let seq = begin.next_seq ?? 0; seq < chunks; seq++) {
          await rpc(store, "roomchat_media_chunk", {
            ...auth(entry), p_upload_id: begin.upload_id, p_seq: seq,
            p_data_b64: bytesToB64(bytes.subarray(seq * MEDIA_CHUNK, (seq + 1) * MEDIA_CHUNK)),
          });
          const percent = Math.round(((seq + 1) / chunks) * 100);
          progress.value = percent;
          $("room-attach-status").textContent =
            t("roomMediaUploading", { name: current.file.name, percent });
        }
        await rpc(store, "roomchat_media_finish", {
          ...auth(entry), p_upload_id: begin.upload_id,
        });
      }
      ($("room-input") as HTMLTextAreaElement).value = "";
      clearAttachment();
      status(t("roomMediaSent"));
      await poll(true);
      const box = $("room-messages");
      box.scrollTop = box.scrollHeight;
    } catch (e) {
      // Keep the attachment so the user can retry (the same
      // client_id resumes/dedupes server-side); say what failed.
      progress.classList.add("hidden");
      $("room-attach-status").textContent = friendly(e);
      status(friendly(e));
    } finally {
      mediaUploading = false;
      renderComposer();
    }
  }

  async function sendRoom() {
    const entry = active();
    if (!entry) { status(t("roomNeedRoom")); return; }
    const field = $("room-input") as HTMLTextAreaElement;
    const body = field.value.trim();
    if (attached) { await sendMedia(entry, body); return; }
    if (!body) return;
    busy("room-send", true, t("roomSending"));
    try {
      await rpc(store, "roomchat_post", {
        ...auth(entry), p_body: body, p_reply_to: null, p_client_id: rand(8),
      });
      field.value = "";
      status("");
      await poll(true);
      const box = $("room-messages"); box.scrollTop = box.scrollHeight;
    } catch (e) { announce(friendly(e)); }
    finally { busy("room-send", false, t("roomSend")); renderComposer(); }
  }
  $("room-send").addEventListener("click", () => { void sendRoom(); });
  ($("room-input") as HTMLTextAreaElement).addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void sendRoom(); }
  });


  // ---- in-app bridge: one main flow, click-click done ----------
  // Hermes Bot Mode concept: the roster you already have sits in
  // the room. Tick an account = it joins now; untick = it leaves
  // now; that works while the bridge is on (live bug: after Start
  // only Stop existed, so Beta could never be added). The app
  // drives seated accounts itself — new room message -> inject
  // into that account's chat (bridge_ask) -> post the reply as
  // its member. Invite links stay in Advanced for outsiders.
  let bridgeBusy = false;
  let bridgeMutating: Promise<void> = Promise.resolve();
  let lastBridgeHeartbeat = 0;
  const bridgeQueue: Array<{ entry: RoomEntry; message: RoomMessage }> = [];
  const bridgeQueuedKeys = new Set<string>();
  const bridgePending: Array<{ entry: RoomEntry; message: RoomMessage }> = [];
  const queueBridge = (entry: RoomEntry, message: RoomMessage) => {
    const key = `${entryKey(entry)}\n${message.id}`;
    if (bridgeQueuedKeys.has(key)) return;
    bridgeQueuedKeys.add(key);
    bridgeQueue.push({ entry, message });
    void drainBridge();
  };
  const bridgeAskingNow = new Set<string>();
  const agentStreakByRoom = new Map<string, number>();
  /** Human message: everyone seated may answer. Agent message:
   *  only an explicit @mention of another seat triggers, capped
   *  at 10 agent posts since the last human message. */
  const bridgeShouldTrigger = (entry: RoomEntry, m: RoomMessage): boolean => {
    const names = seatedAccounts(entry).map((a) => bridgeNameFor(entry, a.name, a.id));
    if (!names.includes(m.from)) {
      agentStreakByRoom.set(entryKey(entry), 0);
      return true;
    }
    const mentioned = mentionedBridgeNames(m.body, names)
      .filter((n) => n !== m.from);
    const streak = agentStreakByRoom.get(entryKey(entry)) || 0;
    return mentioned.length > 0 && streak < 10;
  };
  const recentByRoom = new Map<string, RoomMessage[]>();
  const recentMsgs = (entry: RoomEntry) => recentByRoom.get(entryKey(entry)) || [];
  const bridgeStatus = (m: string) => { $("room-bridge-status").textContent = m; };
  const tokenFromLink = (link?: string): string => {
    if (!link) return "";
    try { return new URL(link).searchParams.get("token") || ""; } catch { return ""; }
  };
  /** Member name a seated account posts under. When the plain
   *  name is taken by a non-agent (or is the owner), the bridge
   *  member gets a -bridge suffix instead of hijacking it. */
  const bridgeNameFor = (
    entry: RoomEntry, accountName: string, accountId?: string,
  ): string => {
    const stored = accountId ? bridgeCfg(entry).memberNames[accountId] : "";
    if (stored) return stored;
    let name = bridgeMemberName(accountName);
    const clash = entry === active()
      ? members.find((m) => m.name === name && !m.revoked) : undefined;
    if (name === entry.name || (clash && clash.role !== "agent")) {
      name = `${name}-bridge`.slice(0, 64);
    }
    return name;
  };
  const rememberBridgeName = (entry: RoomEntry, accountId: string, name: string) => {
    const cfg = bridgeCfg(entry);
    if (cfg.memberNames[accountId] !== name) {
      saveBridge(entry, { ...cfg, memberNames: { ...cfg.memberNames, [accountId]: name } });
    }
  };
  async function ensureBridgeMember(
    entry: RoomEntry, account: { id: string; name: string },
  ): Promise<{ name: string; token: string }> {
    const name = bridgeNameFor(entry, account.name, account.id);
    const stored = tokenFromLink(entry.links[name]);
    if (stored) {
      // Validate: a member revoked/rotated elsewhere must not
      // keep showing ready on a dead token.
      try {
        await rpc(store, "roomchat_heartbeat", {
          p_room: entry.room, p_name: name, p_token: stored,
          p_status: "online", p_note: "ready",
        });
        rememberBridgeName(entry, account.id, name);
        return { name, token: stored };
      } catch { /* fall through to re-add / rotate */ }
    }
    // No stored token: the member may already exist (created on
    // another device / link lost) — rotate to get a fresh token,
    // or add it when it does not exist yet.
    try {
      const data = await rpc(store, "roomchat_add_member",
        { ...auth(entry), p_member_name: name, p_role: "agent" }) as { token: string };
      if (!data?.token) throw new Error("no token returned");
      entry.links[name] = inviteLink(entry, name, data.token); persist();
      rememberBridgeName(entry, account.id, name);
      membersSig = "";
      return { name, token: data.token };
    } catch (e) {
      if (!/already exists/i.test(e instanceof Error ? e.message : String(e))) throw e;
      const data = await rpc(store, "roomchat_rotate_token",
        { ...auth(entry), p_member_name: name }) as { token?: string; new_token?: string };
      const token = data?.token || data?.new_token || "";
      if (!token) throw new Error("no token returned");
      entry.links[name] = inviteLink(entry, name, token); persist();
      rememberBridgeName(entry, account.id, name);
      membersSig = "";
      return { name, token };
    }
  }
  async function bridgeHeartbeat(
    entry: RoomEntry,
    account: { id: string; name: string; sleeping: boolean },
    online: boolean,
  ): Promise<boolean> {
    const name = bridgeNameFor(entry, account.name, account.id);
    const token = tokenFromLink(entry.links[name]);
    if (!token) return false;
    try {
      await rpc(store, "roomchat_heartbeat", {
        p_room: entry.room, p_name: name, p_token: token,
        p_status: online && !account.sleeping ? "online" : "offline",
        p_note: online && !account.sleeping ? "ready" : "",
      });
      return true;
    } catch { return false; }
  }
  /** Seated accounts must stay ● ready, not decay to offline
   *  90 s after Start (live bug: Alpha added, shown offline).
   *  Heartbeat every seated account in every bridged room. */
  async function bridgeHeartbeatAll(force = false) {
    if (!force && Date.now() - lastBridgeHeartbeat < 25000) return;
    lastBridgeHeartbeat = Date.now();
    for (const entry of store.rooms) {
      if (!bridgeCfg(entry).on) continue;
      for (const a of seatedAccounts(entry)) {
        await bridgeHeartbeat(entry, a, true);
      }
    }
  }
  const bridgeNames = (entry: RoomEntry) =>
    seatedAccounts(entry).map((a) => a.name).join(", ");
  function bridgeStatusLine(entry: RoomEntry) {
    const cfg = bridgeCfg(entry);
    if (!cfg.on) { bridgeStatus(t("roomBridgeOff")); return; }
    const seated = seatedAccounts(entry);
    const sleeping = seated.filter((a) => a.sleeping).map((a) => a.name);
    bridgeStatus(t("roomBridgeOn", { names: bridgeNames(entry) }) +
      (sleeping.length ? ` (${sleeping.join(", ")}: ${t("roomBridgeSleepingWarn")})` : ""));
  }
  async function runBridge(entry: RoomEntry, message: RoomMessage) {
    const cfg = bridgeCfg(entry);
    if (!cfg.on) return;
    if (message.id <= cfg.cursor) return;
    if (entry.closed) {
      saveBridge(entry, { ...cfg, cursor: message.id });
      return;
    }
    let accounts = seatedAccounts(entry).filter((a) => !a.sleeping);
    if (!accounts.length) {
      // Everyone seated is asleep: keep the message pending
      // instead of advancing the cursor past it forever.
      if (!bridgePending.some((x) => x.entry === entry && x.message.id === message.id)) {
        bridgePending.push({ entry, message });
      }
      if (entry === active()) bridgeStatusLine(entry);
      return;
    }
    // @mention asks only the named accounts (Hermes rooms).
    const mentioned = mentionedBridgeNames(message.body, [
      ...accounts.map((a) => bridgeNameFor(entry, a.name, a.id)),
      ...accounts.map((a) => bridgeMemberName(a.name)),
    ]);
    if (mentioned.length) {
      accounts = accounts.filter((a) =>
        mentioned.includes(bridgeNameFor(entry, a.name, a.id)) ||
        mentioned.includes(bridgeMemberName(a.name)));
    }
    const designated = entry === active() ? info?.designated : null;
    if (entry.mode === "single" && designated) {
      const before = accounts.length;
      accounts = accounts.filter((a) => bridgeNameFor(entry, a.name, a.id) === designated);
      if (!accounts.length && before && entry === active()) {
        announce(t("roomBridgeSingleOnly", { name: designated }));
      }
    }
    // Seat order = checkbox order, stable for chain mode.
    accounts = [...accounts].sort((x, y) =>
      cfg.accountIds.indexOf(x.id) - cfg.accountIds.indexOf(y.id));
    // Resolve members sequentially first: parallel ensure calls
    // could rotate the same token twice and kill each other.
    const seated: Array<{ a: typeof accounts[number]; member: { name: string; token: string } }> = [];
    for (const a of accounts) {
      try { seated.push({ a, member: await ensureBridgeMember(entry, a) }); }
      catch (e) { announce(t("roomBridgeFailed", { name: a.name, error: friendly(e) })); }
    }
    const fromAgent = seatedAccounts(entry)
      .some((a) => bridgeNameFor(entry, a.name, a.id) === message.from);
    const ask = async (a: typeof accounts[number], member: { name: string; token: string }) => {
      if (fromAgent && (agentStreakByRoom.get(entryKey(entry)) || 0) >= 10) return;
      await bridgeHeartbeat(entry, a, true);
      bridgeAskingNow.add(`${entryKey(entry)}\n${member.name}`);
      membersSig = "";
      if (entry === active()) { bridgeStatus(t("roomBridgeAsking", { name: member.name })); renderMembers(); }
      const prompt = bridgePrompt(displayTitle(entry), member.name,
        recentMsgs(entry).filter((m) => m.id <= message.id), message);
      let reply: string;
      try {
        reply = await invoke<string>("bridge_ask", { accountId: a.id, prompt });
      } finally {
        bridgeAskingNow.delete(`${entryKey(entry)}\n${member.name}`);
        membersSig = "";
        if (entry === active()) renderMembers();
      }
      // Stopped or unseated while answering: do not post.
      const now = bridgeCfg(entry);
      if (!now.on || !now.accountIds.includes(a.id)) return;
      if (bridgeReplyIsPass(reply)) return;
      await rpc(store, "roomchat_post", {
        p_room: entry.room, p_name: member.name, p_token: member.token,
        p_body: reply.slice(0, 8000), p_reply_to: null, p_client_id: rand(8),
      });
      if (fromAgent) {
        agentStreakByRoom.set(entryKey(entry),
          (agentStreakByRoom.get(entryKey(entry)) || 0) + 1);
      }
      const recent = recentByRoom.get(entryKey(entry)) || [];
      recent.push({ id: message.id, from: member.name, body: reply.slice(0, 8000) });
      recentByRoom.set(entryKey(entry), recent);
    };
    if (entry.mode === "parallel") {
      await Promise.all(seated.map(async ({ a, member }) => {
        try { await ask(a, member); }
        catch (e) { announce(t("roomBridgeFailed", { name: a.name, error: friendly(e) })); }
      }));
    } else {
      for (const { a, member } of seated) {
        try { await ask(a, member); }
        catch (e) { announce(t("roomBridgeFailed", { name: a.name, error: friendly(e) })); }
      }
    }
    const doneCfg = bridgeCfg(entry);
    if (doneCfg.on) saveBridge(entry, { ...doneCfg, cursor: Math.max(doneCfg.cursor, message.id) });
    if (entry === active()) { bridgeStatusLine(entry); void poll(true); }
  }
  async function drainBridge() {
    if (bridgeBusy) return;
    bridgeBusy = true;
    try {
      while (bridgeQueue.length) {
        const item = bridgeQueue.shift()!;
        bridgeQueuedKeys.delete(`${entryKey(item.entry)}\n${item.message.id}`);
        await runBridge(item.entry, item.message);
      }
      for (let i = bridgePending.length - 1; i >= 0; i--) {
        const item = bridgePending[i];
        if (seatedAccounts(item.entry).some((a) => !a.sleeping)) {
          bridgePending.splice(i, 1);
          queueBridge(item.entry, item.message);
        }
      }
    } finally { bridgeBusy = false; }
  }
  /** Bridged rooms other than the open one keep answering: poll
   *  their new messages in the background (cursor per room). */
  let bridgePollBusy = false;
  async function pollBridgeRooms() {
    if (!store.url || !store.anon || bridgePollBusy) return;
    bridgePollBusy = true;
    try { await pollBridgeRoomsInner(); } finally { bridgePollBusy = false; }
  }
  async function pollBridgeRoomsInner() {
    for (const entry of store.rooms) {
      const cfg = bridgeCfg(entry);
      if (!cfg.on || entry === active()) continue;
      try {
        const checked = await rpc(store, "roomchat_check",
          { ...auth(entry), p_after_id: cfg.cursor, p_limit: 50 }) as
          { messages: RoomMessage[]; closed?: boolean };
        if (checked.closed !== undefined) entry.closed = checked.closed;
        for (const m of checked.messages || []) {
          const recent = recentByRoom.get(entryKey(entry)) || [];
          recent.push(m);
          if (recent.length > 50) recent.splice(0, recent.length - 50);
          recentByRoom.set(entryKey(entry), recent);
          if (m.body && bridgeShouldTrigger(entry, m)) {
            queueBridge(entry, m);
          } else if (m.id > bridgeCfg(entry).cursor) {
            saveBridge(entry, { ...bridgeCfg(entry), cursor: m.id });
          }
        }
      } catch { /* next tick retries; heartbeat pill stays honest */ }
    }
  }
  let bridgeSig = "";
  function renderBridge() {
    const entry = active();
    const box = $("room-bridge-accounts");
    const cfg = entry ? bridgeCfg(entry)
      : { on: false, accountIds: [], cursor: 0, memberNames: {} };
    const nonOwner = !!entry && !!role() && role() !== "owner";
    const blocked = !entry || nonOwner || isClosed();
    // Poll re-renders every few seconds; rebuilding the checkbox
    // list would wipe ticks the user just made. Only rebuild when
    // accounts/config actually changed.
    const sig = JSON.stringify([entry?.room, cfg.on, cfg.accountIds, blocked,
      getAccounts().map((a) => [a.id, a.name, a.sleeping])]);
    // The static i18n pass can overwrite the toggle label after
    // a restart; keep it synced even when the list is unchanged.
    const toggleBtn = $("room-bridge-toggle") as HTMLButtonElement;
    toggleBtn.textContent = t(cfg.on ? "roomBridgeStop" : "roomBridgeStart");
    if (sig === bridgeSig) return;
    bridgeSig = sig;
    const seenNames = new Set<string>();
    box.innerHTML = getAccounts().map((a) => {
      const memberName = entry ? bridgeNameFor(entry, a.name, a.id) : bridgeMemberName(a.name);
      const duplicate = seenNames.has(memberName);
      seenNames.add(memberName);
      const checked = cfg.accountIds.includes(a.id);
      // A seated account that fell asleep must stay un-tickable:
      // disabled+checked would trap it in the room forever.
      const disabled = duplicate || (a.sleeping && !checked) ||
        (blocked && !checked);
      const note = duplicate ? ` (${t("roomBridgeDuplicate")})`
        : a.sleeping ? ` (${t("roomBridgeSleeping")})` : "";
      return `<label class="room-bridge-row"><input type="checkbox" data-bridge-account="${esc(a.id)}"` +
        `${checked ? " checked" : ""}${disabled ? " disabled" : ""}> ` +
        `${esc(a.name)}${note}</label>`;
    }).join("");
    const btn = $("room-bridge-toggle") as HTMLButtonElement;
    btn.textContent = t(cfg.on ? "roomBridgeStop" : "roomBridgeStart");
    btn.disabled = !entry || (!cfg.on && blocked);
    if (!entry) bridgeStatus(t("roomNeedRoom"));
    else if (nonOwner && !cfg.on) bridgeStatus(t("roomBridgeOwnerOnly"));
    else if (isClosed() && !cfg.on) bridgeStatus(t("roomBridgeClosed"));
    else if (!bridgeMutatingBusy) bridgeStatusLine(entry);
  }
  let bridgeMutatingBusy = false;
  /** Serialize seat/unseat/start/stop so rapid ticks cannot race
   *  member creation or token rotation. */
  function bridgeMutate(fn: () => Promise<void>) {
    bridgeMutating = bridgeMutating.then(async () => {
      bridgeMutatingBusy = true;
      try { await fn(); } finally {
        bridgeMutatingBusy = false;
        bridgeSig = ""; membersSig = "";
        renderAll();
      }
    });
    return bridgeMutating;
  }
  async function seatAccount(entry: RoomEntry, accountId: string) {
    const account = getAccounts().find((a) => a.id === accountId);
    if (!account) return;
    bridgeStatus(t("roomBridgePreparing", { name: account.name }));
    await ensureBridgeMember(entry, account);
    const cfg = bridgeCfg(entry);
    saveBridge(entry, {
      ...cfg,
      on: true,
      accountIds: [...new Set([...cfg.accountIds, accountId])],
      // Only future messages: joining must not replay history.
      cursor: cfg.on ? cfg.cursor : Math.max(cfg.cursor, lastMessageId),
    });
    await bridgeHeartbeat(entry, account, true);
    announce(t("roomBridgeAdded", { name: account.name }));
  }
  async function unseatAccount(entry: RoomEntry, accountId: string) {
    const account = getAccounts().find((a) => a.id === accountId);
    const cfg = bridgeCfg(entry);
    const accountIds = cfg.accountIds.filter((id) => id !== accountId);
    saveBridge(entry, { ...cfg, accountIds, on: accountIds.length > 0 });
    if (account) {
      await bridgeHeartbeat(entry, account, false);
      announce(t("roomBridgeRemoved", { name: account.name }));
    }
  }
  // Tick/untick applies immediately — before Start it just picks
  // who starts; while on it seats/unseats live.
  $("room-bridge-accounts").addEventListener("change", (ev) => {
    const box = (ev.target as HTMLElement).closest<HTMLInputElement>("[data-bridge-account]");
    const entry = active();
    if (!box || !entry) return;
    const accountId = box.dataset.bridgeAccount || "";
    void bridgeMutate(async () => {
      try {
        if (box.checked) await seatAccount(entry, accountId);
        else await unseatAccount(entry, accountId);
      } catch (e) { noteActionError(e); }
      bridgeStatusLine(entry);
      void poll(true);
    });
  });
  $("room-bridge-toggle").addEventListener("click", () => {
    const entry = active();
    if (!entry) { status(t("roomNeedRoom")); return; }
    void bridgeMutate(async () => {
      const cfg = bridgeCfg(entry);
      try {
        if (cfg.on) {
          saveBridge(entry, { ...cfg, on: false });
          for (const a of getAccounts().filter((x) => cfg.accountIds.includes(x.id))) {
            await bridgeHeartbeat(entry, a, false);
          }
          bridgeStatus(t("roomBridgeOff"));
          announce(t("roomBridgeOff"));
          return;
        }
        const picked = [...document.querySelectorAll<HTMLInputElement>("[data-bridge-account]:checked")]
          .map((el) => el.dataset.bridgeAccount || "").filter(Boolean);
        if (!picked.length) { announce(t("roomBridgePick")); return; }
        saveBridge(entry, { ...cfg, on: false, accountIds: picked, cursor: lastMessageId });
        for (const id of picked) await seatAccount(entry, id);
        bridgeStatusLine(entry);
        announce(t("roomBridgeOn", { names: bridgeNames(entry) }));
      } catch (e) { noteActionError(e); }
      void poll(true);
    });
  });

  document.getElementById("room-advanced")?.addEventListener("toggle", () => {
    membersSig = "";
    renderMembers();
  });

  // ---- broadcast + prompt library (unchanged) -------------------------
  function updateBroadcastCount() {
    const count = getAccounts().filter((a) => !a.sleeping).length;
    $("broadcast-count").textContent = t("broadcastCount", { count });
    ($("broadcast-send") as HTMLButtonElement).disabled = broadcastBusy || count === 0;
  }
  updateBroadcastCount();

  $("broadcast-send").addEventListener("click", async () => {
    if (broadcastBusy) return;
    const text = ($("broadcast-input") as HTMLTextAreaElement).value.trim();
    if (!text) { $("broadcast-result").textContent = t("broadcastEmpty"); return; }
    const targets = getAccounts().filter((a) => !a.sleeping);
    if (!targets.length) { $("broadcast-result").textContent = t("broadcastNone"); return; }
    broadcastBusy = true; updateBroadcastCount();
    const out: string[] = [];
    for (const [i, a] of targets.entries()) {
      $("broadcast-result").textContent = `${t("broadcastWorking", { done: i, total: targets.length })} ${out.join(" · ")}`;
      try { await invoke("broadcast_to_account", { accountId: a.id, text }); out.push(`✓ ${a.name}`); }
      catch (e) { out.push(`✗ ${a.name}: ${String(e)}`); }
      $("broadcast-result").textContent = out.join(" · ");
      if (i < targets.length - 1) await new Promise((r) => setTimeout(r, 1200)); // polite rate
    }
    broadcastBusy = false; updateBroadcastCount();
  });

  const renderPrompts = () => {
    let list: string[] = [];
    try { list = JSON.parse(localStorage.getItem(LS_PROMPTS) || "[]"); } catch { list = []; }
    $("prompt-list").innerHTML = list.length
      ? list.map((p, i) =>
        `<div class="prompt-row"><button class="bulk-link prompt-use" data-prompt="${i}" type="button">${esc(p.slice(0, 80))}</button>` +
        `<button class="mini-btn danger" data-prompt-del="${i}" type="button" aria-label="${esc(t("promptDelete"))}">✕</button></div>`).join("")
      : `<p class="note">${esc(t("promptEmpty"))}</p>`;
    $("prompt-list").querySelectorAll("[data-prompt]").forEach((b) => b.addEventListener("click", () => {
      ($("broadcast-input") as HTMLTextAreaElement).value = list[Number((b as HTMLElement).dataset.prompt)] || "";
    }));
    $("prompt-list").querySelectorAll("[data-prompt-del]").forEach((b) => b.addEventListener("click", () => {
      list.splice(Number((b as HTMLElement).dataset.promptDel), 1);
      localStorage.setItem(LS_PROMPTS, JSON.stringify(list)); renderPrompts();
    }));
  };
  $("prompt-save").addEventListener("click", () => {
    const text = ($("broadcast-input") as HTMLTextAreaElement).value.trim();
    if (!text) { $("broadcast-result").textContent = t("broadcastEmpty"); return; }
    let list: string[] = [];
    try { list = JSON.parse(localStorage.getItem(LS_PROMPTS) || "[]"); } catch { list = []; }
    if (!list.includes(text)) list.unshift(text);
    localStorage.setItem(LS_PROMPTS, JSON.stringify(list.slice(0, 50))); renderPrompts();
  });
  renderPrompts();

  $("export-chat").addEventListener("click", async () => {
    const account = getAccounts().find((a) => !a.sleeping);
    if (!account) { toast(t("broadcastNone")); return; }
    try { await invoke("export_chat", { accountId: account.id }); } catch (e) { toast(String(e)); }
  });

  // Ctrl+F find in account page (not while typing in the room).
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && $("panel-room").classList.contains("hidden")) {
      e.preventDefault();
      const bar = $("find-bar"); bar.classList.toggle("hidden");
      if (!bar.classList.contains("hidden")) ($("find-input") as HTMLInputElement).focus();
    }
  });
  $("find-go").addEventListener("click", () => {
    void invoke("find_in_page", { query: ($("find-input") as HTMLInputElement).value }).catch(() => {});
  });

  window.setInterval(() => {
    void poll();
    void bridgeHeartbeatAll();
    void pollBridgeRooms();
    updateBroadcastCount();
  }, 4000);
  // Dynamic room text must follow UI language switches (the static
  // data-i18n pass cannot reach it).
  new MutationObserver(() => {
    membersSig = ""; tasksSig = ""; roomListSig = "";
    select("room-designated").dataset.sig = "";
    select("room-task-assignee").dataset.sig = "";
    renderAll();
    renderPrompts();
    updateBroadcastCount();
    const empty = $("room-messages").querySelector(".room-empty");
    if (empty) empty.textContent = t(active() ? "roomEmptyChat" : "roomChatNoRoom");
    if (store.url && store.anon && connState !== "bad") saveStatus(t("roomSaved"));
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });

  persist(); // write back the migrated store shape once
  resetRoomView();
  renderAll();
  if (active()) void poll(true);
}
