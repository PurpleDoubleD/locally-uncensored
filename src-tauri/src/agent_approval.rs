//! Approval of the agent's commands, held in Rust (314, 27.11.2026).
//!
//! Without this module the three commands that run something on the user's
//! machine (`shell_execute`, `execute_code`, `shell_task_start`) run every
//! call the window sends. Whether the user was asked first is decided in
//! TypeScript alone (permission store, "Always allow" rules, the approval
//! card).
//!
//! With the setting on, those three commands run a call only when it carries
//! an approval this module issued for exactly that call: a random id, bound
//! by a SHA-256 fingerprint to the command, its arguments, its folder and its
//! chat, valid once and for ten minutes. [`redeem`] is the check, called by
//! the three commands before anything spawns.
//!
//! The window asks for an approval with `agent_approval_request`. The policy
//! lives here, in `agent-approval.json`: the terminal level (blocked, ask
//! first, run without asking), the same level per chat, and the "Always
//! allow" rules per folder or chat. Tightening it takes effect at once;
//! loosening it (a looser level, a new rule, the setting off) asks in a
//! window of the system, which a script in the WebView cannot click.
//!
//! Three positions:
//!
//! * `off`: no check at all, every call runs as before this module.
//! * `on`: an `ask` is answered by the app window (`agent_approval_decide`),
//!   that is the Approve button in the chat.
//! * `system`: an `ask` is answered in a system dialog that
//!   `agent_approval_request` shows itself; a decide from the window is
//!   refused.
//!
//! THE HONEST LIMIT. Position `on` closes the paths around the approval: a
//! code path that calls a command without going through the request gets no
//! approval and is refused. It does not protect against a window that has
//! been taken over, because that window can also answer its own `ask`. Only
//! position `system` together with the agent sandbox (agent_sandbox.rs)
//! holds against that. Even then a taken-over window can name a chat or a
//! folder whose level is "run without asking" or whose rules cover the
//! command, because Rust does not know which chat a call really comes from.
//!
//! Internal Rust callers (the phone path in commands/remote.rs) call the
//! unchecked inner functions and keep their own gate (the paired device's
//! `shell` right). They do not go through this module.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

// ─── Setting ───

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Off,
    On,
    System,
}

impl Mode {
    fn rank(self) -> u8 {
        match self {
            Mode::Off => 0,
            Mode::On => 1,
            Mode::System => 2,
        }
    }
}

/// Off until the Mac and Windows runs are done (Zentrale, 27.11.2026).
pub const DEFAULT_MODE: Mode = Mode::Off;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Auto,
    Confirm,
    Blocked,
}

impl Level {
    fn rank(self) -> u8 {
        match self {
            Level::Auto => 0,
            Level::Confirm => 1,
            Level::Blocked => 2,
        }
    }
    fn stricter(self, other: Level) -> Level {
        if other.rank() > self.rank() {
            other
        } else {
            self
        }
    }
    fn words(self) -> &'static str {
        match self {
            Level::Auto => "Auto",
            Level::Confirm => "Ask First",
            Level::Blocked => "Blocked",
        }
    }
}

/// Mirrors `MAX_RULES_PER_SCOPE` in stores/commandRulesStore.ts.
pub const MAX_RULES_PER_SCOPE: usize = 50;
/// A cap against a policy file nobody could read any more.
const MAX_CHATS: usize = 5000;
const MAX_SCOPES: usize = 2000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    /// The terminal level for every chat without its own.
    pub terminal: Level,
    /// conversation id → terminal level of that chat.
    #[serde(default)]
    pub chats: BTreeMap<String, Level>,
    /// scope (a folder path, or `chat:<conversation id>`) → "Always allow" rules.
    #[serde(default)]
    pub rules: BTreeMap<String, Vec<String>>,
}

impl Default for Policy {
    /// The same default as DEFAULT_PERMISSIONS.terminal in api/mcp/types.ts.
    fn default() -> Self {
        Self { terminal: Level::Confirm, chats: BTreeMap::new(), rules: BTreeMap::new() }
    }
}

impl Policy {
    /// The level that applies in one chat.
    pub fn level_for(&self, conversation: Option<&str>) -> Level {
        conversation.and_then(|c| self.chats.get(c).copied()).unwrap_or(self.terminal)
    }

    /// Trimmed, deduplicated, capped. What the window sends is never stored raw.
    fn cleaned(mut self) -> Policy {
        self.chats.retain(|k, _| !k.trim().is_empty());
        while self.chats.len() > MAX_CHATS {
            let first = self.chats.keys().next().cloned();
            if let Some(k) = first {
                self.chats.remove(&k);
            }
        }
        let mut rules = BTreeMap::new();
        for (scope, list) in self.rules {
            if scope.trim().is_empty() {
                continue;
            }
            let mut kept: Vec<String> = Vec::new();
            for r in list {
                let r = r.trim().to_string();
                if !r.is_empty() && !kept.contains(&r) {
                    kept.push(r);
                }
            }
            if kept.len() > MAX_RULES_PER_SCOPE {
                kept.drain(..kept.len() - MAX_RULES_PER_SCOPE);
            }
            if !kept.is_empty() && rules.len() < MAX_SCOPES {
                rules.insert(scope, kept);
            }
        }
        self.rules = rules;
        self
    }

    fn chat_keys<'a>(&'a self, other: &'a Policy) -> Vec<&'a String> {
        let mut keys: Vec<&String> = self.chats.keys().chain(other.chats.keys()).collect();
        keys.sort();
        keys.dedup();
        keys
    }

    /// What `next` gives a command that `self` did not, in words for the
    /// system dialog. Empty when `next` is as strict or stricter everywhere.
    pub fn loosened_by(&self, next: &Policy) -> Vec<String> {
        let mut out = Vec::new();
        if next.terminal.rank() < self.terminal.rank() {
            out.push(format!(
                "Terminal commands in every chat: {} becomes {}.",
                self.terminal.words(),
                next.terminal.words()
            ));
        }
        let mut chats = 0usize;
        for k in self.chat_keys(next) {
            let (a, b) = (self.level_for(Some(k)), next.level_for(Some(k)));
            if b.rank() < a.rank() {
                chats += 1;
                if chats <= 3 {
                    out.push(format!("Terminal commands in one chat: {} becomes {}.", a.words(), b.words()));
                }
            }
        }
        if chats > 3 {
            out.push(format!("And {} more chats.", chats - 3));
        }
        for (scope, list) in &next.rules {
            let old = self.rules.get(scope);
            for r in list {
                if old.is_none_or(|o| !o.contains(r)) {
                    out.push(format!("Always allow `{}` in {}.", short(r, 120), scope_words(scope)));
                }
            }
        }
        out
    }

