package com.musedeck.app

/**
 * Perilaku tombol Enter di chat setiap akun Muse pada Android.
 * Pengguna memilih sendiri di Setelan -> tab Chat:
 * - [CHAT_ENTER_MODE_DOUBLE_ENTER] (bawaan Android):
 *   Tekan Enter 1x -> baris baru ke bawah (bukan kirim);
 *   Tekan Enter 2x cepat (dalam [CHAT_ENTER_DOUBLE_WINDOW_MS] ms) ->
 *   hapus baris baru sementara dari Enter pertama lalu kirim pesan.
 *   Jeda sebentar lalu Enter lagi -> baris kosong (paragraf baru).
 * - [CHAT_ENTER_MODE_CTRL_ENTER] (cocok untuk tablet/keyboard fisik):
 *   Tekan Enter -> baris baru ke bawah; Ctrl+Enter (Cmd+Enter) -> kirim.
 * - [CHAT_ENTER_MODE_DEFAULT] (cara sebelumnya / bawaan Muse):
 *   Script pasif — perilaku asli Muse (Enter kirim, Shift+Enter baris baru).
 *
 * Hanya bekerja di kotak chat multiline (`<textarea>` / `contenteditable`)
 * pada host `muse.ai`. Form login `<input>`, tombol, menu autocomplete aktif
 * (`aria-activedescendant`), dan popup login tidak pernah disentuh.
 *
 * Menangani jalur event keyboard Android secara menyeluruh:
 * - `keydown` standar (`key === 'Enter'` / `keyCode === 13`),
 * - jalur IME soft keyboard (Gboard / Samsung Keyboard) yang sering mengirim
 *   `keydown` `keyCode === 229` diikuti `beforeinput` (`insertLineBreak` /
 *   `insertParagraph` / `insertText` `"\n"` atau commit kata berakhiran `"\n"`),
 * - event `beforeinput` non-cancelable di sebagian IME, dan fallback `input`.
 */
const val CHAT_ENTER_MODE_DOUBLE_ENTER = "double_enter"
const val CHAT_ENTER_MODE_CTRL_ENTER = "ctrl_enter"
const val CHAT_ENTER_MODE_DEFAULT = "default"
const val CHAT_ENTER_DOUBLE_WINDOW_MS = 600

fun normalizeChatEnterMode(raw: String?): String = when (raw) {
    CHAT_ENTER_MODE_DOUBLE_ENTER -> CHAT_ENTER_MODE_DOUBLE_ENTER
    CHAT_ENTER_MODE_CTRL_ENTER -> CHAT_ENTER_MODE_CTRL_ENTER
    CHAT_ENTER_MODE_DEFAULT -> CHAT_ENTER_MODE_DEFAULT
    else -> CHAT_ENTER_MODE_DOUBLE_ENTER
}

/**
 * Script awal WebView akun (tidak pernah dipasang ke popup login).
 * [modeSeed] dibakar saat WebView dibuat; nilai hidup berada di
 * `window.__museDeckChatEnterMode` dan `localStorage`, lalu selalu
 * disinkronkan oleh [chatEnterUpdateScript] pada tiap selesai muat
 * halaman atau perubahan setelan tanpa membuat ulang WebView.
 */
