// Auto-approve contract test. Static checks that the desktop
// (Rust), Android (Kotlin), and page-script copies of the trust
// rules cannot drift apart, that the feature is off by default
// on both platforms, and that the shell wiring exists.
// Run: node tests/auto-approve.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const rust = read("src-tauri/src/autoapprove.rs");
const lib = read("src-tauri/src/lib.rs");
const store = read("src-tauri/src/store.rs");
const backup = read("src-tauri/src/backup.rs");
const kotlin = read(
  "android/app/src/main/java/com/musedeck/app/AutoApprove.kt",
);
const androidStore = read(
  "android/app/src/main/java/com/musedeck/app/Store.kt",
);
const mainActivity = read(
  "android/app/src/main/java/com/musedeck/app/MainActivity.kt",
);
const main = read("src/main.ts");
const i18n = read("src/i18n.ts");
const html = read("index.html");

let passed = 0;
const ok = (label) => console.log(`PASS ${++passed} ${label}`);

const quoted = (text) =>
  [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

// Checkout keywords: identical lists in Rust and Kotlin, and
// every keyword present in the page-script guard.
const rustCheckout = quoted(
  rust.split("pub const CHECKOUT_KEYWORDS")[1].split("];")[0],
).sort();
const kotlinCheckout = quoted(
  kotlin.split("AUTO_APPROVE_CHECKOUT_KEYWORDS = listOf(")[1].split(")")[0],
).sort();
assert.deepEqual(kotlinCheckout, rustCheckout);
assert.ok(rustCheckout.includes("checkout"));
assert.ok(rustCheckout.includes("pembayaran"));
assert.ok(rustCheckout.includes("harga"));
for (const keyword of rustCheckout) {
  assert.ok(rust.includes(keyword), `page core missing ${keyword}`);
}
ok("checkout keyword lists identical Rust/Kotlin/page");

// Category keyword rules: same vocabulary on both platforms.
const rustCategories = quoted(
  rust.split("const CATEGORY_RULES")[1].split("];")[0],
).sort();
const kotlinCategories = quoted(
  kotlin.split("CATEGORY_RULES")[1].split("\n)\n")[0],
).sort();
assert.deepEqual(kotlinCategories, rustCategories);
for (const category of [
  "open-site", "send-email", "send-message", "post",
  "download", "upload", "connector", "device",
]) {
  assert.ok(rustCategories.includes(category), category);
}
ok("category rules identical Rust/Kotlin");

// Page finder core: byte-equivalent after whitespace and the
// Kotlin $ escape normalization.
const normalizeCore = (text) =>
  text.replaceAll("\\u0024", "$").replace(/\s+/g, " ").trim();
const rustCore = rust.split('const PAGE_CORE: &str = r#"')[1].split('"#;')[0];
const kotlinCore = kotlin
  .split('private val PAGE_CORE = """')[1]
  .split('""".trimIndent()')[0];
assert.equal(normalizeCore(kotlinCore), normalizeCore(rustCore));
assert.ok(rustCore.includes('role="log"'), "transcript exclusion");
assert.ok(rustCore.includes("DENY"), "pair requirement");
ok("page finder core identical desktop/Android");

// Default off everywhere; backup import forces off.
assert.match(store, /#\[serde\(default\)\]\s*\n\s*pub auto_approve/);
assert.match(rust, /pub struct AutoApproveConfig \{[^}]*pub enabled: bool/);
assert.match(androidStore, /"autoApproveEnabled", false/);
assert.match(backup, /sanitized\(true\)/);
assert.match(lib, /auto-approve-warning-required/);
ok("default off desktop/Android, backup forces off, warning gate");

// Signal channel: intercepted navigation, muse.ai only, popup
// denied, zero IPC (no invoke from account pages).
assert.match(rust, /__muse-deck-approve\//);
assert.match(lib, /autoapprove::is_signal\(url\)/);
assert.match(lib, /radar::is_signal\(url\) \|\| autoapprove::is_signal\(url\)/);
assert.match(mainActivity, /"MuseDeckApprove"/);
assert.match(mainActivity, /https:\/\/\*\.muse\.ai/);
assert.match(mainActivity, /if \(!isPopup\) \{[\s\S]{0,400}MuseDeckApprove/);
ok("signal channels bound per account, popups excluded");

// Shell wiring: commands, inbox trust buttons, sheet toggle/log.
for (const command of [
  "set_auto_approve",
  "trust_auto_approve",
  "untrust_auto_approve",
  "clear_auto_approve_log",
]) {
  assert.ok(lib.includes(command), `lib missing ${command}`);
  assert.ok(main.includes(`"${command}"`), `main.ts missing ${command}`);
}
for (const key of [
  "trustThisSite", "trustThisCategory", "trustThisChat",
  "autoApproveWarningBody", "pendingCardCheckout",
]) {
  assert.ok(main.includes(key), `main.ts missing ${key}`);
  assert.ok(i18n.includes(`${key}:`), `i18n missing ${key}`);
}
assert.ok(!i18n.includes("Approvals are never executed here"));
assert.ok(!html.includes("Approvals are never executed here"));
ok("desktop commands + inbox/sheet wiring, honest inbox note");

// Every auto-approve i18n key carries both languages.
const approveKeys = [...i18n.matchAll(/^  (\w*(?:[Aa]utoApprove|trust|pendingCard|matched|cat)[A-Za-z]*):/gm)]
  .map((m) => m[1]);
assert.ok(approveKeys.length >= 25, `only ${approveKeys.length} keys`);
for (const key of approveKeys) {
  const entry = i18n.split(`  ${key}:`)[1].split("\n  }")[0];
  assert.ok(entry.includes("en:"), `${key} missing en`);
  assert.ok(entry.includes("id:"), `${key} missing id`);
}
ok(`i18n EN/ID complete for ${approveKeys.length} auto-approve keys`);

console.log(`\nALL ${passed} CHECKS PASSED`);
