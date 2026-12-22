// Standby hardening E2E (mock Supabase RPC server):
// (1) periodic coordinator report is a real CLI mechanism: wait
//     exits type:"report" every N messages / M seconds (env-tuned,
//     state-persisted across wait invocations), not a SKILL promise;
// (6) multi-room: one shared --state file keeps per-room cursors,
//     a new setup replaces only the same room (SKILL contract);
// (7) watchdog: wait self-recovers from transient/stall errors,
//     heartbeat note is honest ("stalled", not "ready", while deaf),
//     dead rooms still stop totally;
// (8) invite file: CLI reads a .txt invite (sentence + link) or an
//     env-format file via --invite-file, not only env vars.
// Run: node tests/roomchat-standby.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "roomchat/agent/roomchat.mjs");
const worker = join(root, "roomchat/agent/ai-worker.mjs");
let passed = 0; const ok = (l) => console.log(`PASS ${++passed} ${l}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = mkdtempSync(join(tmpdir(), "rc-standby-"));

// --- mock rooms ---------------------------------------------------
const rooms = new Map();
function room(slug) {
  if (!rooms.has(slug)) rooms.set(slug, {
    slug, messages: [], nextId: 1, notes: [], joins: 0, requests: 0,
    dead: false, closed: false, failCheckUntil: 0, hangChecks: 0,
  });
  return rooms.get(slug);
}
const tokens = new Map(); // "room/name" -> token
const grant = (slug, name, token) => tokens.set(`${slug}/${name}`, token);
function postLocal(slug, from, body) {
  const r = room(slug);
  const m = { id: r.nextId++, from, body, reply_to: null, reply_to_from: null };
  r.messages.push(m); return m;
}
const server = createServer((req, res) => {
  let raw = ""; req.on("data", (c) => raw += c);
  req.on("end", () => {
    const a = JSON.parse(raw || "{}");
    const send = (code, out) => {
      if (res.destroyed) return;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out));
    };
    if (req.url.endsWith("/chat/completions")) {
      return send(200, { choices: [{ message: { content: "siap, hadir." } }] });
    }
    const fn = req.url.split("/").pop();
    const r = room(a.p_room || "?");
    r.requests += 1;
    if (r.dead || tokens.get(`${a.p_room}/${a.p_name}`) !== a.p_token) {
      return send(400, { message: "roomchat: invalid room, name, or token" });
    }
    if (fn === "roomchat_join") {
      r.joins += 1;
      return send(200, { room: r.slug, title: "", name: a.p_name,
        role: "agent", mode: "parallel", turn: null, designated: null,
        closed: r.closed, last_message_id: r.nextId - 1 });
    }
    if (fn === "roomchat_heartbeat") {
      r.notes.push(a.p_note); return send(200, { ok: true });
    }
    if (fn === "roomchat_check") {
      if (r.hangChecks > 0) { r.hangChecks -= 1; return; } // stall: never reply
      if (Date.now() < r.failCheckUntil) {
        return send(500, { message: "boom transient" });
      }
      return send(200, { mode: "parallel", closed: r.closed,
        messages: r.messages.filter((m) => m.id > a.p_after_id) });
    }
    if (fn === "roomchat_room_info") return send(200, {
      mode: "parallel", turn: null, designated: null, closed: r.closed,
      members: [{ name: "dre", role: "owner" }, { name: a.p_name, role: "agent" }],
      last_message_id: r.nextId - 1 });
    if (fn === "roomchat_post") {
      const m = postLocal(r.slug, a.p_name, a.p_body);
      return send(200, { ...m, room: r.slug });
    }
    return send(400, { message: `unknown rpc ${fn}` });
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}`;

function run(args, { env = {}, killAfterMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn("node", [cli, ...args], { env: { ...process.env, ...env } });
    let out = "", err = "", killed = false;
    const timer = setTimeout(() => { killed = true; p.kill("SIGKILL"); }, killAfterMs);
    p.stdout.on("data", (c) => out += c);
    p.stderr.on("data", (c) => err += c);
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out: out.trim(), err, killed });
    });
  });
}
const envFor = (slug, name = "alpha", extra = {}) => ({
  SUPABASE_URL: url, ANON_KEY: "anon", ROOM: slug, NAME: name,
  TOKEN: tokens.get(`${slug}/${name}`), ...extra,
});
const waitJson = async (args, opts) => {
  const r = await run(args, opts);
  assert.equal(r.killed, false, `wait hung: ${r.out} ${r.err}`);
  assert.equal(r.code, 0, r.out + r.err);
  return JSON.parse(r.out);
};

