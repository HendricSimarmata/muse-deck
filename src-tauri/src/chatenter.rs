//! Desktop chat composer Enter-key behavior on muse.ai.
//!
//! Users choose how new lines and sending work in Settings -> Chat:
//! - `"ctrl_enter"` (desktop default): Enter adds a new line,
//!   Ctrl+Enter (or Cmd+Enter on macOS) sends.
//! - `"double_enter"`: Enter 1x adds a new line, Enter 2x quickly
//!   (within 600 ms) trims the temporary break and sends; pausing
//!   between presses adds a blank line. Ctrl+Enter also sends.
//! - `"default"` (previous Muse behavior): Enter sends immediately
//!   and Shift+Enter adds a new line (script stays passive).
//!
//! Only multiline chat composers (`<textarea>` and editable
//! `contenteditable` regions) on `muse.ai` hosts are affected. Login
//! `<input>` fields, buttons, IME composition (`isComposing` / keyCode
//! 229), active autocomplete menus (`aria-activedescendant`), and auth
//! popups are never hijacked.
//!
//! Delivered via the account webview initialization script (never auth
//! popups) and updated live via `update_script` without recreating or
//! reloading webviews.

pub const MODE_CTRL_ENTER: &str = "ctrl_enter";
pub const MODE_DOUBLE_ENTER: &str = "double_enter";
pub const MODE_DEFAULT: &str = "default";
pub const DOUBLE_ENTER_WINDOW_MS: u32 = 600;

/// Strict check for command validation.
pub fn is_valid_mode(raw: &str) -> bool {
    matches!(raw, MODE_CTRL_ENTER | MODE_DOUBLE_ENTER | MODE_DEFAULT)
}

/// Sanitize a stored or imported mode to a valid value, falling back
/// to the desktop default (`"ctrl_enter"`).
pub fn normalize_mode(raw: &str) -> &'static str {
    match raw {
        MODE_CTRL_ENTER => MODE_CTRL_ENTER,
        MODE_DOUBLE_ENTER => MODE_DOUBLE_ENTER,
        MODE_DEFAULT => MODE_DEFAULT,
        _ => MODE_CTRL_ENTER,
    }
}

