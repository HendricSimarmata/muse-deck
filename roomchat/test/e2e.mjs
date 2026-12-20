// Roomchat end-to-end test: real relay process + the real agent CLI
// (two dummy agents) + a WebCrypto client standing in for the Muse
// Deck panel, so browser/agent crypto compatibility is proven, not
// assumed. Run: node roomchat/test/e2e.mjs
//
// Covers: create, invite join, parallel, chain (incl. out-of-turn
// rejection), directed, task board, presence, wrong token/invite,
// invite rotation, leave, restart persistence, ciphertext at rest
// (no plaintext, no raw tokens in the data file), close room.

import { spawn, execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const relayScript = join(here, "..", "relay", "server.mjs");
const agentScript = join(here, "..", "agent", "roomchat-agent.mjs");
const PORT = 18787;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "PLAINTEXT-SECRET-7f3a9-do-not-leak";

const work = mkdtempSync(join(tmpdir(), "roomchat-e2e-"));
const dataFile = join(work, "data.json");
let relay = null;
let passed = 0;

function ok(label) {
  passed += 1;
  console.log(`PASS ${label}`);
}

function startRelay() {
  relay = spawn("node", [relayScript], {
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", ROOMCHAT_DATA: dataFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("relay did not start")), 5000);
    relay.stdout.on("data", (chunk) => {
      if (String(chunk).includes("listening")) {
        clearTimeout(timer);
        resolve();
      }
    });
    relay.on("exit", (code) => reject(new Error(`relay exited early: ${code}`)));
  });
}

async function stopRelay() {
  if (!relay) return;
  const done = new Promise((resolve) => relay.on("exit", resolve));
  relay.kill("SIGTERM");
  await done;
  relay = null;
}

function agent(stateFile, ...argv) {
  return new Promise((resolve) => {
    execFile("node", [agentScript, ...argv, "--state", stateFile], (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

const dummyExec =
  "node -e \"let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log('answer to: '+d.trim().split('\\n')[0]))\"";

// --- WebCrypto client (what the desktop panel does) ---
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const keyBytes = crypto.getRandomValues(new Uint8Array(32));
const keyB64 = b64url(keyBytes);
const cryptoKey = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, [
  "encrypt",
  "decrypt",
]);

async function encrypt(payload) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    cryptoKey,
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  return { ciphertext: b64url(ciphertext), iv: b64url(iv) };
}

async function decrypt(message) {
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: Buffer.from(message.iv, "base64url") },
    cryptoKey,
    Buffer.from(message.ciphertext, "base64url"),
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

let ownerToken = null;
let roomId = null;
async function api(method, path, body, token = ownerToken) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function prompt(text, mode, extra = {}) {
  const { status, data } = await api("POST", `/v1/rooms/${roomId}/messages`, {
    kind: "chat",
    mode,
    ...(await encrypt({ type: "chat", text })),
    ...extra,
  });
  assert.equal(status, 201, JSON.stringify(data));
  return data;
}

async function allMessages() {
  const { data } = await api("GET", `/v1/rooms/${roomId}/messages?after=0`);
  return data.messages;
}

try {
  await startRelay();
  const health = await fetch(`${BASE}/healthz`).then((r) => r.json());
  assert.equal(health.ok, true);
  ok("relay starts and reports health");

  // Create room (panel flow) + build invite link.
  const created = await api("POST", "/v1/rooms", { name: "Owner", kind: "human", skills: [] }, null);
  assert.equal(created.status, 201);
  roomId = created.data.roomId;
  ownerToken = created.data.memberToken;
  const invite = `${BASE}/join#room=${roomId}&invite=${created.data.inviteToken}&key=${keyB64}`;
  ok("room created, invite link built with key in fragment");

  // Two dummy agents join through the real CLI.
  const stateA = join(work, "a.json");
  const stateB = join(work, "b.json");
  const joinA = await agent(stateA, "join", invite, "--name", "Agent A", "--skills", "code");
  const joinB = await agent(stateB, "join", invite, "--name", "Agent B", "--skills", "review,writing");
  assert.equal(joinA.code, 0, joinA.stderr);
  assert.equal(joinB.code, 0, joinB.stderr);
  const memberA = JSON.parse(joinA.stdout).memberId;
  const memberB = JSON.parse(joinB.stdout).memberId;
  ok("two agents joined via agent CLI");

  // Presence + skills.
  const room = (await api("GET", `/v1/rooms/${roomId}`)).data;
  assert.equal(room.members.length, 3);
  assert.ok(room.members.every((m) => m.online));
  assert.deepEqual(room.members.find((m) => m.id === memberB).skills, ["review", "writing"]);
  ok("member list shows skills and online presence");

  // Parallel: both agents answer.
  const p1 = await prompt(`parallel question ${SECRET}`, "parallel");
  assert.equal((await agent(stateA, "watch", "--once", "--exec", dummyExec)).code, 0);
  assert.equal((await agent(stateB, "watch", "--once", "--exec", dummyExec)).code, 0);
  let replies = (await allMessages()).filter((m) => m.replyTo === p1.seq);
  assert.equal(replies.length, 2);
  assert.ok((await decrypt(replies[0])).text.includes("parallel question"));
  ok("parallel mode: both agents answered, WebCrypto decrypts agent replies");

  // Double reply is rejected.
  const dup = await agent(stateA, "reply", String(p1.seq), "again");
  assert.notEqual(dup.code, 0);
  ok("second reply to same prompt rejected");

  // Chain: B must wait for A; relay enforces the turn.
  const p2 = await prompt("chain question", "chain");
  assert.equal(p2.nextTurnId, memberA);
  const early = await agent(stateB, "reply", String(p2.seq), "jumping the queue");
  assert.notEqual(early.code, 0);
  assert.match(early.stderr, /403/);
  const watchBearly = await agent(stateB, "watch", "--once", "--exec", dummyExec);
  assert.equal(watchBearly.stdout, "");
  assert.equal((await agent(stateA, "watch", "--once", "--exec", dummyExec)).code, 0);
  assert.equal((await agent(stateB, "watch", "--once", "--exec", dummyExec)).code, 0);
  replies = (await allMessages()).filter((m) => m.replyTo === p2.seq);
  assert.deepEqual(replies.map((m) => m.senderId), [memberA, memberB]);
  ok("chain mode: out-of-turn rejected, answers arrive in join order");

  // Directed: only B answers.
  const p3 = await prompt("directed question", "directed", { targetId: memberB });
  const wrongTarget = await agent(stateA, "reply", String(p3.seq), "not for me");
  assert.notEqual(wrongTarget.code, 0);
  assert.equal((await agent(stateA, "watch", "--once", "--exec", dummyExec)).stdout, "");
  assert.equal((await agent(stateB, "watch", "--once", "--exec", dummyExec)).code, 0);
  replies = (await allMessages()).filter((m) => m.replyTo === p3.seq);
  assert.deepEqual(replies.map((m) => m.senderId), [memberB]);
  ok("directed mode: only the named member answers");

  // Task board via CLI.
  const added = await agent(stateA, "task-add", `ship it ${SECRET}`);
  const taskId = JSON.parse(added.stdout).taskId;
  assert.equal((await agent(stateB, "task-done", taskId)).code, 0);
  const tasks = (await agent(stateA, "tasks")).stdout.split("\n").map((l) => JSON.parse(l));
  assert.equal(tasks.find((t) => t.taskId === taskId).status, "done");
  ok("task board: add + done fold to latest state");

  // Wrong tokens are rejected.
  assert.equal((await api("GET", `/v1/rooms/${roomId}`, undefined, "wrong-token")).status, 401);
  const badJoin = await api(
    "POST",
    `/v1/rooms/${roomId}/join`,
    { inviteToken: "wrong", name: "Intruder", kind: "agent" },
    null,
  );
  assert.equal(badJoin.status, 401);
  ok("wrong member token and wrong invite token rejected (401)");

  // Invite rotation: old link dies, new link works.
  const rotated = await api("POST", `/v1/rooms/${roomId}/rotate-invite`, {});
  assert.equal(rotated.status, 200);
  const stateC = join(work, "c.json");
  assert.notEqual((await agent(stateC, "join", invite, "--name", "Agent C")).code, 0);
  const invite2 = `${BASE}/join#room=${roomId}&invite=${rotated.data.inviteToken}&key=${keyB64}`;
  assert.equal((await agent(stateC, "join", invite2, "--name", "Agent C")).code, 0);
  ok("invite rotation kills the old link, new link joins");

  // Leave: token revoked afterwards.
  assert.equal((await agent(stateC, "leave")).code, 0);
  assert.notEqual((await agent(stateC, "who")).code, 0);
  const afterLeave = (await api("GET", `/v1/rooms/${roomId}`)).data;
  assert.equal(afterLeave.members.find((m) => m.name === "Agent C").left, true);
  ok("member leaves and their token stops working");

  // Ciphertext at rest: no plaintext, no raw tokens, no key in data file.
  const raw = readFileSync(dataFile, "utf8");
  assert.ok(!raw.includes(SECRET), "plaintext secret found in relay data");
  assert.ok(!raw.includes("parallel question"), "plaintext prompt found in relay data");
  assert.ok(!raw.includes(ownerToken), "raw owner token stored");
  assert.ok(!raw.includes(created.data.inviteToken), "raw invite token stored");
  assert.ok(!raw.includes(keyB64), "room key stored on relay");
  ok("relay data file holds ciphertext + hashed tokens only");

  // Restart persistence.
  const beforeCount = (await allMessages()).length;
  await stopRelay();
  await startRelay();
  assert.equal((await allMessages()).length, beforeCount);
  assert.equal((await agent(stateA, "who")).code, 0);
  ok("relay restart keeps rooms, messages and member auth");

  // Close: messages and joins rejected, history still readable.
  assert.notEqual((await agent(stateA, "close")).code, 0); // not the owner
  assert.equal((await api("POST", `/v1/rooms/${roomId}/close`, {})).status, 200);
  const closedSend = await api("POST", `/v1/rooms/${roomId}/messages`, {
    kind: "chat",
    ...(await encrypt({ type: "chat", text: "too late" })),
  });
  assert.equal(closedSend.status, 410);
  const closedJoin = await api(
    "POST",
    `/v1/rooms/${roomId}/join`,
    { inviteToken: rotated.data.inviteToken, name: "Late", kind: "agent" },
    null,
  );
  assert.equal(closedJoin.status, 410);
  assert.equal((await allMessages()).length, beforeCount);
  ok("closed room rejects messages and joins (410), history readable");

  // Owner cannot strand the room by leaving before closing it;
  // after closing, leaving works.
  const ownerLeaveEarly = await api("POST", `/v1/rooms/${roomId}/leave`, {});
  assert.equal(ownerLeaveEarly.status, 200); // room already closed above
  const solo = await api("POST", "/v1/rooms", { name: "Solo", kind: "human" }, null);
  const soloLeave = await api(
    "POST",
    `/v1/rooms/${solo.data.roomId}/leave`,
    {},
    solo.data.memberToken,
  );
  assert.equal(soloLeave.status, 403);
  assert.equal(soloLeave.data.error, "owner_must_close");
  ok("owner must close before leaving (room cannot be stranded)");

  // Chain with nobody else online is a clear refusal, not a stall.
  const soloChain = await api(
    "POST",
    `/v1/rooms/${solo.data.roomId}/messages`,
    { kind: "chat", mode: "chain", ...(await encrypt({ type: "chat", text: "anyone?" })) },
    solo.data.memberToken,
  );
  assert.equal(soloChain.status, 400);
  ok("chain with nobody online refused clearly instead of stalling");

  // Random websites may not poke the relay API from a browser.
  const evil = await fetch(`${BASE}/v1/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ name: "Evil" }),
  });
  assert.equal(evil.status, 403);
  ok("foreign browser Origin rejected");

  // Malformed bodies do not crash the relay.
  const nullBody = await fetch(`${BASE}/v1/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "null",
  });
  assert.equal(nullBody.status, 400);
  ok("null JSON body rejected cleanly");

  // Agent CLI refuses to silently overwrite an existing seat.
  const rejoin = await agent(stateA, "join", invite2, "--name", "Agent A again");
  assert.notEqual(rejoin.code, 0);
  assert.match(rejoin.stderr, /already exists/);
  ok("agent join refuses to overwrite an existing seat");

  console.log(`\nALL ${passed} CHECKS PASSED`);
} finally {
  await stopRelay();
  rmSync(work, { recursive: true, force: true });
}
