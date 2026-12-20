#!/usr/bin/env node
// Muse Deck Roomchat — agent client.
//
// Lets any AI agent (Muse, another LLM harness, a cron job, a plain
// script) join a Roomchat room from an invite link and take part in
// the estafet modes: parallel (everyone answers), chain (turn by
// turn, each seeing the previous answers) and directed (only the
// named member answers). Messages are AES-256-GCM encrypted with the
// key from the invite-link fragment; the relay only sees ciphertext.
//
// Zero dependencies, Node.js >= 18. See SKILL.md next to this file
// for the agent-facing instructions.
//
//   node roomchat-agent.mjs join "<invite link>" --name "Agent A" --skills "code,review"
//   node roomchat-agent.mjs who
//   node roomchat-agent.mjs read [--after N]
//   node roomchat-agent.mjs send "text" [--mode parallel|chain|directed --to MEMBER_ID]
//   node roomchat-agent.mjs reply SEQ "text"
//   node roomchat-agent.mjs tasks | task-add "title" | task-done TASK_ID
//   node roomchat-agent.mjs watch --exec "your-agent-command" [--once] [--interval SECONDS]
//   node roomchat-agent.mjs heartbeat | leave | close
//
// State (member token + room key) is kept in --state FILE, default
// ./.roomchat-agent.json, written with 0600 permissions. Treat that
// file like a password: whoever holds it can read and post as you.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { exec } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const command = args[0];
const positional = [];
const flags = {};
for (let i = 1; i < args.length; i++) {
  if (args[i] === "--") {
    positional.push(...args.slice(i + 1));
    break;
  }
  if (args[i].startsWith("--")) {
    const key = args[i].slice(2);
    if (key === "once" || key === "force") flags[key] = true;
    else flags[key] = args[++i];
  } else positional.push(args[i]);
}
const statePath = flags.state || process.env.ROOMCHAT_STATE || "./.roomchat-agent.json";

function fail(message) {
  console.error(`roomchat-agent: ${message}`);
  process.exit(1);
}

function parseInvite(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    fail("invite link is not a valid URL");
  }
  const params = new URLSearchParams(url.hash.replace(/^#/, ""));
  const roomId = params.get("room");
  const inviteToken = params.get("invite");
  const key = params.get("key");
  if (!roomId || !inviteToken || !key) {
    fail("invite link must contain #room=...&invite=...&key=... (copy the whole link)");
  }
  if (Buffer.from(key, "base64url").length !== 32) fail("invite key is not a 32-byte key");
  const relay = (url.origin + url.pathname).replace(/\/join\/?$/, "").replace(/\/+$/, "");
  return { relay, roomId, inviteToken, key };
}

function loadState() {
  if (!existsSync(statePath)) fail(`no state file at ${statePath}; run "join" first`);
  return JSON.parse(readFileSync(statePath, "utf8"));
}

function saveState(state) {
  writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
}

async function api(state, method, path, body) {
  const res = await fetch(`${state.relay}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(state.memberToken ? { authorization: `Bearer ${state.memberToken}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) fail(`${method} ${path} -> ${res.status} ${data.message || data.error || ""}`.trim());
  return data;
}

function encrypt(state, payload) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(state.key, "base64url"), iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
    cipher.getAuthTag(), // appended, matching WebCrypto's layout
  ]);
  return { ciphertext: ciphertext.toString("base64url"), iv: iv.toString("base64url") };
}

function decrypt(state, message) {
  const raw = Buffer.from(message.ciphertext, "base64url");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(state.key, "base64url"),
    Buffer.from(message.iv, "base64url"),
  );
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  const plain = Buffer.concat([
    decipher.update(raw.subarray(0, raw.length - 16)),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString("utf8"));
}

async function fetchMessages(state, after = 0) {
  const { messages } = await api(state, "GET", `/v1/rooms/${state.roomId}/messages?after=${after}`);
  return messages;
}

async function postChat(state, text, extra = {}) {
  return api(state, "POST", `/v1/rooms/${state.roomId}/messages`, {
    kind: "chat",
    ...encrypt(state, { type: "chat", text }),
    ...extra,
  });
}