    /// The part of `next` that only tightens: what is kept when the user
    /// declines the loosening. Levels take the stricter of the two, rules
    /// keep only what both have (a removal stays removed, an addition goes).
    pub fn strict_part(&self, next: &Policy) -> Policy {
        let terminal = self.terminal.stricter(next.terminal);
        let mut chats = BTreeMap::new();
        for k in self.chat_keys(next) {
            let (a, b) = (self.level_for(Some(k)), next.level_for(Some(k)));
            if b.rank() >= a.rank() {
                if let Some(l) = next.chats.get(k) {
                    chats.insert(k.clone(), *l);
                }
            } else {
                chats.insert(k.clone(), a);
            }
        }
        let mut rules = BTreeMap::new();
        for (scope, list) in &next.rules {
            if let Some(old) = self.rules.get(scope) {
                let kept: Vec<String> = list.iter().filter(|r| old.contains(r)).cloned().collect();
                if !kept.is_empty() {
                    rules.insert(scope.clone(), kept);
                }
            }
        }
        Policy { terminal, chats, rules }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Setting {
    pub mode: Mode,
    #[serde(default)]
    pub policy: Policy,
}

impl Default for Setting {
    fn default() -> Self {
        Self { mode: DEFAULT_MODE, policy: Policy::default() }
    }
}

const SETTING_FILE: &str = "agent-approval.json";

static SETTING: Mutex<Option<Setting>> = Mutex::new(None);

fn setting_path() -> PathBuf {
    crate::os_paths::data_dir().join(SETTING_FILE)
}

fn load_from(path: &Path) -> Setting {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Setting>(&b).ok())
        .map(|s| Setting { mode: s.mode, policy: s.policy.cleaned() })
        .unwrap_or_default()
}

fn save_to(path: &Path, s: &Setting) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| crate::os_error::english(&e))?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_vec_pretty(s).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| crate::os_error::english(&e))?;
    std::fs::rename(&tmp, path).map_err(|e| crate::os_error::english(&e))
}

/// The setting every check reads. Loaded from disk once, then kept.
pub fn current() -> Setting {
    let mut slot = SETTING.lock().unwrap_or_else(|p| p.into_inner());
    slot.get_or_insert_with(|| load_from(&setting_path())).clone()
}

#[cfg_attr(not(desktop), allow(dead_code))]
fn store(s: Setting) -> Result<(), String> {
    save_to(&setting_path(), &s)?;
    *SETTING.lock().unwrap_or_else(|p| p.into_inner()) = Some(s);
    Ok(())
}

// ─── The "Always allow" rules ───
//
// A line-for-line port of lib/agent-core/command-rules.ts (split, prefix
// match, every part of a chain covered). The shared fixture
// src/lib/agent-core/__tests__/command-rules-fixture.json is read by vitest
// AND by the tests below, so the two cannot drift apart unnoticed. The
// two-word program list of the TypeScript side is not here: it only shapes
// the rule LU suggests, and Rust never suggests one.

const EXACT_ONLY_PROGRAMS: &[&str] = &[
    "rm", "rmdir", "sudo", "su", "doas", "chmod", "chown", "dd", "mkfs", "curl", "wget", "sh", "bash", "zsh", "fish",
    "eval", "exec", "xargs", "env", "ssh", "scp", "rsync", "mv", "kill", "killall", "pkill", "osascript", "open",
    "powershell", "pwsh", "cmd", "reg", "shutdown", "reboot", "launchctl", "crontab",
];
const INTERPRETERS: &[&str] = &["python", "python3", "node", "ruby", "perl", "php", "deno", "bun"];
const INLINE_CODE_FLAGS: &[&str] = &["-c", "-e", "--eval", "-p", "--print", "-"];

/// JavaScript's `\s` and the set `String.prototype.trim` removes.
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}'
            | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
    )
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(js_space)
}

/// `splitCommandChain`: the parts of a chain, or None when the command has
/// substitution, redirection or a background job a rule must not cover.
pub fn split_command_chain(command: &str) -> Option<Vec<String>> {
    let s: Vec<char> = js_trim(command).chars().collect();
    let mut parts: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let at = |i: usize| s.get(i).copied();
    let mut i = 0;
    while i < s.len() {
        let ch = s[i];
        if let Some(q) = quote {
            if ch == '\\' && q == '"' && i + 1 < s.len() {
                cur.push(ch);
                cur.push(s[i + 1]);
                i += 2;
                continue;
            }
            if ch == q {
                quote = None;
            }
            if quote == Some('"') && ch == '$' && at(i + 1) == Some('(') {
                return None;
            }
            if quote == Some('"') && ch == '`' {
                return None;
            }
            cur.push(ch);
            i += 1;
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            cur.push(ch);
            i += 1;
            continue;
        }
        if ch == '\\' && i + 1 < s.len() {
            cur.push(ch);
            cur.push(s[i + 1]);
            i += 2;
            continue;
        }
        if ch == '`' {
            return None;
        }
        if (ch == '$' || ch == '<') && at(i + 1) == Some('(') {
            return None;
        }
        // An unquoted bracket is code (a subshell, a PowerShell subexpression).
        if ch == '(' || ch == ')' {
            return None;
        }
        if ch == '>' || ch == '<' {
            return None;
        }
        if ch == '&' && at(i + 1) == Some('&') {
            parts.push(std::mem::take(&mut cur));
            i += 2;
            continue;
        }
        if ch == '|' && at(i + 1) == Some('|') {
            parts.push(std::mem::take(&mut cur));
            i += 2;
            continue;
        }
        if ch == '&' {
            return None;
        }
        if ch == ';' || ch == '|' || ch == '\n' || ch == '\r' {
            parts.push(std::mem::take(&mut cur));
            i += 1;
            continue;
        }
        cur.push(ch);
        i += 1;
    }
    if quote.is_some() {
        return None;
    }
    parts.push(cur);
    let out: Vec<String> = parts.iter().map(|p| js_trim(p).to_string()).filter(|p| !p.is_empty()).collect();
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn words(part: &str) -> Vec<&str> {
    js_trim(part).split(js_space).filter(|w| !w.is_empty()).collect()
}

fn has_env_prefix(part: &str) -> bool {
    let mut chars = js_trim(part).chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    for c in chars {
        if c == '=' {
            return true;
        }
        if !(c.is_ascii_alphanumeric() || c == '_') {
            return false;
        }
    }
    false
}

/// `program` in command-rules.ts (3.1.6): the last path segment, either slash,
/// without a Windows ending, and a version stripped back to a listed name
/// (`powershell.exe` → powershell, `python3.12` → python3, `bash5` → bash).
fn program(w: &str) -> String {
    let last = w.rsplit(['/', '\\']).next().unwrap_or(w).to_lowercase();
    let mut name = last.as_str();
    for ext in [".exe", ".com", ".cmd", ".bat"] {
        if let Some(stem) = name.strip_suffix(ext) {
            name = stem;
            break;
        }
    }
    let listed = |n: &str| EXACT_ONLY_PROGRAMS.contains(&n) || INTERPRETERS.contains(&n);
    if listed(name) {
        return name.to_string();
    }
    // `.[0-9.]*$` first (python3.12 → python3), then `[0-9.]+$` (bash5 → bash).
    let version = |t: &str| t.chars().all(|c| c.is_ascii_digit() || c == '.');
    let dotted = name.match_indices('.').map(|(i, _)| i).find(|&i| version(&name[i + 1..])).map_or(name, |i| &name[..i]);
    let bare = name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.');
    for base in [dotted, bare] {
        if !base.is_empty() && listed(base) {
            return base.to_string();
        }
    }
    name.to_string()
}

fn part_matches(part: &str, rule: &str) -> bool {
    let p = words(part);
    let r = words(rule);
    if r.is_empty() || p.len() < r.len() {
        return false;
    }
    if has_env_prefix(part) {
        return false;
    }
    let prog = program(p[0]);
    if EXACT_ONLY_PROGRAMS.contains(&prog.as_str()) {
        return p.join(" ") == r.join(" ");
    }
    if INTERPRETERS.contains(&prog.as_str()) && INLINE_CODE_FLAGS.contains(&p.get(1).copied().unwrap_or("")) {
        return false;
    }
    for i in 0..r.len() {
        let (a, b) = if i == 0 { (program(p[i]), program(r[i])) } else { (p[i].to_string(), r[i].to_string()) };
        if a != b {
            return false;
        }
    }
    true
}

/// `commandAllowedByRules`: every part of the command is covered by a rule.
pub fn command_allowed_by_rules(command: &str, rules: &[String]) -> bool {
    if rules.is_empty() {
        return false;
    }
    let Some(parts) = split_command_chain(command) else { return false };
    parts.iter().all(|part| rules.iter().any(|rule| part_matches(part, rule)))
}

// ─── A request ───

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// `shell_execute`
    Shell,
    /// `execute_code`
    Code,
    /// `shell_task_start`
    Task,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(desktop), allow(dead_code))]
