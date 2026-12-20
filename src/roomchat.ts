// Roomchat panel: one end-to-end encrypted room for the user and
// their AI agents. The relay only ever sees AES-256-GCM ciphertext;
// the room key lives in the invite-link fragment and in this shell's
// local storage (never in account webviews, which have no shell
// access). See roomchat/README.md for the relay + cost story.

import { t } from "./i18n";

interface RoomchatSession {
  relay: string;
  roomId: string;
  memberId: string;
  memberToken: string;
  key: string; // base64url, 32 bytes
  inviteLink: string;
  owner: boolean;
  name: string;
}

interface Member {
  id: string;
  name: string;
  kind: string;
  skills: string[];
  owner: boolean;
  left: boolean;
  online: boolean;
}

interface WireMessage {
  seq: number;
  senderId: string;
  kind: string;
  ciphertext: string;
  iv: string;
  mode: string | null;
  replyTo: number | null;
  targetId: string | null;
  nextTurnId: string | null;
}

type Payload =
  | { type: "chat"; text: string }
  | { type: "task"; taskId: string; title: string; status: string }
  | { type: "undecryptable" };

const STORAGE_KEY = "muse-deck.roomchat.v1";
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let toastFn: (text: string) => void = () => {};
let relayUrl = "";
let session: RoomchatSession | null = null;
let members: Member[] = [];
let roomClosed = false;
let lastSeq = 0;
const payloads = new Map<number, Payload>();
const wireBySeq = new Map<number, WireMessage>();
let pollTimer: number | undefined;
let heartbeatTimer: number | undefined;
let busy = false;
let lastRenderSig = "";
let sending = false;

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ relayUrl, session }));
  } catch {
    // Storage full/blocked: the room still works for this session.
  }
}

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { relayUrl?: string; session?: RoomchatSession | null };
    relayUrl = typeof parsed.relayUrl === "string" ? parsed.relayUrl : "";
    session = parsed.session ?? null;
  } catch {
    relayUrl = "";
    session = null;
  }
}

function status(text: string | null) {
  const el = $("roomchat-status");
  el.textContent = text ?? "";
  el.classList.toggle("hidden", !text);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// ------------------------------------------------------------- crypto

function b64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  bytes.forEach((b) => (binary += String.fromCharCode(b)));
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function b64urlDecode(text: string): Uint8Array {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function importKey(keyB64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", b64urlDecode(keyB64) as BufferSource, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

async function encrypt(keyB64: string, payload: Payload): Promise<{ ciphertext: string; iv: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    await importKey(keyB64),
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  return { ciphertext: b64urlEncode(new Uint8Array(ciphertext)), iv: b64urlEncode(iv) };
}

async function decrypt(keyB64: string, message: WireMessage): Promise<Payload> {
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64urlDecode(message.iv) as BufferSource },
      await importKey(keyB64),
      b64urlDecode(message.ciphertext) as BufferSource,
    );
    return JSON.parse(new TextDecoder().decode(plain)) as Payload;
  } catch {
    return { type: "undecryptable" };
  }
}

// ------------------------------------------------------------- relay api

class RelayError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code = "",
  ) {
    super(message);
  }
}

function relayErrorText(error: RelayError): string {
  if (error.code === "owner_must_close") return t("roomchatOwnerMustClose");
  if (error.code === "room_closed") return t("roomchatClosed");
  if (error.code === "unauthorized") return t("roomchatSessionInvalid");
  return error.message;
}

async function api<T>(
  relay: string,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${relay}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new RelayError(0, t("roomchatRelayUnreachable"));
  }
  const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
  if (!res.ok) throw new RelayError(res.status, data.message || t("somethingWrong"), data.error);
  return data as T;
}

