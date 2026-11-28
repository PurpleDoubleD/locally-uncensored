//! What the agent may DO in the LU browser (C53, 3.1.4): click, type, choose,
//! submit. The scripts that read the controls of a page and act on one, and
//! the judgement over each action, kept apart from the window code so they
//! can be tested without a window.
//!
//! The order of one action:
//!
//! 1. The snapshot numbers the visible controls `E1`, `E2`, … and keeps the
//!    elements themselves in the script world of LU (on macOS a world of its
//!    own, `WKContentWorld`, the page's scripts cannot see).
//! 2. `plan` looks at the one element the model named, as it is NOW, and
//!    judges the action here in Rust: refused outright (a password, a card
//!    number, a file picker), asked first (sending, logging in, buying,
//!    deleting, a click after typing), or plain.
//! 3. The frontend shows the yes card where the user's Agent Permissions or
//!    the judgement say so, and only then calls `act` with the plan's token.
//! 4. `act` runs the action the plan described, in one script that first
//!    checks the element still is what the plan saw. A page that changed in
//!    between gets "take a new snapshot", never a click on something else.
//!
//! The judgement is tuned like the one of computer control
//! (`computer::desk::sensitive`): ask once too often, never once too rarely.

use serde::Deserialize;

#[cfg(desktop)]
use crate::commands::computer::desk::sensitive::sensitive_click;
#[cfg(desktop)]
use crate::commands::computer::desk::types::ElementInfo;

// A phone has neither computer control nor the LU browser (`browser.rs`
// answers "not there yet"), but this file is compiled there too. Its
// stand-in for the judgement of a click asks every time.
#[cfg(not(desktop))]
struct ElementInfo {
    role: String,
    name: String,
    password: bool,
}
#[cfg(not(desktop))]
fn sensitive_click(element: Option<&ElementInfo>) -> Option<String> {
    let _ = element.map(|e| (&e.role, &e.name, e.password));
    Some("LU asks before every click here.".to_string())
}

/// Controls one snapshot numbers at most.
pub(crate) const MAX_CONTROLS: usize = 80;
/// Characters the agent may type in one go.
pub(crate) const MAX_TYPED: usize = 2_000;

/// The kinds of action on an element.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Act {
    Click,
    Type,
    Select,
    Submit,
}

impl Act {
    pub(crate) fn parse(s: &str) -> Option<Act> {
        match s.trim() {
            "click" => Some(Act::Click),
            "type" => Some(Act::Type),
            "select" => Some(Act::Select),
            "submit" => Some(Act::Submit),
            _ => None,
        }
    }
    fn word(self) -> &'static str {
        match self {
            Act::Click => "click",
            Act::Type => "type",
            Act::Select => "select",
            Act::Submit => "submit",
        }
    }
}

/// The form an element belongs to, as the page describes it.
#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct FormInfo {
    /// `get` or `post`.
    pub method: String,
    /// Host and path the form sends to.
    pub action: String,
    /// A search form: role=search, a search field, or one field named like a query.
    pub search: bool,
    /// The form has a password or another secret field: a login.
    pub has_secret: bool,
}

/// One control of the page, as `luInfo` in the page answers it.
#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct ElInfo {
    pub url: String,
    pub tag: String,
    /// button, text, textarea, editable, select, checkbox, radio, file, other.
    pub kind: String,
    #[serde(rename = "type")]
    pub type_: String,
    pub label: String,
    pub value: String,
    pub submits: bool,
    pub secret: bool,
    pub disabled: bool,
    pub form: Option<FormInfo>,
    /// What the element is, in one string; `act` checks it once more.
    pub key: String,
}

/// What Rust says about one planned action.
#[derive(Debug, Clone, PartialEq, Default)]
pub(crate) struct Verdict {
    /// Never done, whatever the user's permissions say.
    pub refuse: Option<String>,
    /// Done only after the user's yes, also when Desktop Control is on auto.
    pub ask: Option<String>,
}