pub struct ApprovalRequest {
    pub kind: Option<Kind>,
    /// The agent tool that asks, for the dialog and the log. Never trusted for the decision.
    pub tool: Option<String>,
    pub command: Option<String>,
    pub code: Option<String>,
    pub args: Option<Vec<String>>,
    pub cwd: Option<String>,
    pub shell: Option<String>,
    pub stdin: Option<String>,
    pub chat_id: Option<String>,
    pub working_directory: Option<String>,
    pub call_id: Option<String>,
    /// The chat whose level applies.
    pub conversation_id: Option<String>,
    /// Where the chat's "Always allow" rules live (stores/commandRulesStore.ts ruleScope).
    pub scope: Option<String>,
}

/// What a call is bound to. The same struct is built from the request and,
/// later, from the real call, and both are hashed the same way.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Fingerprint {
    kind: Option<Kind>,
    text: String,
    args: Option<Vec<String>>,
    cwd: Option<String>,
    shell: Option<String>,
    stdin: Option<String>,
    chat_id: Option<String>,
    working_directory: Option<String>,
    call_id: Option<String>,
}

impl Fingerprint {
    #[allow(clippy::too_many_arguments)]
    pub fn shell(
        command: &str,
        args: Option<&Vec<String>>,
        cwd: Option<&String>,
        shell: Option<&String>,
        stdin: Option<&String>,
        chat_id: Option<&String>,
        working_directory: Option<&String>,
        call_id: Option<&String>,
    ) -> Self {
        Self {
            kind: Some(Kind::Shell),
            text: command.to_string(),
            args: args.cloned(),
            cwd: cwd.cloned(),
            shell: shell.cloned(),
            stdin: stdin.cloned(),
            chat_id: chat_id.cloned(),
            working_directory: working_directory.cloned(),
            call_id: call_id.cloned(),
        }
    }

    pub fn code(code: &str, chat_id: Option<&String>, working_directory: Option<&String>, call_id: Option<&String>) -> Self {
        Self {
            kind: Some(Kind::Code),
            text: code.to_string(),
            chat_id: chat_id.cloned(),
            working_directory: working_directory.cloned(),
            call_id: call_id.cloned(),
            ..Default::default()
        }
    }

    pub fn task(
        command: &str,
        cwd: Option<&String>,
        shell: Option<&String>,
        chat_id: Option<&String>,
        working_directory: Option<&String>,
    ) -> Self {
        Self {
            kind: Some(Kind::Task),
            text: command.to_string(),
            cwd: cwd.cloned(),
            shell: shell.cloned(),
            chat_id: chat_id.cloned(),
            working_directory: working_directory.cloned(),
            ..Default::default()
        }
    }

    /// The fingerprint of what the request says will run. Fields a command
    /// does not take are left out, as the command leaves them out.
    #[cfg_attr(not(desktop), allow(dead_code))]
    fn of_request(r: &ApprovalRequest) -> Option<Self> {
        let text = |t: &Option<String>| t.as_deref().filter(|t| !t.trim().is_empty()).map(str::to_string);
        Some(match r.kind? {
            Kind::Shell => Self::shell(
                &text(&r.command)?,
                r.args.as_ref(),
                r.cwd.as_ref(),
                r.shell.as_ref(),
                r.stdin.as_ref(),
                r.chat_id.as_ref(),
                r.working_directory.as_ref(),
                r.call_id.as_ref(),
            ),
            Kind::Code => Self::code(&text(&r.code)?, r.chat_id.as_ref(), r.working_directory.as_ref(), r.call_id.as_ref()),
            Kind::Task => Self::task(
                &text(&r.command)?,
                r.cwd.as_ref(),
                r.shell.as_ref(),
                r.chat_id.as_ref(),
                r.working_directory.as_ref(),
            ),
        })
    }

    pub fn digest(&self) -> String {
        let body = serde_json::to_vec(self).unwrap_or_default();
        let hash = Sha256::digest(&body);
        hash.iter().map(|b| format!("{b:02x}")).collect()
    }
}

/// What the policy says about one request, before anyone is asked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Blocked,
    Auto,
    Rule,
    Ask,
}

/// Rules count only where they were made: a folder scope only for a call in
/// that folder, a chat scope only for that chat.
fn scope_fits(scope: &str, r: &ApprovalRequest) -> bool {
    if let Some(chat) = scope.strip_prefix("chat:") {
        return r.conversation_id.as_deref() == Some(chat);
    }
    r.working_directory.as_deref() == Some(scope)
}

/// The verdict of the policy for one request.
///
/// In position `system` only what is not tied to a chat counts: the global
/// terminal level and the rules of a folder (a folder rule covers a command
/// only when it really runs in that folder, which the fingerprint binds).
/// Levels and rules of single chats stay stored and count again in position
/// `on`. Rust cannot know which chat a call really comes from, and this
/// position is meant to hold against a taken-over window, which could name
/// any chat.
pub fn evaluate(mode: Mode, policy: &Policy, r: &ApprovalRequest) -> Verdict {
    let global_only = mode == Mode::System;
    let level = if global_only { policy.terminal } else { policy.level_for(r.conversation_id.as_deref()) };
    match level {
        Level::Blocked => Verdict::Blocked,
        Level::Auto => Verdict::Auto,
        Level::Confirm => {
            let shellish = matches!(r.kind, Some(Kind::Shell) | Some(Kind::Task));
            let covered = shellish
                && r.scope.as_deref().is_some_and(|scope| {
                    !(global_only && scope.starts_with("chat:"))
                        && scope_fits(scope, r)
                        && plain_call(r)
                        && r.command.as_deref().is_some_and(|c| {
                            command_allowed_by_rules(c, policy.rules.get(scope).map(Vec::as_slice).unwrap_or(&[]))
                        })
                });
            if covered {
                Verdict::Rule
            } else {
                Verdict::Ask
            }
        }
    }
}

/// A rule covers a command only when the command is the whole call (3.1.6):
/// no other shell than the default one, no extra arguments, no input on
/// stdin. Each of those changes what runs while the rule matched only the
/// command text, so such a call asks again.
pub fn plain_call(r: &ApprovalRequest) -> bool {
    let default = crate::commands::shell::default_shell(cfg!(target_os = "windows"));
    let shell_plain = r
        .shell
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none_or(|s| s.eq_ignore_ascii_case(default) || s.eq_ignore_ascii_case(&format!("{default}.exe")));
    shell_plain && r.args.as_ref().is_none_or(|a| a.is_empty()) && r.stdin.as_deref().is_none_or(str::is_empty)
}