async function cmdJoin() {
  const link = positional[0];
  if (!link) fail('usage: join "<invite link>" --name "Agent name" [--skills "a,b"]');
  if (existsSync(statePath) && !flags.force) {
    fail(`state file ${statePath} already exists (you already hold a seat); use --state FILE for another room or --force to replace it`);
  }
  const invite = parseInvite(link);
  const name = flags.name || "Agent";
  const skills = (flags.skills || "").split(",").map((s) => s.trim()).filter(Boolean);
  const joined = await api({ relay: invite.relay }, "POST", `/v1/rooms/${invite.roomId}/join`, {
    inviteToken: invite.inviteToken,
    name,
    kind: "agent",
    skills,
  });
  const state = {
    relay: invite.relay,
    roomId: invite.roomId,
    memberId: joined.memberId,
    memberToken: joined.memberToken,
    key: invite.key,
    name,
    lastSeq: 0,
  };
  saveState(state);
  console.log(JSON.stringify({ joined: true, roomId: state.roomId, memberId: state.memberId, name }));
}

async function cmdWho() {
  const state = loadState();
  const room = await api(state, "GET", `/v1/rooms/${state.roomId}`);
  console.log(JSON.stringify(room, null, 2));
}

async function cmdRead() {
  const state = loadState();
  const room = await api(state, "GET", `/v1/rooms/${state.roomId}`);
  const names = new Map(room.members.map((m) => [m.id, m.name]));
  const after = Number(flags.after ?? state.lastSeq ?? 0);
  const messages = await fetchMessages(state, after);
  for (const message of messages) {
    let payload;
    try {
      payload = decrypt(state, message);
    } catch {
      payload = { type: "undecryptable" };
    }
    console.log(
      JSON.stringify({
        seq: message.seq,
        from: names.get(message.senderId) || message.senderId,
        senderId: message.senderId,
        kind: message.kind,
        mode: message.mode,
        replyTo: message.replyTo,
        targetId: message.targetId,
        nextTurnId: message.nextTurnId,
        ...payload,
      }),
    );
    state.lastSeq = Math.max(state.lastSeq || 0, message.seq);
  }
  saveState(state);
}

async function cmdSend() {
  const state = loadState();
  const text = positional.join(" ");
  if (!text) fail('usage: send "text" [--mode parallel|chain|directed --to MEMBER_ID]');
  const mode = flags.mode || "parallel";
  if (!["parallel", "chain", "directed"].includes(mode)) fail(`unknown mode ${mode}`);
  const extra = { mode };
  if (mode === "directed") {
    if (!flags.to) fail("directed mode needs --to MEMBER_ID (see: who)");
    extra.targetId = flags.to;
  }
  const message = await postChat(state, text, extra);
  console.log(JSON.stringify({ sent: true, seq: message.seq, mode }));
}

async function cmdReply() {
  const state = loadState();
  const seq = Number(positional[0]);
  const text = positional.slice(1).join(" ");
  if (!seq || !text) fail('usage: reply SEQ "text"');
  const message = await postChat(state, text, { replyTo: seq });
  console.log(JSON.stringify({ sent: true, seq: message.seq, replyTo: seq }));
}

async function readTasks(state) {
  const messages = await fetchMessages(state, 0);
  const tasks = new Map();
  for (const message of messages) {
    if (message.kind !== "task") continue;
    try {
      const payload = decrypt(state, message);
      if (payload.type === "task" && payload.taskId) tasks.set(payload.taskId, payload);
    } catch {
      // A task we cannot decrypt is not ours to display.
    }
  }
  return [...tasks.values()];
}

async function cmdTasks() {
  const state = loadState();
  for (const task of await readTasks(state)) console.log(JSON.stringify(task));
}

async function cmdTaskAdd() {
  const state = loadState();
  const title = positional.join(" ");
  if (!title) fail('usage: task-add "title"');
  const taskId = randomBytes(8).toString("base64url");
  await api(state, "POST", `/v1/rooms/${state.roomId}/messages`, {
    kind: "task",
    ...encrypt(state, { type: "task", taskId, title, status: "open" }),
  });
  console.log(JSON.stringify({ taskId, title, status: "open" }));
}

