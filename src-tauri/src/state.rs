use std::collections::{HashMap, HashSet};
use std::process::Child;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use tokio_util::sync::CancellationToken;

use crate::commands::gpu::GpuSelection;
use crate::commands::whisper::WhisperServer;
use crate::commands::remote::RemoteServer;
use crate::python::get_python_bin;

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct DownloadProgress {
    pub progress: u64,
    pub total: u64,
    pub speed: f64,
    pub filename: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Absolute path of the file this transfer is writing. The map is keyed by
    /// bare filename, which two different models can share, so this is what
    /// tells a restart of the SAME download apart from a name collision — and
    /// it is how cancel finds the right `.download` temp file instead of
    /// guessing a handful of subfolders.
    #[serde(default)]
    pub dest: String,
    /// W69: another computer (or another LU) is writing this file into a
    /// shared folder, and this one waits for it. Its name, for the row.
    #[serde(default, rename = "waitingFor", skip_serializing_if = "Option::is_none")]
    pub waiting_for: Option<String>,
    /// W69: the one it waits for is another LU on this computer (a second
    /// window of the same install), so the row does not call this computer
    /// "another computer".
    #[serde(default, rename = "waitingHere", skip_serializing_if = "std::ops::Not::not")]
    pub waiting_here: bool,
    /// W69: the other computer has not refreshed its lock for a while. In this
    /// many seconds the lock counts as stale and this computer continues the
    /// part, unless the other one writes again. None while it writes.
    #[serde(default, rename = "takeoverIn", skip_serializing_if = "Option::is_none")]
    pub takeover_in: Option<u64>,
    /// The bytes an earlier, stopped transfer of this file left and this one
    /// continues from (an app restart, a pause, a cut line). The row says it:
    /// "Resuming at 11.8 GB". 0 when the file started empty.
    #[serde(default, rename = "resumedFrom", skip_serializing_if = "is_zero")]
    pub resumed_from: u64,
    /// The line dropped and LU tries again on its own after a short wait.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reconnecting: bool,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// What a `BundledEngine` holds on to.
///
/// On a desktop that is the `llama-server` process. A phone cannot start a
/// process, there the engine runs inside the app (`commands/engine_inproc.rs`)
/// and its handle answers the same three calls: `try_wait`, `kill`, `wait`.
/// That is why the status commands, the dead-engine watch and the shutdown
/// below are one piece of code for both.
#[cfg(desktop)]
pub type EngineChild = Child;
#[cfg(mobile)]
pub type EngineChild = crate::commands::engine_inproc::InProcChild;

/// Handle to a running bundled `llama-server`. One model per process, so
/// `model_path` identifies what's loaded and `port` is the loopback port the
/// OpenAI-compatible API is served on. Killed in `shutdown_subprocesses` like
/// the other spawned children.
///
/// Used for BOTH the chat engine (`bundled_engine`) and — P5 — the separate
/// `--embeddings` server (`bundled_embed`): same lifecycle shape, different
/// port + model + serve mode. Keeping one struct avoids duplicating the handle.
pub struct BundledEngine {
    pub child: EngineChild,
    pub model_path: String,
    pub port: u16,
    /// Context size the CHAT engine was started with (`None` for the embed
    /// server, which never sets `--ctx-size`). Surfaced by the status command
    /// so the UI shows the true token-counter denominator.
    pub ctx: Option<u32>,
    /// Full argv the process was spawned with — the idempotence key: a start
    /// request resolving to the same argv reuses the running process, any
    /// difference (model, ctx, tuning, port) triggers a stop→start.
    pub args: Vec<String>,
    /// True when the layer count inside `args` was MEASURED against the card
    /// (the "auto" default) rather than typed by the user.
    ///
    /// The idempotence key needs the difference. Two auto starts whose
    /// measurements differ by a few hundred MiB of free memory are the same
    /// REQUEST and must not tear down a healthy engine over it, while a switch
    /// between auto and a typed number is a different request even on the days
    /// the two numbers happen to agree.
    pub auto_layers: bool,
    /// True when THIS process is the retry that dropped GPU offload after a
    /// first attempt died (`engine.rs`, SecondAttempt::CpuOnly).
    ///
    /// NOT the same question as "does argv say `-ngl 0`". A user who typed 0
    /// into Settings got exactly what he asked for and has nothing to be told
    /// about; this flag marks the case where the app took the card away by
    /// itself, which is the one the user never chose and until now could only
    /// find in the log file.
    pub cpu_fallback: bool,
    /// What the start-time sanity probe (bug a, `engine_sanity.rs`) had to
    /// work around for THIS process, as the one English sentence the user is
    /// shown: restarted without Flash Attention, restarted on the processor,
    /// or unreadable on the processor too. `None` on every ordinary start.
    ///
    /// Kept here for the same reason as `cpu_fallback`: the start call
    /// answers it once, and a user who reads the window a minute later must
    /// still be able to learn why the engine is not on the card.
    pub sanity_note: Option<&'static str>,
    /// Why THIS process runs without the model's image part although one lies
    /// next to the model: the card had no room for it, or the engine refused
    /// it (`engine.rs`, IMAGE_PART_NO_ROOM_NOTE / IMAGE_PART_REFUSED_NOTE).
    /// `None` on every start that loaded the part and on a model without one.
    ///
    /// Part of the idempotence key: an engine that was started without the
    /// part IS the answer to a request for this model, and must not be torn
    /// down because the part is still on disk.
    pub image_part_note: Option<&'static str>,
    /// The process's stderr as it is being drained, so a death long after the
    /// start can still name its last lines (C81). `None` where nothing was
    /// piped (the phone's in-process engine, tests).
    pub stderr: Option<std::sync::Arc<std::sync::Mutex<crate::commands::shell::Captured>>>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct InstallState {
    pub status: String,
    /// The current headline, i.e. the last line a caller passed to set_status,
    /// kept apart from `logs`. The log tail is whatever the child process
    /// printed last (pip chatter), so a UI reading only the tail cannot tell
    /// the user which phase is running and falls back to a dead spinner.
    #[serde(default)]
    pub phase: String,
    pub logs: Vec<String>,
    /// One sentence a finished run leaves behind, for the cases where "it
    /// worked" is not the whole truth. A15, Windows Nachlauf 02.09.: a
    /// requirements.txt that pip cannot install is skipped and the run carries
    /// on with the packages LU knows about, which is right, but the run then
    /// ended on a green panel with no word about the file that was passed over.
    /// The
    /// panel already had a place for a closing line (the cancel notice); this
    /// is how the backend fills it.
    #[serde(default)]
    pub notice: String,
    /// How that line should read: "ok" for a run that simply worked, "warn" for
    /// one that finished with something the user has to know. A15 review: the
    /// panel painted every closing line amber, so "Repair finished. ComfyUI is
    /// ready." arrived in the colour of a warning. The backend knows which it
    /// is and the panel does not, so it says.
    #[serde(default)]
    pub notice_kind: String,
    pub download_progress: u64,
    pub download_total: u64,
    pub download_speed: f64,
}

impl Default for InstallState {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            phase: String::new(),
            logs: Vec::new(),
            notice: String::new(),
            notice_kind: String::new(),
            download_progress: 0,
            download_total: 0,
            download_speed: 0.0,
        }
    }
}

