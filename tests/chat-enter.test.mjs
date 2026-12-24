// Cross-platform behavioral & contract tests for Muse chat Enter modes + Settings Chat tab:
// - Desktop (PC, src-tauri/src/chatenter.rs, default = "ctrl_enter"):
//     "ctrl_enter":   Enter = new line, Ctrl+Enter / Cmd+Enter = send, Shift+Enter = new line
//     "double_enter": Enter 1x = new line, Enter 2x quickly (<= 600ms) = trim & send
//     "default":      previous Muse behavior (Enter = send, Shift+Enter = new line)
// - Android (android/.../ChatEnter.kt, default = "double_enter"):
//     "double_enter": Enter 1x = new line, Enter 2x quickly (<= 600ms) = trim & send,
//                     pause (> 600ms) = blank line, plus Android IME 229/beforeinput/swipe
//     "ctrl_enter":   Enter = new line (even rapid double Enter stays newline), Ctrl+Enter = send
//     "default":      previous Muse behavior (Enter = send, enterkeyhint restored)
// - Settings UI on BOTH platforms: General + Chat tabs with user-selectable mode cards.
// Run: node tests/chat-enter.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const rustSrc = read("src-tauri/src/chatenter.rs");
const kotlinSrc = read("android/app/src/main/java/com/musedeck/app/ChatEnter.kt");
const libSrc = read("src-tauri/src/lib.rs");
const storeSrc = read("src-tauri/src/store.rs");
const backupSrc = read("src-tauri/src/backup.rs");
const htmlSrc = read("index.html");
const mainTs = read("src/main.ts");
const i18nTs = read("src/i18n.ts");
const androidStore = read("android/app/src/main/java/com/musedeck/app/Store.kt");
const mainActivity = read("android/app/src/main/java/com/musedeck/app/MainActivity.kt");

let passed = 0;
const ok = (label) => console.log(`PASS ${++passed} ${label}`);

// --- Extract real generated JS from Rust & Kotlin sources ---

function buildDesktopScripts(mode = "ctrl_enter", allowLoopback = false) {
  const initRaw = rustSrc.split('r#"')[1].split('"#')[0];
  const loopbackCheck = allowLoopback
    ? " || host === '127.0.0.1' || host === 'localhost'"
    : "";
  const init = initRaw
    .replaceAll("{{", "{")
    .replaceAll("}}", "}")
    .replaceAll("{loopback_check}", loopbackCheck)
    .replaceAll("{mode}", mode)
    .replaceAll("{DOUBLE_ENTER_WINDOW_MS}", "600");
  const update = (nextMode, loopback = allowLoopback) => {
    const lb = loopback ? " || h === '127.0.0.1' || h === 'localhost'" : "";
    return `try { var h = (location.hostname || '').toLowerCase(); if (h === 'muse.ai' || h.endsWith('.muse.ai')${lb}) { localStorage.setItem('__museDeckChatEnterMode', '${nextMode}'); window.__museDeckChatEnterMode = '${nextMode}'; if (window.__museDeckChatEnterReset) window.__museDeckChatEnterReset(); } } catch (e) {}`;
  };
  return { init, update };
}

function buildAndroidScripts(mode = "double_enter", allowLoopback = false) {
  const initRaw = kotlinSrc.split('return """\n')[1].split('\n""".trimIndent()')[0];
  const loopbackCheck = allowLoopback
    ? " || host === '127.0.0.1' || host === 'localhost'"
    : "";
  const init = initRaw
    .replaceAll("$loopbackCheck", loopbackCheck)
    .replaceAll("$mode", mode)
    .replaceAll("$CHAT_ENTER_DOUBLE_WINDOW_MS", "600")
    .replaceAll("${'$'}", "$");
  const update = (nextMode, loopback = allowLoopback) => {
    const lb = loopback ? " || h === '127.0.0.1' || h === 'localhost'" : "";
    return `try { var h = (location.hostname || '').toLowerCase(); if (h === 'muse.ai' || h.endsWith('.muse.ai')${lb}) { localStorage.setItem('__museDeckChatEnterMode', '${nextMode}'); window.__museDeckChatEnterMode = '${nextMode}'; if (window.__museDeckChatEnterSyncHint) window.__museDeckChatEnterSyncHint(); } } catch (e) {}`;
  };
  return { init, update };
}

