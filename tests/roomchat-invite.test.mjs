// Regression: inviting "Alpha" after "Beta" kept showing Beta's
// link (failed invite left the stale link on screen, error was a
// small note). The fix clears the old link before generating,
// auto-renames on duplicate names, and shows a big named result.
// Run: node tests/roomchat-invite.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "index.html"), "utf8");
const room = readFileSync(join(root, "src/roomchat.ts"), "utf8");
const i18n = readFileSync(join(root, "src/i18n.ts"), "utf8");
let passed = 0; const ok = (l) => console.log(`PASS ${++passed} ${l}`);

// Click-click bot mode: preset chips + big create + result card.
for (const name of ["Alpha", "Beta", "Gamma"]) assert.ok(html.includes(`data-bot-name="${name}"`), `chip ${name}`);
for (const id of ["room-invite-result", "room-invite-title", "room-bot-list", "room-setup", "room-more"]) assert.ok(html.includes(`id="${id}"`), id);
ok("preset bot chips, result card, collapsed setup/more-options");

// Stale link cleared before generating and on failure.
assert.match(room, /clearInvite\(\);\s*\n\s*busy\("room-invite-member"/);
assert.match(room, /catch \(e\) \{\s*\n\s*clearInvite\(\);/);
ok("old invite cleared before generate and on failure");

// Duplicate name auto-renames instead of silently failing.
assert.match(room, /already exists/);
assert.match(room, /member = `\$\{wanted\}-\$\{attempt \+ 2\}`/);
ok("duplicate bot name retries as name-2, name-3, ...");

// Success shows named result + auto-copy; chip tap makes the link.
assert.match(room, /showInvite\(finalName, link\)/);
assert.match(room, /await copyText\(link\)/);
assert.match(room, /room-bot-chip[\s\S]*makeBotLink\(\)/);
ok("named result card, auto-copy, one-tap chips");

// EN/ID strings for the new flow.
for (const k of ["roomBotTitle", "roomLinkFor", "roomLinkFailed", "roomNameTakenRenamed"]) {
  assert.match(i18n, new RegExp(`${k}: \\{ en: ".+", id: ".+" \\}`), k);
}
ok("EN/ID strings present");
console.log(`\nALL ${passed} CHECKS PASSED`);