/// Read persisted ComfyUI port + host from `os_paths::app_config_json()`
/// (Windows: `%APPDATA%\\<APP_CONFIG_DIR>\\config.json`).
/// Returns (port, host) with sensible defaults (8188, "localhost") on any error.
/// Called at startup so user-configured values survive app restarts.
pub(crate) fn load_comfy_config_values() -> (u16, String) {
    let mut port = 8188u16;
    let mut host = "localhost".to_string();

    {
        let config_file = crate::os_paths::app_config_json();
        if let Ok(raw) = std::fs::read_to_string(&config_file) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(p) = v.get("comfyui_port").and_then(|x| x.as_u64()) {
                    if p > 0 && p < 65536 {
                        port = p as u16;
                    }
                }
                if let Some(h) = v.get("comfyui_host").and_then(|x| x.as_str()) {
                    let trimmed = h.trim();
                    if !trimmed.is_empty() {
                        host = trimmed.to_string();
                    }
                }
            }
        }
    }

    (port, host)
}

/// Normalise an Ollama address the way Ollama reads OLLAMA_HOST: bare
/// `host:port`, scheme-less `host`, or full URL, returned as a full URL
/// without trailing slash. Empty input gives the default.
fn normalize_ollama_base(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        "http://localhost:11434".to_string()
    } else if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{}", trimmed)
    }
}

/// The address Ollama has when LU's own setting is left out: `OLLAMA_HOST`
/// if set, else the default. This is what "Reset AI Backends to defaults"
/// goes back to. config.json is skipped on purpose: it still holds the
/// address the user is resetting away from, and a reset that kept it would
/// not be one; a hard-coded port would point past a user's OLLAMA_HOST.
fn env_or_default_ollama_base(env: Option<&str>) -> String {
    normalize_ollama_base(env.unwrap_or(""))
}

pub(crate) fn ollama_default_base() -> String {
    env_or_default_ollama_base(std::env::var("OLLAMA_HOST").ok().as_deref())
}

/// Read persisted Ollama base URL with the following priority:
///  1. `ollama_base` in config.json (GUI-configured)
///  2. `OLLAMA_HOST` env var (Ollama's own convention)
///  3. Default `http://localhost:11434`
///
/// Matches Ollama's own OLLAMA_HOST semantics so setting it as an env var
/// before launching LU "just works".
pub(crate) fn load_ollama_base() -> String {
    // Priority 1: config.json override (GUI takes precedence)
    {
        let config_file = crate::os_paths::app_config_json();
        if let Ok(raw) = std::fs::read_to_string(&config_file) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(b) = v.get("ollama_base").and_then(|x| x.as_str()) {
                    return normalize_ollama_base(b);
                }
            }
        }
    }

    // Priority 2 and 3: OLLAMA_HOST env var, same semantics as Ollama
    // itself (its docs show e.g. `OLLAMA_HOST=0.0.0.0:11434`), else default.
    ollama_default_base()
}

#[cfg(test)]
mod ollama_default_base_tests {
    use super::env_or_default_ollama_base;

    #[test]
    fn reset_follows_ollama_host_and_never_a_fixed_port_when_it_is_set() {
        assert_eq!(env_or_default_ollama_base(Some("127.0.0.1:18902")), "http://127.0.0.1:18902");
        assert_eq!(env_or_default_ollama_base(Some("https://box.lan:9000/")), "https://box.lan:9000");
    }

    #[test]
    fn reset_without_ollama_host_is_the_default() {
        assert_eq!(env_or_default_ollama_base(None), "http://localhost:11434");
        assert_eq!(env_or_default_ollama_base(Some("  ")), "http://localhost:11434");
    }
}

