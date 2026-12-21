// Room & broadcast — full page.
// Supabase config is saved explicitly (Save button + connection
// test) in localStorage; room members only ever see an invite
// link. All room access goes through token-validating RPCs —
// never anon table reads, never the service_role/secret key.
// The agent stream is one chat box, polled incrementally by
// message id so new messages append without scroll jumps.
// Broadcast injects into On accounts one at a time.
import { invoke } from "@tauri-apps/api/core";
import { t } from "./i18n";

interface RoomCfg { url: string; anon: string; room: string; token: string; name: string; mode: string }
interface RoomMessage { id: number; from: string; body: string; created_at?: string }
const LS = "muse-deck.roomchat";
const LS_PROMPTS = "muse-deck.prompts";
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function load(): RoomCfg {
  try { return { url: "", anon: "", room: "", token: "", name: "Owner", mode: "parallel", ...JSON.parse(localStorage.getItem(LS) || "{}") }; }
  catch { return { url: "", anon: "", room: "", token: "", name: "Owner", mode: "parallel" }; }
}
function persist(c: RoomCfg) { localStorage.setItem(LS, JSON.stringify(c)); }
function $(id: string) { return document.getElementById(id) as HTMLElement; }
function input(id: string) { return $(id) as HTMLInputElement; }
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