// --- (1a) report every N messages, persisted across waits ---------
grant("rep", "alpha", "t-rep");
const repState = join(tmp, "rep.json");
const repEnv = envFor("rep", "alpha", {
  ROOMCHAT_REPORT_EVERY_MESSAGES: "2",
  ROOMCHAT_REPORT_EVERY_SECONDS: "3600",
});
const repWait = (after) => waitJson(
  ["wait", ...(after === undefined ? [] : ["--after", String(after)]),
   "--interval", "1", "--timeout", "15", "--state", repState],
  { env: repEnv });
postLocal("rep", "dre", "satu");
const r1 = await repWait(0);
assert.equal(r1.type, "message", JSON.stringify(r1));
postLocal("rep", "dre", "dua");
const r2 = await repWait();
assert.equal(r2.type, "report", `2nd message must force report: ${JSON.stringify(r2)}`);
assert.equal(r2.report.reason, "messages");
assert.ok(r2.report.messages_since_report >= 2);
assert.equal(r2.messages.at(-1).body, "dua", "report must carry the message, not drop it");
assert.match(r2.next, /report to your coordinator/i);
assert.equal(r2.cursor, 2);
postLocal("rep", "dre", "tiga");
const r3 = await repWait();
assert.equal(r3.type, "message", "counter resets after report, no report spam");
ok("(1) report every N messages: wait exits type=report carrying messages, then resets");

// --- (1b) report every M seconds while idle -----------------------
grant("idle", "alpha", "t-idle");
const idleState = join(tmp, "idle.json");
const idleEnv = envFor("idle", "alpha", {
  ROOMCHAT_REPORT_EVERY_MESSAGES: "100",
  ROOMCHAT_REPORT_EVERY_SECONDS: "2",
});
const t0 = Date.now();
const i1 = await waitJson(
  ["wait", "--after", "0", "--interval", "1", "--timeout", "15",
   "--state", idleState], { env: idleEnv });
const elapsed = Date.now() - t0;
assert.equal(i1.type, "report", JSON.stringify(i1));
assert.equal(i1.report.reason, "time");
assert.deepEqual(i1.messages, []);
assert.ok(elapsed >= 1800 && elapsed < 10000, `report timing ${elapsed}ms`);
assert.match(i1.next, /report to your coordinator/i);
// Reset is persisted: a short wait right after must time out, not re-report.
const i2 = await waitJson(
  ["wait", "--after", "0", "--interval", "1", "--timeout", "1",
   "--state", idleState], { env: idleEnv });
assert.equal(i2.type, "timeout", JSON.stringify(i2));
ok("(1) report every M seconds idle (env-tuned), persisted reset, no spam");

// --- (6) multi-room: shared state file, per-room cursors ----------
grant("room-a", "alpha", "t-a"); grant("room-b", "alpha", "t-b");
const sharedState = join(tmp, "shared.json");
const bigReport = { ROOMCHAT_REPORT_EVERY_MESSAGES: "100",
  ROOMCHAT_REPORT_EVERY_SECONDS: "3600" };
postLocal("room-a", "dre", "a1"); postLocal("room-a", "dre", "a2");
postLocal("room-a", "dre", "a3");
const wa = await waitJson(
  ["wait", "--after", "0", "--interval", "1", "--timeout", "15",
   "--state", sharedState], { env: envFor("room-a", "alpha", bigReport) });
assert.equal(wa.cursor, 3);
// Room B's first wait starts at its own last_message_id (0), not
// room A's cursor 3: a message posted while it waits must land.
const wbPromise = run(
  ["wait", "--interval", "1", "--timeout", "15", "--state", sharedState],
  { env: envFor("room-b", "alpha", bigReport) });
await sleep(800);
postLocal("room-b", "dre", "b1");
const wbRun = await wbPromise;
assert.equal(wbRun.code, 0, wbRun.out + wbRun.err);
const wb = JSON.parse(wbRun.out);
assert.equal(wb.messages.at(-1)?.body, "b1",
  `room B must not inherit room A cursor: ${JSON.stringify(wb)}`);