pub struct AppState {
    /// Arc because the exit watcher of each start (process.rs) reaps the
    /// child from its own thread (GH #368).
    pub comfy_process: Arc<Mutex<Option<Child>>>,
    /// Child handle for an Ollama daemon LU spawned itself (a user bug, Discord
    /// 2026-05-23 #help-chat). The Drop impl below kills the tree on shutdown
    /// so `ollama.exe` doesn't linger eating ~200 MB after the tray quit.
    /// IMPORTANT: only populated when `start_ollama` / `auto_start_ollama` /
    /// the Ollama installer actually spawned — if a user-managed
    /// `ollama serve` was already running on the box (detected via tasklist
    /// before spawn), we leave it alone, so closing LU never kills someone
    /// else's Ollama.
    ///
    /// `Arc` because `install_ollama` spawns its serve from a worker thread
    /// that outlives the command's `State` borrow, and the installer's Ollama
    /// is just as much ours to reap as the one `start_ollama` spawns (OI-4).
    pub ollama_process: Arc<Mutex<Option<Child>>>,
    /// Built-in inference engine (bundled llama-server, P1). `None` until the
    /// onboarding / provider layer starts it via `start_bundled_engine`. The
    /// managed lifecycle (start/stop/swap) lives in `commands::engine`; this
    /// is just the handle so shutdown can reap it.
    pub bundled_engine: Mutex<Option<BundledEngine>>,
    /// Somebody asked for the built-in engine to be stopped (the frontend's
    /// stop, the switch into Cloud, the end of the app). A start that is still
    /// waiting for its model reads this to tell "my child was taken away on
    /// purpose" from "my child died", because only a death earns a second
    /// attempt. Set by `commands::engine::stop_engine_on_request` and by the
    /// shutdown below, cleared by the next start once it holds the start gate.
    pub engine_stop_requested: AtomicBool,
    /// Built-in EMBEDDINGS server (P5) — a second bundled `llama-server` run in
    /// `--embeddings` mode on its own port, serving OpenAI `/v1/embeddings` for
    /// Document-Chat / RAG so embeddings no longer require Ollama. `None` until
    /// started via `start_bundled_embed`; reaped in `shutdown_subprocesses`.
    pub bundled_embed: Mutex<Option<BundledEngine>>,
    /// Arc so the ComfyUI install worker thread can persist a custom install
    /// target as the active path on completion.
    pub comfy_path: Arc<Mutex<Option<String>>>,
    pub comfy_port: Mutex<u16>,
    /// Configurable ComfyUI host. Default "localhost". Setting this to a
    /// remote hostname/IP lets users point LU at a ComfyUI running on
    /// another machine (homelab, Docker, LAN). Persisted in config.json.
    pub comfy_host: Mutex<String>,
    /// Configurable Ollama base URL. Default `http://localhost:11434`.
    /// Seeded from (in priority order): config.json `ollama_base` field,
    /// `OLLAMA_HOST` env var, or the default. Updated at runtime via the
    /// `set_ollama_host` command. Every call that proxies Ollama reads this
    /// value so GUI changes reflect everywhere without a restart.
    pub ollama_base: Mutex<String>,
    /// Hosts of user-configured OpenAI-compatible backends reachable over the
    /// LAN (LM Studio / vLLM / etc. bound to 0.0.0.0 on another machine).
    /// Registered at runtime via `register_openai_host` so `validate_proxy_url`
    /// forwards to them — same allow-list model as `ollama_base`/`comfy_host`.
    /// In-memory only; rebuilt lazily from the persisted provider config the
    /// first time a LAN endpoint is used after launch (Bug A / GH #49).
    pub openai_hosts: Mutex<HashSet<String>>,
    pub whisper: Arc<Mutex<WhisperServer>>,
    /// The Astra voice loop: its setup job and its sidecar process
    /// (`commands::voice_loop`). Cloneable handles, like `whisper`.
    pub voice_loop: crate::commands::voice_loop::VoiceLoopHandle,
    /// Astra computer use: the engine that guards every action and the
    /// state of its stop shortcut (`commands::computer`). Desktop only.
    #[cfg(desktop)]
    pub computer: crate::commands::computer::ComputerHandle,
    pub downloads: Arc<Mutex<HashMap<String, DownloadProgress>>>,
    pub download_tokens: Arc<Mutex<HashMap<String, CancellationToken>>>,
    pub pull_tokens: Arc<Mutex<HashMap<String, CancellationToken>>>,
    /// Per-stream cancellation registry for `proxy_localhost_stream_chunked`.
    /// When the user hits Stop or deletes/closes a chat, the JS side calls
    /// `cancel_proxy_stream(stream_id)` → the token fires → the upstream reqwest
    /// stream is dropped → Ollama actually stops generating (2026-06-15:
    /// "Aktivität komplett stoppen"; aborting only stopped the JS loop before).
    /// `CancelRegistry` (not a bare token map) also survives a cancel that
    /// arrives before the matching stream registers (review 2026-09-18, R3
    /// Nachbesserung 1).
    pub stream_tokens: crate::cancel_registry::CancelRegistry,
    /// Per-call cancellation registry for the NON-streaming `proxy_localhost`
    /// command (a tool call against the built-in engine / Ollama runs this
    /// path, not the chunked one). Same `CancelRegistry` type as
    /// `stream_tokens`, kept as its own instance so a stream id and a call id
    /// can never collide. Without this, Stop only aborted the JS-side promise
    /// while the Rust proxy sent the already-issued request to completion
    /// against the local engine, so a stopped agent turn still burned the
    /// full generation on the GPU (review 2026-09-18, "Loch 3": the local
    /// engine ignores Stop).
    pub call_tokens: crate::cancel_registry::CancelRegistry,
    /// One token per running download of a file of the signed-in account
    /// (`save_cloud_file_dialog`), fired by `cancel_cloud_file`. Its own
    /// instance for the same reason as the two above.
    pub cloud_file_tokens: crate::cancel_registry::CancelRegistry,
    pub install_status: Arc<Mutex<InstallState>>,
    /// Cancel flag for the ComfyUI installer (Bug #1 v2.4.3).
    /// `install_comfyui` polls this between steps; setting it from
    /// `cancel_comfyui_install` aborts the next git/pip subprocess and
    /// flips the install_status to "cancelled".
    pub comfyui_install_cancel: Arc<AtomicBool>,
    pub ollama_install: Arc<Mutex<InstallState>>,
    /// "Install Git" (3.1.3): MinGit on Windows, the Command Line Tools on a
    /// Mac, the package command on Linux (`install::git_portable`).
    pub git_install: Arc<Mutex<InstallState>>,
    pub lmstudio_install: Arc<Mutex<InstallState>>,
    pub python_install: Arc<Mutex<InstallState>>,
    /// §24.9 — progress/log state for the in-app faster-whisper installer
    /// (the STT badge had no way to fix a ✗). Mirrors the other per-installer
    /// states; `install_whisper` writes it, `install_whisper_status` reads it.
    pub whisper_install: Arc<Mutex<InstallState>>,
    /// Progress/log state for the in-app Piper neural-TTS installer (mirrors
    /// `whisper_install`); `install_tts` writes it, `install_tts_status` reads it.
    pub tts_install: Arc<Mutex<InstallState>>,
    /// 2.5.8 local character trainer (musubi-tuner in its own venv, outside
    /// the ComfyUI dir). `trainer_install` streams the one-time environment
    /// setup; `trainer_run` streams an actual training run (status
    /// idle/running/complete/error, logs, step counters in
    /// download_progress/total). Commands live in `commands::trainer`.
    pub trainer_install: Arc<Mutex<InstallState>>,
    pub trainer_run: Arc<Mutex<InstallState>>,
    pub trainer_cancel: Arc<AtomicBool>,
    pub trainer_process: Arc<Mutex<Option<u32>>>,
    /// The environment failed its check AND failed the automatic repair.
    /// `character_trainer_status` folds this into `envReady`, because the
    /// readiness probe is a file-presence check and a torch that is on disk
    /// but unusable passes it, which used to leave the Set up button hidden
    /// in exactly the state that needs it. In memory only: after a restart
    /// the disk check speaks again, and a training run that fails the same
    /// way sets it right back. Cleared the moment a provision succeeds.
    pub trainer_env_broken: Arc<AtomicBool>,
    pub searxng_install: Arc<Mutex<InstallState>>,
    pub searxng_available: AtomicBool,
    /// Resolved Python binary path. Empty string means "no real Python on
    /// this box" — callers must treat `""` as the missing-Python sentinel
    /// and surface the install_python flow rather than spawning `"python"`
    /// (which on Windows hits the Microsoft Store stub). Wrapped in a
    /// `Mutex` so `install_python` can update it at runtime once Python
    /// finishes installing — without that, the user would have to restart
    /// LU to pick up the freshly installed Python.
    pub python_bin: Arc<Mutex<String>>,
    // Remote Access
    pub remote: Mutex<RemoteServer>,
    /// Die lokale Modell-API (commands/local_api.rs). `None` heisst: laeuft
    /// nicht — und das ist der Zustand nach dem Start, bis der Nutzer sie
    /// einschaltet. Sie hat absichtlich einen eigenen Lauscher neben `remote`:
    /// der bindet 0.0.0.0 fuers Handy, diese hier 127.0.0.1 ab Werk.
    pub local_api: Mutex<Option<crate::commands::local_api::LocalApiServer>>,
    /// Per-chat workspace overrides — when present, agent file ops with
    /// a relative path resolve against this folder instead of the
    /// default `~/agent-workspace/<chat_id>/`. Set when the user picks
    /// a folder during Remote dispatch (#29 follow-up); cleared on
    /// undispatch / chat delete.
    pub chat_workspace_overrides: Arc<Mutex<HashMap<String, std::path::PathBuf>>>,
    /// Bug BB v2.5.0 — Discord 2026-05-26. User-pinned GPU vendor +
    /// indices, forwarded as CUDA_VISIBLE_DEVICES / HIP_VISIBLE_DEVICES /
    /// ONEAPI_DEVICE_SELECTOR on next start_ollama / start_comfyui spawn.
    /// Default "auto" + empty indices = no env-var, runtime picks default
    /// (pre-v2.5.0 behaviour).
    pub gpu_selection: Mutex<GpuSelection>,
    /// Which card each service runs on (3.0.8, A2, commands/gpu_roles.rs).
    /// Empty = the pick above applies to every service, as before.
    pub gpu_roles: Mutex<crate::commands::gpu_roles::GpuRoles>,
    /// flash-attn probe results, keyed by python path (2026-06-11:
    /// measured 4-5x faster WAN video sampling vs pytorch SDPA on a 3060).
    /// The probe imports torch (~5-10 s), so only the first ComfyUI start /
    /// Create-tab check per python pays it.
    pub flash_attn_cache: Mutex<HashMap<String, bool>>,
    /// ComfyUI GPU torch-availability probe, keyed by python path (2026-07-01,
    /// rhodium92 AMD RX 6600 XT). `torch.cuda.is_available()` is true for CUDA,
    /// ROCm AND ZLUDA builds — the exact condition under which ComfyUI's main.py
    /// won't crash on `torch.cuda.current_device()`. Lets an AMD/ROCm ComfyUI run
    /// on the GPU instead of being force-dropped to `--cpu`.
    pub comfy_gpu_cache: Mutex<HashMap<String, Option<&'static str>>>,
    /// Frontend-owned override for the ComfyUI CPU/GPU decision
    /// (settings.comfyGpuMode): "auto" (probe), "cpu" (force --cpu), "gpu"
    /// (never --cpu). Pushed via set_comfy_gpu_mode on boot + change.
    pub comfy_gpu_mode: Mutex<String>,
    /// Whether the LAST ComfyUI start actually passed `--cpu` (a user,
    /// RX 7900 XTX: gen "timed out after 20 minutes" with zero hint that it
    /// ran on the CPU). None = LU hasn't started ComfyUI this session.
    /// Surfaced to the Create tab via `get_comfy_gpu_status`.
    pub comfy_started_cpu: Mutex<Option<bool>>,
    /// Ring buffer of the last ComfyUI stdout/stderr lines (GH #98). The
    /// shipped app has no console, so a main.py that crashes on startup was
    /// invisible: the user saw "did not come up" with nothing to check.
    /// The drain threads push here; `comfyui_last_output` reads it back.
    /// Arc because the drain threads outlive the command's State borrow.
    pub comfy_output: Arc<Mutex<std::collections::VecDeque<String>>>,
    /// The last time a ComfyUI that LU started ended on its own, read from
    /// its exit code and its last lines (GH #368).
    pub comfy_last_exit: Arc<Mutex<Option<crate::commands::comfy_exit::ComfyExit>>>,
    /// Everything ComfyUI prints, also on disk: `comfyui.log` in the log
    /// folder, shown under Settings, Troubleshoot (GH #368).
    pub comfy_log: Arc<crate::commands::comfy_exit::ComfyLog>,
    /// When LU restarted ComfyUI on its own after a crash, for the budget
    /// in `comfy_exit::take_restart`.
    pub comfy_crash_restarts: Mutex<std::collections::VecDeque<std::time::Instant>>,
    /// When the tracked ComfyUI child was spawned. Without it "starting" was
    /// just `process_alive && !running`, so a handle that never resolved left
    /// the panel claiming a start that had been over for minutes (E16,
    /// measured 2026-08-14). `comfy_starting_state` dates the wait against it.
    pub comfy_start_at: Mutex<Option<std::time::Instant>>,
    // ── In-process MLX media engine (macOS Apple-Silicon local image/video) ──
    // Ported from the bridge daemon's `commands::mlx` / `commands::video`. The
    // app spawns its OWN Python MLX sidecar (server.py on 127.0.0.1:47712) —
    // no separate daemon. Hard rule: Mac local image/video is MLX only, never
    // ComfyUI.
    /// Install progress for the MLX-Stable-Diffusion engine (venv + torch +
    /// diffusers). `commands::mlx::install_mlx_diffusion`.
    pub install_mlx_diffusion: crate::install_state::InstallSlot,
    /// Install progress for a single MLX image-catalog model download.
    pub install_mlx_image_model: crate::install_state::InstallSlot,
    /// Install progress for the `mlx-video` pip package.
    pub install_mlx_video: crate::install_state::InstallSlot,
    /// Install progress for a single MLX video-catalog model download/convert.
    pub install_video_model: crate::install_state::InstallSlot,
    /// Install progress of the Mac's music engine and its weights
    /// (`commands::music`), one slot for both.
    pub install_music: crate::install_state::InstallSlot,
    /// Install progress of the Mac's 3D engine, its source and its weights
    /// (`commands::mesh3d`), one slot for all three.
    pub install_mesh3d: crate::install_state::InstallSlot,
    /// Live progress/log of the currently running (or last) video generation.
    pub video_progress: crate::install_state::InstallSlot,
    /// Handle to the running `mlx_video.*.generate` subprocess, if any. `Arc`-
    /// wrapped (unlike the other `Mutex<Option<Child>>` handles above) so the
    /// video-generation reaper thread can hold its own clone of the same
    /// mutex instead of needing a clone of the whole (non-`Clone`) `AppState`.
    pub video_process: Arc<Mutex<Option<Child>>>,
}