// ─── Approvals issued ───

/// How long an approval stays good after it was given.
pub const VALID_FOR: Duration = Duration::from_secs(10 * 60);
const MAX_GRANTS: usize = 2000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Pending,
    Granted,
    Denied,
    Used,
}

#[derive(Clone, Debug)]
struct Grant {
    fingerprint: String,
    state: State,
    /// When it was issued, or when it was granted.
    at: Instant,
}

pub const NO_APPROVAL: &str = "Not run: LU's approval guard is on, and this call carried no approval. The command runs only after it was approved for exactly this call. Tell the user it was not run.";
pub const UNKNOWN_APPROVAL: &str = "Not run: the approval this call carried is unknown to LU. Tell the user it was not run.";
pub const USED_APPROVAL: &str = "Not run: this approval was already used. Each approval runs one command once. Tell the user it was not run.";
pub const EXPIRED_APPROVAL: &str = "Not run: the approval for this command is older than 10 minutes and has expired. Tell the user it was not run.";
pub const NOT_GRANTED: &str = "Not run: this command was not approved. Tell the user it was not run.";
pub const OTHER_COMMAND: &str = "Not run: the approval was given for a different command, folder or chat than this call. Tell the user it was not run.";
pub const BLOCKED_NOTE: &str = "Blocked: terminal commands are off for this chat (Settings > Agent > Agent Permissions). Do not try it another way. Tell the user it was not run.";
pub const DENIED_NOTE: &str = "Not run: the user said no in the system dialog. Do not try it again or another way. Tell the user it was not run.";
#[cfg_attr(not(desktop), allow(dead_code))]
const SYSTEM_ANSWERS: &str = "In this setting only the system dialog answers an approval, not the app window.";
#[cfg_attr(not(desktop), allow(dead_code))]
const GUARD_OFF: &str = "The approval guard is off.";

#[derive(Default)]
pub struct Grants {
    map: HashMap<String, Grant>,
}

impl Grants {
    fn purge(&mut self, now: Instant) {
        self.map.retain(|_, g| now.duration_since(g.at) < VALID_FOR * 2);
        if self.map.len() > MAX_GRANTS {
            let mut by_age: Vec<(String, Instant)> = self.map.iter().map(|(k, g)| (k.clone(), g.at)).collect();
            by_age.sort_by_key(|(_, at)| *at);
            for (k, _) in by_age.into_iter().take(self.map.len() - MAX_GRANTS) {
                self.map.remove(&k);
            }
        }
    }

    fn issue(&mut self, fingerprint: String, granted: bool, now: Instant) -> String {
        self.purge(now);
        let id = uuid::Uuid::new_v4().simple().to_string();
        let state = if granted { State::Granted } else { State::Pending };
        self.map.insert(id.clone(), Grant { fingerprint, state, at: now });
        id
    }

    /// The window's answer to an `ask`. Only a pending approval takes one.
    fn decide(&mut self, id: &str, approve: bool, now: Instant) -> Result<(), String> {
        self.purge(now);
        match self.map.get_mut(id) {
            Some(g) if g.state == State::Pending && now.duration_since(g.at) < VALID_FOR => {
                g.state = if approve { State::Granted } else { State::Denied };
                g.at = now;
                Ok(())
            }
            _ => Err("This approval is unknown, expired or already answered.".into()),
        }
    }

    /// The check before a spawn: there, granted, fresh, unused, for this call.
    /// Used up by the check, also when the fingerprint does not match: a
    /// mismatch means something is off, and the approval is not kept for a
    /// second try.
    fn redeem(&mut self, id: Option<&str>, fp: &Fingerprint, now: Instant) -> Result<(), String> {
        let Some(id) = id.filter(|i| !i.is_empty()) else { return Err(NO_APPROVAL.into()) };
        let Some(g) = self.map.get_mut(id) else { return Err(UNKNOWN_APPROVAL.into()) };
        match g.state {
            State::Used => return Err(USED_APPROVAL.into()),
            State::Pending | State::Denied => return Err(NOT_GRANTED.into()),
            State::Granted => {}
        }
        if now.duration_since(g.at) >= VALID_FOR {
            self.map.remove(id);
            return Err(EXPIRED_APPROVAL.into());
        }
        g.state = State::Used;
        if g.fingerprint != fp.digest() {
            return Err(OTHER_COMMAND.into());
        }
        Ok(())
    }

    #[cfg_attr(not(desktop), allow(dead_code))]
    fn clear(&mut self) {
        self.map.clear();
    }
}

static GRANTS: Mutex<Option<Grants>> = Mutex::new(None);

fn with_grants<T>(f: impl FnOnce(&mut Grants) -> T) -> T {
    let mut slot = GRANTS.lock().unwrap_or_else(|p| p.into_inner());
    f(slot.get_or_insert_with(Grants::default))
}

/// The check `shell_execute`, `execute_code` and `shell_task_start` run
/// before they spawn anything. With the setting off it says yes to every
/// call, so nothing changes for anyone who did not switch it on.
pub fn redeem(approval_id: Option<&str>, fp: &Fingerprint) -> Result<(), String> {
    redeem_in(current().mode, approval_id, fp)
}

fn redeem_in(mode: Mode, approval_id: Option<&str>, fp: &Fingerprint) -> Result<(), String> {
    if mode == Mode::Off {
        return Ok(());
    }
    with_grants(|g| g.redeem(approval_id, fp, Instant::now()))
}

// ─── What the window sees ───

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub mode: Mode,
    pub policy: Policy,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    Granted,
    Ask,
    Blocked,
    Denied,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub decision: Decision,
    /// The approval to send with the command. None when nothing may run, or
    /// when the setting is off and nothing needs one.
    pub id: Option<String>,
    /// Who decided: `off`, `auto`, `rule`, `policy`, `app`, `system`.
    pub by: &'static str,
    /// The sentence for the model and the user when nothing runs.
    pub reason: Option<String>,
    pub mode: Mode,
}

fn shorten(text: &str, max: usize) -> String {
    let total = text.chars().count();
    if total <= max {
        return text.to_string();
    }
    let head: String = text.chars().take(max).collect();
    format!("{head}\n[cut here: {total} characters in all]")
}

fn short(text: &str, max: usize) -> String {
    let total = text.chars().count();
    if total <= max {
        return text.to_string();
    }
    format!("{}…", text.chars().take(max).collect::<String>())
}

fn scope_words(scope: &str) -> String {
    if scope.starts_with("chat:") {
        "one chat's own folder".to_string()
    } else {
        format!("the folder {}", short(scope, 160))
    }
}

