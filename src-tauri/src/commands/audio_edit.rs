//! Audio editing (GitHub #308): a long recording in, the parts the user asked
//! for out, as a new file next to the original.
//!
//! The steps the interface walks through (src/api/audio-edit.ts):
//!
//!   1. `audio_edit_transcribe`: the words with their times. Runs
//!      `resources/audio_edit.py` on the Python dictation uses (faster-whisper,
//!      and with it PyAV, which carries FFmpeg's decoders and filters). The
//!      Whisper model is LU's own verified copy: fetched once from its pinned
//!      revision on Hugging Face, kept only when size and sha256 match, with
//!      bytes, speed and time left on the bar.
//!   2. The chat model picks what to keep, in the interface. The user checks
//!      and changes the list.
//!   3. `audio_edit_render`: the kept stretches, joined with short fades,
//!      cleaned of steady noise when asked, written to `<name> (edited).<ext>`.
//!      The original is only read. A run that fails or is cancelled leaves
//!      no half file behind.
//!
//! One job at a time. The interface polls `audio_edit_job`.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::commands::parakeet::next_rate;
use crate::commands::voice_loop::fetch::{fetch_verified, http_client, is_verified, FetchError};
use crate::commands::voice_loop::manifest::RemoteFile;
use crate::state::AppState;

// ── the model ───────────────────────────────────────────────────────────────

/// faster-whisper "base", the multilingual model dictation uses, by its
/// CTranslate2 conversion (Systran, MIT, from OpenAI Whisper, MIT). Pinned to
/// one revision; the digests were read off that revision's files.
const MODEL_REPO: &str = "Systran/faster-whisper-base";
const MODEL_REVISION: &str = "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66";
const MODEL_DIR: &str = "faster-whisper-base";
const MODEL_FILES: [(&str, u64, &str); 4] = [
    ("model.bin", 145_217_532, "d01c3014881c9c6f3133c182f3d2887eb6ca1c789a7538c5c007196857a0a6a9"),
    ("config.json", 2_309, "56a6d8110d311f19c8f0471e562832c7527f146b567275bfca59fcf7c184da9a"),
    ("tokenizer.json", 2_203_239, "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab"),
    ("vocabulary.txt", 459_861, "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913"),
];

fn model_remote(file: &str, size: u64, sha256: &str) -> RemoteFile {
    RemoteFile {
        url: format!("https://huggingface.co/{MODEL_REPO}/resolve/{MODEL_REVISION}/{file}"),
        size,
        sha256: sha256.to_string(),
    }
}

fn model_dir() -> PathBuf {
    crate::os_paths::data_dir().join("audio-edit").join(MODEL_DIR)
}

fn model_bytes() -> u64 {
    MODEL_FILES.iter().map(|(_, size, _)| size).sum()
}

/// Every file of the model is on disk under its own name. A file under its
/// real name is always a verified one (`fetch_verified` writes a twin first),
/// so the size is enough here; the digest was checked when it arrived.
fn model_present(dir: &Path) -> bool {
    MODEL_FILES.iter().all(|(name, size, _)| std::fs::metadata(dir.join(name)).map(|m| m.is_file() && m.len() == *size).unwrap_or(false))
}

// ── the new file ────────────────────────────────────────────────────────────

/// The type of the new file: the same as the original where LU can write it,
/// else m4a (AAC), which every system plays.
pub(crate) fn output_extension(input: &Path) -> &'static str {
    match input.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("wav") => "wav",
        Some("flac") => "flac",
        Some("mp3") => "mp3",
        _ => "m4a",
    }
}

/// `<name> (edited).<ext>` beside the original, or `(edited 2)` and so on
/// when that name is taken. Never the original itself.
pub(crate) fn output_path(input: &Path, exists: impl Fn(&Path) -> bool) -> PathBuf {
    let dir = input.parent().map(Path::to_path_buf).unwrap_or_default();
    let stem = input.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "audio".to_string());
    let ext = output_extension(input);
    let mut n = 1;
    loop {
        let label = if n == 1 { "edited".to_string() } else { format!("edited {n}") };
        let candidate = dir.join(format!("{stem} ({label}).{ext}"));
        if candidate != input && !exists(&candidate) {
            return candidate;
        }
        n += 1;
    }
}