impl AppState {
    pub fn new() -> Self {
        let python_bin = get_python_bin();
        if python_bin.is_empty() {
            println!("[Python] Resolved: <none — install_python required for ComfyUI / agent code-exec>");
        } else {
            println!("[Python] Resolved: {}", python_bin);
        }

        // Load persisted ComfyUI port+host from config.json if available.
        // Fixes a pre-existing bug where `set_comfyui_port` wrote to disk but
        // startup never read it back. Same loader now handles the new host field.
        let (initial_port, initial_host) = load_comfy_config_values();
        // 3.1.0: the GPU picks of the last session, so the boot starts of
        // ComfyUI and Ollama apply them (commands/gpu_roles.rs).
        let (initial_gpu_selection, initial_gpu_roles) = crate::commands::gpu_roles::load_persisted_picks();
        if initial_port != 8188 {
            println!("[ComfyUI] Loaded persisted port: {}", initial_port);
        }
        if initial_host != "localhost" {
            println!("[ComfyUI] Loaded persisted host: {}", initial_host);
        }

        // Same bootstrap for Ollama — reads config.json first, then
        // OLLAMA_HOST env var, then defaults. Fixes Issue #31 where users
        // with OLLAMA_HOST set globally (Docker, homelab, LAN) saw "No local
        // backend detected" even though ollama.exe was running.
        let initial_ollama_base = load_ollama_base();
        if initial_ollama_base != "http://localhost:11434" {
            println!("[Ollama] Using base URL: {}", initial_ollama_base);
        }

        Self {
            comfy_process: Arc::new(Mutex::new(None)),
            ollama_process: Arc::new(Mutex::new(None)),
            bundled_engine: Mutex::new(None),
            engine_stop_requested: AtomicBool::new(false),
            bundled_embed: Mutex::new(None),
            comfy_path: Arc::new(Mutex::new(None)),
            comfy_port: Mutex::new(initial_port),
            comfy_host: Mutex::new(initial_host),
            ollama_base: Mutex::new(initial_ollama_base),
            openai_hosts: Mutex::new(HashSet::new()),
            whisper: Arc::new(Mutex::new(WhisperServer::new())),
            voice_loop: crate::commands::voice_loop::VoiceLoopHandle::default(),
            #[cfg(desktop)]
            computer: crate::commands::computer::ComputerHandle::default(),
            downloads: Arc::new(Mutex::new(HashMap::new())),
            download_tokens: Arc::new(Mutex::new(HashMap::new())),
            pull_tokens: Arc::new(Mutex::new(HashMap::new())),
            stream_tokens: crate::cancel_registry::CancelRegistry::new(),
            call_tokens: crate::cancel_registry::CancelRegistry::new(),
            cloud_file_tokens: crate::cancel_registry::CancelRegistry::new(),
            install_status: Arc::new(Mutex::new(InstallState::default())),
            comfyui_install_cancel: Arc::new(AtomicBool::new(false)),
            ollama_install: Arc::new(Mutex::new(InstallState::default())),
            git_install: Arc::new(Mutex::new(InstallState::default())),
            lmstudio_install: Arc::new(Mutex::new(InstallState::default())),
            python_install: Arc::new(Mutex::new(InstallState::default())),
            whisper_install: Arc::new(Mutex::new(InstallState::default())),
            tts_install: Arc::new(Mutex::new(InstallState::default())),
            trainer_install: Arc::new(Mutex::new(InstallState::default())),
            trainer_run: Arc::new(Mutex::new(InstallState::default())),
            trainer_cancel: Arc::new(AtomicBool::new(false)),
            trainer_process: Arc::new(Mutex::new(None)),
            trainer_env_broken: Arc::new(AtomicBool::new(false)),
            searxng_install: Arc::new(Mutex::new(InstallState::default())),
            searxng_available: AtomicBool::new(false),
            python_bin: Arc::new(Mutex::new(python_bin)),
            // Claude Code
            // Remote Access
            remote: Mutex::new(RemoteServer::new()),
            local_api: Mutex::new(None),
            chat_workspace_overrides: Arc::new(Mutex::new(HashMap::new())),
            // Bug BB v2.5.0 — start in "auto" mode so existing installs are
            // unchanged until the user explicitly picks a GPU in Settings.
            // "auto" unless the user picked a card in an earlier session.
            gpu_selection: Mutex::new(initial_gpu_selection),
            gpu_roles: Mutex::new(initial_gpu_roles),
            flash_attn_cache: Mutex::new(HashMap::new()),
            comfy_gpu_cache: Mutex::new(HashMap::new()),
            comfy_gpu_mode: Mutex::new("auto".to_string()),
            comfy_started_cpu: Mutex::new(None),
            comfy_output: Arc::new(Mutex::new(std::collections::VecDeque::new())),
            comfy_last_exit: Arc::new(Mutex::new(None)),
            comfy_log: Arc::new(crate::commands::comfy_exit::ComfyLog::in_log_dir()),
            comfy_crash_restarts: Mutex::new(std::collections::VecDeque::new()),
            comfy_start_at: Mutex::new(None),
            install_mlx_diffusion: crate::install_state::InstallSlot::default(),
            install_mlx_image_model: crate::install_state::InstallSlot::default(),
            install_mlx_video: crate::install_state::InstallSlot::default(),
            install_video_model: crate::install_state::InstallSlot::default(),
            install_music: crate::install_state::InstallSlot::default(),
            install_mesh3d: crate::install_state::InstallSlot::default(),
            video_progress: crate::install_state::InstallSlot::default(),
            video_process: Arc::new(Mutex::new(None)),
        }
    }
}