/// Title and text of the system dialog for one request. Long commands are cut
/// and say how long they were.
#[cfg_attr(not(desktop), allow(dead_code))]
pub fn dialog_text(r: &ApprovalRequest) -> (String, String) {
    let (what, text) = match r.kind {
        Some(Kind::Code) => ("Python code", r.code.clone().unwrap_or_default()),
        Some(Kind::Task) => ("a background command", r.command.clone().unwrap_or_default()),
        _ => ("a terminal command", r.command.clone().unwrap_or_default()),
    };
    let mut body = format!("The agent in LU wants to run {what}:\n\n{}", shorten(&text, 600));
    if let Some(args) = r.args.as_ref().filter(|a| !a.is_empty()) {
        body.push_str(&format!("\n\nArguments: {}", shorten(&args.join(" "), 200)));
    }
    if let Some(stdin) = r.stdin.as_ref().filter(|s| !s.is_empty()) {
        body.push_str(&format!("\n\nInput: {}", shorten(stdin, 300)));
    }
    if let Some(shell) = r.shell.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        body.push_str(&format!("\n\nShell: {}", short(shell, 60)));
    }
    let folder = r
        .cwd
        .as_deref()
        .filter(|c| !c.trim().is_empty())
        .or(r.working_directory.as_deref())
        .map(|f| short(f, 200))
        .unwrap_or_else(|| "the chat's own folder".to_string());
    body.push_str(&format!("\n\nFolder: {folder}"));
    if let Some(tool) = r.tool.as_deref().filter(|t| !t.is_empty() && *t != "shell_execute") {
        body.push_str(&format!("\nTool: {}", short(tool, 60)));
    }
    ("Run this agent command?".to_string(), body)
}

pub const ONLY_MAIN_WINDOW: &str = "Only LU's main window may ask for or change approvals of agent commands.";

/// Approvals belong to the main window alone. The onboarding window and any
/// later window (a preview, a pop-out) have nothing to ask or change here,
/// so a script in one of them cannot get or answer an approval. The label is
/// the one Tauri gives the calling window, not something the call says.
#[cfg_attr(not(desktop), allow(dead_code))]
pub fn only_main_window(label: &str) -> Result<(), String> {
    if label == crate::onboarding_window::MAIN {
        Ok(())
    } else {
        Err(ONLY_MAIN_WINDOW.into())
    }
}

#[cfg(desktop)]
static DIALOG: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A yes or no in a window of the system, one at a time.
#[cfg(desktop)]
async fn system_yes(title: &str, body: &str, yes: &str, no: &str) -> bool {
    let _one = DIALOG.lock().await;
    let answer = rfd::AsyncMessageDialog::new()
        .set_level(rfd::MessageLevel::Warning)
        .set_title(title)
        .set_description(body)
        .set_buttons(rfd::MessageButtons::OkCancelCustom(yes.to_string(), no.to_string()))
        .show()
        .await;
    matches!(&answer, rfd::MessageDialogResult::Ok)
        || matches!(&answer, rfd::MessageDialogResult::Custom(label) if label == yes)
}

/// The user opens a terminal of their own (commands/pty.rs). With the guard
/// off nothing changes. With it on, in either position, a window of the
/// system asks: a shell answers no approval for what is typed into it, so a
/// script in the WebView must not be able to open one.
#[cfg(desktop)]
pub(crate) async fn allow_terminal(folder: &Path) -> Result<(), String> {
    if current().mode == Mode::Off {
        return Ok(());
    }
    if let Some(why) = crate::agent_sandbox::ask_window_missing() {
        return Err(format!("Not opened: {why}"));
    }
    let body = format!(
        "LU wants to open a terminal in:\n\n{}\n\nCommands typed there run without LU's approval. Allow it only if you just started a terminal in LU.",
        shorten(&folder.display().to_string(), 300)
    );
    if system_yes("Open a terminal?", &body, "Open", "Don't open").await {
        Ok(())
    } else {
        Err("The terminal was not opened.".into())
    }
}

#[cfg(desktop)]
fn status() -> Status {
    let s = current();
    Status { mode: s.mode, policy: s.policy }
}

#[cfg(desktop)]
#[tauri::command]
pub async fn agent_approval_status() -> Status {
    status()
}

/// Switch the guard. Stricter (off → on → system) at once; looser asks in a
/// window of the system. Coming from `off`, `seed` becomes the policy: the
/// levels and rules the app had until now, so switching on changes nothing
/// the user set.
#[cfg(desktop)]
#[tauri::command]
pub async fn agent_approval_set_mode(window: tauri::WebviewWindow, mode: Mode, seed: Option<Policy>) -> Result<Status, String> {
    only_main_window(window.label())?;
    let now = current();
    if mode == now.mode {
        return Ok(status());
    }
    // Linux without zenity has no window to ask in (Linux run 27.11.2026):
    // loosening would count as a silent no, and `system` would refuse every
    // command without a word.
    let asks = mode.rank() < now.mode.rank() || mode == Mode::System;
    if let Some(why) = crate::agent_sandbox::ask_window_missing().filter(|_| asks) {
        return Err(why);
    }
    if mode.rank() < now.mode.rank() {
        let body = match mode {
            Mode::Off => "Agent commands will run without an approval from LU's Rust side. The app window alone decides again whether you are asked.",
            _ => "The Approve button in the chat answers approvals again, instead of a system dialog. A script in a taken-over app window could then answer them too.",
        };
        if !system_yes("Loosen the approval guard?", body, "Loosen", "Cancel").await {
            return Ok(status());
        }
    }
    let policy = match (now.mode, seed) {
        (Mode::Off, Some(seed)) => seed.cleaned(),
        _ => now.policy,
    };
    with_grants(Grants::clear);
    store(Setting { mode, policy })?;
    Ok(status())
}

/// Replace the policy. What only tightens is stored at once. What loosens
/// asks in a window of the system; a no keeps only the tightening part.
#[cfg(desktop)]
#[tauri::command]
pub async fn agent_approval_set_policy(window: tauri::WebviewWindow, policy: Policy) -> Result<Status, String> {
    only_main_window(window.label())?;
    let now = current();
    if now.mode == Mode::Off {
        return Err(GUARD_OFF.into());
    }
    let next = policy.cleaned();
    let looser = now.policy.loosened_by(&next);
    let chosen = if looser.is_empty() {
        next
    } else {
        if let Some(why) = crate::agent_sandbox::ask_window_missing() {
            return Err(why);
        }
        let mut body = String::from("This gives the agent's commands more than before:\n\n");
        for line in looser.iter().take(8) {
            body.push_str("• ");
            body.push_str(line);
            body.push('\n');
        }
        if system_yes("Allow more without asking?", body.trim_end(), "Allow", "Cancel").await {
            next
        } else {
            now.policy.strict_part(&next)
        }
    };
    // The mode may have changed while the dialog was open.
    let mode = current().mode;
    store(Setting { mode, policy: chosen })?;
    Ok(status())
}