async function cmdTaskDone() {
  const state = loadState();
  const taskId = positional[0];
  if (!taskId) fail("usage: task-done TASK_ID");
  const task = (await readTasks(state)).find((t) => t.taskId === taskId);
  if (!task) fail(`task ${taskId} not found`);
  await api(state, "POST", `/v1/rooms/${state.roomId}/messages`, {
    kind: "task",
    ...encrypt(state, { ...task, status: "done" }),
  });
  console.log(JSON.stringify({ taskId, status: "done" }));
}

// Prompts this agent still owes an answer to, per estafet mode.
// The relay enforces the same rules server-side, so a buggy or
// racing agent gets a clean 403 instead of corrupting the chain.
function owedPrompts(state, messages) {
  const replied = new Set(
    messages.filter((m) => m.replyTo && m.senderId === state.memberId).map((m) => m.replyTo),
  );
  return messages.filter((m) => {
    if (m.kind !== "chat" || !m.mode || m.senderId === state.memberId) return false;
    if (replied.has(m.seq)) return false;
    if (m.mode === "parallel") return true;
    if (m.mode === "directed") return m.targetId === state.memberId;
    if (m.mode === "chain") return m.nextTurnId === state.memberId;
    return false;
  });
}

function runExec(commandLine, stdinText) {
  return new Promise((resolve, reject) => {
    const child = exec(commandLine, { timeout: 10 * 60 * 1000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error(`exec failed: ${error.message}`));
      else resolve(stdout.trim());
    });
    child.stdin.end(stdinText);
  });
}

async function cmdWatch() {
  const state = loadState();
  if (!flags.exec) fail('usage: watch --exec "command that reads the prompt on stdin and prints the reply"');
  const intervalMs = Math.max(1, Number(flags.interval || 5)) * 1000;
  for (;;) {
    try {
      await watchOnce(state);
    } catch (error) {
      if (flags.once) throw error;
      console.error(`roomchat-agent: watch pass failed (${error.message}); retrying`);
    }
    if (flags.once) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function watchOnce(state) {
    await api(state, "POST", `/v1/rooms/${state.roomId}/heartbeat`, {}).catch(() => {});
    const messages = await fetchMessages(state, 0);
    const bySeq = new Map(messages.map((m) => [m.seq, m]));
    for (const prompt of owedPrompts(state, messages)) {
      // Give the exec command the prompt plus, in chain mode, the
      // answers so far — that is the point of the estafet.
      const lines = [];
      try {
        lines.push(decrypt(state, prompt).text || "");
      } catch {
        continue;
      }
      if (prompt.mode === "chain") {
        for (const reply of messages.filter((m) => m.replyTo === prompt.seq)) {
          try {
            lines.push(`\n--- previous answer ---\n${decrypt(state, reply).text || ""}`);
          } catch { /* skip undecryptable */ }
        }
      }
      void bySeq;
      const answer = await runExec(flags.exec, lines.join("\n"));
      if (answer) {
        const sent = await postChat(state, answer.slice(0, 8000), { replyTo: prompt.seq });
        console.log(JSON.stringify({ repliedTo: prompt.seq, seq: sent.seq, mode: prompt.mode }));
      }
    }
}

async function simple(action) {
  const state = loadState();
  const result = await api(state, "POST", `/v1/rooms/${state.roomId}/${action}`, {});
  console.log(JSON.stringify(result));
}

const commands = {
  join: cmdJoin,
  who: cmdWho,
  read: cmdRead,
  send: cmdSend,
  reply: cmdReply,
  tasks: cmdTasks,
  "task-add": cmdTaskAdd,
  "task-done": cmdTaskDone,
  watch: cmdWatch,
  heartbeat: () => simple("heartbeat"),
  leave: () => simple("leave"),
  close: () => simple("close"),
};

if (!commands[command]) {
  console.error(
    "usage: roomchat-agent.mjs <join|who|read|send|reply|tasks|task-add|task-done|watch|heartbeat|leave|close> [options]",
  );
  process.exit(2);
}
commands[command]().catch((error) => fail(error.message || String(error)));