postLocal("room-a", "dre", "a4");
const wa2 = await waitJson(
  ["wait", "--interval", "1", "--timeout", "15", "--state", sharedState],
  { env: envFor("room-a", "alpha", bigReport) });
assert.deepEqual(wa2.messages.map((m) => m.body), ["a4"],
  "room A cursor survives room B activity on the same state file");
const stateJson = JSON.parse(readFileSync(sharedState, "utf8"));
assert.ok(JSON.stringify(stateJson).includes("room-a") &&
  JSON.stringify(stateJson).includes("room-b"),
  "state file records per-room entries");
ok("(6) multi-room: per-room cursor/state, rooms never clobber each other");

// --- (7a) watchdog: transient check errors, honest heartbeat ------
grant("wd", "alpha", "t-wd");
const wd = room("wd");
wd.failCheckUntil = Date.now() + 3500;
postLocal("wd", "dre", "setelah badai");
const w1 = await waitJson(
  ["wait", "--after", "0", "--interval", "1", "--timeout", "25",
   "--heartbeat-interval", "1", "--state", join(tmp, "wd.json")],
  { env: envFor("wd", "alpha", { ...bigReport,
      ROOMCHAT_STALL_SECONDS: "2", ROOMCHAT_RPC_TIMEOUT_MS: "800" }) });
assert.equal(w1.type, "message");
assert.equal(w1.messages.at(-1).body, "setelah badai");
assert.ok(wd.notes.includes("ready"), `notes: ${wd.notes}`);
assert.ok(wd.notes.includes("stalled"),
  `heartbeat must stop claiming ready while deaf: ${wd.notes}`);
assert.ok(wd.joins >= 2, `watchdog must re-join on stall (joins=${wd.joins})`);
assert.ok((w1.report?.errors_since_report ?? 0) > 0 ||
  (w1.recovered_after_errors ?? 0) > 0,
  `recovery must be visible in the event: ${JSON.stringify(w1)}`);
ok("(7) watchdog recovers from transient errors, heartbeat honest (stalled), re-join");

// --- (7b) watchdog: hung check RPC (stall) times out + recovers ---
grant("hang", "alpha", "t-hang");
room("hang").hangChecks = 1;
postLocal("hang", "dre", "masih di sana?");
const h1 = await waitJson(
  ["wait", "--after", "0", "--interval", "1", "--timeout", "25",
   "--heartbeat-interval", "1"],
  { env: envFor("hang", "alpha", { ...bigReport,
      ROOMCHAT_STALL_SECONDS: "2", ROOMCHAT_RPC_TIMEOUT_MS: "800" }) });
assert.equal(h1.messages.at(-1).body, "masih di sana?");
ok("(7) watchdog: hung RPC stalls, times out, wait recovers by itself");

// --- (7c) dead still stops totally, watchdog never resurrects -----
grant("gone", "alpha", "t-gone");
const goneWait = run(
  ["wait", "--after", "0", "--interval", "1", "--timeout", "0",
   "--heartbeat-interval", "1"],
  { env: envFor("gone", "alpha", { ...bigReport,
      ROOMCHAT_STALL_SECONDS: "1", ROOMCHAT_RPC_TIMEOUT_MS: "800" }),
    killAfterMs: 15000 });
await sleep(1500);
room("gone").dead = true;
const g1 = await goneWait;
assert.equal(g1.killed, false, "watchdog kept a dead room alive");
assert.equal(g1.code, 3, g1.out + g1.err);
assert.equal(JSON.parse(g1.out).type, "dead");
const reqAfter = room("gone").requests;
await sleep(2500);
assert.equal(room("gone").requests, reqAfter, "requests continued after dead");
ok("(7) dead room still exit 3, watchdog does not resurrect it");

// --- (8a) invite .txt: sentence + musedeck:// link ----------------
grant("inv", "Alpha", "tok-inv-secret");
const link = "musedeck://room?room=inv&name=Alpha&token=tok-inv-secret" +
  `&url=${encodeURIComponent(url)}&anon=anon&mode=fast`;
const txtFile = join(tmp, "invite-alpha.txt");
writeFileSync(txtFile,
  `Ikut roomchat sebagai Alpha. Baca SKILL.md lalu pasang setup dari link ini (rahasia): ${link}\n`);
const inv1 = await run(["join", "--once", "--json", "--invite-file", txtFile],
  { env: { SUPABASE_URL: url, ANON_KEY: "anon", ROOM: "wrong-room",
      NAME: "Wrong", TOKEN: "wrong" } });