fn short(s: &str, n: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

/// The element as the card names it: its label, or its kind.
pub(crate) fn named(info: &ElInfo) -> String {
    if info.label.trim().is_empty() {
        format!("a {} without a name", if info.kind.is_empty() { "control" } else { info.kind.as_str() })
    } else {
        format!("\"{}\"", short(&info.label, 60))
    }
}

/// One line for the yes card and the tool answer.
pub(crate) fn describe(act: Act, info: &ElInfo, text: Option<&str>, option: Option<&str>) -> String {
    match act {
        Act::Click => format!("Click {}", named(info)),
        Act::Type => format!("Type \"{}\" into {}", short(text.unwrap_or(""), 80), named(info)),
        Act::Select => format!("Choose \"{}\" in {}", short(option.unwrap_or(""), 60), named(info)),
        Act::Submit => format!("Submit the form of {}", named(info)),
    }
}

/// Digits that pass the Luhn check, 13 to 19 of them: a payment card number.
fn looks_like_card(text: &str) -> bool {
    // Runs of digits with spaces or dashes between groups.
    let mut runs: Vec<String> = Vec::new();
    let mut cur = String::new();
    for c in text.chars() {
        if c.is_ascii_digit() {
            cur.push(c);
        } else if (c == ' ' || c == '-') && !cur.is_empty() {
            continue;
        } else if !cur.is_empty() {
            runs.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        runs.push(cur);
    }
    runs.iter().any(|r| {
        (13..=19).contains(&r.len()) && {
            let sum: u32 = r
                .chars()
                .rev()
                .filter_map(|c| c.to_digit(10))
                .enumerate()
                .map(|(i, d)| if i % 2 == 1 { let x = d * 2; if x > 9 { x - 9 } else { x } } else { d })
                .sum();
            sum.is_multiple_of(10)
        }
    })
}

/// Two letters, two digits, then 11 to 30 letters and digits: an IBAN.
fn looks_like_iban(text: &str) -> bool {
    let squeezed: String = text.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_ascii_uppercase();
    let b = squeezed.as_bytes();
    (0..b.len()).any(|i| {
        let rest = &b[i..];
        rest.len() >= 15
            && rest[0].is_ascii_uppercase()
            && rest[1].is_ascii_uppercase()
            && rest[2].is_ascii_digit()
            && rest[3].is_ascii_digit()
            && (i == 0 || !b[i - 1].is_ascii_alphanumeric())
            && rest[4..].iter().take_while(|c| c.is_ascii_alphanumeric()).count() >= 11
            && rest[4..].iter().take_while(|c| c.is_ascii_alphanumeric()).filter(|c| c.is_ascii_digit()).count() >= 8
    })
}

const SECRET_FIELD: &str = "This is a password, payment or one-time-code field. LU never types into it. The user can take over the browser and fill it in themselves.";

fn submit_verdict(info: &ElInfo) -> Verdict {
    let Some(form) = &info.form else {
        return Verdict { refuse: Some(format!("{} is in no form.", named(info))), ask: None };
    };
    let to = if form.action.is_empty() { String::new() } else { format!(" to {}", short(&form.action, 80)) };
    let ask = if form.has_secret {
        Some(format!("This is a login form: submitting it signs in{to}."))
    } else if form.method == "post" {
        Some(format!("This sends the form{to}."))
    } else if form.search {
        // A search form sends the query as a page address, like opening a
        // search page by address. Its button is still judged by its words.
        sensitive_click(Some(&ElementInfo { role: "button".into(), name: info.label.clone(), password: false }))
            .filter(|_| info.submits)
    } else {
        Some(format!("This sends the form{to}."))
    };
    Verdict { refuse: None, ask }
}

/// The judgement over one action. `typed_here`: the agent typed into this
/// page before, so a click may send what it typed.
pub(crate) fn judge(act: Act, info: &ElInfo, text: Option<&str>, option: Option<&str>, typed_here: bool) -> Verdict {
    if info.disabled {
        return Verdict { refuse: Some(format!("{} is disabled on the page.", named(info))), ask: None };
    }
    if info.kind == "file" {
        return Verdict {
            refuse: Some("This is a file picker: it would upload a file from this computer. LU does not do that for the agent; the user can take over the browser.".into()),
            ask: None,
        };
    }
    match act {
        Act::Type => {
            if !matches!(info.kind.as_str(), "text" | "textarea" | "editable") {
                return Verdict { refuse: Some(format!("{} is no text field. Use browser_click or browser_select.", named(info))), ask: None };
            }
            if info.secret {
                return Verdict { refuse: Some(SECRET_FIELD.into()), ask: None };
            }
            let text = text.unwrap_or("");
            if text.chars().count() > MAX_TYPED {
                return Verdict { refuse: Some(format!("That is more than {MAX_TYPED} characters for one field.")), ask: None };
            }
            if looks_like_card(text) || looks_like_iban(text) {
                return Verdict {
                    refuse: Some("The text looks like a card number or an IBAN. LU never types payment data; the user can take over the browser.".into()),
                    ask: None,
                };
            }
            let ask = info.form.as_ref().filter(|f| f.has_secret).map(|_| "This field belongs to a login form.".to_string());
            Verdict { refuse: None, ask }
        }
        Act::Select => {
            if info.kind != "select" {
                return Verdict { refuse: Some(format!("{} is no list to choose from. Use browser_click.", named(info))), ask: None };
            }
            let both = format!("{} {}", info.label, option.unwrap_or(""));
            let ask = sensitive_click(Some(&ElementInfo { role: "menuitem".into(), name: both, password: false }));
            Verdict { refuse: None, ask }
        }
        Act::Submit => submit_verdict(info),
        Act::Click => {
            // A button that sends its form is judged as sending that form.
            if info.submits {
                return submit_verdict(info);
            }
            match info.kind.as_str() {
                // Putting the cursor into a field sends nothing.
                "text" | "textarea" | "editable" => Verdict::default(),
                // A box to tick is judged by its words ("I agree to the terms").
                "checkbox" | "radio" | "select" => Verdict {
                    refuse: None,
                    ask: sensitive_click(Some(&ElementInfo { role: "checkbox".into(), name: info.label.clone(), password: false })),
                },
                _ => {
                    let by_words = sensitive_click(Some(&ElementInfo { role: "button".into(), name: info.label.clone(), password: false }));
                    let ask = by_words
                        .or_else(|| info.form.as_ref().filter(|f| f.has_secret).map(|_| "This button belongs to a login form.".to_string()))
                        .or_else(|| typed_here.then(|| "Text was typed on this page; this click may send it.".to_string()));
                    Verdict { refuse: None, ask }
                }
            }
        }
    }
}

/// Reads one element the way `plan` and `act` see it: label, kind, form,
/// whether it is secret, and the `key` that ties a plan to its action.
/// Defines `luInfo(el)` and `luVisible(el)`.
const ELEMENT_INFO_JS: &str = r#"
  const luText = (s, n) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const luVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
      if (e.getAttribute && e.getAttribute('aria-hidden') === 'true') return false;
    }
    return true;
  };
  const luKind = (el) => {
    const tag = el.tagName; const t = (el.getAttribute('type') || '').toLowerCase(); const role = (el.getAttribute('role') || '').toLowerCase();
    if (tag === 'INPUT') {
      if (/^(submit|button|reset|image)$/.test(t)) return 'button';
      if (t === 'checkbox' || t === 'radio' || t === 'file') return t;
      return 'text';
    }
    if (tag === 'TEXTAREA') return 'textarea';
    if (tag === 'SELECT') return 'select';
    if (el.isContentEditable) return 'editable';
    if (role === 'checkbox' || role === 'switch') return 'checkbox';
    if (role === 'radio') return 'radio';
    if (role === 'textbox' || role === 'searchbox') return 'editable';
    return 'button';
  };
  const luLabel = (el) => {
    const aria = el.getAttribute('aria-label'); if (aria && aria.trim()) return luText(aria, 80);
    const by = el.getAttribute('aria-labelledby');
    if (by) { const t = by.split(/\s+/).map((id) => { const x = document.getElementById(id); return x ? (x.innerText || x.textContent) : ''; }).join(' '); if (t.trim()) return luText(t, 80); }
    if (el.labels && el.labels.length) { const t = Array.from(el.labels).map((l) => l.innerText || l.textContent).join(' '); if (t.trim()) return luText(t, 80); }
    const tag = el.tagName; const t = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'INPUT' && /^(submit|button|reset)$/.test(t)) return luText(el.value || t, 80);
    if (tag === 'INPUT' && t === 'image') return luText(el.alt || el.title || '', 80);
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      const own = luText(el.innerText || el.textContent, 80); if (own) return own;
      const img = el.querySelector('img[alt]'); if (img && img.alt.trim()) return luText(img.alt, 80);
    }
    return luText(el.getAttribute('placeholder') || el.title || el.getAttribute('name') || '', 80);
  };
  const SECRET_HINT = /(card.?num|credit.?card|kreditkarte|karten.?nummer|\bcvc|\bcvv|\bcsc\b|security.?code|sicherheitscode|\biban|\bbic\b|routing|account.?num|kontonummer|expir|ablaufdatum|one.?time|\botp\b|\btan\b|\bpin\b|passw|passcode|kennwort|\bssn\b|social.?security)/i;
  const luSecret = (el, label) => {
    const t = (el.getAttribute('type') || '').toLowerCase();
    if (t === 'password') return true;
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (/(^|\s)cc-|one-time-code|current-password|new-password/.test(ac)) return true;
    return SECRET_HINT.test([el.getAttribute('name'), el.id, label, el.getAttribute('placeholder')].join(' '));
  };
  const luForm = (el) => {
    const f = el.form || (el.closest && el.closest('form'));
    if (!f) return null;
    let action = '';
    try { const u = new URL(f.getAttribute('action') || location.href, document.baseURI); action = u.host + u.pathname; } catch (e) {}
    const fields = Array.from(f.elements || []).filter((x) => x.tagName === 'INPUT' && !/^(hidden|submit|button|reset|image|checkbox|radio)$/i.test(x.type || ''));
    const search = (f.getAttribute('role') || '').toLowerCase() === 'search' || !!f.closest('[role=search]')
      || fields.some((x) => (x.type || '').toLowerCase() === 'search')
      || (fields.length === 1 && /^(q|query|search|s|k|p|keyword|keywords|term|suche)$/i.test(fields[0].name || ''));
    const hasSecret = Array.from(f.elements || []).some((x) => x.tagName === 'INPUT' && luSecret(x, ''));
    return { method: (f.getAttribute('method') || 'get').toLowerCase() === 'post' ? 'post' : 'get', action, search, hasSecret };
  };
  const luInfo = (el) => {
    const tag = el.tagName; const kind = luKind(el); const type = (el.getAttribute('type') || '').toLowerCase();
    const label = luLabel(el); const secret = luSecret(el, label); const form = luForm(el);
    const submits = !!form && ((tag === 'BUTTON' && (type || 'submit') === 'submit') || (tag === 'INPUT' && /^(submit|image)$/.test(type)));
    let value = '';
    if ((kind === 'text' || kind === 'textarea') && !secret) value = luText(el.value, 120);
    else if (kind === 'editable' && !secret) value = luText(el.innerText, 120);
    else if (kind === 'checkbox' || kind === 'radio') value = (el.checked || el.getAttribute('aria-checked') === 'true') ? 'checked' : 'not checked';
    else if (kind === 'select' && el.selectedIndex >= 0) value = luText(el.options[el.selectedIndex].text, 80);
    const options = kind === 'select' ? Array.from(el.options).slice(0, 30).map((o) => luText(o.text, 60)) : undefined;
    const disabled = !!el.disabled || el.getAttribute('aria-disabled') === 'true';
    const key = [location.href, tag, kind, type, label, el.getAttribute('name') || '', form ? form.method + ' ' + form.action : ''].join('\u0001');
    return { url: location.href, tag: tag.toLowerCase(), kind, type, label, value, options, submits, secret, disabled, form, key };
  };