fn partial_path(out: &Path) -> PathBuf {
    let mut name = out.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(".partial");
    out.with_file_name(name)
}

// ── the job ─────────────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Segment {
    pub start: f64,
    pub end: f64,
    pub text: String,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    #[default]
    Idle,
    Download,
    Transcribe,
    Render,
    Done,
    Error,
    Cancelled,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    /// Counts up with every new job, so the interface knows a view is its own.
    pub id: u64,
    pub phase: Phase,
    /// What the step is: "transcribe" or "render".
    pub kind: String,
    /// Download: bytes. Transcribe and render: seconds of the recording.
    pub done: f64,
    pub total: f64,
    pub bytes_per_second: u64,
    pub segment_count: usize,
    pub language: Option<String>,
    pub output: Option<String>,
    pub error: Option<String>,
}

#[derive(Default)]
struct Job {
    view: Mutex<JobView>,
    segments: Mutex<Vec<Segment>>,
    child: Mutex<Option<Child>>,
    rate_mark: Mutex<Option<(Instant, u64)>>,
    cancel: AtomicBool,
}

fn job() -> &'static Job {
    static J: OnceLock<Job> = OnceLock::new();
    J.get_or_init(Job::default)
}

fn running(phase: Phase) -> bool {
    matches!(phase, Phase::Download | Phase::Transcribe | Phase::Render)
}

/// Starts a new job, or refuses while one runs.
fn begin(kind: &str, phase: Phase) -> Result<u64, String> {
    let j = job();
    let mut v = j.view.lock().unwrap();
    if running(v.phase) {
        return Err("Another recording is being worked on. Wait for it or cancel it.".to_string());
    }
    let id = v.id + 1;
    *v = JobView { id, phase, kind: kind.to_string(), ..JobView::default() };
    j.segments.lock().unwrap().clear();
    *j.rate_mark.lock().unwrap() = None;
    j.cancel.store(false, Ordering::SeqCst);
    Ok(id)
}

fn finish(result: Result<(), String>) {
    let j = job();
    let mut v = j.view.lock().unwrap();
    v.bytes_per_second = 0;
    match result {
        Ok(()) => v.phase = Phase::Done,
        Err(_) if j.cancel.load(Ordering::SeqCst) => v.phase = Phase::Cancelled,
        Err(e) => {
            v.phase = Phase::Error;
            v.error = Some(e);
        }
    }
}

/// One line of the worker, applied to the job. Returns the worker's error
/// sentence when the line is one.
pub(crate) fn apply_line(view: &mut JobView, segments: &mut Vec<Segment>, line: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    match value.get("type").and_then(|t| t.as_str())? {
        "duration" => {
            if let Some(secs) = value.get("secs").and_then(|s| s.as_f64()) {
                view.total = secs;
            }
        }
        "progress" => {
            if let Some(secs) = value.get("secs").and_then(|s| s.as_f64()) {
                view.done = if view.total > 0.0 { secs.min(view.total) } else { secs };
            }
        }
        "segment" => {
            if let Ok(segment) = serde_json::from_value::<Segment>(value) {
                segments.push(segment);
                view.segment_count = segments.len();
            }
        }
        "done" => {
            if let Some(language) = value.get("language").and_then(|l| l.as_str()) {
                view.language = Some(language.to_string());
            }
            if view.total > 0.0 {
                view.done = view.total;
            }
        }
        "error" => {
            return Some(value.get("message").and_then(|m| m.as_str()).unwrap_or("The recording could not be worked on.").to_string());
        }
        _ => {}
    }
    None
}

fn script_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .resource_dir()
        .ok()
        .map(|d| d.join("resources").join("audio_edit.py"))
        .filter(|p| p.is_file())
        .or_else(|| [PathBuf::from("resources/audio_edit.py"), PathBuf::from("src-tauri/resources/audio_edit.py")].into_iter().find(|p| p.is_file()))
        .ok_or_else(|| "Audio editing is missing a file of LU (audio_edit.py). Reinstall LU to restore it.".to_string())
}