impl AppState {
    /// Install-progress accessors for the in-process MLX media engine — each
    /// returns a cloned handle (`InstallSlot` is a cheap `Arc`-backed clone),
    /// matching the accessor-method convention the ported `commands::mlx` /
    /// `commands::video` code expects (`state.install_mlx_diffusion()` etc.).
    pub fn install_mlx_diffusion(&self) -> crate::install_state::InstallSlot {
        self.install_mlx_diffusion.clone()
    }
    pub fn install_mlx_image_model(&self) -> crate::install_state::InstallSlot {
        self.install_mlx_image_model.clone()
    }
    pub fn install_mlx_video(&self) -> crate::install_state::InstallSlot {
        self.install_mlx_video.clone()
    }
    pub fn install_video_model(&self) -> crate::install_state::InstallSlot {
        self.install_video_model.clone()
    }
    pub fn install_music(&self) -> crate::install_state::InstallSlot {
        self.install_music.clone()
    }
    pub fn install_mesh3d(&self) -> crate::install_state::InstallSlot {
        self.install_mesh3d.clone()
    }
    pub fn video_progress(&self) -> crate::install_state::InstallSlot {
        self.video_progress.clone()
    }
    /// Cloned `Arc` handle to the video-subprocess mutex — cheap, and lets a
    /// spawned reaper thread hold its own reference without needing the
    /// (non-`Clone`) `AppState` itself. See the `video_process` field doc.
    pub fn video_process(&self) -> Arc<Mutex<Option<Child>>> {
        self.video_process.clone()
    }
    /// Resolved Python binary path, or `None` when no real Python was found
    /// on this box (`python_bin` stores `""` as that sentinel — see the field
    /// doc comment above).
    pub fn python_bin(&self) -> Option<String> {
        let bin = self.python_bin.lock().unwrap().clone();
        if bin.is_empty() { None } else { Some(bin) }
    }
}