/// Ask for an approval for one call. `granted` carries the id to send with
/// the command; `ask` waits for `agent_approval_decide` (position `on`); in
/// position `system` this shows the system dialog itself and answers
/// `granted` or `denied`.
#[cfg(desktop)]
#[tauri::command]
pub async fn agent_approval_request(window: tauri::WebviewWindow, request: ApprovalRequest) -> Result<Answer, String> {
    only_main_window(window.label())?;
    let s = current();
    let answer = |decision, id, by, reason: Option<&str>| Answer { decision, id, by, reason: reason.map(str::to_string), mode: s.mode };
    if s.mode == Mode::Off {
        return Ok(answer(Decision::Granted, None, "off", None));
    }
    let Some(fp) = Fingerprint::of_request(&request) else {
        return Err("An approval needs a kind and a non-empty command or code.".into());
    };
    let digest = fp.digest();
    let now = Instant::now();
    Ok(match evaluate(s.mode, &s.policy, &request) {
        Verdict::Blocked => answer(Decision::Blocked, None, "policy", Some(BLOCKED_NOTE)),
        Verdict::Auto => answer(Decision::Granted, Some(with_grants(|g| g.issue(digest, true, now))), "auto", None),
        Verdict::Rule => answer(Decision::Granted, Some(with_grants(|g| g.issue(digest, true, now))), "rule", None),
        Verdict::Ask if s.mode == Mode::On => {
            answer(Decision::Ask, Some(with_grants(|g| g.issue(digest, false, now))), "policy", None)
        }
        Verdict::Ask => {
            if let Some(why) = crate::agent_sandbox::ask_window_missing() {
                return Err(format!("Not run: {why}"));
            }
            let (title, body) = dialog_text(&request);
            let yes = system_yes(&title, &body, "Run", "Don't run").await;
            // The user may have switched the guard while the dialog was open.
            if current().mode != Mode::System {
                return Err("The approval guard changed while the dialog was open. Nothing ran.".into());
            }
            if yes {
                answer(Decision::Granted, Some(with_grants(|g| g.issue(digest, true, Instant::now()))), "system", None)
            } else {
                answer(Decision::Denied, None, "system", Some(DENIED_NOTE))
            }
        }
    })
}