fun chatEnterInitScript(
    modeSeed: String,
    allowLoopback: Boolean = false
): String {
    val mode = normalizeChatEnterMode(modeSeed)
    val loopbackCheck = if (allowLoopback) {
        " || host === '127.0.0.1' || host === 'localhost'"
    } else {
        ""
    }
    return """
(function () {
  var host = (location.hostname || '').toLowerCase();
  if (!(host === 'muse.ai' || host.endsWith('.muse.ai')$loopbackCheck)) return;
  var VALID = { double_enter: true, ctrl_enter: true, default: true };
  var seed = '$mode';
  try {
    var stored = localStorage.getItem('__museDeckChatEnterMode');
    if (stored === null || !VALID[stored]) {
      localStorage.setItem('__museDeckChatEnterMode', seed);
      window.__museDeckChatEnterMode = seed;
    } else {
      window.__museDeckChatEnterMode = stored;
    }
  } catch (e) {
    window.__museDeckChatEnterMode = seed;
  }
  if (window.__museDeckChatEnterInstalled) return;
  window.__museDeckChatEnterInstalled = true;

  var DOUBLE_MS = $CHAT_ENTER_DOUBLE_WINDOW_MS;
  var pending = null;
  var lastKeydownEnterAt = 0;
  var lastBeforeInputEnterAt = 0;
  var suppressKeypressUntil = 0;
  var sendingUntil = 0;
  var bypassing = false;

  function currentMode() {
    if (typeof window.__museDeckChatEnterMode === 'string' && VALID[window.__museDeckChatEnterMode]) {
      return window.__museDeckChatEnterMode;
    }
    try {
      var stored = localStorage.getItem('__museDeckChatEnterMode');
      if (stored && VALID[stored]) return stored;
    } catch (e) {}
    return seed;
  }

  function isEnterEvent(event) {
    return event.key === 'Enter' ||
      event.code === 'Enter' ||
      event.code === 'NumpadEnter' ||
      event.keyCode === 13 ||
      event.which === 13;
  }

  function isModifierOnlyKey(key) {
    return key === 'Shift' || key === 'Control' || key === 'Alt' ||
      key === 'Meta' || key === 'Unidentified' || key === 'Process';
  }

  function findComposerFromNode(raw) {
    var node = raw;
    if (!node) return null;
    if (node.nodeType === 3) node = node.parentElement;
    if (!node || node.nodeType !== 1) return null;
    if (node.tagName === 'TEXTAREA') {
      return (!node.disabled && !node.readOnly) ? node : null;
    }
    if (node.isContentEditable) {
      var root = node;
      while (root.parentElement && root.parentElement.isContentEditable) {
        root = root.parentElement;
      }
      if (root === document.body || root === document.documentElement) return null;
      if (root.getAttribute && (
        root.getAttribute('aria-readonly') === 'true' ||
        root.getAttribute('aria-disabled') === 'true' ||
        root.getAttribute('aria-multiline') === 'false'
      )) return null;
      return root;
    }
    return null;
  }

  function findComposer(event) {
    var raw = (event.composedPath && event.composedPath()[0]) || event.target;
    return findComposerFromNode(raw);
  }

  function hasActivePopup(el) {
    try {
      var id = el && el.getAttribute && el.getAttribute('aria-activedescendant');
      if (id) {
        var opt = document.getElementById(id);
        if (opt && opt.getClientRects && opt.getClientRects().length > 0) return true;
      }
    } catch (e) {}
    return false;
  }

  function readText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA') return el.value || '';
    return el.innerText !== undefined ? String(el.innerText) : String(el.textContent || '');
  }

  function isVisible(el) {
    if (!el || !el.getClientRects || !el.getClientRects().length) return false;
    try {
      var st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0;
    } catch (e) {
      return true;
    }
  }

  function isEnabledButton(btn) {
    if (!btn || btn.disabled) return false;
    if (btn.getAttribute && btn.getAttribute('aria-disabled') === 'true') return false;
    return isVisible(btn);
  }

  var SEND_RE = /\b(send|kirim|submit)\b/i;
  var NOT_SEND_RE = /\b(stop|cancel|batal|close|tutup|delete|hapus|attach|lampir|upload|unggah|mic|voice|suara|record|rekam|new|baru)\b/i;

  function looksLikeSend(btn) {
    var aria = (btn.getAttribute && (
      btn.getAttribute('aria-label') ||
      btn.getAttribute('title') ||
      btn.getAttribute('data-testid') || ''
    )) || '';
    var text = (btn.innerText || btn.textContent || '').trim();
    var combined = (aria + ' ' + text).trim();
    if (NOT_SEND_RE.test(combined)) return false;
    if (SEND_RE.test(aria)) return true;
    if (/^(send|kirim)${'$'}/i.test(text)) return true;
    return false;
  }

  function findSendButton(composer) {
    var form = composer.closest ? composer.closest('form') : null;
    if (form) {
      var formBtns = form.querySelectorAll('button, [role="button"], input[type="submit"]');
      for (var i = 0; i < formBtns.length; i++) {
        if (isEnabledButton(formBtns[i]) && looksLikeSend(formBtns[i])) return formBtns[i];
      }
      for (var j = 0; j < formBtns.length; j++) {
        var fb = formBtns[j];
        var label = ((fb.getAttribute && (fb.getAttribute('aria-label') || fb.getAttribute('title') || '')) || '') +
          ' ' + (fb.innerText || fb.textContent || '');
        if (isEnabledButton(fb) && fb.type === 'submit' && !NOT_SEND_RE.test(label)) return fb;
      }
    }
    var node = composer.parentElement;
    for (var depth = 0; node && depth < 6; depth++) {
      if (node === document.body || node === document.documentElement) break;
      var btns = node.querySelectorAll('button, [role="button"]');
      if (btns.length > 16) break;
      for (var k = 0; k < btns.length; k++) {
        if (isEnabledButton(btns[k]) && looksLikeSend(btns[k])) return btns[k];
      }
      node = node.parentElement;
    }
    return null;
  }

  function dispatchEnterKey(target, type, shiftKey) {
    var evt = new KeyboardEvent(type, {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      charCode: 13,
      shiftKey: !!shiftKey,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      bubbles: true,
      cancelable: true,
      composed: true
    });
    bypassing = true;
    try {
      target.dispatchEvent(evt);
    } finally {
      bypassing = false;
    }
    return evt;
  }

  function triggerSend(composer) {
    if (!composer) return false;
    var target = composer;
    if (composer.isContentEditable && document.activeElement && composer.contains(document.activeElement)) {
      target = document.activeElement;
    }
    var beforeText = readText(composer);
    var kd = dispatchEnterKey(target, 'keydown', false);
    if (kd.defaultPrevented || (beforeText && !readText(composer))) return true;
    var kp = dispatchEnterKey(target, 'keypress', false);
    if (kp.defaultPrevented || (beforeText && !readText(composer))) return true;
    var btn = findSendButton(composer);
    if (btn) {
      btn.click();
      return true;
    }
    return false;
  }

  function removeNewlines(composer, count, textBeforeFirst) {
    if (!composer || count <= 0) return;
    if (composer.tagName === 'TEXTAREA') {
      var val = composer.value || '';
      var start = typeof composer.selectionStart === 'number' ? composer.selectionStart : val.length;
      var end = typeof composer.selectionEnd === 'number' ? composer.selectionEnd : start;
      if (start !== end) return;
      var cut = start;
      var removed = 0;
      while (removed < count && cut > 0) {
        if (val.charAt(cut - 1) === '\n') {
          cut -= 1;
          if (cut > 0 && val.charAt(cut - 1) === '\r') cut -= 1;
          removed += 1;
        } else {
          break;
        }
      }
      if (removed === 0) return;
      var next = val.slice(0, cut) + val.slice(end);
      var desc = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(composer, next);
      else composer.value = next;
      try { composer.setSelectionRange(cut, cut); } catch (e) {}
      composer.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    // contenteditable: only delete when a trailing break was actually added
    // so real user characters are never eaten.
    var expectedTrim = (textBeforeFirst || '').replace(/[\r\n]+${'$'}/, '');
    for (var i = 0; i < count; i++) {
      var cur = readText(composer);
      var hasBreak = cur.length > 0 && cur.charAt(cur.length - 1) === '\n';
      var sameBody = !expectedTrim || cur.replace(/[\r\n]+${'$'}/, '') === expectedTrim;
      if (!hasBreak || !sameBody) break;
      try {
        if (document.execCommand) {
          document.execCommand('delete', false, null);
        }
      } catch (e) {
        break;
      }
    }
  }

  function isDoubleEnter(composer, now) {
    if (!pending || pending.el !== composer) return false;
    if (now - pending.at > DOUBLE_MS) return false;
    if (!pending.hasContent) return false;
    if (composer.tagName === 'TEXTAREA' && pending.pos >= 0) {
      if (composer.selectionStart !== composer.selectionEnd) return false;
      if (composer.selectionStart !== pending.pos) return false;
    }
    return true;
  }

  function performDoubleEnterSend(composer, removeCount, now) {
    var textBeforeFirst = pending ? pending.textBefore : '';
    pending = null;
    sendingUntil = now + 250;
    if (removeCount === 1) {
      removeNewlines(composer, 1, textBeforeFirst);
      setTimeout(function () { triggerSend(composer); }, 20);
    } else if (removeCount > 1) {
      setTimeout(function () {
        removeNewlines(composer, removeCount, textBeforeFirst);
        setTimeout(function () { triggerSend(composer); }, 20);
      }, 10);
    } else {
      setTimeout(function () { triggerSend(composer); }, 20);
    }
  }

  function syncEnterKeyHint(composer) {
    if (!composer || !composer.getAttribute) return;
    if (currentMode() !== 'default') {
      var cur = (composer.getAttribute('enterkeyhint') || '').toLowerCase();
      if (cur === 'send') {
        if (composer.dataset && composer.dataset.museDeckOrigEnterHint === undefined) {
          composer.dataset.museDeckOrigEnterHint = cur;
        }
        composer.setAttribute('enterkeyhint', 'enter');
      }
    } else if (composer.dataset && composer.dataset.museDeckOrigEnterHint !== undefined) {
      composer.setAttribute('enterkeyhint', composer.dataset.museDeckOrigEnterHint);
      delete composer.dataset.museDeckOrigEnterHint;
    }
  }

  window.__museDeckChatEnterSyncHint = function () {
    pending = null;
    try {
      var active = findComposerFromNode(document.activeElement);
      if (active) syncEnterKeyHint(active);
    } catch (e) {}
  };

  document.addEventListener('focusin', function (event) {
    var composer = findComposer(event);
    if (composer) syncEnterKeyHint(composer);
  }, true);

  document.addEventListener('focusout', function () { pending = null; }, true);
  document.addEventListener('pointerdown', function () { pending = null; }, true);
  document.addEventListener('touchstart', function () { pending = null; }, true);

  window.addEventListener('keydown', function (event) {
    if (bypassing) return;
    var mode = currentMode();
    if (mode === 'default') return;
    if (event.isComposing || event.keyCode === 229) return;
    if (!isEnterEvent(event)) {
      if (!isModifierOnlyKey(event.key)) pending = null;
      return;
    }
    var composer = findComposer(event);
    if (!composer) return;
    var now = Date.now();

    // Hardware keyboard Ctrl+Enter / Cmd+Enter sends immediately in both custom modes.
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
      pending = null;
      suppressKeypressUntil = now + 80;
      if (event.repeat || now < sendingUntil) return;
      sendingUntil = now + 250;
      triggerSend(composer);
      return;
    }

    // Shift+Enter always stays a normal newline.
    if (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      pending = null;
      return;
    }

    // Plain Enter: newline in ctrl_enter; 1x newline / 2x quick send in double_enter.
    if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (hasActivePopup(composer)) {
        pending = null;
        return;
      }
      if (now < sendingUntil) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      lastKeydownEnterAt = now;
      suppressKeypressUntil = now + 80;

      if (mode === 'double_enter' && !event.repeat && isDoubleEnter(composer, now)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        performDoubleEnterSend(composer, 1, now);
        return;
      }

      if (mode === 'double_enter' && !event.repeat) {
        var curText = readText(composer);
        pending = {
          el: composer,
          at: now,
          pos: -1,
          hasContent: curText.trim().length > 0,
          textBefore: curText
        };
      } else {
        pending = null;
      }
      event.stopImmediatePropagation();
      if (composer.tagName !== 'TEXTAREA') {
        var target = (event.composedPath && event.composedPath()[0]) || event.target || composer;
        var shiftEvt = dispatchEnterKey(target, 'keydown', true);
        if (shiftEvt.defaultPrevented) {
          event.preventDefault();
        }
      }
    }
  }, true);

  window.addEventListener('keypress', function (event) {
    if (bypassing || currentMode() === 'default') return;
    if (!isEnterEvent(event)) return;
    if (Date.now() <= suppressKeypressUntil && findComposer(event)) {
      event.stopImmediatePropagation();
    }
  }, true);

  // Android soft keyboards (Gboard/Samsung Keyboard) often emit keydown 229
  // followed by beforeinput with insertLineBreak / insertParagraph / insertText "\n".
  document.addEventListener('beforeinput', function (event) {
    if (bypassing) return;
    var mode = currentMode();
    if (mode === 'default') return;
    var composer = findComposer(event);
    if (!composer) return;
    var now = Date.now();
    var it = event.inputType || '';
    var data = typeof event.data === 'string' ? event.data : '';
    var pureNewline = it === 'insertLineBreak' ||
      it === 'insertParagraph' ||
      (it === 'insertText' && (data === '\n' || data === '\r\n'));
    var wordThenNewline = it === 'insertText' &&
      data.length > 1 &&
      data.charAt(data.length - 1) === '\n' &&
      data.charAt(data.length - 2) !== '\n';

    if (!pureNewline && !wordThenNewline) {
      pending = null;
      return;
    }

    // Already handled by the paired keydown Enter event moments ago.
    if (now - lastKeydownEnterAt < 80) return;

    if (now < sendingUntil) {
      if (event.cancelable !== false) event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }

    if (wordThenNewline) {
      lastBeforeInputEnterAt = now;
      if (mode === 'double_enter') {
        var committed = data.replace(/\r?\n${'$'}/, '');
        var fullBefore = readText(composer) + committed;
        pending = {
          el: composer,
          at: now,
          pos: -1,
          hasContent: fullBefore.trim().length > 0,
          textBefore: fullBefore
        };
      } else {
        pending = null;
      }
      return;
    }

    // Pure newline via IME beforeinput.
    if (hasActivePopup(composer)) {
      pending = null;
      return;
    }

    lastBeforeInputEnterAt = now;

    if (mode === 'double_enter' && isDoubleEnter(composer, now)) {
      var canCancel = event.cancelable !== false;
      if (canCancel) event.preventDefault();
      event.stopImmediatePropagation();
      performDoubleEnterSend(composer, canCancel ? 1 : 2, now);
      return;
    }

    // 1st Enter via IME beforeinput: insert newline (and track pending only in double_enter).
    if (mode === 'double_enter') {
      var curText = readText(composer);
      pending = {
        el: composer,
        at: now,
        pos: -1,
        hasContent: curText.trim().length > 0,
        textBefore: curText
      };
    } else {
      pending = null;
    }
    if (composer.tagName === 'TEXTAREA') {
      event.stopImmediatePropagation();
    } else if (it === 'insertParagraph') {
      // Prevent rich-text editors (e.g. Lexical) from turning IME
      // insertParagraph into an Enter-to-send command.
      var target = (event.composedPath && event.composedPath()[0]) || event.target || composer;
      var shiftEvt = dispatchEnterKey(target, 'keydown', true);
      if (shiftEvt.defaultPrevented) {
        if (event.cancelable !== false) event.preventDefault();
        event.stopImmediatePropagation();
      }
    }
  }, true);

  document.addEventListener('input', function (event) {
    if (bypassing || currentMode() !== 'double_enter') return;
    var composer = findComposer(event);
    if (!composer) return;
    var now = Date.now();
    // If this input is the direct result of the 1st Enter we just handled,
    // keep pending alive and snapshot the post-newline caret position.
    if (now - lastKeydownEnterAt < 80 || now - lastBeforeInputEnterAt < 80) {
      if (pending && pending.el === composer && composer.tagName === 'TEXTAREA') {
        pending.pos = typeof composer.selectionStart === 'number' ? composer.selectionStart : -1;
      }
      return;
    }
    // Fallback for keyboards that fire neither Enter keydown nor beforeinput.
    var it = event.inputType || '';
    var data = typeof event.data === 'string' ? event.data : '';
    var pureNewline = it === 'insertLineBreak' ||
      it === 'insertParagraph' ||
      (it === 'insertText' && (data === '\n' || data === '\r\n'));
    if (pureNewline) {
      if (now < sendingUntil) return;
      if (isDoubleEnter(composer, now)) {
        var textBeforeFirst = pending ? pending.textBefore : '';
        pending = null;
        sendingUntil = now + 250;
        removeNewlines(composer, 2, textBeforeFirst);
        setTimeout(function () { triggerSend(composer); }, 20);
        return;
      }
      var curText = readText(composer);
      var before = curText.replace(/\r?\n${'$'}/, '');
      pending = {
        el: composer,
        at: now,
        pos: composer.tagName === 'TEXTAREA' && typeof composer.selectionStart === 'number'
          ? composer.selectionStart : -1,
        hasContent: before.trim().length > 0,
        textBefore: before
      };
      return;
    }
    pending = null;
  }, true);
})();
""".trimIndent()
}

/**
 * Dorong perubahan mode ke halaman akun yang sudah termuat tanpa
 * membuat ulang atau memuat ulang WebView (draft ketikan tetap aman).
 */
fun chatEnterUpdateScript(
    mode: String,
    allowLoopback: Boolean = false
): String {
    val clean = normalizeChatEnterMode(mode)
    val loopbackCheck = if (allowLoopback) {
        " || h === '127.0.0.1' || h === 'localhost'"
    } else {
        ""
    }
    return "try { var h = (location.hostname || '').toLowerCase(); " +
        "if (h === 'muse.ai' || h.endsWith('.muse.ai')$loopbackCheck) { " +
        "localStorage.setItem('__museDeckChatEnterMode', '$clean'); " +
        "window.__museDeckChatEnterMode = '$clean'; " +
        "if (window.__museDeckChatEnterSyncHint) window.__museDeckChatEnterSyncHint(); " +
        "} } catch (e) {}"
}