"#;

/// The part of the snapshot script that numbers the controls. Expects
/// `KEY` and `ELEMENT_INFO_JS` in scope; answers `controls`.
pub(crate) fn controls_js(key: &str) -> String {
    format!(
        r##"{info}
  const SEL = 'button, input:not([type=hidden]), textarea, select, summary, [contenteditable=""], [contenteditable=true], [role=button], [role=checkbox], [role=switch], [role=radio], [role=tab], [role=menuitem], [role=option], [role=textbox], [role=searchbox], a[href^="#"], a[href^="javascript:" i], a:not([href])[onclick]';
  const luEls = []; const controls = [];
  for (const el of document.querySelectorAll(SEL)) {{
    if (luEls.length >= {max}) break;
    if (!luVisible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom < 0) continue;
    if (el.closest('[contenteditable=""] *, [contenteditable=true] *')) continue;
    luEls.push(el);
    const i = luInfo(el);
    controls.push({{ ref: 'E' + luEls.length, kind: i.kind, type: i.type, label: i.label, value: i.value, options: i.options, submits: i.submits, secret: i.secret, disabled: i.disabled, form: i.form ? (i.form.method + ' ' + i.form.action) : '' }});
  }}
  globalThis[{key}] = {{ url: location.href, els: luEls }};
"##,
        info = ELEMENT_INFO_JS,
        max = MAX_CONTROLS,
        key = serde_json::to_string(key).unwrap_or_default(),
    )
}

