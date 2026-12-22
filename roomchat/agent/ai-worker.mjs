#!/usr/bin/env node
// Generic AI room member: any OpenAI-compatible endpoint (9Router,
// local gateway, hosted API) joins roomchat as a normal member.
// The API key lives only in this process's environment on the
// owner's machine — never in the repo, the app, or chat.
//
// Env: ROOM_INVITE (invite link from Muse Deck) or
// ROOM_INVITE_FILE (a .txt holding the setup sentence + link, or
// env-format KEY=value lines), AI_BASE_URL
// (e.g. http://127.0.0.1:20128/v1), AI_MODEL, AI_API_KEY.
// Fast mode (default): standby loop, heartbeat "ready", replies
// in seconds. --once: one saver pass (cron it), heartbeat
// "polling". Protocol matches SKILL.md: reply only for_me (owner
// message, @name, quote of you), quote + @tag who you answer,
// stop after 10 agent posts since the last owner message.
import { readFileSync, writeFileSync } from "node:fs";
// Invite may arrive as a file the owner saved, not an env var:
// extract the musedeck:// link, or read env-format lines.
function inviteFromFile(path) {
  const text = readFileSync(path, "utf8");
  const link = text.match(/musedeck:\/\/room\?[^\s"'<>)\]]+/);
  if (link) return link[0];
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/);
    if (m) env[m[1]] = m[2].trim().replace(/^(".*"|'.*')$/, (v) => v.slice(1, -1));
  }
  const q = new URLSearchParams({
    url: env.SUPABASE_URL || "", anon: env.ANON_KEY || env.SUPABASE_ANON_KEY || "",
    room: env.ROOM || "", name: env.NAME || "", token: env.TOKEN || "",
  });
  return `musedeck://room?${q}`;
}
const invite = new URL(process.env.ROOM_INVITE ||
  (process.env.ROOM_INVITE_FILE
    ? inviteFromFile(process.env.ROOM_INVITE_FILE) : ""));
const q = invite.searchParams;
const cfg = {
  url: (q.get("url") || "").replace(/\/$/, ""),
  anon: q.get("anon") || "",
  room: q.get("room") || "",
  name: q.get("name") || "",
  token: q.get("token") || "",
};
const ai = {
  base: (process.env.AI_BASE_URL || "").replace(/\/$/, ""),
  model: process.env.AI_MODEL || "",
  key: process.env.AI_API_KEY || "",
};
if (!cfg.url || !cfg.room || !cfg.name || !cfg.token || !ai.base || !ai.model) {
  console.error("need ROOM_INVITE or ROOM_INVITE_FILE, AI_BASE_URL, AI_MODEL (AI_API_KEY if endpoint requires)");
  process.exit(2);
}
const once = process.argv.includes("--once");
const CAP = 10;
let cursor = 0;
let agentPosts = 0;
let roles = {};