// --- Faithful mini DOM + event propagation + virtual clock sandbox ---

function createSandbox(hostname = "muse.ai") {
  let nowMs = 10_000;
  const timers = [];
  let nextTimerId = 1;

  class MiniEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = !!init.bubbles;
      this.cancelable = init.cancelable !== undefined ? !!init.cancelable : true;
      this.composed = !!init.composed;
      this.defaultPrevented = false;
      this._stopped = false;
      this._stoppedImmediate = false;
      this.target = null;
      this.currentTarget = null;
      this.isTrusted = !!init.isTrusted;
      Object.assign(this, init);
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
    stopPropagation() {
      this._stopped = true;
    }
    stopImmediatePropagation() {
      this._stopped = true;
      this._stoppedImmediate = true;
    }
    composedPath() {
      const path = [];
      let cur = this.target;
      while (cur) {
        path.push(cur);
        cur = cur.parentElement || null;
      }
      path.push(doc, win);
      return path;
    }
  }

  class MiniKeyboardEvent extends MiniEvent {
    constructor(type, init = {}) {
      super(type, {
        key: "",
        code: "",
        keyCode: 0,
        which: 0,
        charCode: 0,
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        repeat: false,
        isComposing: false,
        ...init,
      });
    }
  }

  class MiniTarget {
    constructor() {
      this._listeners = { capture: new Map(), bubble: new Map() };
    }
    addEventListener(type, fn, capture = false) {
      const bag = capture ? this._listeners.capture : this._listeners.bubble;
      if (!bag.has(type)) bag.set(type, []);
      bag.get(type).push(fn);
    }
    _invoke(phase, event) {
      const list = (this._listeners[phase].get(event.type) || []).slice();
      event.currentTarget = this;
      for (const fn of list) {
        if (event._stoppedImmediate) break;
        fn.call(this, event);
      }
    }
  }

  class MiniElement extends MiniTarget {
    constructor(tagName, attrs = {}) {
      super();
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.parentElement = null;
      this.children = [];
      this.dataset = {};
      this.attrs = { ...attrs };
      this.disabled = !!attrs.disabled;
      this.readOnly = !!attrs.readOnly;
      this.type = attrs.type || "";
      this.id = attrs.id || "";
      this.isContentEditable =
        attrs.contenteditable === "true" || attrs.contenteditable === "";
      this._innerText = "";
      this.visible = true;
      this.clicked = 0;
    }
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name)
        ? this.attrs[name]
        : null;
    }
    setAttribute(name, value) {
      this.attrs[name] = String(value);
      if (name === "id") this.id = String(value);
    }
    getClientRects() {
      return this.visible ? [{ width: 100, height: 30 }] : [];
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (selector === "form" && cur.tagName === "FORM") return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) {
      const wantsButton = selector.includes("button");
      const wantsSubmit = selector.includes('input[type="submit"]');
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          const isBtn =
            (wantsButton &&
              (ch.tagName === "BUTTON" || ch.getAttribute("role") === "button")) ||
            (wantsSubmit && ch.tagName === "INPUT" && ch.type === "submit");
          if (isBtn) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    get innerText() {
      return this._innerText;
    }
    set innerText(v) {
      this._innerText = String(v);
    }
    get textContent() {
      return this._innerText;
    }
    set textContent(v) {
      this._innerText = String(v);
    }
    click() {
      this.clicked += 1;
      this.dispatchEvent(new MiniEvent("click", { bubbles: true, cancelable: true }));
    }
    dispatchEvent(event) {
      event.target = this;
      const chain = [];
      let cur = this;
      while (cur) {
        chain.push(cur);
        cur = cur.parentElement;
      }
      chain.push(doc, win);
      for (let i = chain.length - 1; i >= 0; i--) {
        if (event._stopped) break;
        chain[i]._invoke("capture", event);
      }
      if (!event._stopped) {
        for (let i = 0; i < chain.length; i++) {
          if (i > 0 && !event.bubbles) break;
          if (event._stopped) break;
          chain[i]._invoke("bubble", event);
        }
      }
      return !event.defaultPrevented;
    }
  }

  class MiniTextArea extends MiniElement {
    constructor(attrs = {}) {
      super("textarea", attrs);
      this._value = "";
      this.selectionStart = 0;
      this.selectionEnd = 0;
    }
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
  }
  Object.defineProperty(MiniTextArea.prototype, "value", {
    configurable: true,
    enumerable: true,
    get() {
      return this._value;
    },
    set(v) {
      this._value = String(v);
    },
  });

  const body = new MiniElement("body");
  const documentElement = new MiniElement("html");
  documentElement.appendChild(body);

  const storageMap = new Map();
  const localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };

  const doc = new MiniTarget();
  doc.body = body;
  doc.documentElement = documentElement;
  doc.activeElement = body;
  doc.getElementById = (id) => {
    const walk = (n) => {
      if (n.id === id) return n;
      for (const ch of n.children) {
        const hit = walk(ch);
        if (hit) return hit;
      }
      return null;
    };
    return walk(documentElement);
  };
  doc.execCommand = (cmd) => {
    if (cmd === "delete") {
      const el = doc.activeElement;
      if (el && el.isContentEditable && el.innerText.endsWith("\n")) {
        el.innerText = el.innerText.slice(0, -1);
        return true;
      }
    }
    return false;
  };

  const win = new MiniTarget();
  win.document = doc;
  win.location = { hostname };
  win.localStorage = localStorage;
  win.Event = MiniEvent;
  win.KeyboardEvent = MiniKeyboardEvent;
  win.HTMLTextAreaElement = MiniTextArea;
  win.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
  win.Date = class extends Date {
    static now() {
      return nowMs;
    }
  };
  win.setTimeout = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.push({ id, at: nowMs + delay, fn });
    return id;
  };
  win.clearTimeout = (id) => {
    const idx = timers.findIndex((t) => t.id === id);
    if (idx >= 0) timers.splice(idx, 1);
  };
  win.window = win;

  const ctx = vm.createContext(win);

  const run = (code) => vm.runInContext(code, ctx);
  const advance = (ms) => {
    const target = nowMs + ms;
    while (true) {
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0].at > target) break;
      const job = timers.shift();
      nowMs = Math.max(nowMs, job.at);
      job.fn();
    }
    nowMs = target;
  };

  function pressEnter(el, mods = {}) {
    doc.activeElement = el;
    const kd = new MiniKeyboardEvent("keydown", {
      key: "Enter",
      code: mods.code || "Enter",
      keyCode: 13,
      which: 13,
      isTrusted: true,
      ...mods,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    el.dispatchEvent(kd);
    if (!kd.defaultPrevented && !mods.isComposing) {
      const kp = new MiniKeyboardEvent("keypress", {
        key: "Enter",
        code: mods.code || "Enter",
        keyCode: 13,
        which: 13,
        isTrusted: true,
        ...mods,
        bubbles: true,
        cancelable: true,
        composed: true,
      });
      el.dispatchEvent(kp);
      if (!kp.defaultPrevented && !mods.ctrlKey && !mods.metaKey && !mods.altKey) {
        if (el.tagName === "TEXTAREA") {
          const bi = new MiniEvent("beforeinput", {
            inputType: "insertLineBreak",
            isTrusted: true,
            bubbles: true,
            cancelable: true,
          });
          el.dispatchEvent(bi);
          if (!bi.defaultPrevented) {
            const s = el.selectionStart;
            const e = el.selectionEnd;
            el.value = el.value.slice(0, s) + "\n" + el.value.slice(e);
            el.setSelectionRange(s + 1, s + 1);
            el.dispatchEvent(
              new MiniEvent("input", { inputType: "insertLineBreak", isTrusted: true, bubbles: true }),
            );
          }
        } else if (el.isContentEditable) {
          const bi = new MiniEvent("beforeinput", {
            inputType: "insertParagraph",
            isTrusted: true,
            bubbles: true,
            cancelable: true,
          });
          el.dispatchEvent(bi);
          if (!bi.defaultPrevented) {
            el.innerText += "\n";
            el.dispatchEvent(
              new MiniEvent("input", { inputType: "insertParagraph", isTrusted: true, bubbles: true }),
            );
          }
        }
      }
    }
    return kd;
  }

  function pressImeEnter(el, { inputType = "insertLineBreak", data = null, cancelable = true } = {}) {
    doc.activeElement = el;
    el.dispatchEvent(
      new MiniKeyboardEvent("keydown", {
        key: "Unidentified",
        keyCode: 229,
        which: 229,
        isTrusted: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    const bi = new MiniEvent("beforeinput", {
      inputType,
      data,
      isTrusted: true,
      bubbles: true,
      cancelable,
    });
    el.dispatchEvent(bi);
    if (!bi.defaultPrevented) {
      const toInsert = inputType === "insertText" && typeof data === "string" ? data : "\n";
      if (el.tagName === "TEXTAREA") {
        const s = el.selectionStart;
        const e = el.selectionEnd;
        el.value = el.value.slice(0, s) + toInsert + el.value.slice(e);
        el.setSelectionRange(s + toInsert.length, s + toInsert.length);
      } else if (el.isContentEditable) {
        el.innerText += toInsert;
      }
      el.dispatchEvent(
        new MiniEvent("input", { inputType, data, isTrusted: true, bubbles: true }),
      );
    }
    return bi;
  }

  function typeText(el, text) {
    doc.activeElement = el;
    el.dispatchEvent(
      new MiniKeyboardEvent("keydown", { key: text[0] || "a", isTrusted: true, bubbles: true }),
    );
    el.dispatchEvent(
      new MiniEvent("beforeinput", { inputType: "insertText", data: text, isTrusted: true, bubbles: true }),
    );
    if (el.tagName === "TEXTAREA") {
      const s = el.selectionStart;
      const e = el.selectionEnd;
      el.value = el.value.slice(0, s) + text + el.value.slice(e);
      el.setSelectionRange(s + text.length, s + text.length);
    } else if (el.isContentEditable) {
      el.innerText += text;
    }
    el.dispatchEvent(
      new MiniEvent("input", { inputType: "insertText", data: text, isTrusted: true, bubbles: true }),
    );
  }

  return {
    win,
    doc,
    body,
    MiniElement,
    MiniTextArea,
    MiniEvent,
    MiniKeyboardEvent,
    run,
    advance,
    pressEnter,
    pressImeEnter,
    typeText,
  };
}

// =========================================================================
// PART 1: DESKTOP (PC) BEHAVIOR — all 3 selectable modes
// =========================================================================

{
  const sb = createSandbox("muse.ai");
  const { init, update } = buildDesktopScripts("ctrl_enter", false);
  sb.run(init);

  const form = new sb.MiniElement("form");
  const ta = new sb.MiniTextArea();
  const stopBtn = new sb.MiniElement("button", { "aria-label": "Stop generating" });
  const sendBtn = new sb.MiniElement("button", { "aria-label": "Send message", type: "submit" });
  form.appendChild(ta);
  form.appendChild(stopBtn);
  form.appendChild(sendBtn);
  sb.body.appendChild(form);

  const sent = [];
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      sent.push(ta.value);
      ta.value = "";
      ta.setSelectionRange(0, 0);
    }
  });
  sendBtn.addEventListener("click", () => {
    sent.push("BTN:" + ta.value);
    ta.value = "";
  });

  // 1) ctrl_enter mode: rapid double Enter inserts 2 newlines (does NOT send), Ctrl/Cmd+Enter sends.
  sb.typeText(ta, "Baris 1");
  sb.pressEnter(ta);
  sb.advance(150);
  sb.pressEnter(ta);
  sb.advance(50);
  assert.equal(sent.length, 0, "PC ctrl_enter rapid Enter 2x must stay newline");
  assert.equal(ta.value, "Baris 1\n\n");
  sb.typeText(ta, "Baris 3");
  sb.pressEnter(ta, { ctrlKey: true });
  assert.deepEqual(sent, ["Baris 1\n\nBaris 3"]);
  assert.equal(sendBtn.clicked, 0, "no double-send when keydown already sent");
  assert.equal(stopBtn.clicked, 0, "never click Stop button");

  // Cmd+Enter (macOS) also sends.
  sb.advance(300);
  sb.typeText(ta, "Mac send");
  sb.pressEnter(ta, { metaKey: true });
  assert.deepEqual(sent, ["Baris 1\n\nBaris 3", "Mac send"]);

  // 2) Live switch to double_enter mode on PC!
  sb.run(update("double_enter"));
  sb.advance(300);
  sb.typeText(ta, "PC double");
  sb.pressEnter(ta);
  assert.equal(ta.value, "PC double\n");
  assert.equal(sent.length, 2, "double_enter 1st Enter adds newline");
  sb.advance(250);
  sb.pressEnter(ta);
  sb.advance(50);
  assert.deepEqual(sent, ["Baris 1\n\nBaris 3", "Mac send", "PC double"]);

  // 3) Live switch to default ("cara sebelumnya" / Muse default): plain Enter sends!
  sb.run(update("default"));
  sb.advance(300);
  sb.typeText(ta, "Cara lama");
  sb.pressEnter(ta);
  assert.deepEqual(sent, ["Baris 1\n\nBaris 3", "Mac send", "PC double", "Cara lama"]);

  // Live switch back to ctrl_enter.
  sb.run(update("ctrl_enter"));
  sb.typeText(ta, "Kembali PC");
  sb.pressEnter(ta);
  assert.equal(sent.length, 4);
  assert.equal(ta.value, "Kembali PC\n");
  ok("PC all 3 modes live-switchable: ctrl_enter, double_enter, default (previous Muse)");
}

{
  // PC fallback when page ignores synthetic KeyboardEvent -> clicks Send button.
  const sb = createSandbox("muse.ai");
  const { init } = buildDesktopScripts("ctrl_enter", false);
  sb.run(init);

  const form = new sb.MiniElement("form");
  const ta = new sb.MiniTextArea();
  const deleteBtn = new sb.MiniElement("button", { "aria-label": "Delete chat" });
  const sendBtn = new sb.MiniElement("button", { "aria-label": "Kirim" });
  form.appendChild(ta);
  form.appendChild(deleteBtn);
  form.appendChild(sendBtn);
  sb.body.appendChild(form);

  const sent = [];
  ta.addEventListener("keydown", (e) => {
    if (!e.isTrusted) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sent.push(ta.value);
    }
  });
  sendBtn.addEventListener("click", () => sent.push("CLICK:" + ta.value));

  sb.typeText(ta, "Fallback send");
  sb.pressEnter(ta);
  assert.equal(sent.length, 0);
  assert.equal(ta.value, "Fallback send\n");
  sb.pressEnter(ta, { ctrlKey: true });
  assert.deepEqual(sent, ["CLICK:Fallback send\n"]);
  assert.equal(deleteBtn.clicked, 0, "must never click Delete button");
  ok("PC fallback clicks Send/Kirim button when keydown ignores synthetic events");
}