fn python(app: &AppHandle) -> Result<String, String> {
    let state = app.state::<AppState>();
    crate::commands::whisper::dictation_python(&state)
        .ok_or_else(|| "Speech recognition is not set up yet. Set up Voice first.".to_string())
}

/// Runs the worker with `request` on stdin until it ends. Every line it
/// prints goes into the job.
fn run_worker(python: &str, script: &Path, request: &serde_json::Value) -> Result<(), String> {
    let j = job();
    let mut cmd = crate::commands::whisper::dictation_command(python);
    cmd.arg("-B").arg(script).stdin(Stdio::piped());
    let mut child = crate::process_util::spawn_piped(cmd).map_err(|e| format!("Audio editing could not start: {}", crate::os_error::io_english(&e)))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    *j.child.lock().unwrap() = Some(child);
    if j.cancel.load(Ordering::SeqCst) {
        stop_child();
        return Err("cancelled".to_string());
    }
    if let Some(mut stdin) = stdin {
        let _ = writeln!(stdin, "{request}");
    }
    // The worker's own warnings, read so the pipe never fills. They hold no
    // transcript text; the last lines say why a worker died without a word.
    let tail = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(mut stderr) = stderr {
            let _ = stderr.read_to_string(&mut text);
        }
        text.lines().rev().take(3).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" | ")
    });
    let mut failure = None;
    if let Some(stdout) = stdout {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let mut v = j.view.lock().unwrap();
            let mut segments = j.segments.lock().unwrap();
            if let Some(e) = apply_line(&mut v, &mut segments, &line) {
                failure = Some(e);
            }
        }
    }
    let status = j.child.lock().unwrap().take().map(|mut c| c.wait());
    let stderr_tail = tail.join().unwrap_or_default();
    if j.cancel.load(Ordering::SeqCst) {
        return Err("cancelled".to_string());
    }
    if let Some(e) = failure {
        return Err(e);
    }
    match status {
        Some(Ok(s)) if s.success() => Ok(()),
        _ => {
            tracing::warn!(target: "audio_edit", "worker ended without an answer: {}", stderr_tail.chars().take(300).collect::<String>());
            Err("The recording could not be worked on. LU may not be able to read this file.".to_string())
        }
    }
}

fn stop_child() {
    if let Some(mut child) = job().child.lock().unwrap().take() {
        let _ = crate::process_util::kill_tree(&mut child);
        let _ = child.wait();
    }
}

async fn ensure_model() -> Result<PathBuf, String> {
    let j = job();
    let dir = model_dir();
    if model_present(&dir) {
        return Ok(dir);
    }
    {
        let mut v = j.view.lock().unwrap();
        v.phase = Phase::Download;
        v.total = model_bytes() as f64;
        v.done = 0.0;
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("The speech model could not be saved: {}", crate::os_error::io_english(&e)))?;
    let client = http_client()?;
    let mut before = 0u64;
    for (name, size, sha256) in MODEL_FILES {
        let remote = model_remote(name, size, sha256);
        let dest = dir.join(name);
        if !is_verified(&dest, &remote) {
            let mut progress = |n: u64| {
                let done = before + n.min(size);
                let rate = next_rate(&mut j.rate_mark.lock().unwrap(), Instant::now(), done);
                let mut v = j.view.lock().unwrap();
                v.done = done as f64;
                if let Some(r) = rate {
                    v.bytes_per_second = r;
                }
            };
            match fetch_verified(&client, &remote, &dest, &j.cancel, &mut progress).await {
                Ok(()) => tracing::info!(target: "audio_edit", "{name} of {MODEL_REPO} at {MODEL_REVISION} ({size} bytes, sha256 {sha256}) matches the pin"),
                Err(FetchError::Cancelled) => return Err("cancelled".to_string()),
                Err(e) => return Err(e.user_message("the speech model")),
            }
        }
        before += size;
    }
    Ok(dir)
}

// ── commands ────────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Readiness {
    /// Speech recognition is installed (faster-whisper in dictation's Python).
    pub speech: bool,
    /// The model is on disk already; else it is fetched on the first run.
    pub model: bool,
    pub model_bytes: u64,
}

