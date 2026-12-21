// Folder/project/saved-chat contract test. Static checks over
// the desktop shell + Rust + Android sources: commands exist and
// are registered, the muse.ai-only link rule is present on
// every entry path, undo/drag/menu/search wiring exists, and
// every organize string is bilingual.
// Run: node tests/organize.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const main = read("src/main.ts");
const i18n = read("src/i18n.ts");
const html = read("index.html");
const lib = read("src-tauri/src/lib.rs");
const organize = read("src-tauri/src/organize.rs");
const backup = read("src-tauri/src/backup.rs");
const kotlin = read(
  "android/app/src/main/java/com/musedeck/app/Organize.kt",
);
const androidMain = read(
  "android/app/src/main/java/com/musedeck/app/MainActivity.kt",
);

let passed = 0;
const ok = (label) => console.log(`PASS ${++passed} ${label}`);

// Every organize command exists in Rust and is registered.
for (const cmd of [
  "create_folder", "rename_folder", "delete_folder",
  "set_folder_collapsed", "move_folder", "move_account_to_folder",
  "create_project", "rename_project", "delete_project",
  "set_project_collapsed", "move_project", "add_saved_chat",
  "save_current_chat", "update_saved_chat", "delete_saved_chat",
  "move_saved_chat", "open_saved_chat", "restore_organize",
]) {
  assert.ok(lib.includes(`async fn ${cmd}`), `missing command ${cmd}`);
  assert.ok(
    lib.includes(`            ${cmd},`),
    `command ${cmd} not registered`,
  );
  assert.ok(
    main.includes(`"${cmd}"`),
    `shell never calls ${cmd}`,
  );
}
ok("organize commands exist, registered, and called");

// The link rule: https + muse.ai host only, on desktop Rust,
// shell pre-check, Android, backup validation, and open time.
assert.match(organize, /eq_ignore_ascii_case\("muse\.ai"\)/);
assert.match(main, /parsed\.hostname\.toLowerCase\(\) !== "muse\.ai"/);
assert.match(kotlin, /uri\.host\.equals\("muse\.ai"/);
assert.match(backup, /validate_strict\(&state\.folders, &state\.projects\)/);
assert.match(lib, /validate_muse_url\(&chat\.url\)/);
ok("muse.ai-only link rule on every entry path");

// Folder delete ungroups accounts (never deletes them); account
// delete clears chat references; undo restores captured state.
assert.match(lib, /account\.folder_id = None/);
assert.match(lib, /forget_account_references/);
assert.match(main, /toastUndo/);
assert.match(main, /captureOrganize/);
assert.match(androidMain, /showUndoBar/);
assert.match(androidMain, /captureOrganize/);
ok("delete semantics + undo on both platforms");

// Drag (desktop) + accessible menu paths (both platforms),
// aggregate radar, collapse persistence, search coverage.
assert.match(main, /wireDragSource/);
assert.match(main, /wireDropTarget/);
assert.match(main, /moveAccountMenu/);
assert.match(main, /folderAggregate/);
assert.match(main, /waiting-approval.*stuck.*working.*done/s);
assert.match(kotlin, /folderAggregateStatus/);
assert.match(androidMain, /moveAccountToFolderDialog/);
assert.match(main, /chat\.title\.toLowerCase\(\)\.includes\(q\)/);
assert.match(kotlin, /chat\.title\.lowercase\(\)\.contains\(q\)/);
ok("drag + menu move, aggregate badge, search coverage");

// Open saved chat wakes the linked account and navigates its
// own webview; Android waits out a blocked route (fail-closed).
assert.match(lib, /switch_account\(app\.clone\(\), account_id\.clone\(\)\)/);
assert.match(lib, /webview\s*\n?\s*\.navigate\(parsed\)/);
assert.match(androidMain, /pendingChatUrl/);
assert.match(androidMain, /switchAccount\(account\.id\)/);
ok("open-in-linked-account, fail-closed");

// Shell controls + bilingual strings.
for (const id of ["add-folder", "add-project", "toast-undo"]) {
  assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
}
for (const key of [
  "addFolder", "addProject", "deleteFolderBody",
  "deleteProjectBody", "moveToFolder", "saveCurrentChat",
  "sideChatMissingBody", "undo", "folderEmpty",
  "projectEmpty", "projectsEmpty",
]) {
  const line = i18n.split("\n").find((l) => l.includes(`${key}:`));
  assert.ok(line, `missing i18n ${key}`);
  assert.ok(
    line.includes("en:") && line.includes("id:"),
    `i18n ${key} not bilingual`,
  );
}
ok("controls present, organize strings bilingual");

console.log(`\nALL ${passed} CHECKS PASSED`);
