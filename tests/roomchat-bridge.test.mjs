// In-app bridge pure logic: member naming, trigger rule (own
// replies never retrigger), prompt shape. Same transpile pattern
// as roomchat-presence.test.mjs.
// Run: node tests/roomchat-bridge.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
let passed = 0; const ok = (l) => console.log(`PASS ${++passed} ${l}`);

const dir = mkdtempSync(join(tmpdir(), "roomchat-bridge-"));
const transpile = (rel) => ts.transpileModule(
  read(rel),
  { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
).outputText;
writeFileSync(join(dir, "tauri-stub.mjs"), "export const invoke = async () => null;\n");
writeFileSync(join(dir, "i18n.mjs"), transpile("src/i18n.ts"));
writeFileSync(join(dir, "roomchat.mjs"), transpile("src/roomchat.ts")
  .replace('from "@tauri-apps/api/core"', 'from "./tauri-stub.mjs"')
  .replace('from "./i18n"', 'from "./i18n.mjs"'));
globalThis.document = { documentElement: {}, querySelectorAll: () => [] };
const room = await import(pathToFileURL(join(dir, "roomchat.mjs")).href);

assert.equal(room.bridgeMemberName("Alpha"), "Alpha");
assert.equal(room.bridgeMemberName("Beta (work)"), "Beta-work");
assert.equal(room.bridgeMemberName("  "), "agent");
assert.equal(room.bridgeMemberName("!!!"), "agent");
ok("member name sanitizes account names, never empty");

assert.equal(room.shouldBridgeTrigger("dre", ["alpha", "beta"]), true);
assert.equal(room.shouldBridgeTrigger("alpha", ["alpha", "beta"]), false);
assert.equal(room.shouldBridgeTrigger("beta", ["alpha", "beta"]), false);
ok("bridged replies never retrigger the bridge (no loop)");

const p = room.bridgePrompt("Team", "alpha",
  [{ from: "dre", body: "hi" }], { from: "dre", body: "status?" });
assert.match(p, /you are "alpha"/);
assert.match(p, /dre: hi/);
assert.match(p, /status\?/);
assert.match(p, /only your reply text/);
ok("prompt carries context, message, reply-only rule");

// Rust side: command registered, gates match broadcast, page
// script state machine present.
const lib = read("src-tauri/src/lib.rs");
const bridge = read("src-tauri/src/bridge.rs");
assert.match(lib, /bridge_ask,/);
assert.match(lib, /Route is blocked \(fail-closed\)/);
assert.match(bridge, /__mdBridge/);
assert.match(bridge, /composer-not-found/);
ok("rust bridge_ask registered with fail-closed gates");

console.log(`roomchat-bridge: ${passed} PASS`);

// --- one-flow bridge (Hermes roster concept): seat/unseat any
// time, @mention picks responders, PASS means stay silent. ---
assert.deepEqual(
  room.mentionedBridgeNames("@Beta halo", ["Alpha", "Beta"]), ["Beta"]);
assert.deepEqual(
  room.mentionedBridgeNames("halo semua", ["Alpha", "Beta"]), []);
assert.deepEqual(
  room.mentionedBridgeNames("@alpha @Beta!", ["Alpha", "Beta"]),
  ["Alpha", "Beta"]);
assert.deepEqual(
  room.mentionedBridgeNames("email a@Beta.com", ["Beta"]), []);
ok("@mention picks responders, plain message picks everyone");

assert.equal(room.bridgeReplyIsPass("PASS"), true);
assert.equal(room.bridgeReplyIsPass("  pass. "), true);
assert.equal(room.bridgeReplyIsPass("Passing this to Beta"), false);
ok("PASS reply stays silent, real text posts");

const html = read("index.html");
assert.match(html, /id="room-advanced"/, "invite-by-link lives in advanced");
assert.ok(
  html.indexOf('id="room-advanced"') < html.indexOf('id="room-invite-member"'),
  "add-member-by-link inside advanced");
assert.ok(
  html.indexOf('id="room-advanced"') < html.indexOf('id="room-join"') ||
  html.includes('id="room-join-advanced"'),
  "join-by-link inside advanced");
assert.doesNotMatch(html, /id="room-attach-input"[^>]*accept=/,
  "attach accepts every file type");
ok("one main flow: invite links advanced-only, attach all files");