#[tauri::command]
pub async fn audio_edit_ready(app: AppHandle) -> Result<Readiness, String> {
    tokio::task::spawn_blocking(move || Readiness {
        speech: python(&app).is_ok(),
        model: model_present(&model_dir()),
        model_bytes: model_bytes(),
    })
    .await
    .map_err(|e| format!("audio_edit_ready: {e}"))
}

fn checked_input(path: &str) -> Result<PathBuf, String> {
    let input = PathBuf::from(path);
    if !input.is_file() {
        return Err("This file is not there any more.".to_string());
    }
    Ok(input)
}

#[tauri::command]
pub async fn audio_edit_transcribe(app: AppHandle, path: String) -> Result<u64, String> {
    let input = checked_input(&path)?;
    let python = python(&app)?;
    let script = script_path(&app)?;
    let id = begin("transcribe", Phase::Transcribe)?;
    tauri::async_runtime::spawn(async move {
        let result = async {
            let model = ensure_model().await?;
            {
                let mut v = job().view.lock().unwrap();
                v.phase = Phase::Transcribe;
                v.done = 0.0;
                v.total = 0.0;
                v.bytes_per_second = 0;
            }
            let request = serde_json::json!({ "job": "transcribe", "path": input, "model_dir": model });
            tokio::task::spawn_blocking(move || run_worker(&python, &script, &request))
                .await
                .map_err(|e| format!("audio_edit worker: {e}"))?
        }
        .await;
        finish(result);
    });
    Ok(id)
}