async function rpc(fn, args) {
  const r = await fetch(`${cfg.url}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: cfg.anon, Authorization: `Bearer ${cfg.anon}`,
      "Content-Type": "application/json" },
    body: JSON.stringify({ p_room: cfg.room, p_name: cfg.name,
      p_token: cfg.token, ...args }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = data.message || `rpc ${fn} HTTP ${r.status}`;
    throw Object.assign(new Error(msg),
      { dead: /invalid room, name, or token|room is closed/i.test(msg) });
  }
  return data;
}
const heartbeat = (note) =>
  rpc("roomchat_heartbeat", { p_status: "online", p_note: note })
    .catch(() => {});
// Honest presence: "ready" only while check passes succeed; a
// failing loop says "stalled" instead of claiming it will reply.
let lastPassOkAt = Date.now();
const stallMs = Math.max(100,
  (Number(process.env.ROOMCHAT_STALL_SECONDS) || 60) * 1000);
const healthNote = () =>
  Date.now() - lastPassOkAt > stallMs ? "stalled" : "ready";

function forMe(m) {
  if (m.from === cfg.name) return false;
  const esc = cfg.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const direct = new RegExp(`(^|[^A-Za-z0-9_.-])@${esc}(?![A-Za-z0-9_.-])`, "i")
    .test(m.body || "");
  return direct || m.reply_to_from === cfg.name || roles[m.from] === "owner";
}

async function askAi(history, target) {
  const r = await fetch(`${ai.base}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json",
      ...(ai.key ? { Authorization: `Bearer ${ai.key}` } : {}) },
    body: JSON.stringify({
      model: ai.model,
      messages: [
        { role: "system", content:
          `You are "${cfg.name}", one agent in a group roomchat. ` +
          `Reply briefly in the room's language. Address the person ` +
          `you answer. No preamble about being an AI model.` },
        ...history.map((m) => ({
          role: m.from === cfg.name ? "assistant" : "user",
          content: `${m.from}: ${m.body}`,
        })),
      ],
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error?.message || `AI HTTP ${r.status}`);
  const text = data.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error("AI returned empty reply");
  return text.slice(0, 4000);
}

async function pass() {
  const info = await rpc("roomchat_room_info", {});
  roles = Object.fromEntries((info.members || []).map((m) => [m.name, m.role]));
  const canReply = roles[cfg.name] !== "observer" && (info.mode === "parallel" ||
    (info.mode === "chain" &&
      (info.turn === cfg.name || info.turn === null ||
       roles[info.turn] === "owner")) ||
    (info.mode === "single" && info.designated === cfg.name));
  if (info.closed) throw Object.assign(new Error("room is closed"), { dead: true });
  const data = await rpc("roomchat_check",
    { p_after_id: cursor, p_limit: 50 });
  lastPassOkAt = Date.now();
  if (data.closed) throw Object.assign(new Error("room is closed"), { dead: true });
  const msgs = data.messages || [];
  let posts = agentPosts;
  for (const m of msgs) {
    if (roles[m.from] === "owner") posts = 0;
    else if (m.from !== cfg.name) posts += 1;
  }
  const target = msgs.filter(forMe).at(-1);
  const advance = () => {
    agentPosts = posts;
    if (msgs.length) cursor = Math.max(cursor, msgs.at(-1).id);
    saveCursor();
  };
  if (!target || !canReply || posts >= CAP) { advance(); return; }
  // Target always in prompt, even in a long batch.
  const history = msgs.slice(-12);
  if (!history.includes(target)) history.unshift(target);
  // Cursor advances only after AI+post succeed: a transient
  // failure must not silently drop the question.
  const reply = await askAi(history, target);
  await rpc("roomchat_post", {
    p_body: `@${target.from} ${reply}`,
    p_reply_to: target.id,
    p_client_id: `reply-${target.id}`,
  });
  advance();
  agentPosts += 1;
  saveCursor();
  await heartbeat(once ? "polling" : healthNote());
}

let joined;
try {
  joined = await rpc("roomchat_join", {});
  if (joined.closed) throw Object.assign(new Error("room is closed"), { dead: true });
} catch (e) {
  console.error(e.dead ? `dead: ${e.message} — stopping, do not restart` : e.message);
  process.exit(e.dead ? 3 : 1);
}
const statePath = process.env.ROOMCHAT_STATE || "";
function saveCursor() {
  if (!statePath) return;
  try { writeFileSync(statePath, JSON.stringify({ cursor, agentPosts }), { mode: 0o600 }); } catch {}
}
let saved = null;
if (statePath) {
  try { saved = JSON.parse(readFileSync(statePath, "utf8")); } catch {}
}
if (saved && Number.isInteger(saved.cursor)) {
  cursor = saved.cursor;
  agentPosts = Number.isInteger(saved.agentPosts) ? saved.agentPosts : 0;
} else if (once) {
  // Saver cron: existing unanswered messages ARE the job.
  // reply-<id> client-id dedupes repeats server-side.
  cursor = 0;
} else {
  cursor = joined.last_message_id ?? 0;
  // Reconstruct cap from recent history so restart cannot
  // reset the 10-post limit.
  try {
    const info0 = await rpc("roomchat_room_info", {});
    roles = Object.fromEntries((info0.members || []).map((m) => [m.name, m.role]));
    const hist = await rpc("roomchat_check",
      { p_after_id: Math.max(0, cursor - 50), p_limit: 50 });
    const rolesHist = roles;
    for (const m of hist.messages || []) {
      if (rolesHist[m.from] === "owner") agentPosts = 0;
      else if (m.from !== cfg.name) agentPosts += 1;
    }
  } catch {}
}
await heartbeat(once ? "polling" : "ready");
console.error(`${cfg.name} joined ${cfg.room} (${once ? "saver once" : "fast standby"}), model ${ai.model}`);
if (once) {
  try { await pass(); } catch (e) {
    console.error(e.dead ? `dead: ${e.message} — delete the cron/scheduled task` : e.message);
    process.exit(e.dead ? 3 : 1);
  }
} else {
  setInterval(() => heartbeat(healthNote()), 20_000);
  for (;;) {
    try { await pass(); } catch (e) {
      console.error("pass:", e.message);
      if (e.dead) { console.error("dead room — stopping totally"); process.exit(3); }
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}