{
  // PC rich-text contenteditable (ProseMirror / TipTap / Lexical model).
  const sb = createSandbox("muse.ai");
  const { init } = buildDesktopScripts("ctrl_enter", false);
  sb.run(init);

  const ed = new sb.MiniElement("div", { contenteditable: "true" });
  sb.body.appendChild(ed);

  const sent = [];
  let hardBreaks = 0;
  ed.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      hardBreaks += 1;
      ed.innerText += "\n";
    } else if (e.key === "Enter") {
      e.preventDefault();
      sent.push(ed.innerText);
      ed.innerText = "";
    }
  });

  sb.typeText(ed, "Prose 1");
  sb.pressEnter(ed);
  assert.equal(sent.length, 0, "rich editor plain Enter must not send");
  assert.equal(hardBreaks, 1, "rich editor received synthetic Shift+Enter");
  assert.equal(ed.innerText, "Prose 1\n", "no duplicate double newline");
  sb.typeText(ed, "Prose 2");
  sb.pressEnter(ed, { ctrlKey: true });
  assert.deepEqual(sent, ["Prose 1\nProse 2"]);
  ok("PC rich-text contenteditable: Enter dispatches Shift+Enter once, Ctrl+Enter sends");
}

{
  // PC safety guards: login <input>, IME composing, autocomplete popup, foreign & loopback host.
  const sb = createSandbox("muse.ai");
  const { init } = buildDesktopScripts("ctrl_enter", false);
  sb.run(init);

  const emailInput = new sb.MiniElement("input", { type: "email" });
  sb.body.appendChild(emailInput);
  let inputEnterSeen = 0;
  emailInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") inputEnterSeen += 1;
  });
  sb.pressEnter(emailInput);
  assert.equal(inputEnterSeen, 1, "login <input> Enter must pass through");

  const ta = new sb.MiniTextArea();
  const opt = new sb.MiniElement("div", { id: "cmd-opt-1" });
  sb.body.appendChild(ta);
  sb.body.appendChild(opt);
  let taEnterSeen = 0;
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter") taEnterSeen += 1;
  });
  sb.pressEnter(ta, { isComposing: true });
  assert.equal(taEnterSeen, 1, "IME composing Enter must pass through");
  ta.setAttribute("aria-activedescendant", "cmd-opt-1");
  sb.pressEnter(ta);
  assert.equal(taEnterSeen, 2, "active autocomplete option Enter must pass through");
  opt.visible = false;
  sb.pressEnter(ta);
  assert.equal(taEnterSeen, 2, "invisible popup option must not disable newline Enter");

  const google = createSandbox("accounts.google.com");
  google.run(init);
  const gTa = new google.MiniTextArea();
  google.body.appendChild(gTa);
  let gSeen = 0;
  gTa.addEventListener("keydown", (e) => {
    if (e.key === "Enter") gSeen += 1;
  });
  google.pressEnter(gTa);
  assert.equal(gSeen, 1, "foreign host must not be hijacked");

  const loopback = createSandbox("127.0.0.1");
  loopback.run(init);
  const lbTa = new loopback.MiniTextArea();
  loopback.body.appendChild(lbTa);
  let lbSeen = 0;
  lbTa.addEventListener("keydown", (e) => {
    if (e.key === "Enter") lbSeen += 1;
  });
  loopback.pressEnter(lbTa);
  assert.equal(lbSeen, 1, "prod script must stay inert on 127.0.0.1");
  ok("PC guards: login input, IME composing, active autocomplete, foreign + loopback host");
}