/** https anywhere; plain http only for localhost testing. */
function validRelay(value: string): string | null {
  try {
    const url = new URL(value.trim());
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
    return (url.origin + url.pathname).replace(/\/join\/?$/, "").replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function parseInvite(link: string): { relay: string; roomId: string; inviteToken: string; key: string } | null {
  try {
    const url = new URL(link.trim());
    const params = new URLSearchParams(url.hash.replace(/^#/, ""));
    const roomId = params.get("room");
    const inviteToken = params.get("invite");
    const key = params.get("key");
    if (!roomId || !inviteToken || !key || b64urlDecode(key).length !== 32) return null;
    const relay = validRelay((url.origin + url.pathname).replace(/\/join\/?$/, ""));
    if (!relay) return null;
    return { relay, roomId, inviteToken, key };
  } catch {
    return null;
  }
}

function inviteLink(relay: string, roomId: string, inviteToken: string, key: string): string {
  return `${relay}/join#room=${roomId}&invite=${inviteToken}&key=${key}`;
}

function nameAndSkills(): { name: string; skills: string[] } {
  const name = $<HTMLInputElement>("roomchat-name").value.trim() || t("roomchatYou");
  const skills = $<HTMLInputElement>("roomchat-skills")
    .value.split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 10);
  return { name: name.slice(0, 80), skills };
}

// ------------------------------------------------------------- rendering

function memberName(id: string): string {
  return members.find((m) => m.id === id)?.name ?? id.slice(0, 6);
}

function render(force = false) {
  const sig = [
    session?.memberId ?? "",
    roomClosed,
    lastSeq,
    document.documentElement.lang,
    members.map((m) => `${m.id}:${m.online}:${m.left}`).join(","),
    session?.inviteLink ?? "",
  ].join("|");
  if (!force && sig === lastRenderSig) return;
  lastRenderSig = sig;
  const inRoom = session !== null;
  $("roomchat-setup").classList.toggle("hidden", inRoom);
  $("roomchat-room").classList.toggle("hidden", !inRoom);
  $("roomchat-dot").className = `dot ${inRoom && !roomClosed ? "dot-on" : "dot-off"}`;
  if (!session) return;

  $<HTMLInputElement>("roomchat-invite").value = session.inviteLink;
  $("roomchat-new-link").classList.toggle("hidden", !session.owner || roomClosed);
  $("roomchat-close").classList.toggle("hidden", !session.owner || roomClosed);
  $<HTMLButtonElement>("roomchat-send").disabled = roomClosed;
  $<HTMLInputElement>("roomchat-input").disabled = roomClosed;
  $<HTMLButtonElement>("roomchat-task-add").disabled = roomClosed;

  $("roomchat-members").innerHTML = members
    .map((m) => {
      const state = m.left ? t("roomchatLeft") : m.online ? t("roomchatOnline") : t("roomchatOffline");
      const tags = [
        m.kind === "agent" ? t("roomchatAgent") : "",
        m.id === session?.memberId ? t("roomchatYou") : "",
        ...m.skills,
      ].filter(Boolean);
      return `<li class="${m.left ? "left" : ""}">
        <span class="dot ${m.online && !m.left ? "dot-on" : "dot-off"}"></span>
        <span class="roomchat-member-name">${escapeHtml(m.name)}</span>
        <span class="roomchat-member-meta">${escapeHtml(tags.join(" · "))}${tags.length ? " · " : ""}${escapeHtml(state)}</span>
      </li>`;
    })
    .join("");

  // Task board: latest payload per taskId wins.
  const tasks = new Map<string, { taskId: string; title: string; status: string }>();
  for (const seq of [...payloads.keys()].sort((a, b) => a - b)) {
    const payload = payloads.get(seq);
    if (payload?.type === "task") tasks.set(payload.taskId, payload);
  }
  $("roomchat-tasks").innerHTML = tasks.size
    ? [...tasks.values()]
        .map(
          (task) => `<li>
            <label class="roomchat-task ${task.status === "done" ? "done" : ""}">
              <input type="checkbox" data-task="${escapeHtml(task.taskId)}" ${task.status === "done" ? "checked" : ""} ${roomClosed ? "disabled" : ""}>
              <span>${escapeHtml(task.title)}</span>
            </label>
          </li>`,
        )
        .join("")
    : `<li class="note">${escapeHtml(t("roomchatNoTasks"))}</li>`;
  $("roomchat-tasks")
    .querySelectorAll<HTMLInputElement>("input[data-task]")
    .forEach((box) =>
      box.addEventListener("change", () => {
        const task = tasks.get(box.dataset.task ?? "");
        if (task) void postTask({ ...task, status: box.checked ? "done" : "open" });
      }),
    );

  const chatSeqs = [...wireBySeq.keys()]
    .sort((a, b) => a - b)
    .filter((seq) => wireBySeq.get(seq)?.kind === "chat");
  const box = $("roomchat-messages");
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.innerHTML = chatSeqs
    .map((seq) => {
      const wire = wireBySeq.get(seq)!;
      const payload = payloads.get(seq);
      const text =
        payload?.type === "chat" ? payload.text : t("roomchatUndecryptable");
      const meta = [
        wire.mode ? t(`roomchatMode${wire.mode[0].toUpperCase()}${wire.mode.slice(1)}`) : "",
        wire.replyTo ? `${t("roomchatReplyTo")} #${wire.replyTo}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      return `<div class="roomchat-msg ${wire.senderId === session?.memberId ? "mine" : ""}">
        <div class="roomchat-msg-head">${escapeHtml(memberName(wire.senderId))}${meta ? ` <span>${escapeHtml(meta)}</span>` : ""}</div>
        <div class="roomchat-msg-body">${escapeHtml(text)}</div>
      </div>`;
    })
    .join("");
  if (nearBottom) box.scrollTop = box.scrollHeight;

  // Directed target picker: everyone except me who has not left.
  const target = $<HTMLSelectElement>("roomchat-target");
  const previous = target.value;
  const targetSig = members
    .filter((m) => !m.left && m.id !== session?.memberId)
    .map((m) => m.id)
    .join(",");
  if (target.dataset.sig !== targetSig) {
    target.dataset.sig = targetSig;
    target.innerHTML = members
    .filter((m) => !m.left && m.id !== session?.memberId)
      .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`)
      .join("");
    if ([...target.options].some((o) => o.value === previous)) target.value = previous;
  }
  updateModeUi();
}

function updateModeUi() {
  const mode = $<HTMLSelectElement>("roomchat-mode").value;
  $("roomchat-target-box").classList.toggle("hidden", mode !== "directed");
}

// ------------------------------------------------------------- room sync

async function refresh() {
  if (!session || busy) return;
  busy = true;
  try {
    const room = await api<{ closed: boolean; members: Member[] }>(
      session.relay,
      "GET",
      `/v1/rooms/${session.roomId}`,
      undefined,
      session.memberToken,
    );
    members = room.members;
    roomClosed = room.closed;
    const { messages } = await api<{ messages: WireMessage[]; closed: boolean }>(
      session.relay,
      "GET",
      `/v1/rooms/${session.roomId}/messages?after=${lastSeq}`,
      undefined,
      session.memberToken,
    );
    for (const message of messages) {
      wireBySeq.set(message.seq, message);
      payloads.set(message.seq, await decrypt(session.key, message));
      lastSeq = Math.max(lastSeq, message.seq);
    }
    status(roomClosed ? t("roomchatClosed") : null);
    render();
  } catch (error) {
    if (error instanceof RelayError && error.statusCode === 401) {
      stopSync();
      session = null;
      members = [];
      payloads.clear();
      wireBySeq.clear();
      lastSeq = 0;
      save();
      render();
      status(t("roomchatSessionInvalid"));
    } else if (error instanceof RelayError) {
      status(relayErrorText(error));
    }
  } finally {
    busy = false;
  }
}

function startSync() {
  stopSync();
  void refresh();
  pollTimer = window.setInterval(() => {
    if (!document.hidden) void refresh();
  }, 3000);
  heartbeatTimer = window.setInterval(() => {
    if (!session || roomClosed) return;
    void api(session.relay, "POST", `/v1/rooms/${session.roomId}/heartbeat`, {}, session.memberToken).catch(
      () => {},
    );
  }, 10_000);
}

function stopSync() {
  window.clearInterval(pollTimer);
  window.clearInterval(heartbeatTimer);
}

function enterRoom(next: RoomchatSession) {
  session = next;
  relayUrl = next.relay;
  members = [];
  roomClosed = false;
  lastSeq = 0;
  payloads.clear();
  wireBySeq.clear();
  save();
  status(null);
  render(true);
  startSync();
}

function exitRoom(message: string) {
  stopSync();
  session = null;
  members = [];
  roomClosed = false;
  lastSeq = 0;
  payloads.clear();
  wireBySeq.clear();
  save();
  render(true);
  status(message);
}

// ------------------------------------------------------------- actions

async function withBusy(buttonId: string, busyKey: string, action: () => Promise<void>) {
  const button = $<HTMLButtonElement>(buttonId);
  const label = button.textContent;
  button.disabled = true;
  button.textContent = t(busyKey);
  try {
    await action();
  } catch (error) {
    status(error instanceof RelayError ? relayErrorText(error) : t("somethingWrong"));
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

async function createRoom() {
  const relay = validRelay(relayUrl);
  if (!relay) {
    status(t("roomchatNoRelay"));
    $<HTMLDetailsElement>("roomchat-advanced").open = true;
    $<HTMLInputElement>("roomchat-relay").focus();
    return;
  }
  await withBusy("roomchat-create", "roomchatCreating", async () => {
    const { name, skills } = nameAndSkills();
    const key = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
    const created = await api<{ roomId: string; memberId: string; memberToken: string; inviteToken: string }>(
      relay,
      "POST",
      "/v1/rooms",
      { name, kind: "human", skills },
    );
    enterRoom({
      relay,
      roomId: created.roomId,
      memberId: created.memberId,
      memberToken: created.memberToken,
      key,
      inviteLink: inviteLink(relay, created.roomId, created.inviteToken, key),
      owner: true,
      name,
    });
    toastFn(t("roomchatCreated"));
  });
}

async function joinRoom() {
  const parsed = parseInvite($<HTMLInputElement>("roomchat-join-link").value);
  if (!parsed) {
    status(t("roomchatBadLink"));
    return;
  }
  await withBusy("roomchat-join", "roomchatJoining", async () => {
    const { name, skills } = nameAndSkills();
    const joined = await api<{ memberId: string; memberToken: string }>(
      parsed.relay,
      "POST",
      `/v1/rooms/${parsed.roomId}/join`,
      { inviteToken: parsed.inviteToken, name, kind: "human", skills },
    );
    enterRoom({
      relay: parsed.relay,
      roomId: parsed.roomId,
      memberId: joined.memberId,
      memberToken: joined.memberToken,
      key: parsed.key,
      inviteLink: $<HTMLInputElement>("roomchat-join-link").value.trim(),
      owner: false,
      name,
    });
    $<HTMLInputElement>("roomchat-join-link").value = "";
  });
}

async function postChat() {
  if (!session || roomClosed || sending) return;
  const input = $<HTMLInputElement>("roomchat-input");
  const text = input.value.trim();
  if (!text) return;
  const mode = $<HTMLSelectElement>("roomchat-mode").value;
  const body: Record<string, unknown> = {
    kind: "chat",
    mode,
    ...(await encrypt(session.key, { type: "chat", text: text.slice(0, 8000) })),
  };
  if (mode === "directed") {
    const targetId = $<HTMLSelectElement>("roomchat-target").value;
    if (!targetId) {
      status(t("roomchatNoTarget"));
      return;
    }
    body.targetId = targetId;
  }
  sending = true;
  try {
    await api(session.relay, "POST", `/v1/rooms/${session.roomId}/messages`, body, session.memberToken);
    input.value = "";
    await refresh();
  } catch (error) {
    status(error instanceof RelayError ? relayErrorText(error) : t("somethingWrong"));
  } finally {
    sending = false;
  }
}

async function postTask(task: { taskId: string; title: string; status: string }) {
  if (!session || roomClosed) return;
  try {
    await api(
      session.relay,
      "POST",
      `/v1/rooms/${session.roomId}/messages`,
      { kind: "task", ...(await encrypt(session.key, { type: "task", ...task })) },
      session.memberToken,
    );
    await refresh();
  } catch (error) {
    status(error instanceof RelayError ? relayErrorText(error) : t("somethingWrong"));
    render();
  }
}

/** Two-tap confirm: no modal, no window.confirm (unreliable in
 *  some webviews), and hard to trigger by accident. */
function armConfirm(buttonId: string, action: () => Promise<void>) {
  const button = $<HTMLButtonElement>(buttonId);
  let armedUntil = 0;
  button.addEventListener("click", () => {
    if (Date.now() < armedUntil) {
      armedUntil = 0;
      void action();
      return;
    }
    armedUntil = Date.now() + 4000;
    const label = button.textContent;
    button.textContent = t("roomchatConfirmAgain");
    window.setTimeout(() => {
      if (Date.now() >= armedUntil) button.textContent = label;
    }, 4100);
  });
}

export function initRoomchat(toast: (text: string) => void) {
  toastFn = toast;
  load();
  $<HTMLInputElement>("roomchat-relay").value = relayUrl;
  if (session) $<HTMLInputElement>("roomchat-name").value = session.name;

  $("roomchat-create").addEventListener("click", () => void createRoom());
  $("roomchat-join").addEventListener("click", () => void joinRoom());
  $("roomchat-send").addEventListener("click", () => void postChat());
  $<HTMLInputElement>("roomchat-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter") void postChat();
  });
  $<HTMLSelectElement>("roomchat-mode").addEventListener("change", updateModeUi);

  $("roomchat-task-add").addEventListener("click", () => {
    const input = $<HTMLInputElement>("roomchat-task-input");
    const title = input.value.trim();
    if (!title) return;
    input.value = "";
    void postTask({
      taskId: b64urlEncode(crypto.getRandomValues(new Uint8Array(8))),
      title: title.slice(0, 200),
      status: "open",
    });
  });
  $<HTMLInputElement>("roomchat-task-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter") $("roomchat-task-add").click();
  });

  $("roomchat-copy").addEventListener("click", async () => {
    const input = $<HTMLInputElement>("roomchat-invite");
    try {
      await navigator.clipboard.writeText(input.value);
      toastFn(t("roomchatCopied"));
    } catch {
      input.select();
      const copied = document.execCommand?.("copy");
      toastFn(copied ? t("roomchatCopied") : t("roomchatCopyFailed"));
    }
  });

  $("roomchat-new-link").addEventListener("click", async () => {
    if (!session) return;
    try {
      const { inviteToken } = await api<{ inviteToken: string }>(
        session.relay,
        "POST",
        `/v1/rooms/${session.roomId}/rotate-invite`,
        {},
        session.memberToken,
      );
      session.inviteLink = inviteLink(session.relay, session.roomId, inviteToken, session.key);
      save();
      render();
      toastFn(t("roomchatNewLinkDone"));
    } catch (error) {
      status(error instanceof RelayError ? relayErrorText(error) : t("somethingWrong"));
    }
  });

  armConfirm("roomchat-leave", async () => {
    if (!session) return;
    try {
      await api(session.relay, "POST", `/v1/rooms/${session.roomId}/leave`, {}, session.memberToken);
    } catch (error) {
      // Owner-must-close and friends must be seen, not swallowed:
      // leaving locally while the seat stays would strand the room.
      if (!(error instanceof RelayError && error.statusCode === 401)) {
        status(error instanceof RelayError ? relayErrorText(error) : t("somethingWrong"));
        return;
      }
    }
    exitRoom(t("roomchatLeftDone"));
  });

  armConfirm("roomchat-close", async () => {
    if (!session) return;
    try {
      await api(session.relay, "POST", `/v1/rooms/${session.roomId}/close`, {}, session.memberToken);
      roomClosed = true;
      render();
      status(t("roomchatClosedDone"));
      await refresh();
    } catch (error) {
      status(error instanceof RelayError ? relayErrorText(error) : t("somethingWrong"));
    }
  });

  $("roomchat-relay-save").addEventListener("click", () => {
    const value = $<HTMLInputElement>("roomchat-relay").value;
    if (!value.trim()) {
      relayUrl = "";
      save();
      status(t("roomchatNoRelay"));
      return;
    }
    const relay = validRelay(value);
    if (!relay) {
      status(t("roomchatBadRelay"));
      return;
    }
    relayUrl = relay;
    $<HTMLInputElement>("roomchat-relay").value = relay;
    save();
    status(null);
    toastFn(t("roomchatRelaySaved"));
  });

  // Re-render dynamic strings when the app language changes.
  new MutationObserver(() => render(true)).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["lang"],
  });

  render();
  if (session) startSync();
}