async function rpc(cfg: RoomCfg, fn: string, body: Record<string, unknown>) {
  let res: Response;
  try {
    res = await fetch(`${cfg.url.replace(/\/$/, "")}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { apikey: cfg.anon, ...(cfg.anon.startsWith("sb_") ? {} : { Authorization: `Bearer ${cfg.anon}` }), "Content-Type": "application/json" },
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
  const cfg = load();
  let lastMessageId = 0;
  let pollBusy = false;
  let broadcastBusy = false;
  let lastHeartbeat = 0;
  let connState: "off" | "saved" | "ok" | "bad" = cfg.url && cfg.anon ? "saved" : "off";

  const status = (m: string) => { $("room-status").textContent = m; };
  const saveStatus = (m: string) => { $("room-save-status").textContent = m; };

  function renderConn() {
    const pill = $("room-conn-pill");
    pill.textContent = t(connState === "ok" ? "roomConnPillOk" : connState === "saved" ? "roomConnPillSaved" : connState === "bad" ? "roomConnPillBad" : "roomConnPillOff");
    pill.className = `room-pill room-pill-${connState}`;
    $("room-current").textContent = cfg.room && cfg.token
      ? t("roomCurrent", { room: cfg.room, name: cfg.name, mode: cfg.mode })
      : t("roomNone");
  }

  function fillFields() {
    input("room-url").value = cfg.url;
    input("room-anon").value = cfg.anon;
    input("room-name").value = cfg.name;
    ($("room-mode") as HTMLSelectElement).value = cfg.mode;
    renderConn();
  }
  fillFields();
  ($("room-setup") as HTMLDetailsElement).open = !(cfg.url && cfg.anon);
  saveStatus(cfg.url && cfg.anon ? t("roomSaved") : t("roomNotSet"));
  $("room-messages").innerHTML = `<p class="note room-empty">${esc(t("roomEmptyChat"))}</p>`;
  $("room-tasks").innerHTML = `<p class="note">${esc(t("roomTaskEmpty"))}</p>`;

  // Typing in step 1 is NOT saved until Save — say so plainly.
  for (const id of ["room-url", "room-anon"]) {
    input(id).addEventListener("input", () => {
      const dirty = input("room-url").value.trim() !== cfg.url || input("room-anon").value.trim() !== cfg.anon;
      saveStatus(dirty ? t("roomUnsaved") : cfg.url ? t("roomSaved") : t("roomNotSet"));
    });
  }

  /** Validate step-1 fields; returns an error string or null.
   *  On success cfg holds the normalized values (not yet persisted
   *  unless persistAfter). */
  function readSupabase(persistAfter: boolean): string | null {
    const url = normalizeSupabaseUrl(input("room-url").value);
    const anon = input("room-anon").value.trim();
    if (!url) return t("roomBadUrl");
    if (isSecretKey(anon)) return t("roomSecretKey");
    if (anon.length < 20) return t("roomBadKey");
    cfg.url = url; cfg.anon = anon;
    input("room-url").value = url;
    if (persistAfter) persist(cfg);
    return null;
  }

  function readNameMode(): string | null {
    const name = input("room-name").value.trim() || "Owner";
    if (!NAME_RE.test(name)) return t("roomBadName");
    cfg.name = name;
    cfg.mode = ($("room-mode") as HTMLSelectElement).value;
    return null;
  }

  async function testConnection(): Promise<boolean> {
    const err = readSupabase(true);
    if (err) { saveStatus(err); connState = "bad"; renderConn(); return false; }
    saveStatus(t("roomTesting"));
    try {
      // Dummy auth: a live schema answers "invalid room, name, or
      // token". PostgREST maps the schema's old errcode 42501 to
      // HTTP 401 for anon callers (newer schema raises P0001 ->
      // 400), so the message — not the status — proves the key and
      // schema are live. A bare 401 without that message is the
      // gateway rejecting the key itself. 404 = schema not run.
      await rpc(cfg, "roomchat_presence", { p_room: "roomchat-connection-test", p_name: "test", p_token: "test" });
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
        connState = "bad"; saveStatus(e instanceof Error ? e.message : String(e));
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
    await testConnection();
  });
  $("room-test").addEventListener("click", () => { void testConnection(); });
  $("room-show-key").addEventListener("click", () => {
    const field = input("room-anon");
    const show = field.type === "password";
    field.type = show ? "text" : "password";
    $("room-show-key").textContent = t(show ? "roomHide" : "roomShow");
  });

  function inviteLink(name: string, token: string): string {
    return `musedeck://room?room=${encodeURIComponent(cfg.room)}&name=${encodeURIComponent(name)}&token=${encodeURIComponent(token)}&url=${encodeURIComponent(cfg.url)}&anon=${encodeURIComponent(cfg.anon)}`;
  }

  function busy(id: string, on: boolean, label?: string) {
    const b = $(id) as HTMLButtonElement;
    b.disabled = on;
    if (label) b.textContent = label;
  }


  const addedBots: Array<{ name: string; link: string }> = [];
  async function copyText(link: string) {
    try { await navigator.clipboard.writeText(link); }
    catch { input("room-invite").select(); document.execCommand("copy"); }
  }
  function showInvite(name: string, link: string) {
    input("room-invite").value = link;
    $("room-invite-title").textContent = t("roomLinkFor", { name });
    $("room-invite-result").classList.remove("hidden");
    const existing = addedBots.findIndex((b) => b.name === name);
    if (existing >= 0) addedBots[existing].link = link; else addedBots.push({ name, link });
    $("room-bot-list-wrap").classList.remove("hidden");
    $("room-bot-list").innerHTML = addedBots.map((b, i) =>
      `<div class="room-bot-row"><strong>✓ ${esc(b.name)}</strong>` +
      `<button class="mini-btn" type="button" data-bot-copy="${i}">${esc(t("roomCopy"))}</button></div>`).join("");
    $("room-bot-list").querySelectorAll<HTMLButtonElement>("[data-bot-copy]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const bot = addedBots[Number(btn.dataset.botCopy)];
        input("room-invite").value = bot.link;
        $("room-invite-title").textContent = t("roomLinkFor", { name: bot.name });
        void copyText(bot.link); toast(t("roomCopied"));
      }));
  }
  function clearInvite() {
    input("room-invite").value = "";
    $("room-invite-title").textContent = "";
    $("room-invite-result").classList.add("hidden");
  }

  $("room-create").addEventListener("click", async () => {
    const err = readSupabase(true) || readNameMode();
    if (err) { status(err); saveStatus(err); return; }
    busy("room-create", true, t("roomCreating"));
    try {
      cfg.room = "room-" + rand(4);
      const data = await rpc(cfg, "roomchat_create_room", { p_slug: cfg.room, p_title: "", p_mode: cfg.mode, p_owner_name: cfg.name }) as { token: string };
      cfg.token = data.token; persist(cfg);
      lastMessageId = 0;
      $("room-messages").innerHTML = `<p class="note room-empty">${esc(t("roomEmptyChat"))}</p>`;
      showInvite(cfg.name, inviteLink(cfg.name, cfg.token));
      connState = "ok"; renderConn();
      status(t("roomReady"));
      void poll(true);
    } catch (e) { status(e instanceof Error ? e.message : String(e)); }
    finally { busy("room-create", false, t("roomCreate")); }
  });

  $("room-mode-apply").addEventListener("click", async () => {
    if (!cfg.room || !cfg.token) { status(t("roomNeedRoom")); return; }
    const err = readNameMode();
    if (err) { status(err); return; }
    try {
      await rpc(cfg, "roomchat_set_mode", {
        p_room: cfg.room, p_name: cfg.name, p_token: cfg.token, p_mode: cfg.mode,
        p_designated_name: input("room-designated").value.trim() || null,
      });
      persist(cfg); renderConn();
      status(t("roomModeApplied", { mode: cfg.mode }));
    } catch (e) { status(e instanceof Error ? e.message : String(e)); }
  });

  $("room-join").addEventListener("click", async () => {
    const link = input("room-join-link").value.trim();
    let u: URL;
    try { u = new URL(link); } catch { status(t("roomBadInvite")); return; }
    if (u.protocol !== "musedeck:" || !u.searchParams.get("room") || !u.searchParams.get("token")) {
      status(t("roomBadInvite")); return;
    }
    cfg.room = u.searchParams.get("room") || "";
    cfg.token = u.searchParams.get("token") || "";
    cfg.name = u.searchParams.get("name") || cfg.name;
    cfg.url = normalizeSupabaseUrl(u.searchParams.get("url") || "") || cfg.url;
    cfg.anon = u.searchParams.get("anon") || cfg.anon;
    if (!cfg.url || !cfg.anon) { status(t("roomNeedSupabase")); return; }
    persist(cfg); fillFields();
    lastMessageId = 0;
    $("room-messages").innerHTML = `<p class="note room-empty">${esc(t("roomEmptyChat"))}</p>`;
    try {
      const joined = await rpc(cfg, "roomchat_join", { p_room: cfg.room, p_token: cfg.token, p_name: cfg.name }) as { mode?: string };
      if (joined?.mode) cfg.mode = joined.mode;
      persist(cfg); fillFields();
      connState = "ok"; renderConn();
      status(t("roomJoined"));
      void poll(true);
    } catch (e) { status(e instanceof Error ? e.message : String(e)); }
  });

  async function makeBotLink() {
    if (!cfg.room || !cfg.token) { status(t("roomNeedRoom")); return; }
    const wanted = input("room-member-name").value.trim();
    if (!NAME_RE.test(wanted)) { status(t("roomBadName")); return; }
    // Clear the previous bot's link first: a stale link left on
    // screen after a failed invite is how "alpha" silently kept
    // showing beta's link. Failure must show failure, not old data.
    clearInvite();
    busy("room-invite-member", true, t("roomMakingLink"));
    status(t("roomMakingLink"));
    try {
      let member = wanted;
      let data: { token: string; name?: string } | null = null;
      for (let attempt = 0; attempt < 10 && !data; attempt++) {
        try {
          data = await rpc(cfg, "roomchat_add_member", { p_room: cfg.room, p_token: cfg.token, p_name: cfg.name, p_member_name: member, p_role: "agent" }) as { token: string; name?: string };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (!/already exists/i.test(msg)) throw e;
          member = `${wanted}-${attempt + 2}`;
        }
      }
      if (!data?.token) throw new Error(t("roomBadName"));
      const finalName = data.name || member;
      const link = inviteLink(finalName, data.token);
      showInvite(finalName, link);
      await copyText(link);
      toast(t("roomCopied"));
      status(finalName !== wanted ? t("roomNameTakenRenamed", { old: wanted, name: finalName }) : t("roomMemberInvited", { name: finalName }));
      void poll(true);
    } catch (e) {
      clearInvite();
      status(t("roomLinkFailed", { name: wanted, error: e instanceof Error ? e.message : String(e) }));
    } finally { busy("room-invite-member", false, t("roomMakeLink")); }
  }
  $("room-invite-member").addEventListener("click", () => { void makeBotLink(); });
  input("room-member-name").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); void makeBotLink(); }
  });
  // One tap on a preset name = link made + copied. No typing.
  document.querySelectorAll<HTMLButtonElement>(".room-bot-chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      document.querySelectorAll(".room-bot-chip").forEach((c) => c.classList.remove("selected"));
      chip.classList.add("selected");
      input("room-member-name").value = chip.dataset.botName || "";
      void makeBotLink();
    }));

  $("room-copy").addEventListener("click", async () => {
    const link = input("room-invite").value.trim();
    if (!link) { status(t("roomNeedRoom")); return; }
    try { await navigator.clipboard.writeText(link); toast(t("roomCopied")); }
    catch { input("room-invite").select(); document.execCommand("copy"); toast(t("roomCopied")); }
  });

  function appendMessages(messages: RoomMessage[]) {
    const box = $("room-messages");
    if (!messages.length) return;
    box.querySelector(".room-empty")?.remove();
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    for (const m of messages) {
      const time = m.created_at ? new Date(m.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
      const row = document.createElement("div");
      row.className = `room-msg${m.from === cfg.name ? " room-msg-own" : ""}`;
      row.innerHTML = `<div class="room-msg-head"><strong>${esc(m.from)}</strong><span>${esc(time)}</span></div><div class="room-msg-body">${esc(m.body)}</div>`;
      box.appendChild(row);
      lastMessageId = Math.max(lastMessageId, m.id);
    }
    while (box.children.length > 300) box.firstElementChild?.remove();
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  async function poll(force = false) {
    if (pollBusy || !cfg.url || !cfg.room || !cfg.token) return;
    if (!force && $("panel-room").classList.contains("hidden")) return;
    pollBusy = true;
    try {
      const auth = { p_room: cfg.room, p_token: cfg.token, p_name: cfg.name };
      // Incremental: only messages after the last id we rendered,
      // so a busy room never replays its first 50 forever.
      for (let page = 0; page < 5; page++) {
        const checked = await rpc(cfg, "roomchat_check", { ...auth, p_after_id: lastMessageId, p_limit: 100 }) as { messages: RoomMessage[]; mode?: string };
        appendMessages(checked.messages || []);
        if (checked.mode && checked.mode !== cfg.mode) { cfg.mode = checked.mode; persist(cfg); fillFields(); }
        if (!checked.messages || checked.messages.length < 100) break;
      }
      // Presence goes stale after 90s server-side; watching the
      // room counts as online, so heartbeat while polling.
      if (Date.now() - lastHeartbeat > 30000) {
        lastHeartbeat = Date.now();
        await rpc(cfg, "roomchat_heartbeat", { ...auth, p_status: "online", p_note: "" }).catch(() => {});
      }
      const pres = await rpc(cfg, "roomchat_presence", auth) as { members: Array<{ name: string; online: boolean }> };
      $("room-members").textContent = (pres.members || []).map((m) => `${m.online ? "●" : "○"} ${m.name}`).join("   ");
      const taskData = await rpc(cfg, "roomchat_task_list", { ...auth, p_status: null }) as { tasks: Array<{ id: number; title: string; status: string; assignee?: string }> };
      renderTasks(taskData.tasks || []);
      if (connState !== "ok") { connState = "ok"; renderConn(); }
    } catch {
      // Polling stays quiet; explicit actions surface errors. The
      // pill still tells the truth that the stream is not live.
      if (connState === "ok") { connState = "saved"; renderConn(); }
    } finally { pollBusy = false; }
  }

  function renderTasks(tasks: Array<{ id: number; title: string; status: string; assignee?: string }>) {
    const box = $("room-tasks");
    if (!tasks.length) { box.innerHTML = `<p class="note">${esc(t("roomTaskEmpty"))}</p>`; return; }
    box.innerHTML = tasks.map((x) =>
      `<div class="room-task"><span class="room-task-title${x.status === "done" ? " done" : ""}">${x.status === "done" ? "✓" : "○"} ${esc(x.title)}${x.assignee ? ` <small>· ${esc(x.assignee)}</small>` : ""}</span>` +
      `<button class="mini-btn" type="button" data-task="${x.id}" data-next="${x.status === "done" ? "open" : "done"}">${esc(t(x.status === "done" ? "roomTaskReopen" : "roomTaskDone"))}</button></div>`).join("");
    box.querySelectorAll<HTMLButtonElement>("[data-task]").forEach((b) => b.addEventListener("click", async () => {
      try {
        await rpc(cfg, "roomchat_task_update", { p_room: cfg.room, p_token: cfg.token, p_name: cfg.name, p_task_id: Number(b.dataset.task), p_status: b.dataset.next, p_assignee_name: null });
        void poll(true);
      } catch (e) { status(e instanceof Error ? e.message : String(e)); }
    }));
  }
  window.setInterval(() => { void poll(); updateBroadcastCount(); renderConn(); }, 4000);
  // Dynamic room text must follow UI language switches (the static
  // data-i18n pass cannot reach it).
  new MutationObserver(() => {
    renderConn(); updateBroadcastCount();
    const empty = $("room-messages").querySelector(".room-empty");
    if (empty) empty.textContent = t("roomEmptyChat");
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });

  async function sendRoom() {
    if (!cfg.room || !cfg.token) { status(t("roomNeedRoom")); return; }
    const field = $("room-input") as HTMLTextAreaElement;
    const body = field.value.trim();
    if (!body) return;
    busy("room-send", true, t("roomSending"));
    try {
      await rpc(cfg, "roomchat_post", { p_room: cfg.room, p_token: cfg.token, p_name: cfg.name, p_body: body, p_reply_to: null, p_client_id: rand(8) });
      field.value = "";
      status("");
      await poll(true);
      const box = $("room-messages"); box.scrollTop = box.scrollHeight;
    } catch (e) { status(e instanceof Error ? e.message : String(e)); }
    finally { busy("room-send", false, t("roomSend")); }
  }
  $("room-send").addEventListener("click", () => { void sendRoom(); });
  ($("room-input") as HTMLTextAreaElement).addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void sendRoom(); }
  });

  $("room-task-add").addEventListener("click", async () => {
    if (!cfg.room || !cfg.token) { status(t("roomNeedRoom")); return; }
    const title = input("room-task-input").value.trim();
    if (!title) return;
    try {
      await rpc(cfg, "roomchat_task_create", { p_room: cfg.room, p_token: cfg.token, p_name: cfg.name, p_title: title, p_detail: "", p_assignee_name: null });
      input("room-task-input").value = "";
      void poll(true);
    } catch (e) { status(e instanceof Error ? e.message : String(e)); }
  });
  input("room-task-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); $("room-task-add").click(); }
  });

  // Broadcast: one message to every On account, sequentially.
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

  // Prompt library (local).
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
    const active = getAccounts().find((a) => !a.sleeping);
    if (!active) { toast(t("broadcastNone")); return; }
    try { await invoke("export_chat", { accountId: active.id }); } catch (e) { toast(String(e)); }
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

  if (cfg.room && cfg.token) void poll(true);
}