// =========================================================================
// PART 2: ANDROID BEHAVIOR — all 3 selectable modes
// =========================================================================

{
  const sb = createSandbox("muse.ai");
  const { init, update } = buildAndroidScripts("double_enter", false);
  sb.run(init);

  const form = new sb.MiniElement("form");
  const ta = new sb.MiniTextArea({ enterkeyhint: "send" });
  const sendBtn = new sb.MiniElement("button", { "aria-label": "Send" });
  form.appendChild(ta);
  form.appendChild(sendBtn);
  sb.body.appendChild(form);

  const sent = [];
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sent.push(ta.value);
      ta.value = "";
      ta.setSelectionRange(0, 0);
    }
  });

  // Focus updates enterkeyhint from "send" -> "enter".
  sb.doc.activeElement = ta;
  ta.dispatchEvent(new sb.MiniEvent("focusin", { bubbles: true }));
  assert.equal(ta.getAttribute("enterkeyhint"), "enter");

  // 1) double_enter (Android default): 1x=newline, pause=blank line, 2x=trim+send.
  sb.typeText(ta, "Halo");
  sb.pressEnter(ta);
  sb.advance(50);
  assert.equal(sent.length, 0);
  assert.equal(ta.value, "Halo\n");

  sb.advance(100);
  sb.typeText(ta, "Apa kabar");
  sb.pressEnter(ta);
  sb.advance(700);
  sb.pressEnter(ta);
  sb.advance(50);
  assert.equal(sent.length, 0, "slow second Enter (>600ms) adds blank line");
  assert.equal(ta.value, "Halo\nApa kabar\n\n");

  sb.typeText(ta, "Paragraf 2");
  sb.pressEnter(ta);
  sb.advance(250);
  sb.pressEnter(ta);
  sb.advance(50);
  assert.deepEqual(sent, ["Halo\nApa kabar\n\nParagraf 2"]);

  // Empty composer: Enter 2x must NOT send.
  sb.advance(500);
  sb.pressEnter(ta);
  sb.advance(200);
  sb.pressEnter(ta);
  sb.advance(50);
  assert.equal(sent.length, 1);

  // Caret move between Enter 1 and Enter 2 cancels double-Enter.
  ta.value = "ABCD";
  ta.setSelectionRange(4, 4);
  sb.pressEnter(ta);
  sb.advance(150);
  ta.setSelectionRange(2, 2);
  sb.pressEnter(ta);
  sb.advance(50);
  assert.equal(sent.length, 1);
  assert.equal(ta.value, "AB\nCD\n");

  // 2) Live switch to ctrl_enter on Android (tablet/keyboard mode): rapid Enter 2x adds 2 lines, Ctrl+Enter sends!
  sb.run(update("ctrl_enter"));
  assert.equal(ta.getAttribute("enterkeyhint"), "enter");
  ta.value = "Tablet";
  ta.setSelectionRange(6, 6);
  sb.pressEnter(ta);
  sb.advance(150);
  sb.pressEnter(ta);
  sb.advance(50);
  assert.equal(sent.length, 1, "Android ctrl_enter rapid Enter 2x must NOT send");
  assert.equal(ta.value, "Tablet\n\n");
  sb.pressEnter(ta, { ctrlKey: true });
  assert.equal(sent.length, 2);
  assert.equal(sent[1], "Tablet\n\n");

  // 3) Live switch to default ("cara sebelumnya"): restores enterkeyhint="send" and native Enter-to-send!
  sb.run(update("default"));
  assert.equal(ta.getAttribute("enterkeyhint"), "send");
  ta.value = "Default Muse";
  ta.setSelectionRange(12, 12);
  sb.pressEnter(ta);
  assert.equal(sent.length, 3);
  assert.equal(sent[2], "Default Muse");
  ok("Android all 3 modes live-switchable: double_enter, ctrl_enter, default (previous Muse)");
}

