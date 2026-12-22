// Roomchat attachment UI regression: server stored txt/PNG/MP4/PDF
// fine (sha256 ok) but the Windows UI showed only the file name —
// no preview, nothing clickable. Root cause: kind "file" fell into
// the <img> branch (broken image) and the download button only
// existed after the bytes finished loading, so a slow/failed fetch
// left dead metadata. Contract: every kind gets a visible card +
// download button up front; preview by kind.
// Run: node tests/roomchat-media-ui.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "roomchat-media-ui-"));
const transpile = (rel) => ts.transpileModule(
  readFileSync(join(root, rel), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
).outputText;
writeFileSync(join(dir, "tauri-stub.mjs"), "export const invoke = async () => null;\n");
writeFileSync(join(dir, "i18n.mjs"), transpile("src/i18n.ts"));
writeFileSync(join(dir, "roomchat.mjs"), transpile("src/roomchat.ts")
  .replace('from "@tauri-apps/api/core"', 'from "./tauri-stub.mjs"')
  .replace('from "./i18n"', 'from "./i18n.mjs"'));
const { mediaRenderPlan } = await import(pathToFileURL(join(dir, "roomchat.mjs")).href);

assert.equal(typeof mediaRenderPlan, "function", "mediaRenderPlan exported");
assert.equal(mediaRenderPlan("image", "image/png", "a.png"), "image");
assert.equal(mediaRenderPlan("video", "video/mp4", "a.mp4"), "video");
assert.equal(mediaRenderPlan("file", "text/plain", "a.txt"), "text");
assert.equal(mediaRenderPlan("file", "application/pdf", "a.pdf"), "file");
assert.equal(mediaRenderPlan("file", "application/zip", "a.zip"), "file");
// A lying/unknown kind never becomes a broken <img>.
assert.equal(mediaRenderPlan("file", "image/png", "a.png"), "image");
assert.equal(mediaRenderPlan("", "", "a.bin"), "file");

const src = readFileSync(join(root, "src/roomchat.ts"), "utf8");
const render = src.slice(src.indexOf("function renderMediaInto"));
const body = render.slice(0, render.indexOf("\n  function appendMessages"));
// Download button is created before any fetch resolves.
assert.ok(body.indexOf("roomMediaDownload") < body.indexOf("fetchMedia"),
  "download button exists before fetch");
// No else-branch <img> for non-image kinds.
assert.ok(!/else \{\s*const img/.test(body), "file kind is not rendered as img");

const kt = readFileSync(join(root,
  "android/app/src/main/java/com/musedeck/app/MainActivity.kt"), "utf8");
assert.ok(kt.includes("mediaRenderPlan(meta.kind, meta.mime, meta.name)"),
  "Android preview plan uses kind+mime+extension, file-kind PNG renders");
console.log("roomchat-media-ui: PASS");