// On Windows, spawn child processes without flashing a console window.
// Applied to every taskkill/kill call so LU's process lifecycle stays invisible
// to the user. 0x08000000 = CREATE_NO_WINDOW.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

impl AppState {
    /// Stop every MLX install that is running, image and video, engine and
    /// model. Returns how many there were.
    pub fn cancel_mlx_installs(&self) -> usize {
        [
            &self.install_mlx_diffusion,
            &self.install_mlx_image_model,
            &self.install_mlx_video,
            &self.install_video_model,
            &self.install_music,
            &self.install_mesh3d,
        ]
        .into_iter()
        .filter(|slot| slot.cancel())
        .count()
    }

    /// Kill every subprocess we spawned (the Cloudflare tunnel, ComfyUI,
    /// Ollama, Claude Code, Whisper).
    ///
    /// Live testing on 2026-05-25 showed that Tauri v2's `app.exit(0)` returns
    /// from the run loop on Windows WITHOUT actually dropping the managed
    /// `AppState` — the process exits before Drop fires, so children spawned
    /// in `auto_start_*` survived every "graceful" quit path (tray → Quit,
    /// auto-updater's `exit_app`, etc.). The `Drop` impl below is still
    /// correct, but we can't rely on it firing. Call this method explicitly
    /// from every quit path instead so a user's Ollama-orphan stays fixed even
    /// when Tauri's destructor chain skips us.
    pub fn shutdown_subprocesses(&self) {
        // The Cloudflare quick tunnel — FIRST, and the position is an
        // argument, not an accident. `the_tunnel_is_the_first_thing_the_quit_path_kills`
        // (remote.rs) holds this line here; moving it turns that test red.
        //
        // Why it belongs in this method at all: the method exists because
        // Tauri v2 may skip our destructors, and every other daemon was moved
        // into it for that reason. The tunnel was left hanging on
        // `Drop for RemoteServer` alone, i.e. on precisely the mechanism this
        // method exists to work around. A survivor is not a resource leak like
        // a stray Ollama — it keeps a public `*.trycloudflare.com` address
        // pointed at 127.0.0.1:11435, and the next launch binds that same
        // port, so the stranger's tunnel silently serves the new session while
        // `tunnel_status` reports the tunnel as off (T-39).
        //
        // Why FIRST: while the tunnel is up, the internet still reaches the
        // remote server on 11435, which proxies through to Ollama and ComfyUI
        // — the daemons the rest of this method is in the middle of killing.
        // Every branch below is a blocking call (the `taskkill … .output()`
        // waits on Windows, the `lsof` shell-out for the MLX port on macOS, a
        // process-table walk for the trainer and the installer trees), so
        // "last" would hold that door open across all of them. Nothing below
        // depends on the tunnel, so first costs nothing.
        //
        // The kill itself takes the slot and walks the tree; see
        // `remote::shutdown_tunnel`.
        crate::commands::remote::shutdown_tunnel(&self.remote);

        // Windows: every sandboxed process ends, then LU's saved keys open,
        // so an older LU reads them after a downgrade (commands/secret.rs,
        // `open_for_quit`). The next start seals them again. Runs on every
        // quit path: this method, and `RunEvent::Exit`, which Windows also
        // reaches when the user logs off or shuts down (WM_ENDSESSION).
        #[cfg(windows)]
        crate::commands::secret::vault_seal::open_for_quit();

        if let Ok(mut proc) = self.ollama_process.lock() {
            // take(), not a borrow: leaving the pid in the slot let the Drop
            // pass below fire a second taskkill at it.
            if let Some(child) = proc.take() {
                let pid = child.id();
                #[cfg(windows)]
                {
                    let _ = std::process::Command::new("taskkill")
                        .args(["/pid", &pid.to_string(), "/T", "/F"])
                        .creation_flags(CREATE_NO_WINDOW)
                        .output();
                    drop(child);
                }
                #[cfg(not(windows))]
                {
                    let mut child = child;
                    let _ = child.kill();
                    let _ = pid;
                }
                println!("[Ollama] Stopped (explicit shutdown)");
            }
        }

        // Built-in engine (bundled llama-server, P1). Plain kill on all
        // platforms — it's a single loopback process with no child tree, so
        // the taskkill /T dance the daemons need isn't required here.
        // Said before the kill: a start that is still loading this model must
        // read the empty slot as a stop and not start the model again while
        // the app is on its way out.
        self.engine_stop_requested.store(true, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut engine) = self.bundled_engine.lock() {
            if let Some(ref mut e) = *engine {
                let _ = e.child.kill();
                println!("[Engine] LU Engine stopped (explicit shutdown)");
            }
            *engine = None;
        }

        // Built-in embeddings server (P5) — same plain-kill treatment.
        if let Ok(mut embed) = self.bundled_embed.lock() {
            if let Some(ref mut e) = *embed {
                let _ = e.child.kill();
                println!("[Engine] LU Engine embeddings server stopped (explicit shutdown)");
            }
            *embed = None;
        }

        if let Ok(mut proc) = self.comfy_process.lock() {
            // take(), not a borrow: leaving the pid in the slot let the Drop
            // pass below fire a second taskkill at it.
            if let Some(child) = proc.take() {
                let pid = child.id();
                #[cfg(windows)]
                {
                    let _ = std::process::Command::new("taskkill")
                        .args(["/pid", &pid.to_string(), "/T", "/F"])
                        .creation_flags(CREATE_NO_WINDOW)
                        .output();
                    drop(child);
                }
                #[cfg(not(windows))]
                {
                    let mut child = child;
                    let _ = child.kill();
                    let _ = pid;
                }
                println!("[ComfyUI] Stopped (explicit shutdown)");
            }
        }

        // In-process MLX video subprocess (`mlx_video.*.generate`). Plain kill —
        // it's a single Python process, no child tree to walk.
        if let Ok(mut proc) = self.video_process.lock() {
            if let Some(ref mut child) = *proc {
                let _ = child.kill();
                println!("[MLX] video subprocess stopped (explicit shutdown)");
            }
            *proc = None;
        }

        // MLX image sidecar (server.py on MLX_PORT). `mlx_start` deliberately
        // drops the Child handle — the sidecar outlives individual renders and
        // is addressed over loopback — so quitting used to orphan the venv
        // Python forever (observed live: LU gone, server.py still resident).
        // Kill it by its listening port. This is the ONLY thing that stops the
        // sidecar process; `mlx_unload` (the control the UI does have) frees the
        // resident model and leaves the server up. The line used to say "same
        // mechanism as the Stop button" — there was no Stop button, and the
        // `mlx_stop` that described one had no bridge and no caller (KF-19,
        // removed 01.09.2026).
        //
        // The server this session started is ended through its handle first,
        // so it is waited on. The port sweep stays for the one this session
        // only found: a sidecar left behind by a run that ended hard.
        crate::commands::mlx::stop_sidecar();
        crate::commands::mlx::stop_mflux();
        // A track holds its models as a process of its own, like an image of
        // the second engine.
        crate::commands::music::stop();
        // And a 3D model of the Mac's 3D engine, the same way.
        crate::commands::mesh3d::stop();
        // And a character training, the same way.
        crate::commands::mlx::train::stop();
        // Only a sidecar of THIS app (its server.py, started by this process
        // or orphaned by an earlier run of it), and never from a test: this
        // path also runs in `Drop for AppState`, and `cargo test` ended the
        // real LU's sidecar through it (N2, 13.11.2026).
        #[cfg(target_os = "macos")]
        {
            if !crate::commands::mlx::sweep_orphaned_sidecar().is_empty() {
                println!("[MLX] image sidecar stopped (explicit shutdown)");
            }
        }

        // MLX installs: pip and the hub downloads. Each one registers the
        // process it waits on with its slot, and until 08.10.2026 nothing on
        // the quit path asked the slots, so a 3 GB pip run went on with no app
        // left to show or stop it.
        if self.cancel_mlx_installs() > 0 {
            println!("[MLX] running install stopped (explicit shutdown)");
        }

        // Character-LoRA training. The PID sits in AppState like every other
        // long-running child, but shutdown skipped it — so quitting during a
        // training run left an orphaned Python process holding the GPU, and
        // the UI that could have cancelled it was gone. Training is the
        // longest-lived and most VRAM-hungry child the app spawns.
        if let Ok(mut slot) = self.trainer_process.lock() {
            if let Some(pid) = slot.take() {
                crate::commands::trainer::kill_trainer_tree(pid);
                println!("[Trainer] Training stopped (explicit shutdown)");
            }
        }

        // Installer children (git clone, pip and everything pip forks). Unlike
        // every slot above, these live in a registry inside `commands::install`
        // rather than in AppState — the installers run on detached worker
        // threads that outlive the command's State borrow. Quitting mid-install
        // used to leave the whole pip tree resident with no UI left to stop it
        // (OI-7).
        let killed = crate::commands::install::kill_installer_children();
        if killed > 0 {
            println!("[Install] {killed} installer child tree(s) stopped (explicit shutdown)");
        }

        if let Ok(mut whisper) = self.whisper.lock() {
            whisper.stop();
        }
        // Parakeet dictation's server (#233), when it was started.
        #[cfg(desktop)]
        crate::commands::parakeet::stop();
        // An audio edit that still cuts or transcribes (#308).
        #[cfg(desktop)]
        crate::commands::audio_edit::shutdown();

        // The voice loop sidecar. It would leave by itself once its stdin
        // closes with this process; stopping it here means quit does not
        // return while it still holds its port and the model files, which is
        // what an update that replaces the installation trips over on Windows.
        self.voice_loop.shutdown();

        // A computer use action that is still running stops with the app.
        #[cfg(desktop)]
        self.computer.shutdown();
    }
}