{
  // Android Gboard/Samsung IME path: keyCode 229 + beforeinput (cancelable & non-cancelable) + swipe word+"\n".
  const sb = createSandbox("muse.ai");
  const { init } = buildAndroidScripts("double_enter", false);
  sb.run(init);

  const form = new sb.MiniElement("form");
  const ta = new sb.MiniTextArea();
  const sendBtn = new sb.MiniElement("button", { "aria-label": "Send" });
  form.appendChild(ta);
  form.appendChild(sendBtn);
  sb.body.appendChild(form);

  const sent = [];
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sent.push(ta.value);
      ta.value = "";
      ta.setSelectionRange(0, 0);
    }
  });

  sb.typeText(ta, "Gboard 1");
  sb.pressImeEnter(ta, { inputType: "insertLineBreak", cancelable: true });
  sb.advance(50);
  assert.equal(sent.length, 0);
  assert.equal(ta.value, "Gboard 1\n");
  sb.advance(200);
  sb.pressImeEnter(ta, { inputType: "insertLineBreak", cancelable: true });
  sb.advance(50);
  assert.deepEqual(sent, ["Gboard 1"]);

  // Non-cancelable IME beforeinput (Samsung Keyboard quirk).
  sb.advance(400);
  sb.typeText(ta, "Samsung");
  sb.pressImeEnter(ta, { inputType: "insertText", data: "\n", cancelable: false });
  assert.equal(ta.value, "Samsung\n");
  sb.advance(200);
  sb.pressImeEnter(ta, { inputType: "insertText", data: "\n", cancelable: false });
  sb.advance(60);
  assert.deepEqual(sent, ["Gboard 1", "Samsung"]);

  // Swipe word+"\n" commit + Enter 2nd tap -> sends clean word.
  sb.advance(400);
  sb.pressImeEnter(ta, { inputType: "insertText", data: "Halo\n", cancelable: true });
  assert.equal(ta.value, "Halo\n");
  assert.equal(sent.length, 2);
  sb.advance(220);
  sb.pressImeEnter(ta, { inputType: "insertLineBreak", cancelable: true });
  sb.advance(50);
  assert.deepEqual(sent, ["Gboard 1", "Samsung", "Halo"]);
  ok("Android IME: keyCode 229 + cancelable/non-cancelable beforeinput + swipe word+newline");
}