/// The element `E<n>` of the last snapshot, or an answer why it is gone.
fn lookup_js(key: &str, n: usize) -> String {
    format!(
        r#"const luS = globalThis[{key}];
  if (!luS || luS.url !== location.href) return JSON.stringify({{ gone: 'The page changed since the last snapshot. Take a new browser_snapshot.' }});
  const el = luS.els[{idx}];
  if (!el) return JSON.stringify({{ gone: 'E{n} is not in the last snapshot. Take a new browser_snapshot.' }});
  if (!el.isConnected) return JSON.stringify({{ gone: 'E{n} is no longer on the page. Take a new browser_snapshot.' }});"#,
        key = serde_json::to_string(key).unwrap_or_default(),
        idx = n.saturating_sub(1),
        n = n,
    )
}

/// Looks at `E<n>`: answers `luInfo` of it, or `{gone}`. Acts on nothing.
pub(crate) fn plan_script(key: &str, n: usize) -> String {
    format!("(() => {{ {info}\n  {lookup}\n  return JSON.stringify(luInfo(el));\n}})()", info = ELEMENT_INFO_JS, lookup = lookup_js(key, n))
}

/// Does the planned action on `E<n>`, after checking the element is still
/// the one the plan saw (`expect` is its key). Answers `{done}`, `{gone}`
/// or `{error}`.
pub(crate) fn act_script(key: &str, n: usize, expect: &str, act: Act, text: &str, option: &str) -> String {
    let body = match act {
        Act::Click => r#"if (el.focus) el.focus({ preventScroll: true });
  el.click();
  return JSON.stringify({ done: true });"#
            .to_string(),
        Act::Type => format!(
            r#"const luT = {text};
  el.focus();
  if (el.isContentEditable) {{
    document.execCommand('selectAll', false);
    document.execCommand('insertText', false, luT);
  }} else {{
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, luT);
    el.dispatchEvent(new Event('input', {{ bubbles: true }}));
    el.dispatchEvent(new Event('change', {{ bubbles: true }}));
  }}
  return JSON.stringify({{ done: true }});"#,
            text = serde_json::to_string(text).unwrap_or_default()
        ),
        Act::Select => format!(
            r#"const luW = {option}.trim().toLowerCase();
  const opts = Array.from(el.options || []);
  const o = opts.find((x) => x.text.trim().toLowerCase() === luW || x.value.toLowerCase() === luW) || opts.find((x) => x.text.toLowerCase().includes(luW));
  if (!o) return JSON.stringify({{ error: 'No option like that. The options are: ' + opts.slice(0, 30).map((x) => x.text.trim()).join(', ') }});
  el.focus();
  el.value = o.value;
  el.dispatchEvent(new Event('input', {{ bubbles: true }}));
  el.dispatchEvent(new Event('change', {{ bubbles: true }}));
  return JSON.stringify({{ done: true, chose: o.text.trim() }});"#,
            option = serde_json::to_string(option).unwrap_or_default()
        ),
        Act::Submit => r#"const f = el.form || el.closest('form');
  if (!f) return JSON.stringify({ error: 'The element is in no form.' });
  if (f.requestSubmit) f.requestSubmit(); else f.submit();
  return JSON.stringify({ done: true });"#
            .to_string(),
    };
    format!(
        "(() => {{ {info}\n  {lookup}\n  if (luInfo(el).key !== {expect}) return JSON.stringify({{ gone: 'E{n} changed since it was checked. Take a new browser_snapshot.' }});\n  el.scrollIntoView({{ block: 'center', inline: 'nearest' }});\n  {body}\n}})()",
        info = ELEMENT_INFO_JS,
        lookup = lookup_js(key, n),
        expect = serde_json::to_string(expect).unwrap_or_default(),
        n = n,
        body = body,
    )
}

