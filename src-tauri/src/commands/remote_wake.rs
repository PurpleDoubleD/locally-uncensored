//! GH #270: a paired phone wakes the chat engine on this computer.
//!
//! LU unloads its engine for a render or after a while, and Ollama may not run
//! at all. A phone that asks then gets "loading" instead of an error, and the
//! window starts the engine the way a message on the desktop does
//! (lib/remote-engine-wake.ts). The window reports back what it is doing, so
//! the phone can say it, and why a start failed.
//!
//! There is no route of its own: the ask is a chat or the model list, both
//! behind the session check of remote.rs. A phone names a model at most; the
//! window looks it up among the installed ones.

use std::sync::{Arc, Mutex};

use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use tauri::Emitter;

use super::engine::{engine_port_candidates, DEFAULT_ENGINE_PORT};
use super::engine_key::goes_to_engine;

/// A phone asks again every few seconds; the window needs one ask in ten.
const ASK_EVERY_SECS: u64 = 10;
/// The window answers an ask at once. Longer than this and it is not there.
const SILENT_AFTER_SECS: u64 = 30;
/// How long a failed start stands for a phone that only looks. A message, or
/// "Try again", asks anew at once.
const FAILED_STANDS_SECS: u64 = 60;
/// Asks further apart than this do not belong together.
const EPISODE_SECS: u64 = 60;
const OLLAMA_PORT: u16 = 11434;

const NO_WINDOW: &str = "LU on your computer did not react. Open its window there and try again.";

/// The engine behind an address, when it is one LU starts itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sleeper {
    Engine,
    Ollama,
}

impl Sleeper {
    fn name(self) -> &'static str {
        match self {
            Sleeper::Engine => "engine",
            Sleeper::Ollama => "ollama",
        }
    }
}