impl Drop for AppState {
    fn drop(&mut self) {
        // Belt-and-suspenders. Tauri v2 doesn't reliably drop the managed
        // state on `app.exit(0)` on Windows, so every quit path explicitly
        // calls `shutdown_subprocesses` itself (see `commands::system::exit_app`
        // and the tray "quit" handler in `lib.rs`). This Drop covers the
        // remaining "Tauri-managed shutdown DID happen to run our Drop" case
        // — and every branch now take()s its slot, so a second pass has
        // nothing left to kill. It used to leave the pids in place and call
        // the re-kill harmless; `taskkill /T /F` on a pid Windows has since
        // recycled is not harmless, it takes out a stranger's process tree.
        self.shutdown_subprocesses();
    }
}

#[cfg(test)]
mod shutdown_tests {
    use super::*;

    // `sleep 30` on Unix, `ping` on Windows, and "is this pid a live process"
    // in the terms of whichever kernel is answering — see `test_support`. The
    // Unix behaviour is unchanged; before, both were spelled out here in Unix
    // terms only, which is what switched this test off on Windows.
    use crate::test_support::{is_alive as alive, sleeper as sleeper_cmd};

    /// A live child that outlives the test unless something kills it.
    fn sleeper() -> std::process::Child {
        sleeper_cmd(30)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn sleeper")
    }