/// Initialization script fragment for desktop account webviews.
/// `mode_seed` is baked at webview creation; the live mode lives on
/// `window.__museDeckChatEnterMode` and `localStorage` and is
/// force-written by `update_script` on every setting change and page
/// load so webviews (which outlive setting changes) stay in sync.
pub fn init_script(mode_seed: &str, allow_loopback: bool) -> String {
    let mode = normalize_mode(mode_seed);
    let loopback_check = if allow_loopback {
        " || host === '127.0.0.1' || host === 'localhost'"
    } else {
        ""
    };
    format!(
        r#"(function () {{
  var host = (location.hostname || '').toLowerCase();
  if (!(host === 'muse.ai' || host.endsWith('.muse.ai'){loopback_check})) return;
  var VALID = {{ ctrl_enter: true, double_enter: true, default: true }};
  var seed = '{mode}';
  function cleanMode(raw) {{
    return raw && VALID[raw] ? raw : seed;
  }}
  try {{
    var stored = localStorage.getItem('__museDeckChatEnterMode');
    if (stored === null || !VALID[stored]) {{
      localStorage.setItem('__museDeckChatEnterMode', seed);
      window.__museDeckChatEnterMode = seed;
    }} else {{
      window.__museDeckChatEnterMode = stored;
    }}
  }} catch (e) {{
    window.__museDeckChatEnterMode = seed;
  }}
  if (window.__museDeckChatEnterInstalled) return;
  window.__museDeckChatEnterInstalled = true;

  var DOUBLE_MS = {DOUBLE_ENTER_WINDOW_MS};
  var pending = null;
  var lastKeydownEnterAt = 0;
  var suppressKeypressUntil = 0;
  var sendingUntil = 0;
  var bypassing = false;

  function currentMode() {{
    if (typeof window.__museDeckChatEnterMode === 'string' && VALID[window.__museDeckChatEnterMode]) {{
      return window.__museDeckChatEnterMode;
    }}
    try {{
      var stored = localStorage.getItem('__museDeckChatEnterMode');
      if (stored && VALID[stored]) return stored;
    }} catch (e) {{}}
    return cleanMode(seed);
  }}

  window.__museDeckChatEnterReset = function () {{ pending = null; }};

  function isEnterEvent(event) {{
    return event.key === 'Enter' ||
      event.code === 'Enter' ||
      event.code === 'NumpadEnter' ||
      event.keyCode === 13 ||
      event.which === 13;
  }}

  function isModifierOnlyKey(key) {{
    return key === 'Shift' || key === 'Control' || key === 'Alt' ||
      key === 'Meta' || key === 'Unidentified' || key === 'Process';
  }}

  function findComposer(event) {{
    var node = (event.composedPath && event.composedPath()[0]) || event.target;
    if (!node) return null;
    if (node.nodeType === 3) node = node.parentElement;
    if (!node || node.nodeType !== 1) return null;
    if (node.tagName === 'TEXTAREA') {{
      return (!node.disabled && !node.readOnly) ? node : null;
    }}
    if (node.isContentEditable) {{
      var root = node;
      while (root.parentElement && root.parentElement.isContentEditable) {{
        root = root.parentElement;
      }}
      if (root === document.body || root === document.documentElement) return null;
      if (root.getAttribute && (
        root.getAttribute('aria-readonly') === 'true' ||
        root.getAttribute('aria-disabled') === 'true' ||
        root.getAttribute('aria-multiline') === 'false'
      )) return null;
      return root;
    }}
    return null;
  }}

  function hasActivePopup(el) {{
    try {{
      var id = el && el.getAttribute && el.getAttribute('aria-activedescendant');
      if (id) {{
        var opt = document.getElementById(id);
        if (opt && opt.getClientRects && opt.getClientRects().length > 0) return true;
      }}
    }} catch (e) {{}}
    return false;
  }}

  function readText(el) {{
    if (!el) return '';
    if (el.tagName === 'TEXTAREA') return el.value || '';
    return el.innerText !== undefined ? String(el.innerText) : String(el.textContent || '');
  }}

  function isVisible(el) {{
    if (!el || !el.getClientRects || !el.getClientRects().length) return false;
    try {{
      var st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0;
    }} catch (e) {{
      return true;
    }}
  }}

  function isEnabledButton(btn) {{
    if (!btn || btn.disabled) return false;
    if (btn.getAttribute && btn.getAttribute('aria-disabled') === 'true') return false;
    return isVisible(btn);
  }}

  var SEND_RE = /\b(send|kirim|submit)\b/i;
  var NOT_SEND_RE = /\b(stop|cancel|batal|close|tutup|delete|hapus|attach|lampir|upload|unggah|mic|voice|suara|record|rekam|new|baru)\b/i;

  function looksLikeSend(btn) {{
    var aria = (btn.getAttribute && (
      btn.getAttribute('aria-label') ||
      btn.getAttribute('title') ||
      btn.getAttribute('data-testid') || ''
    )) || '';
    var text = (btn.innerText || btn.textContent || '').trim();
    var combined = (aria + ' ' + text).trim();
    if (NOT_SEND_RE.test(combined)) return false;
    if (SEND_RE.test(aria)) return true;
    if (/^(send|kirim)$/i.test(text)) return true;
    return false;
  }}

  function findSendButton(composer) {{
    var form = composer.closest ? composer.closest('form') : null;
    if (form) {{
      var formBtns = form.querySelectorAll('button, [role="button"], input[type="submit"]');
      for (var i = 0; i < formBtns.length; i++) {{
        if (isEnabledButton(formBtns[i]) && looksLikeSend(formBtns[i])) return formBtns[i];
      }}
      for (var j = 0; j < formBtns.length; j++) {{
        var fb = formBtns[j];
        var label = ((fb.getAttribute && (fb.getAttribute('aria-label') || fb.getAttribute('title') || '')) || '') +
          ' ' + (fb.innerText || fb.textContent || '');
        if (isEnabledButton(fb) && fb.type === 'submit' && !NOT_SEND_RE.test(label)) return fb;
      }}
    }}
    var node = composer.parentElement;
    for (var depth = 0; node && depth < 6; depth++) {{
      if (node === document.body || node === document.documentElement) break;
      var btns = node.querySelectorAll('button, [role="button"]');
      if (btns.length > 16) break;
      for (var k = 0; k < btns.length; k++) {{
        if (isEnabledButton(btns[k]) && looksLikeSend(btns[k])) return btns[k];
      }}
      node = node.parentElement;
    }}
    return null;
  }}

  function dispatchEnterKey(target, type, shiftKey) {{
    var evt = new KeyboardEvent(type, {{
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
    }});
    bypassing = true;
    try {{
      target.dispatchEvent(evt);
    }} finally {{
      bypassing = false;
    }}
    return evt;
  }}

  function triggerSend(composer) {{
    if (!composer) return false;
    var target = composer;
    if (composer.isContentEditable && document.activeElement && composer.contains(document.activeElement)) {{
      target = document.activeElement;
    }}
    var beforeText = readText(composer);
    var kd = dispatchEnterKey(target, 'keydown', false);
    if (kd.defaultPrevented || (beforeText && !readText(composer))) return true;
    var kp = dispatchEnterKey(target, 'keypress', false);
    if (kp.defaultPrevented || (beforeText && !readText(composer))) return true;
    var btn = findSendButton(composer);
    if (btn) {{
      btn.click();
      return true;
    }}
    return false;
  }}

  function removeTrailingNewline(composer, textBeforeFirst) {{
    if (!composer) return;
    if (composer.tagName === 'TEXTAREA') {{
      var val = composer.value || '';
      var start = typeof composer.selectionStart === 'number' ? composer.selectionStart : val.length;
      var end = typeof composer.selectionEnd === 'number' ? composer.selectionEnd : start;
      if (start !== end || start <= 0 || val.charAt(start - 1) !== '\n') return;
      var cut = start - 1;
      if (cut > 0 && val.charAt(cut - 1) === '\r') cut -= 1;
      var next = val.slice(0, cut) + val.slice(end);
      var desc = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(composer, next);
      else composer.value = next;
      try {{ composer.setSelectionRange(cut, cut); }} catch (e) {{}}
      composer.dispatchEvent(new Event('input', {{ bubbles: true }}));
      return;
    }}
    var expectedTrim = (textBeforeFirst || '').replace(/[\r\n]+$/, '');
    var cur = readText(composer);
    var hasBreak = cur.length > 0 && cur.charAt(cur.length - 1) === '\n';
    var sameBody = !expectedTrim || cur.replace(/[\r\n]+$/, '') === expectedTrim;
    if (hasBreak && sameBody && document.execCommand) {{
      try {{ document.execCommand('delete', false, null); }} catch (e) {{}}
    }}
  }}

  function isDoubleEnter(composer, now) {{
    if (!pending || pending.el !== composer) return false;
    if (now - pending.at > DOUBLE_MS) return false;
    if (!pending.hasContent) return false;
    if (composer.tagName === 'TEXTAREA' && pending.pos >= 0) {{
      if (composer.selectionStart !== composer.selectionEnd) return false;
      if (composer.selectionStart !== pending.pos) return false;
    }}
    return true;
  }}

  document.addEventListener('focusout', function () {{ pending = null; }}, true);
  document.addEventListener('pointerdown', function () {{ pending = null; }}, true);

  window.addEventListener('keydown', function (event) {{
    if (bypassing) return;
    var mode = currentMode();
    if (mode === 'default') return;
    if (event.isComposing || event.keyCode === 229) return;
    if (!isEnterEvent(event)) {{
      if (!isModifierOnlyKey(event.key)) pending = null;
      return;
    }}
    var composer = findComposer(event);
    if (!composer) return;
    var now = Date.now();

    // Ctrl+Enter (or Cmd+Enter on macOS) sends in both custom modes.
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {{
      event.preventDefault();
      event.stopImmediatePropagation();
      pending = null;
      suppressKeypressUntil = now + 80;
      if (event.repeat || now < sendingUntil) return;
      sendingUntil = now + 250;
      triggerSend(composer);
      return;
    }}

    // Shift+Enter keeps its normal newline behavior.
    if (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {{
      pending = null;
      return;
    }}

    // Plain Enter: newline in ctrl_enter; 1x newline / 2x quick send in double_enter.
    if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {{
      if (hasActivePopup(composer)) {{
        pending = null;
        return;
      }}
      if (now < sendingUntil) {{
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }}
      lastKeydownEnterAt = now;
      suppressKeypressUntil = now + 80;

      if (mode === 'double_enter' && !event.repeat && isDoubleEnter(composer, now)) {{
        var textBeforeFirst = pending ? pending.textBefore : '';
        pending = null;
        sendingUntil = now + 250;
        event.preventDefault();
        event.stopImmediatePropagation();
        removeTrailingNewline(composer, textBeforeFirst);
        setTimeout(function () {{ triggerSend(composer); }}, 20);
        return;
      }}

      if (mode === 'double_enter' && !event.repeat) {{
        var curText = readText(composer);
        pending = {{
          el: composer,
          at: now,
          pos: -1,
          hasContent: curText.trim().length > 0,
          textBefore: curText
        }};
      }} else {{
        pending = null;
      }}

      event.stopImmediatePropagation();
      if (composer.tagName !== 'TEXTAREA') {{
        // Rich-text editors (ProseMirror/TipTap/Lexical/Slate) handle
        // Shift+Enter in keydown to update their own document model.
        // If the editor claims it, preventDefault avoids a second
        // browser-inserted break; otherwise native default inserts it.
        var target = (event.composedPath && event.composedPath()[0]) || event.target || composer;
        var shiftEvt = dispatchEnterKey(target, 'keydown', true);
        if (shiftEvt.defaultPrevented) {{
          event.preventDefault();
        }}
      }}
    }}
  }}, true);

  window.addEventListener('keypress', function (event) {{
    if (bypassing || currentMode() === 'default') return;
    if (!isEnterEvent(event)) return;
    if (Date.now() <= suppressKeypressUntil && findComposer(event)) {{
      event.stopImmediatePropagation();
    }}
  }}, true);

  document.addEventListener('input', function (event) {{
    if (bypassing || currentMode() !== 'double_enter') return;
    var composer = findComposer(event);
    if (!composer) return;
    if (Date.now() - lastKeydownEnterAt < 80) {{
      if (pending && pending.el === composer && composer.tagName === 'TEXTAREA') {{
        pending.pos = typeof composer.selectionStart === 'number' ? composer.selectionStart : -1;
      }}
      return;
    }}
    pending = null;
  }}, true);
}})();
"#
    )
}