/// Only the LU Engine's own ports and Ollama's usual one, on this computer.
/// Another server or another machine is not LU's to start.
pub fn sleeper_at(base: &str) -> Option<Sleeper> {
    if goes_to_engine(base, &engine_port_candidates(DEFAULT_ENGINE_PORT)) {
        Some(Sleeper::Engine)
    } else if goes_to_engine(base, &[OLLAMA_PORT]) {
        Some(Sleeper::Ollama)
    } else {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Answer {
    Loading(String),
    Failed(String),
}

#[derive(Default)]
struct Inner {
    first_ask: u64,
    last_ask: u64,
    last_sent: u64,
    /// The window has said something about this ask.
    heard: bool,
    phase: String,
    failed: Option<(u64, String)>,
    /// Where the engine came up, when it had to take another port (GH #118).
    base: Option<String>,
}

#[derive(Default)]
pub struct WakeHub(Mutex<Inner>);

impl WakeHub {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The answer for a phone, and whether the window is to be asked now.
    /// `fresh`: a message or "Try again", which an old failure does not stop.
    fn ask(&self, now: u64, fresh: bool) -> (Answer, bool) {
        let mut s = self.lock();
        if fresh {
            s.failed = None;
        }
        if let Some((at, why)) = &s.failed {
            if now.saturating_sub(*at) < FAILED_STANDS_SECS {
                return (Answer::Failed(why.clone()), false);
            }
            s.failed = None;
        }
        if s.first_ask == 0 || now.saturating_sub(s.last_ask) > EPISODE_SECS {
            s.first_ask = now;
            s.last_sent = 0;
            s.heard = false;
            s.phase = "starting".into();
        }
        s.last_ask = now;
        if !s.heard && now.saturating_sub(s.first_ask) >= SILENT_AFTER_SECS {
            s.first_ask = 0;
            s.failed = Some((now, NO_WINDOW.into()));
            return (Answer::Failed(NO_WINDOW.into()), false);
        }
        let send = s.last_sent == 0 || now < s.last_sent || now - s.last_sent >= ASK_EVERY_SECS;
        if send {
            s.last_sent = now;
        }
        (Answer::Loading(s.phase.clone()), send)
    }

    /// What the window says: "loading", "rendering", "ready" or "failed".
    fn report(&self, now: u64, phase: &str, reason: Option<&str>, base: Option<String>) {
        let mut s = self.lock();
        s.heard = true;
        match phase {
            "ready" => {
                s.first_ask = 0;
                s.failed = None;
                s.base = base.filter(|b| sleeper_at(b) == Some(Sleeper::Engine));
            }
            "failed" => {
                s.first_ask = 0;
                s.failed = Some((now, for_phone(reason.unwrap_or_default())));
            }
            "loading" | "rendering" => s.phase = phase.into(),
            _ => {}
        }
    }

    #[cfg(test)]
    pub fn was_asked(&self) -> bool {
        self.lock().last_ask != 0
    }

    #[cfg(test)]
    pub fn report_now(&self, phase: &str, reason: Option<&str>) {
        let now = self.lock().last_ask;
        self.report(now, phase, reason, None);
    }

    /// The LU Engine's address now, which may have moved since Remote started.
    pub fn engine_base(&self, configured: &str) -> String {
        if sleeper_at(configured) != Some(Sleeper::Engine) {
            return configured.to_string();
        }
        self.lock().base.clone().unwrap_or_else(|| configured.to_string())
    }

    /// Answer a phone whose engine is not there, and have the window start it.
    pub fn wake(&self, app: Option<&tauri::AppHandle>, sleeper: Sleeper, fresh: bool, models: Vec<String>) -> Response {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let (answer, send) = self.ask(now, fresh);
        if send {
            if let Some(app) = app {
                tracing::info!(engine = sleeper.name(), "remote: the chat engine is not running, the window is asked to start it");
                let _ = app.emit("remote-engine-wake", serde_json::json!({ "backend": sleeper.name(), "models": models }));
            }
        }
        match answer {
            Answer::Loading(phase) => (
                StatusCode::SERVICE_UNAVAILABLE,
                [(header::RETRY_AFTER, "5")],
                Json(serde_json::json!({ "error": "engine_loading", "phase": phase, "message": "Your computer is loading its chat model." })),
            )
                .into_response(),
            Answer::Failed(why) => {
                (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({ "error": "engine_failed", "message": why }))).into_response()
            }
        }
    }
}

/// The reason of a failed start for the phone: the words of the engine without
/// the folders and addresses of this computer, and not a whole log.
fn for_phone(reason: &str) -> String {
    use std::sync::OnceLock;
    static FOLDERS: OnceLock<regex::Regex> = OnceLock::new();
    static ADDRESSES: OnceLock<regex::Regex> = OnceLock::new();
    let folders = FOLDERS.get_or_init(|| {
        regex::Regex::new(r#"(?:[A-Za-z]:[\\/]|\\\\|~/|/[A-Za-z0-9._-]+/)(?:[^\n"':<>|]*[\\/])?"#).expect("a fixed pattern")
    });
    let addresses = ADDRESSES.get_or_init(|| regex::Regex::new(r"\(?https?://[^\s)]+\)?").expect("a fixed pattern"));
    let text = addresses.replace_all(reason, "");
    let text = folders.replace_all(&text, "");
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = text.chars().take(300).collect();
    if short.is_empty() {
        "The chat engine on your computer did not start.".into()
    } else {
        short
    }
}

/// The window reports on the start a phone asked for.
#[tauri::command]
pub fn remote_engine_wake_report(
    state: tauri::State<'_, crate::state::AppState>,
    phase: String,
    reason: Option<String>,
    base: Option<String>,
) -> Result<(), String> {
    let hub: Arc<WakeHub> = state.remote.lock().map(|r| r.wake.clone()).map_err(|_| "Remote state unavailable".to_string())?;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    hub.report(now, &phase, reason.as_deref(), base);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn loading(phase: &str) -> Answer {
        Answer::Loading(phase.into())
    }

    #[test]
    fn only_engines_lu_starts_on_this_computer_are_woken() {
        assert_eq!(sleeper_at("http://127.0.0.1:8127/v1"), Some(Sleeper::Engine));
        assert_eq!(sleeper_at("http://localhost:8130/v1/"), Some(Sleeper::Engine), "a later port (GH #118)");
        assert_eq!(sleeper_at("http://localhost:11434"), Some(Sleeper::Ollama));
        assert_eq!(sleeper_at("http://127.0.0.1:1234/v1"), None, "LM Studio is not LU's to start");
        assert_eq!(sleeper_at("http://127.0.0.1:8128/v1"), None, "the embeddings server is not the chat engine");
        assert_eq!(sleeper_at("http://192.168.1.50:8127/v1"), None);
        assert_eq!(sleeper_at("http://192.168.1.50:11434"), None);
    }

    #[test]
    fn the_window_is_asked_once_per_ten_seconds_and_its_words_reach_the_phone() {
        let hub = WakeHub::default();
        assert_eq!(hub.ask(100, false), (loading("starting"), true));
        assert_eq!(hub.ask(105, true), (loading("starting"), false));
        hub.report(105, "rendering", None, None);
        assert_eq!(hub.ask(110, false), (loading("rendering"), true));
        hub.report(111, "loading", None, None);
        // A large model may take minutes: once the window spoke, nothing gives up.
        for t in (112..600).step_by(5) {
            assert_eq!(hub.ask(t, false).0, loading("loading"));
        }
    }

    #[test]
    fn a_failed_start_is_said_and_a_new_message_tries_again() {
        let hub = WakeHub::default();
        hub.ask(100, true);
        hub.report(101, "failed", Some("not enough memory"), None);
        assert_eq!(hub.ask(103, false), (Answer::Failed("not enough memory".into()), false));
        assert_eq!(hub.ask(104, true), (loading("starting"), true));
        hub.report(105, "failed", Some("not enough memory"), None);
        assert_eq!(hub.ask(170, false), (loading("starting"), true), "an old failure does not stand for ever");
    }

    #[test]
    fn a_window_that_never_answers_is_said_too() {
        let hub = WakeHub::default();
        for t in (100..130).step_by(5) {
            assert_eq!(hub.ask(t, false).0, loading("starting"));
        }
        assert_eq!(hub.ask(130, false), (Answer::Failed(NO_WINDOW.into()), false));
    }

    #[test]
    fn the_phone_follows_an_engine_that_moved_its_port_and_nothing_else() {
        let hub = WakeHub::default();
        let configured = "http://127.0.0.1:8127/v1";
        assert_eq!(hub.engine_base(configured), configured);
        hub.report(1, "ready", None, Some("http://127.0.0.1:8129/v1".into()));
        assert_eq!(hub.engine_base(configured), "http://127.0.0.1:8129/v1");
        assert_eq!(hub.engine_base("http://127.0.0.1:1234/v1"), "http://127.0.0.1:1234/v1");
        hub.report(2, "ready", None, Some("http://192.168.1.9:8127/v1".into()));
        assert_eq!(hub.engine_base(configured), configured, "never another machine");
    }

    #[test]
    fn the_reason_keeps_its_words_and_loses_folders_and_addresses() {
        assert_eq!(
            for_phone("llama-server: failed to load C:\\Users\\Max Muster\\models\\qwen3-8b.gguf\n  out of memory"),
            "llama-server: failed to load qwen3-8b.gguf out of memory"
        );
        assert_eq!(for_phone("cannot open '/home/max/lu/a.gguf'"), "cannot open 'a.gguf'");
        assert_eq!(for_phone("error sending request (http://127.0.0.1:8127/health)"), "error sending request");
        assert_eq!(for_phone(&"x".repeat(900)).len(), 300);
        assert!(for_phone("").contains("did not start"));
    }
}