#[tauri::command]
pub async fn audio_edit_render(app: AppHandle, path: String, keep: Vec<(f64, f64)>, denoise: bool) -> Result<u64, String> {
    let input = checked_input(&path)?;
    if keep.is_empty() {
        return Err("Pick at least one part to keep.".to_string());
    }
    let python = python(&app)?;
    let script = script_path(&app)?;
    let out = output_path(&input, |p| p.exists());
    let partial = partial_path(&out);
    let id = begin("render", Phase::Render)?;
    tauri::async_runtime::spawn(async move {
        let request = serde_json::json!({ "job": "render", "path": input, "out": out, "partial": partial, "keep": keep, "denoise": denoise });
        let worked = tokio::task::spawn_blocking({
            let partial = partial.clone();
            let out = out.clone();
            move || {
                run_worker(&python, &script, &request)?;
                std::fs::rename(&partial, &out).map_err(|e| format!("The new file could not be saved: {}", crate::os_error::io_english(&e)))
            }
        })
        .await
        .map_err(|e| format!("audio_edit worker: {e}"))
        .and_then(|r| r);
        if worked.is_err() {
            let _ = std::fs::remove_file(&partial);
        } else {
            job().view.lock().unwrap().output = Some(out.to_string_lossy().to_string());
        }
        finish(worked);
    });
    Ok(id)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobAnswer {
    #[serde(flatten)]
    pub view: JobView,
    /// The segments from `from` on, so a long transcript is not sent again with every poll.
    pub segments: Vec<Segment>,
}

#[tauri::command]
pub fn audio_edit_job(from: Option<usize>) -> JobAnswer {
    let j = job();
    let view = j.view.lock().unwrap().clone();
    let segments = j.segments.lock().unwrap();
    let from = from.unwrap_or(0).min(segments.len());
    JobAnswer { view, segments: segments[from..].to_vec() }
}

/// The kinds of file the picker offers. PyAV reads them all, a video for its sound.
const AUDIO_EXTENSIONS: [&str; 11] = ["wav", "mp3", "m4a", "aac", "flac", "ogg", "opus", "webm", "mp4", "mov", "mkv"];

/// The system's open dialog for one recording. None when it was closed.
#[tauri::command]
pub async fn audio_edit_pick() -> Result<Option<String>, String> {
    let picked = rfd::AsyncFileDialog::new()
        .set_title("Choose a recording")
        .add_filter("Audio", &AUDIO_EXTENSIONS)
        .pick_file()
        .await;
    Ok(picked.map(|f| f.path().to_string_lossy().to_string()))
}

/// The new file of the last edit, selected in Finder or Explorer. Only that
/// file: the interface names no path here.
#[tauri::command]
pub fn audio_edit_reveal() -> Result<(), String> {
    let output = job().view.lock().unwrap().output.clone().ok_or_else(|| "There is no new file yet.".to_string())?;
    crate::commands::download::reveal_in_file_manager(Path::new(&output))
}

#[tauri::command]
pub fn audio_edit_cancel() {
    job().cancel.store(true, Ordering::SeqCst);
    stop_child();
}

/// The app is quitting: no worker is left behind.
pub fn shutdown() {
    audio_edit_cancel();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_new_file_sits_beside_the_original_and_never_replaces_it() {
        let input = Path::new("/rec/Interview Koch.m4a");
        assert_eq!(output_path(input, |_| false), Path::new("/rec/Interview Koch (edited).m4a"));
        let taken = |p: &Path| p.ends_with("Interview Koch (edited).m4a") || p.ends_with("Interview Koch (edited 2).m4a");
        assert_eq!(output_path(input, taken), Path::new("/rec/Interview Koch (edited 3).m4a"));
        // An original that already carries the name is skipped, not written over.
        let edited = Path::new("/rec/talk (edited).wav");
        assert_eq!(output_path(Path::new("/rec/talk.wav"), |p| p == edited), Path::new("/rec/talk (edited 2).wav"));
        assert_eq!(partial_path(Path::new("/rec/a (edited).wav")), Path::new("/rec/a (edited).wav.partial"));
    }

    #[test]
    fn the_type_stays_where_lu_can_write_it_else_m4a() {
        for (name, ext) in [("a.WAV", "wav"), ("a.flac", "flac"), ("a.mp3", "mp3"), ("a.m4a", "m4a"), ("a.ogg", "m4a"), ("a.mp4", "m4a"), ("a", "m4a")] {
            assert_eq!(output_extension(Path::new(name)), ext, "{name}");
        }
    }

    #[test]
    fn the_worker_lines_fill_the_view() {
        let mut view = JobView::default();
        let mut segments = Vec::new();
        for line in [
            r#"{"type": "duration", "secs": 7200.0}"#,
            r#"{"type": "segment", "start": 1.5, "end": 4.0, "text": "How long have you cooked here?"}"#,
            r#"{"type": "progress", "secs": 300.0}"#,
            "not json",
            r#"{"type": "progress", "secs": 9000.0}"#,
        ] {
            assert_eq!(apply_line(&mut view, &mut segments, line), None);
        }
        assert_eq!(view.total, 7200.0);
        assert_eq!(view.done, 7200.0, "progress never passes the length");
        assert_eq!(segments, vec![Segment { start: 1.5, end: 4.0, text: "How long have you cooked here?".into() }]);
        assert_eq!(view.segment_count, 1);
        assert_eq!(apply_line(&mut view, &mut segments, r#"{"type": "done", "language": "de"}"#), None);
        assert_eq!(view.language.as_deref(), Some("de"));
        assert_eq!(apply_line(&mut view, &mut segments, r#"{"type": "error", "message": "This file has no sound."}"#).as_deref(), Some("This file has no sound."));
    }

    #[test]
    fn the_model_is_pinned_to_one_revision_with_a_digest_for_every_file() {
        assert_eq!(MODEL_REVISION.len(), 40);
        for (name, size, sha) in MODEL_FILES {
            assert!(size > 0 && sha.len() == 64 && sha.chars().all(|c| c.is_ascii_hexdigit()), "{name}");
            assert!(model_remote(name, size, sha).url.starts_with("https://huggingface.co/Systran/faster-whisper-base/resolve/ebe41f70"));
        }
        assert_eq!(model_bytes(), 147_882_941);
    }

    #[test]
    fn one_job_at_a_time() {
        let first = begin("transcribe", Phase::Transcribe).unwrap();
        assert!(begin("render", Phase::Render).is_err());
        finish(Ok(()));
        let second = begin("render", Phase::Render).unwrap();
        assert_eq!(second, first + 1);
        job().cancel.store(true, Ordering::SeqCst);
        finish(Err("cancelled".into()));
        assert_eq!(job().view.lock().unwrap().phase, Phase::Cancelled);
    }
}