/// Push a changed mode into an already-loaded account page without
/// recreating or reloading the webview.
pub fn update_script(mode: &str, allow_loopback: bool) -> String {
    let mode = normalize_mode(mode);
    let loopback_check = if allow_loopback {
        " || h === '127.0.0.1' || h === 'localhost'"
    } else {
        ""
    };
    format!(
        "try {{ var h = (location.hostname || '').toLowerCase(); \
         if (h === 'muse.ai' || h.endsWith('.muse.ai'){loopback_check}) {{ \
           localStorage.setItem('__museDeckChatEnterMode', '{mode}'); \
           window.__museDeckChatEnterMode = '{mode}'; \
           if (window.__museDeckChatEnterReset) window.__museDeckChatEnterReset(); \
         }} }} catch (e) {{}}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mode_validation_and_normalization() {
        assert!(is_valid_mode("ctrl_enter"));
        assert!(is_valid_mode("double_enter"));
        assert!(is_valid_mode("default"));
        assert!(!is_valid_mode(""));
        assert!(!is_valid_mode("bogus"));

        assert_eq!(normalize_mode("ctrl_enter"), MODE_CTRL_ENTER);
        assert_eq!(normalize_mode("double_enter"), MODE_DOUBLE_ENTER);
        assert_eq!(normalize_mode("default"), MODE_DEFAULT);
        assert_eq!(normalize_mode("unknown"), MODE_CTRL_ENTER);
    }

    #[test]
    fn host_guard_excludes_loopback_in_production() {
        let prod = init_script(MODE_CTRL_ENTER, false);
        assert!(prod.contains("host === 'muse.ai' || host.endsWith('.muse.ai')"));
        assert!(!prod.contains("127.0.0.1"), "{prod}");
        let prod_update = update_script(MODE_DEFAULT, false);
        assert!(!prod_update.contains("127.0.0.1"), "{prod_update}");

        let smoke = init_script(MODE_CTRL_ENTER, true);
        assert!(smoke.contains("127.0.0.1"));
        let smoke_update = update_script(MODE_DOUBLE_ENTER, true);
        assert!(smoke_update.contains("127.0.0.1"));
    }

    #[test]
    fn script_supports_all_three_modes_and_guards() {
        let script = init_script(MODE_CTRL_ENTER, false);
        assert!(script.contains("var seed = 'ctrl_enter';"));
        assert!(script.contains("mode === 'default'"));
        assert!(script.contains("mode === 'double_enter'"));
        assert!(script.contains("event.isComposing"));
        assert!(script.contains("keyCode === 229"));
        assert!(script.contains("aria-activedescendant"));
        assert!(script.contains("event.ctrlKey || event.metaKey"));

        let upd = update_script("double_enter", false);
        assert!(upd.contains("'__museDeckChatEnterMode', 'double_enter'"));
        assert!(upd.contains("__museDeckChatEnterMode = 'double_enter'"));
    }
}