/// `E12` (or `e12`, `12`) as 12.
pub(crate) fn element_number(raw: &str) -> Option<usize> {
    raw.trim().trim_start_matches(['E', 'e']).parse().ok().filter(|n: &usize| *n >= 1 && *n <= MAX_CONTROLS)
}

/// For messages: the action word.
pub(crate) fn act_word(act: Act) -> &'static str {
    act.word()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn el(kind: &str, label: &str) -> ElInfo {
        ElInfo { kind: kind.into(), label: label.into(), url: "https://example.com/".into(), ..Default::default() }
    }
    fn form(method: &str, search: bool, has_secret: bool) -> Option<FormInfo> {
        Some(FormInfo { method: method.into(), action: "example.com/send".into(), search, has_secret })
    }

    #[test]
    fn passwords_cards_and_one_time_codes_are_never_typed() {
        let mut pw = el("text", "Password");
        pw.secret = true;
        assert!(judge(Act::Type, &pw, Some("hunter2"), None, false).refuse.is_some());
        let name = el("text", "Name");
        for payment in ["4111 1111 1111 1111", "4111-1111-1111-1111", "my card is 5500005555555559", "DE89 3704 0044 0532 0130 00", "GB82WEST12345698765432"] {
            assert!(judge(Act::Type, &name, Some(payment), None, false).refuse.is_some(), "{payment} must be refused");
        }
        // Ordinary text with numbers passes.
        for fine in ["Order 12345", "call 030 1234567", "Berlin 10115", "ISBN 978-3-16-148410-0", "DE is a country code"] {
            assert_eq!(judge(Act::Type, &name, Some(fine), None, false), Verdict::default(), "{fine}");
        }
    }

    #[test]
    fn file_pickers_and_disabled_controls_are_refused() {
        assert!(judge(Act::Click, &el("file", "Upload"), None, None, false).refuse.is_some());
        let mut off = el("button", "Next");
        off.disabled = true;
        assert!(judge(Act::Click, &off, None, None, false).refuse.is_some());
        assert!(judge(Act::Type, &el("button", "Go"), Some("x"), None, false).refuse.is_some());
        assert!(judge(Act::Select, &el("text", "Size"), None, Some("L"), false).refuse.is_some());
    }

    #[test]
    fn sending_logging_in_buying_and_deleting_ask_first() {
        for label in ["Send", "Sign in", "Buy now", "Pay", "Delete account", "Place order", "Absenden", "Kaufen", "Löschen", "I agree"] {
            assert!(judge(Act::Click, &el("button", label), None, None, false).ask.is_some(), "{label} must ask");
        }
        assert!(judge(Act::Click, &el("button", ""), None, None, false).ask.is_some(), "a nameless button asks");
        assert!(judge(Act::Click, &el("checkbox", "I accept the terms"), None, None, false).ask.is_some());
        // A plain button on a page the agent typed nothing into does not.
        assert_eq!(judge(Act::Click, &el("button", "Show more"), None, None, false), Verdict::default());
        // After typing, any button may send it.
        assert!(judge(Act::Click, &el("button", "Show more"), None, None, true).ask.is_some());
    }

    #[test]
    fn a_form_is_submitted_only_after_a_yes_except_a_plain_search() {
        let mut field = el("text", "Customer name");
        field.form = form("post", false, false);
        assert!(judge(Act::Submit, &field, None, None, false).ask.unwrap().contains("sends the form"));
        field.form = form("get", false, false);
        assert!(judge(Act::Submit, &field, None, None, false).ask.is_some());
        field.form = form("post", false, true);
        assert!(judge(Act::Submit, &field, None, None, false).ask.unwrap().contains("login"));
        assert!(judge(Act::Type, &field, Some("me@example.com"), None, false).ask.is_some(), "typing into a login form asks");
        field.form = form("get", true, false);
        assert_eq!(judge(Act::Submit, &field, None, None, true), Verdict::default(), "a search is an address");
        let mut button = el("button", "Search");
        button.submits = true;
        button.form = form("get", true, false);
        assert_eq!(judge(Act::Click, &button, None, None, true), Verdict::default());
        button.form = form("post", false, false);
        assert!(judge(Act::Click, &button, None, None, false).ask.is_some(), "a submit button of a POST form asks");
        assert!(judge(Act::Submit, &el("text", "Loose field"), None, None, false).refuse.is_some());
    }

    #[test]
    fn the_scripts_are_single_expressions_that_check_before_they_act() {
        let key = "__lu_test";
        let plan = plan_script(key, 3);
        assert!(plan.starts_with("(() => {") && plan.ends_with("})()"));
        for verb in [".click(", "requestSubmit", "dispatchEvent", "execCommand", ".value ="] {
            assert!(!plan.contains(verb), "the plan script must not {verb}");
        }
        assert!(plan.contains("luS.els[2]"));
        for act in [Act::Click, Act::Type, Act::Select, Act::Submit] {
            let s = act_script(key, 3, "k\u{1}\"';</script>", act, "a\"b'c\\</script>\u{2028}", "x");
            assert!(s.starts_with("(() => {") && s.ends_with("})()"));
            // The check comes before the action.
            let check = s.find("luInfo(el).key !==").unwrap();
            let action = ["el.click()", "insertText", "el.value = o.value", "requestSubmit"].iter().filter_map(|v| s.find(v)).min().unwrap();
            assert!(check < action, "{act:?}: check first");
            // What the model typed arrives as one JSON string, not as code.
            assert!(!s.contains("a\"b'c"), "{act:?}: text is escaped");
        }
    }

    #[test]
    fn element_numbers_are_read_strictly() {
        assert_eq!(element_number("E3"), Some(3));
        assert_eq!(element_number(" e12 "), Some(12));
        assert_eq!(element_number("7"), Some(7));
        assert_eq!(element_number("E0"), None);
        assert_eq!(element_number("L3"), None);
        assert_eq!(element_number("E999"), None);
    }

    #[test]
    fn the_card_says_what_happens() {
        assert_eq!(describe(Act::Click, &el("button", "Search"), None, None), "Click \"Search\"");
        assert_eq!(describe(Act::Type, &el("text", "Query"), Some("tea"), None), "Type \"tea\" into \"Query\"");
        assert_eq!(describe(Act::Select, &el("select", "Size"), None, Some("L")), "Choose \"L\" in \"Size\"");
        assert_eq!(describe(Act::Click, &el("button", ""), None, None), "Click a button without a name");
    }
}