assert.equal(inv1.code, 0, inv1.out + inv1.err);
const inv1j = JSON.parse(inv1.out);
assert.equal(inv1j.room, "inv", "invite file wins over stale ambient env");
assert.equal(inv1j.name, "Alpha");
assert.ok(!inv1.out.includes("tok-inv-secret"), "token never printed");

// --- (8b) invite env-format file, no env creds at all -------------
const envFile = join(tmp, "room-inv.env");
writeFileSync(envFile, [
  "# roomchat invite",
  `export SUPABASE_URL="${url}"`,
  "ANON_KEY='anon'",
  "ROOM=inv",
  "NAME=Alpha",
  "TOKEN=tok-inv-secret",
  "",
].join("\n"));
const cleanEnv = { ...process.env };
for (const k of ["SUPABASE_URL", "ANON_KEY", "SUPABASE_ANON_KEY",
  "ROOM", "NAME", "TOKEN"]) delete cleanEnv[k];
const inv2 = await new Promise((resolve) => {
  const p = spawn("node", [cli, "check", "--after", "0", "--json",
    "--invite-file", envFile], { env: cleanEnv });
  let out = "", err = "";
  p.stdout.on("data", (c) => out += c);
  p.stderr.on("data", (c) => err += c);
  p.on("close", (code) => resolve({ code, out: out.trim(), err }));
});
assert.equal(inv2.code, 0, inv2.out + inv2.err);
assert.ok(!inv2.out.includes("tok-inv-secret"));

// --- (8c) malformed invite file: clear error, no secret echo ------
const badFile = join(tmp, "bad.txt");
writeFileSync(badFile, "halo ini bukan invite, token=supersecretvalue\n");
const inv3 = await run(["join", "--once", "--invite-file", badFile],
  { env: { SUPABASE_URL: "", ANON_KEY: "", ROOM: "", NAME: "", TOKEN: "" } });
assert.notEqual(inv3.code, 0);
assert.ok(!(inv3.out + inv3.err).includes("supersecretvalue"),
  "malformed invite must not echo file contents");
ok("(8) invite file: .txt link + env format parsed, wins over stale env, no token echo");

// --- (8d) ai-worker reads invite file too -------------------------
grant("airoom", "Robot", "tok-robot");
postLocal("airoom", "dre", "@Robot hadir?");
const aiTxt = join(tmp, "invite-robot.txt");
writeFileSync(aiTxt, "setup: musedeck://room?room=airoom&name=Robot" +
  `&token=tok-robot&url=${encodeURIComponent(url)}&anon=anon\n`);
const aiRun = await new Promise((resolve) => {
  const p = spawn("node", [worker, "--once"], {
    env: { ...cleanEnv, ROOM_INVITE_FILE: aiTxt,
      AI_BASE_URL: `${url}/v1`, AI_MODEL: "m", AI_API_KEY: "k" } });
  let out = "", err = "";
  const timer = setTimeout(() => p.kill("SIGKILL"), 15000);
  p.stdout.on("data", (c) => out += c);
  p.stderr.on("data", (c) => err += c);
  p.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
});
assert.equal(aiRun.code, 0, aiRun.out + aiRun.err);
assert.match(aiRun.err, /Robot joined airoom/,
  "ai-worker must join the invite file's room as its member");
assert.equal(room("airoom").notes.at(-1), "polling");
ok("(8) ai-worker ROOM_INVITE_FILE reads the same .txt invite");

// --- SKILL contract: report handling + same-room-only replace -----
const skill = readFileSync(join(root, "roomchat/agent/SKILL.md"), "utf8");
assert.match(skill, /type: ?"report"/, "SKILL must name the report event");
assert.match(skill, /report[^\n]*coordinator/i);
assert.match(skill, /same room/i, "SKILL: replace only the same room");
assert.doesNotMatch(skill, /one standby \+ one fallback per\s+agent/i,
  "SKILL must not kill other rooms' standby");
assert.doesNotMatch(skill, /stop any existing roomchat\s+standby for this agent/i);
assert.match(skill, /--invite-file/, "SKILL documents invite file");
assert.match(skill, /stalled/, "SKILL documents honest stalled heartbeat");
ok("SKILL: report event mandatory, same-room-only replace, invite file, stalled");

server.close();
console.log(`\nALL ${passed} CHECKS PASSED`);
