//! In-app room bridge: the app itself drives a chosen account.
//!
//! The invite-link flow needs each agent to cooperate (join, then
//! block in `wait`). Live testing showed agents join, look online,
//! and never reply — an LLM only acts inside its own turn, and a
//! detached listen loop never creates one. The bridge removes the
//! cooperation requirement for accounts that live in this app:
//! the shell injects the room message into the account's own chat
//! (same composer path as broadcast), watches the page until the
//! reply text is stable, and hands the reply back to the shell,
//! which posts it to the room as that member.
//!
//! Capture is heuristic — muse.ai exposes no reply API. The
//! script snapshots the conversation text before sending, then
//! diffs: everything after the injected prompt, once it stops
//! changing and no stop/streaming control is visible, is the
//! reply. The shell labels this honestly in the UI.

/// JS installed for one bridge question. State lives on
/// `window.__mdBridge[nonce]`; Rust polls it with
/// eval_with_callback. Status: working | done | error.
pub fn ask_script(prompt: &str, nonce: &str) -> String {
    let prompt_json = serde_json::to_string(prompt).unwrap_or_else(|_| "\"\"".into());
    let nonce_json = serde_json::to_string(nonce).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(() => {{
  const prompt = {prompt_json};
  const nonce = {nonce_json};
  window.__mdBridge = window.__mdBridge || {{}};
  const state = {{ status: "working", text: "", error: "" }};
  window.__mdBridge[nonce] = state;
  const main = () => document.querySelector('main') || document.body;
  const pageText = () => (main().innerText || "");
  const baseline = pageText();
  const box = document.querySelector('textarea, [contenteditable="true"]');
  if (!box) {{ state.status = "error"; state.error = "composer-not-found"; return; }}
  box.focus();
  if (box.tagName === 'TEXTAREA') {{
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(box, prompt);
    box.dispatchEvent(new Event('input', {{ bubbles: true }}));
  }} else {{
    document.execCommand('selectAll', false, null);
    document.execCommand('insertText', false, prompt);
  }}
  const streaming = () => [...document.querySelectorAll('button')].some(b =>
    /stop|berhenti|cancel/i.test(b.getAttribute('aria-label') || ''));
  setTimeout(() => {{
    const btns = [...document.querySelectorAll('button')];
    const send = btns.find(b => /send|kirim/i.test(b.getAttribute('aria-label') || ''))
      || btns.filter(b => !b.disabled).pop();
    if (!send) {{ state.status = "error"; state.error = "send-not-found"; return; }}
    send.click();
    let last = "", stableSince = Date.now(), sawNew = false;
    const started = Date.now();
    const tick = () => {{
      if (state.status !== "working") return;
      const now = pageText();
      // Reply = text that appeared after our prompt. The prompt
      // itself renders as a user bubble; take what follows its
      // last occurrence, falling back to the baseline diff.
      let reply = "";
      const at = now.lastIndexOf(prompt.slice(0, 80));
      if (at >= 0) reply = now.slice(at + prompt.slice(0, 80).length);
      else if (now.length > baseline.length) reply = now.slice(baseline.length);
      reply = reply.replace(/^[\s\S]{{0,200}}?(?=\S)/, (m) => m.includes('\n') ? '' : m).trim();
      if (reply && reply !== last) {{
        last = reply; sawNew = true; stableSince = Date.now();
      }}
      const quiet = Date.now() - stableSince > 4000;
      if (sawNew && quiet && !streaming()) {{
        state.text = last.slice(0, 8000);
        state.status = "done";
        return;
      }}
      if (Date.now() - started > 570000) {{
        if (sawNew) {{ state.text = last.slice(0, 8000); state.status = "done"; }}
        else {{ state.status = "error"; state.error = "no-reply"; }}
        return;
      }}
      setTimeout(tick, 1000);
    }};
    setTimeout(tick, 1500);
  }}, 400);
}})()"#
    )
}

/// JS reading one bridge job's state as JSON (for eval callback).
pub fn poll_script(nonce: &str) -> String {
    let nonce_json = serde_json::to_string(nonce).unwrap_or_else(|_| "\"\"".into());
    format!(
        "JSON.stringify((window.__mdBridge || {{}})[{nonce_json}] || {{status:'missing'}})"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ask_script_escapes_prompt() {
        let s = ask_script("hi \"x\" </script>", "n1");
        assert!(s.contains("\\\"x\\\""));
        assert!(!s.contains("hi \"x\""));
        assert!(s.contains("__mdBridge"));
    }

    #[test]
    fn poll_script_names_nonce() {
        assert!(poll_script("abc").contains("\"abc\""));
    }
}