    /// The quit path is normally only reachable through the Tauri exit (tray
    /// Quit / exit_app), which cannot be triggered from a test or from a shell.
    /// It is a plain method though, so it CAN be exercised with real children —
    /// which is the only runtime proof available for it on this machine.
    #[test]
    fn shutdown_kills_the_tracked_children_and_empties_the_slots() {
        // Runde 2 Nachlauf: `shutdown_subprocesses` reaches the process-wide
        // installer-children registry (`install::kill_installer_children`),
        // which under the parallel test harness would otherwise SIGKILL
        // another test's still-running pip/venv child. See
        // `installer_children_test_lock`'s doc comment.
        let _installer_children_guard = crate::commands::install::installer_children_test_lock();
        let state = AppState::new();

        let ollama = sleeper();
        let comfy = sleeper();
        let ollama_pid = ollama.id();
        let comfy_pid = comfy.id();
        *state.ollama_process.lock().unwrap() = Some(ollama);
        *state.comfy_process.lock().unwrap() = Some(comfy);

        // The trainer is tracked as a bare pid, which is exactly why the
        // shutdown used to skip it (d038209).
        let trainer = sleeper();
        let trainer_pid = trainer.id();
        std::mem::forget(trainer); // only the pid is tracked, as in the real flow
        *state.trainer_process.lock().unwrap() = Some(trainer_pid);

        // The three assertions below only mean something if all three children
        // were actually running when the shutdown fired. A sleeper that had
        // died on its own — or a pid that never belonged to the process the
        // test thinks it does — would make every one of them pass while
        // nothing was killed at all.
        for (what, pid) in [
            ("ollama", ollama_pid),
            ("comfyui", comfy_pid),
            ("trainer", trainer_pid),
        ] {
            assert!(alive(pid), "the {what} child was not running to begin with");
        }

        state.shutdown_subprocesses();
        std::thread::sleep(std::time::Duration::from_millis(400));

        assert!(!alive(ollama_pid), "ollama child survived the shutdown");
        assert!(!alive(comfy_pid), "comfyui child survived the shutdown");
        assert!(!alive(trainer_pid), "TRAINER survived the shutdown (d038209)");

        // Slots emptied, so the Drop pass has nothing left to fire at — a pid
        // Windows may have recycled by then (3f3427c).
        assert!(state.ollama_process.lock().unwrap().is_none());
        assert!(state.comfy_process.lock().unwrap().is_none());
        assert!(state.trainer_process.lock().unwrap().is_none());
    }

    /// A pid can outlive the SIGTERM by a scheduler tick; polling is the
    /// honest form of "it died", asserting straight away is a race.
    fn dies_within(pid: u32, budget: std::time::Duration) -> bool {
        let deadline = std::time::Instant::now() + budget;
        while std::time::Instant::now() < deadline {
            if !alive(pid) {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        !alive(pid)
    }

    /// A stand-in for the cloudflared quick tunnel, parked in the slot the
    /// real one lives in.
    fn park_a_tunnel(state: &AppState) -> u32 {
        let child = sleeper();
        let pid = child.id();
        state.remote.lock().unwrap().tunnel_child = Some(child);
        assert!(alive(pid), "the stand-in tunnel was not running to begin with");
        pid
    }

    /// KF-1. Every other daemon is killed from this method because Tauri v2
    /// may skip `Drop`; the tunnel was left hanging on `Drop for RemoteServer`
    /// alone, i.e. on exactly the mechanism this method exists to replace. A
    /// survivor keeps a public *.trycloudflare.com address pointed at
    /// 127.0.0.1:11435, and the next launch binds that port (T-39).
    #[test]
    fn shutdown_takes_the_tunnel_with_it() {
        let _installer_children_guard = crate::commands::install::installer_children_test_lock();
        let state = AppState::new();
        let pid = park_a_tunnel(&state);

        state.shutdown_subprocesses();

        assert!(
            dies_within(pid, std::time::Duration::from_secs(5)),
            "the TUNNEL survived the explicit quit path (KF-1)",
        );
    }

    /// Separate property, separate test: the slot has to be EMPTY afterwards.
    /// `Drop for AppState` runs `shutdown_subprocesses` again and the managed
    /// state's own `Drop for RemoteServer` may follow it — a second kill would
    /// go through `kill_tree`, whose snapshot includes the root, at a pid the
    /// kernel is free to have recycled by then.
    #[test]
    fn shutdown_empties_the_tunnel_slot_so_a_second_pass_finds_nothing() {
        let _installer_children_guard = crate::commands::install::installer_children_test_lock();
        let state = AppState::new();
        let pid = park_a_tunnel(&state);

        state.shutdown_subprocesses();

        assert!(
            state.remote.lock().unwrap().tunnel_pid().is_none(),
            "the tunnel slot still holds pid {pid} — the Drop pass will kill it a second time",
        );
    }

    /// Third property: the kill is a TREE kill. `cloudflared` is spawned
    /// through `spawn_piped` and may have children of its own; a plain
    /// `Child::kill` would reap the root and leave them adopted by init, which
    /// is the same orphan one level down.
    #[test]
    #[cfg(unix)]
    fn shutdown_takes_the_tunnels_children_with_it() {
        let _installer_children_guard = crate::commands::install::installer_children_test_lock();
        let state = AppState::new();

        let mut cmd = std::process::Command::new(crate::test_support::posix_shell());
        cmd.arg("-c").arg("sleep 30 & sleep 30");
        let child = crate::process_util::spawn_piped(cmd).expect("spawn a tunnel stand-in");
        let pid = child.id();
        std::thread::sleep(std::time::Duration::from_millis(400));

        let mut sys = sysinfo::System::new();
        sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
        let kids = crate::commands::shell::descendants(pid, &sys);
        assert!(!kids.is_empty(), "the stand-in spawned nothing — test setup is wrong");

        state.remote.lock().unwrap().tunnel_child = Some(child);
        state.shutdown_subprocesses();

        for p in kids.iter().copied().chain(std::iter::once(pid)) {
            assert!(
                dies_within(p, std::time::Duration::from_secs(5)),
                "{p} survived the quit path — the tunnel was killed, not its tree",
            );
        }
    }

    /// Quitting with nothing running must not panic or block.
    #[test]
    fn shutdown_on_an_idle_state_is_a_no_op() {
        let _installer_children_guard = crate::commands::install::installer_children_test_lock();
        let state = AppState::new();
        state.shutdown_subprocesses();
        state.shutdown_subprocesses();
    }
}
