// Generic AI worker E2E: mock OpenAI-compatible endpoint +
// mock roomchat RPC. Owner posts, worker (fast standby) replies
// quote+@tag; agent chatter not addressed to it stays silent.
// Run: node tests/roomchat-ai-worker.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const worker = join(root, "roomchat/agent/ai-worker.mjs");
let passed = 0; const ok = (l) => console.log(`PASS ${++passed} ${l}`);

const room = { messages: [], nextId: 1, notes: {} };
const roles = { dre: "owner", Robot: "agent", Beta: "agent" };
function post(name, body, replyTo = null) {
  const m = { id: room.nextId++, from: name, body, reply_to: replyTo };
  room.messages.push(m); return m;
}
let aiCalls = 0;
const server = createServer((req, res) => {
  let raw = ""; req.on("data", (c) => raw += c);
  req.on("end", () => {
    const a = JSON.parse(raw || "{}");
    let out;
    if (req.url.endsWith("/chat/completions")) {
      aiCalls += 1;
      assert.equal(req.headers.authorization, "Bearer test-key");
      assert.equal(a.model, "test-model");
      out = { choices: [{ message: { content: "telur duluan, jelas." } }] };
    } else {
      const fn = req.url.split("/").pop();
      const name = a.p_name;
      if (fn === "roomchat_join") out = { mode: "parallel", turn: null,
        designated: null, closed: false, last_message_id: room.nextId - 1 };
      else if (fn === "roomchat_heartbeat") { room.notes[name] = a.p_note; out = { ok: true }; }
      else if (fn === "roomchat_room_info") out = { mode: "parallel",
        turn: null, designated: null, closed: false,
        members: Object.entries(roles).map(([n, role]) => ({ name: n, role })) };
      else if (fn === "roomchat_check") out = { mode: "parallel", closed: false,
        messages: room.messages.filter((m) => m.id > a.p_after_id).map((m) => ({
          ...m, reply_to_from: m.reply_to
            ? room.messages.find((x) => x.id === m.reply_to)?.from ?? null : null })) };
      else if (fn === "roomchat_post") {
        if (room.messages.some((m) => m.client_id === a.p_client_id)) {
          out = room.messages.find((m) => m.client_id === a.p_client_id);
        } else {
          const m = post(name, a.p_body, a.p_reply_to);
          m.client_id = a.p_client_id; out = m;
        }
      } else { res.writeHead(404); return res.end("{}"); }
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(out));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const invite = `https://x/?url=${encodeURIComponent(base)}&anon=a&room=r&name=Robot&token=t`;
const env = { ...process.env, ROOM_INVITE: invite,
  AI_BASE_URL: `${base}/v1`, AI_MODEL: "test-model", AI_API_KEY: "test-key" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const p = spawn("node", [worker], { env });
let err = ""; p.stderr.on("data", (c) => err += c);
await sleep(600);
assert.equal(room.notes.Robot, "ready", err);
post("dre", "ayam atau telur duluan?");
await sleep(4500);
const reply = room.messages.find((m) => m.from === "Robot");
assert.ok(reply, `no reply; stderr: ${err}`);
assert.match(reply.body, /^@dre /);
assert.equal(reply.reply_to, 1);
ok("fast standby: owner message -> AI reply quote+@tag, note ready");

// Untagged agent chatter quoting nobody: worker stays silent.
const before = aiCalls;
post("Beta", "ngobrol sendiri saja");
await sleep(4000);
assert.equal(aiCalls, before);
assert.equal(room.messages.filter((m) => m.from === "Robot").length, 1);
ok("untagged agent chatter does not wake the AI worker");
p.kill("SIGTERM");

// Saver --once: one pass, polling note, exits by itself.
post("dre", "@Robot sekali lagi");
const once = spawn("node", [worker, "--once"], { env });
await new Promise((r) => once.on("close", r));
assert.equal(room.notes.Robot, "polling");
ok("saver --once replies and exits, note polling");

server.close();
console.log(`\nALL ${passed} CHECKS PASSED`);