/// The app window's answer to an `ask` (the Approve or Reject button).
/// Refused in position `system`, where only the system dialog answers.
#[cfg(desktop)]
#[tauri::command]
pub async fn agent_approval_decide(window: tauri::WebviewWindow, id: String, approve: bool) -> Result<Answer, String> {
    only_main_window(window.label())?;
    let mode = current().mode;
    match mode {
        Mode::Off => return Err(GUARD_OFF.into()),
        Mode::System => return Err(SYSTEM_ANSWERS.into()),
        Mode::On => {}
    }
    with_grants(|g| g.decide(&id, approve, Instant::now()))?;
    Ok(Answer {
        decision: if approve { Decision::Granted } else { Decision::Denied },
        id: approve.then_some(id),
        by: "app",
        reason: (!approve).then(|| NOT_GRANTED.to_string()),
        mode,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(kind: Kind, command: &str) -> ApprovalRequest {
        ApprovalRequest {
            kind: Some(kind),
            command: Some(command.into()),
            conversation_id: Some("c1".into()),
            chat_id: Some("c1-slug".into()),
            ..Default::default()
        }
    }

    fn fp(command: &str) -> Fingerprint {
        Fingerprint::of_request(&req(Kind::Shell, command)).unwrap()
    }

    // ── The shared fixture: TS and Rust read the same cases ──

    #[derive(Deserialize)]
    struct SplitCase {
        command: String,
        parts: Option<Vec<String>>,
    }
    #[derive(Deserialize)]
    struct AllowedCase {
        command: String,
        rules: Vec<String>,
        allowed: bool,
    }
    #[derive(Deserialize)]
    struct Fixture {
        split: Vec<SplitCase>,
        allowed: Vec<AllowedCase>,
    }

    const FIXTURE: &str = include_str!("../../src/lib/agent-core/__tests__/command-rules-fixture.json");

    #[test]
    fn the_rule_matcher_answers_the_shared_fixture_like_typescript() {
        let f: Fixture = serde_json::from_str(FIXTURE).expect("fixture parses");
        assert!(f.split.len() >= 20 && f.allowed.len() >= 30, "the fixture is the real list");
        for c in &f.split {
            assert_eq!(split_command_chain(&c.command), c.parts, "split {:?}", c.command);
        }
        for c in &f.allowed {
            assert_eq!(command_allowed_by_rules(&c.command, &c.rules), c.allowed, "{:?} under {:?}", c.command, c.rules);
        }
    }

    #[test]
    fn the_program_lists_are_the_typescript_ones() {
        let ts = include_str!("../../src/lib/agent-core/command-rules.ts");
        for (name, list) in [("EXACT_ONLY_PROGRAMS", EXACT_ONLY_PROGRAMS), ("INTERPRETERS", INTERPRETERS), ("INLINE_CODE_FLAGS", INLINE_CODE_FLAGS)] {
            let start = ts.find(&format!("const {name} = new Set([")).expect(name);
            let rest = &ts[start..];
            let body = &rest[rest.find('[').unwrap() + 1..rest.find("])").unwrap()];
            let mut words: Vec<String> = body.split(',').map(|w| w.trim().trim_matches('\'').to_string()).filter(|w| !w.is_empty()).collect();
            let mut ours: Vec<String> = list.iter().map(|w| w.to_string()).collect();
            words.sort();
            ours.sort();
            assert_eq!(words, ours, "{name}");
        }
    }

    // ── The approval itself ──

    #[test]
    fn with_the_setting_off_every_call_runs_as_before() {
        assert_eq!(redeem_in(Mode::Off, None, &fp("ls")), Ok(()));
        assert_eq!(redeem_in(Mode::Off, Some("anything"), &fp("rm -rf /")), Ok(()));
    }

    #[test]
    fn a_missing_approval_is_refused() {
        let mut g = Grants::default();
        let now = Instant::now();
        assert_eq!(g.redeem(None, &fp("ls"), now), Err(NO_APPROVAL.to_string()));
        assert_eq!(g.redeem(Some(""), &fp("ls"), now), Err(NO_APPROVAL.to_string()));
        assert_eq!(g.redeem(Some("made-up"), &fp("ls"), now), Err(UNKNOWN_APPROVAL.to_string()));
    }

    #[test]
    fn an_approval_runs_its_command_once() {
        let mut g = Grants::default();
        let now = Instant::now();
        let id = g.issue(fp("npm test").digest(), true, now);
        assert_eq!(g.redeem(Some(&id), &fp("npm test"), now), Ok(()));
        assert_eq!(g.redeem(Some(&id), &fp("npm test"), now), Err(USED_APPROVAL.to_string()));
    }

    #[test]
    fn an_approval_for_another_command_is_refused_and_burnt() {
        let mut g = Grants::default();
        let now = Instant::now();
        let id = g.issue(fp("npm test").digest(), true, now);
        assert_eq!(g.redeem(Some(&id), &fp("npm test && rm -rf ~"), now), Err(OTHER_COMMAND.to_string()));
        assert_eq!(g.redeem(Some(&id), &fp("npm test"), now), Err(USED_APPROVAL.to_string()));
    }

    #[test]
    fn the_fingerprint_binds_folder_chat_and_kind() {
        let base = req(Kind::Shell, "ls");
        let d = |r: &ApprovalRequest| Fingerprint::of_request(r).unwrap().digest();
        let mut other = base.clone();
        other.cwd = Some("/elsewhere".into());
        assert_ne!(d(&base), d(&other));
        let mut other = base.clone();
        other.chat_id = Some("c2-slug".into());
        assert_ne!(d(&base), d(&other));
        let mut other = base.clone();
        other.working_directory = Some("/Users/u/project".into());
        assert_ne!(d(&base), d(&other));
        assert_ne!(d(&base), d(&req(Kind::Task, "ls")));
        // The conversation and the scope pick the policy, they are not the call.
        let mut same = base.clone();
        same.conversation_id = Some("c9".into());
        same.scope = Some("chat:c9".into());
        assert_eq!(d(&base), d(&same));
    }

    #[test]
    fn the_request_and_the_real_call_hash_alike() {
        let mut r = req(Kind::Shell, "git status");
        r.args = Some(vec!["-s".into()]);
        r.cwd = Some("sub".into());
        r.call_id = Some("call-1".into());
        let real = Fingerprint::shell(
            "git status",
            Some(&vec!["-s".to_string()]),
            Some(&"sub".to_string()),
            None,
            None,
            Some(&"c1-slug".to_string()),
            None,
            Some(&"call-1".to_string()),
        );
        assert_eq!(Fingerprint::of_request(&r).unwrap().digest(), real.digest());

        let mut c = req(Kind::Code, "");
        c.code = Some("print(1)".into());
        c.cwd = Some("ignored for code".into());
        let real = Fingerprint::code("print(1)", Some(&"c1-slug".to_string()), None, None);
        assert_eq!(Fingerprint::of_request(&c).unwrap().digest(), real.digest());

        let mut t = req(Kind::Task, "npm run dev");
        t.call_id = Some("ignored for a task".into());
        let real = Fingerprint::task("npm run dev", None, None, Some(&"c1-slug".to_string()), None);
        assert_eq!(Fingerprint::of_request(&t).unwrap().digest(), real.digest());
    }

    #[test]
    fn an_expired_approval_is_refused() {
        let mut g = Grants::default();
        let then = Instant::now();
        let id = g.issue(fp("ls").digest(), true, then);
        let later = then + VALID_FOR + Duration::from_secs(1);
        assert_eq!(g.redeem(Some(&id), &fp("ls"), later), Err(EXPIRED_APPROVAL.to_string()));
    }

    #[test]
    fn an_ask_runs_only_after_a_yes() {
        let mut g = Grants::default();
        let now = Instant::now();
        let id = g.issue(fp("make").digest(), false, now);
        assert_eq!(g.redeem(Some(&id), &fp("make"), now), Err(NOT_GRANTED.to_string()));
        let id = g.issue(fp("make").digest(), false, now);
        g.decide(&id, false, now).unwrap();
        assert_eq!(g.redeem(Some(&id), &fp("make"), now), Err(NOT_GRANTED.to_string()));
        let id = g.issue(fp("make").digest(), false, now);
        g.decide(&id, true, now).unwrap();
        assert!(g.decide(&id, true, now).is_err(), "an answered ask takes no second answer");
        assert_eq!(g.redeem(Some(&id), &fp("make"), now), Ok(()));
    }

    #[test]
    fn a_granted_approval_cannot_be_decided_again() {
        let mut g = Grants::default();
        let now = Instant::now();
        let id = g.issue(fp("ls").digest(), true, now);
        assert!(g.decide(&id, true, now).is_err());
        assert!(g.decide("nope", true, now).is_err());
    }

    // ── The policy ──

    fn policy(terminal: Level) -> Policy {
        Policy { terminal, ..Default::default() }
    }

    #[test]
    fn the_level_of_the_chat_decides() {
        let mut p = policy(Level::Confirm);
        assert_eq!(evaluate(Mode::On, &p, &req(Kind::Shell, "ls")), Verdict::Ask);
        p.chats.insert("c1".into(), Level::Auto);
        assert_eq!(evaluate(Mode::On, &p, &req(Kind::Shell, "ls")), Verdict::Auto);
        p.chats.insert("c1".into(), Level::Blocked);
        assert_eq!(evaluate(Mode::On, &p, &req(Kind::Code, "")), Verdict::Blocked);
        let mut other = req(Kind::Shell, "ls");
        other.conversation_id = Some("c2".into());
        assert_eq!(evaluate(Mode::On, &p, &other), Verdict::Ask);
    }

    /// 3.1.6: a rule matched the command text alone, so another shell,
    /// appended arguments or a script on stdin ran under a rule for `npm test`.
    #[test]
    fn a_rule_covers_only_the_whole_call() {
        let mut p = policy(Level::Confirm);
        p.rules.insert("chat:c1".into(), vec!["npm test".into()]);
        let mut r = req(Kind::Shell, "npm test");
        r.scope = Some("chat:c1".into());
        assert_eq!(evaluate(Mode::On, &p, &r), Verdict::Rule);
        let default = crate::commands::shell::default_shell(cfg!(target_os = "windows"));
        r.shell = Some(default.into());
        assert_eq!(evaluate(Mode::On, &p, &r), Verdict::Rule, "the default shell named is still the plain call");
        r.shell = Some("python3".into());
        assert_eq!(evaluate(Mode::On, &p, &r), Verdict::Ask);
        r.shell = Some(if default == "bash" { "zsh" } else { "cmd" }.into());
        assert_eq!(evaluate(Mode::On, &p, &r), Verdict::Ask);
        r.shell = None;
        r.args = Some(vec!["; Start-Process calc".into()]);
        assert_eq!(evaluate(Mode::On, &p, &r), Verdict::Ask);
        r.args = Some(vec![]);
        assert_eq!(evaluate(Mode::On, &p, &r), Verdict::Rule);
        r.stdin = Some("import os".into());
        assert_eq!(evaluate(Mode::On, &p, &r), Verdict::Ask);
        r.stdin = Some(String::new());
        assert_eq!(evaluate(Mode::On, &p, &r), Verdict::Rule);
    }

    #[test]
    fn the_system_dialog_names_the_shell() {
        let mut r = req(Kind::Shell, "echo hi");
        r.shell = Some("zsh".into());
        assert!(dialog_text(&r).1.contains("Shell: zsh"));
    }

    #[test]
    fn a_rule_covers_only_its_own_scope_and_never_code() {
        let mut p = policy(Level::Confirm);
        p.rules.insert("chat:c1".into(), vec!["npm test".into()]);
        p.rules.insert("/Users/u/project".into(), vec!["cargo check".into()]);
        let mut r = req(Kind::Shell, "npm test -- math");
        r.scope = Some("chat:c1".into());
        assert_eq!(evaluate(Mode::On, &p, &r), Verdict::Rule);
        // The background twin is the same command.
        r.kind = Some(Kind::Task);
        assert_eq!(evaluate(Mode::On, &p, &r), Verdict::Rule);
        // Another chat naming this chat's scope gets nothing.
        r.conversation_id = Some("c2".into());
        assert_eq!(evaluate(Mode::On, &p, &r), Verdict::Ask);
        // A folder rule counts only for a call that runs in that folder.
        let mut f = req(Kind::Shell, "cargo check");
        f.scope = Some("/Users/u/project".into());
        assert_eq!(evaluate(Mode::On, &p, &f), Verdict::Ask);
        f.working_directory = Some("/Users/u/project".into());
        assert_eq!(evaluate(Mode::On, &p, &f), Verdict::Rule);
        // Code is never covered by a command rule.
        let mut c = req(Kind::Code, "npm test");
        c.scope = Some("chat:c1".into());
        assert_eq!(evaluate(Mode::On, &p, &c), Verdict::Ask);
        // A chain needs every part covered.
        let mut chain = req(Kind::Shell, "npm test && rm -rf build");
        chain.scope = Some("chat:c1".into());
        assert_eq!(evaluate(Mode::On, &p, &chain), Verdict::Ask);
    }

    #[test]
    fn the_system_dialog_position_counts_only_what_is_not_tied_to_a_chat() {
        let mut p = policy(Level::Confirm);
        p.chats.insert("c1".into(), Level::Auto);
        p.rules.insert("chat:c1".into(), vec!["npm test".into()]);
        p.rules.insert("/Users/u/project".into(), vec!["cargo check".into()]);
        // A chat's own Auto and its own rules: kept, but not in this position.
        assert_eq!(evaluate(Mode::On, &p, &req(Kind::Shell, "ls")), Verdict::Auto);
        assert_eq!(evaluate(Mode::System, &p, &req(Kind::Shell, "ls")), Verdict::Ask);
        let mut r = req(Kind::Shell, "npm test");
        r.scope = Some("chat:c1".into());
        p.chats.clear();
        assert_eq!(evaluate(Mode::On, &p, &r), Verdict::Rule);
        assert_eq!(evaluate(Mode::System, &p, &r), Verdict::Ask);
        // A folder rule still counts for a call that runs in that folder.
        let mut f = req(Kind::Shell, "cargo check");
        f.scope = Some("/Users/u/project".into());
        f.working_directory = Some("/Users/u/project".into());
        assert_eq!(evaluate(Mode::System, &p, &f), Verdict::Rule);
        // A chat that is stricter than the global level is not looser here either:
        // the global level decides, and Blocked in a chat no longer blocks.
        p.chats.insert("c1".into(), Level::Blocked);
        assert_eq!(evaluate(Mode::System, &p, &req(Kind::Shell, "ls")), Verdict::Ask);
        // The global level decides in both directions.
        let blocked = policy(Level::Blocked);
        assert_eq!(evaluate(Mode::System, &blocked, &req(Kind::Code, "")), Verdict::Blocked);
        let auto = policy(Level::Auto);
        assert_eq!(evaluate(Mode::System, &auto, &req(Kind::Shell, "ls")), Verdict::Auto);
    }

    #[test]
    fn only_the_main_window_may_touch_approvals() {
        assert_eq!(only_main_window("main"), Ok(()));
        for other in ["onboarding", "Main", "main ", "", "preview-1", "html-preview"] {
            assert_eq!(only_main_window(other), Err(ONLY_MAIN_WINDOW.to_string()), "{other:?}");
        }
        assert_eq!(crate::onboarding_window::MAIN, "main");
        // Every command that asks for, answers or changes an approval checks it.
        let src = include_str!("agent_approval.rs");
        for cmd in ["agent_approval_set_mode", "agent_approval_set_policy", "agent_approval_request", "agent_approval_decide"] {
            let at = src.find(&format!("pub async fn {cmd}(window: tauri::WebviewWindow")).expect(cmd);
            let body = &src[at..at + 300];
            assert!(body.contains("only_main_window(window.label())?;"), "{cmd}");
        }
    }

    #[test]
    fn tightening_is_no_loosening() {
        let mut old = policy(Level::Auto);
        old.rules.insert("chat:c1".into(), vec!["npm test".into(), "ls".into()]);
        let mut next = policy(Level::Confirm);
        next.chats.insert("c1".into(), Level::Blocked);
        next.rules.insert("chat:c1".into(), vec!["ls".into()]);
        assert!(old.loosened_by(&next).is_empty());
    }

    #[test]
    fn every_kind_of_loosening_is_named() {
        let old = policy(Level::Confirm);
        assert_eq!(old.loosened_by(&policy(Level::Auto)).len(), 1);
        let mut chat = policy(Level::Confirm);
        chat.chats.insert("c1".into(), Level::Auto);
        assert_eq!(old.loosened_by(&chat).len(), 1);
        let mut rule = policy(Level::Confirm);
        rule.rules.insert("chat:c1".into(), vec!["npm test".into()]);
        let said = old.loosened_by(&rule);
        assert_eq!(said.len(), 1);
        assert!(said[0].contains("npm test"));
        // A chat that loses its stricter level of its own loosens too.
        let mut strict_chat = policy(Level::Confirm);
        strict_chat.chats.insert("c1".into(), Level::Blocked);
        assert_eq!(strict_chat.loosened_by(&old).len(), 1);
    }

    #[test]
    fn a_declined_loosening_changes_nothing_loose_and_keeps_the_strict_part() {
        let mut old = policy(Level::Confirm);
        old.chats.insert("c1".into(), Level::Blocked);
        old.rules.insert("chat:c2".into(), vec!["ls".into(), "npm test".into()]);
        let mut next = policy(Level::Auto);
        next.chats.insert("c3".into(), Level::Blocked);
        next.rules.insert("chat:c2".into(), vec!["ls".into(), "make".into()]);
        let kept = old.strict_part(&next);
        assert!(old.loosened_by(&kept).is_empty(), "nothing loose survives a no");
        assert_eq!(kept.terminal, Level::Confirm);
        assert_eq!(kept.level_for(Some("c1")), Level::Blocked);
        assert_eq!(kept.level_for(Some("c3")), Level::Blocked);
        assert_eq!(kept.rules.get("chat:c2"), Some(&vec!["ls".to_string()]));
        // Without a no the next policy is taken as it is.
        let fine = policy(Level::Blocked);
        assert_eq!(old.strict_part(&fine).terminal, Level::Blocked);
    }

    #[test]
    fn the_stored_policy_is_cleaned() {
        let mut p = policy(Level::Confirm);
        p.rules.insert("  ".into(), vec!["ls".into()]);
        p.rules.insert("chat:c1".into(), (0..60).map(|i| format!("cmd{i}")).chain(["cmd59".to_string(), " ".to_string()]).collect());
        p.chats.insert("".into(), Level::Auto);
        let c = p.cleaned();
        assert!(c.chats.is_empty());
        assert_eq!(c.rules.len(), 1);
        let list = &c.rules["chat:c1"];
        assert_eq!(list.len(), MAX_RULES_PER_SCOPE);
        assert_eq!(list.last().map(String::as_str), Some("cmd59"));
    }

    #[test]
    fn the_setting_file_round_trips_and_a_broken_one_is_off() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTING_FILE);
        assert_eq!(load_from(&path), Setting::default());
        assert_eq!(Setting::default().mode, Mode::Off);
        let mut s = Setting { mode: Mode::System, policy: policy(Level::Auto) };
        s.policy.rules.insert("chat:c1".into(), vec!["npm test".into()]);
        save_to(&path, &s).unwrap();
        assert_eq!(load_from(&path), s);
        std::fs::write(&path, b"{ not json").unwrap();
        assert_eq!(load_from(&path).mode, Mode::Off);
    }

    #[test]
    fn the_dialog_shows_the_command_and_cuts_a_long_one_with_its_length() {
        let (title, body) = dialog_text(&req(Kind::Shell, "npm test"));
        assert_eq!(title, "Run this agent command?");
        assert!(body.contains("npm test"));
        assert!(body.contains("the chat's own folder"));
        let long = "x".repeat(2000);
        let (_, body) = dialog_text(&req(Kind::Shell, &long));
        assert!(body.contains("2000 characters in all"));
        assert!(body.len() < 1000);
        let mut code = req(Kind::Code, "");
        code.code = Some("import os".into());
        code.working_directory = Some("/Users/u/project".into());
        let (_, body) = dialog_text(&code);
        assert!(body.contains("Python code") && body.contains("import os") && body.contains("/Users/u/project"));
    }
}