{
  // Android contenteditable (Lexical/ProseMirror): IME insertParagraph 1x = newline, 2x = trim & send.
  const sb = createSandbox("muse.ai");
  const { init } = buildAndroidScripts("double_enter", false);
  sb.run(init);

  const ed = new sb.MiniElement("div", { contenteditable: "true" });
  sb.body.appendChild(ed);

  const sent = [];
  ed.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      ed.innerText += "\n";
    } else if (e.key === "Enter") {
      e.preventDefault();
      sent.push(ed.innerText);
      ed.innerText = "";
    }
  });
  ed.addEventListener("beforeinput", (e) => {
    if (e.inputType === "insertParagraph") {
      e.preventDefault();
      sent.push("LEXICAL_ACCIDENTAL_SEND:" + ed.innerText);
    }
  });

  sb.typeText(ed, "Catatan");
  sb.pressImeEnter(ed, { inputType: "insertParagraph", cancelable: true });
  sb.advance(50);
  assert.equal(sent.length, 0);
  assert.equal(ed.innerText, "Catatan\n");

  sb.advance(250);
  sb.pressImeEnter(ed, { inputType: "insertParagraph", cancelable: true });
  sb.advance(50);
  assert.deepEqual(sent, ["Catatan"]);
  ok("Android rich contenteditable: IME insertParagraph 1x=newline (no Lexical send), 2x=trim+send");
}

// =========================================================================
// PART 3: STATIC CONTRACT CHECKS (Settings tabs, defaults, backup, i18n)
// =========================================================================

assert.match(storeSrc, /#\[serde\(default = "default_chat_enter_mode"\)\]\s*\n\s*pub chat_enter_mode: String/);
assert.match(storeSrc, /MODE_CTRL_ENTER/);
assert.match(backupSrc, /chatenter::normalize_mode\(&state\.chat_enter_mode\)/);
assert.match(libSrc, /mod chatenter;/);
assert.match(libSrc, /chatenter::init_script\(&store\.state\.chat_enter_mode/);
assert.match(libSrc, /async fn set_chat_enter_mode/);
assert.match(libSrc, /refresh_chat_enter\(&app_load, &account_id\)/);
assert.match(libSrc, /refresh_all_chat_enter\(&app\)/);
for (const id of [
  "settings-tab-btn-general",
  "settings-tab-btn-chat",
  "settings-tab-general",
  "settings-tab-chat",
  "chat-mode-ctrl-enter",
  "chat-mode-double-enter",
  "chat-mode-default",
]) {
  assert.ok(htmlSrc.includes(`id="${id}"`), `index.html missing #${id}`);
}
assert.ok(mainTs.includes("setSettingsSubTab"));
assert.ok(mainTs.includes('"set_chat_enter_mode"'));
for (const key of [
  "settingsTabGeneral",
  "settingsTabChat",
  "chatEnterTitle",
  "chatEnterIntro",
  "chatEnterCtrlTitle",
  "chatEnterCtrlDesc",
  "chatEnterDoubleTitle",
  "chatEnterDoubleDesc",
  "chatEnterDefaultTitle",
  "chatEnterDefaultDesc",
]) {
  assert.match(i18nTs, new RegExp(`${key}:\\s*\\{[\\s\\S]{0,400}\\ben:[\\s\\S]{0,200}\\bid:`), `i18n missing EN/ID for ${key}`);
}
ok("Desktop contract: General+Chat Settings tabs, 3 modes, default ctrl_enter, backup sanitize, EN/ID i18n");

assert.match(androidStore, /KEY_CHAT_ENTER_MODE,\s*CHAT_ENTER_MODE_DOUBLE_ENTER/);
assert.match(mainActivity, /enum class SettingsSubTab \{ GENERAL, CHAT \}/);
assert.match(mainActivity, /if \(!isPopup\) \{[\s\S]{0,450}installChatEnterScript\(web\)/);
assert.match(mainActivity, /chatEnterInitScript\(store\.chatEnterMode\)/);
assert.match(mainActivity, /chatEnterUpdateScript\(store\.chatEnterMode\)/);
assert.match(mainActivity, /chatEnterHandlers\.keys\.removeAll/);
assert.match(mainActivity, /CHAT_ENTER_MODE_DOUBLE_ENTER/);
assert.match(mainActivity, /CHAT_ENTER_MODE_CTRL_ENTER/);
assert.match(mainActivity, /CHAT_ENTER_MODE_DEFAULT/);
ok("Android contract: General+Chat Settings tabs, 3 modes, default double_enter, popups excluded");

console.log(`\nALL ${passed} CHAT-ENTER CHECKS PASSED`);
