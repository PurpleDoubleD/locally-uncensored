//! What LU knows when the ComfyUI it started ends on its own (GH #368).
//!
//! The report: on a 6 GB card about every second edit run ended with
//! ComfyUI gone, the Create tab said "ComfyUI stopped responding during
//! generation", and nothing anywhere said why. Three things were missing:
//!
//!   - The exit itself. `comfyui_status` reaped the dead child and wrote the
//!     status into the app log at most; nothing turned 0xC0000005 or a
//!     "CUDA out of memory" line into words, and the Create tab never asked.
//!   - The output of a ComfyUI that LU started at app launch. Only the manual
//!     start filled the ring buffer, the boot start printed to a console a
//!     shipped app does not have. That is the common case.
//!   - A file. Every line ComfyUI printed lived in memory and died with the
//!     app, so a user could send nothing.
//!
//! This module holds the pure parts: reading an exit, the restart budget and
//! the ComfyUI log file. process.rs does the watching and the restarting.

use std::collections::VecDeque;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

/// The file the ComfyUI output goes to, next to the app's own log.
pub const COMFY_LOG_FILE: &str = "comfyui.log";
/// The one older file kept when the current one is full.
pub const COMFY_LOG_PREVIOUS: &str = "comfyui.1.log";
/// A full file is moved aside at this size. Two files at most, so the log
/// never takes more than about 10 MB however long ComfyUI runs.
pub const COMFY_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

/// Restarts after a crash that LU makes on its own, within [`RESTART_WINDOW`].
pub const RESTARTS_PER_WINDOW: usize = 2;
/// The window of the restart budget.
pub const RESTART_WINDOW: Duration = Duration::from_secs(10 * 60);

/// How the end of a ComfyUI reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ComfyExitKind {
    /// The graphics card ran out of memory (a CUDA or HIP allocation line).
    GraphicsMemory,
    /// The computer ran out of memory: RAM and page file, or Windows said
    /// so in the exit code.
    SystemMemory,
    /// Ended by a kill from outside (SIGKILL). On Linux that is most often
    /// the kernel's out of memory killer.
    Killed,
    /// A native crash: access violation, fail fast, segmentation fault.
    Crash,
    /// Ended with no sign of any of the above.
    Ended,
}

/// One end of a ComfyUI that LU started and did not stop.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComfyExit {
    pub pid: u32,
    pub kind: ComfyExitKind,
    /// The exit code as a person would look it up: `0xC0000005` for a
    /// Windows status, the plain number otherwise, `signal 9` for a signal.
    pub code: Option<String>,
    /// The last line of the output that names the problem, when there is one.
    pub line: Option<String>,
    /// The next start uses more careful memory settings (comfy_careful.rs).
    pub careful: bool,
    #[serde(skip)]
    pub at: Instant,
    /// Already reported to the Create tab once.
    #[serde(skip)]
    pub reported: bool,
}

/// Windows NTSTATUS codes a process can end with, the ones that mean memory.
const WIN_NO_MEMORY: u32 = 0xC000_0017;
const WIN_COMMITMENT_LIMIT: u32 = 0xC000_012D;
/// Closed with its console window. An end from outside, not a crash.
const WIN_CONTROL_C: u32 = 0xC000_013A;
/// A C++ exception nothing caught.
const WIN_CPP_EXCEPTION: u32 = 0xE06D_7363;
/// What the C runtime of Windows ends with after `abort()`: a C++ exception
/// out of a destructor, the way a full card inside ComfyUI's allocation graph
/// ends (comfy_careful.rs). Python itself never exits with it.
const WIN_ABORT: u32 = 3;

/// A native crash by its Windows code. Every other fault of the system counts,
/// not a list of the known ones: 0xC0000005 access violation, 0xC0000409 fail
/// fast, 0xC0000006 a model file that could not be read. A code that is not on
/// a list was "closed during the run" with no code to look up.
fn is_windows_crash(status: u32) -> bool {
    status == WIN_CPP_EXCEPTION || status == WIN_ABORT || (status >> 16 == 0xC000 && status != WIN_CONTROL_C)
}

/// Lines that mean the graphics card ran out of memory.
const GRAPHICS_MEMORY_LINES: &[&str] = &[
    "cuda out of memory",
    "hip out of memory",
    "allocation on device",
    "outofmemoryerror",
    "cublas_status_alloc_failed",
    "cudaerrormemoryallocation",
    "out of memory on device",
];

/// Lines that mean the computer ran out of memory.
const SYSTEM_MEMORY_LINES: &[&str] = &[
    "paging file is too small",
    "winerror 1455",
    // The same from Rust code (safetensors), in the language of the system.
    "os error 1455",
    "defaultcpuallocator: not enough memory",
    "defaultcpuallocator: can't allocate memory",
    "memoryerror",
    "cannot allocate memory",
    "std::bad_alloc",
    "not enough memory resources",
];

/// Lines a native crash leaves behind (faulthandler, glibc).
const CRASH_LINES: &[&str] = &[
    "windows fatal exception",
    "fatal python error",
    "segmentation fault",
];

/// How many of the last lines are read. An out of memory line from a run
/// an hour ago, which ComfyUI caught and survived, is not this exit's reason.
const TAIL_READ: usize = 40;

fn last_lines(tail: &[String]) -> &[String] {
    &tail[tail.len().saturating_sub(TAIL_READ)..]
}

fn any_line(tail: &[String], needles: &[&str]) -> bool {
    last_lines(tail).iter().any(|l| {
        let l = l.to_ascii_lowercase();
        needles.iter().any(|n| l.contains(n))
    })
}

/// What an exit means. The output comes first: a memory line names the
/// cause, the code only says how the process ended.
pub fn classify_exit(code: Option<i32>, signal: Option<i32>, tail: &[String]) -> ComfyExitKind {
    if any_line(tail, GRAPHICS_MEMORY_LINES) {
        return ComfyExitKind::GraphicsMemory;
    }
    if any_line(tail, SYSTEM_MEMORY_LINES) {
        return ComfyExitKind::SystemMemory;
    }
    if let Some(c) = code {
        let status = c as u32;
        if status == WIN_NO_MEMORY || status == WIN_COMMITMENT_LIMIT {
            return ComfyExitKind::SystemMemory;
        }
        if is_windows_crash(status) {
            return ComfyExitKind::Crash;
        }
    }
    match signal {
        Some(9) => return ComfyExitKind::Killed,
        Some(4 | 6 | 7 | 11) => return ComfyExitKind::Crash,
        _ => {}
    }
    if any_line(tail, CRASH_LINES) {
        return ComfyExitKind::Crash;
    }
    ComfyExitKind::Ended
}

/// The exit code the way it is looked up: a Windows status in hex.
pub fn exit_code_label(code: Option<i32>, signal: Option<i32>) -> Option<String> {
    if let Some(s) = signal {
        return Some(format!("signal {s}"));
    }
    let c = code?;
    // NTSTATUS values have the top bit set and read as negative i32.
    if c < 0 {
        Some(format!("0x{:08X}", c as u32))
    } else {
        Some(c.to_string())
    }
}

/// The last line that names a problem, cleaned of colour codes, at most 200
/// characters. Lines of a traceback that only name a file are skipped.
pub fn telling_line(tail: &[String]) -> Option<String> {
    let needles: Vec<&str> = GRAPHICS_MEMORY_LINES
        .iter()
        .chain(SYSTEM_MEMORY_LINES)
        .chain(CRASH_LINES)
        .chain(["error", "exception", "fatal", "killed"].iter())
        .copied()
        .collect();
    last_lines(tail).iter().rev().find_map(|raw| {
        let clean = strip_ansi(raw);
        let line = clean.trim();
        if line.is_empty() || line.starts_with("File \"") || line.starts_with("[start]") {
            return None;
        }
        let lower = line.to_ascii_lowercase();
        needles
            .iter()
            .any(|n| lower.contains(n))
            .then(|| line.chars().take(200).collect())
    })
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            for d in chars.by_ref() {
                if d.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Build the record of one exit.
pub fn read_exit(pid: u32, code: Option<i32>, signal: Option<i32>, tail: &[String], at: Instant) -> ComfyExit {
    ComfyExit {
        pid,
        kind: classify_exit(code, signal, tail),
        code: exit_code_label(code, signal),
        line: telling_line(tail),
        careful: false,
        at,
        reported: false,
    }
}

/// The code and the signal of a finished process.
pub fn status_parts(status: &std::process::ExitStatus) -> (Option<i32>, Option<i32>) {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        (status.code(), status.signal())
    }
    #[cfg(not(unix))]
    {
        (status.code(), None)
    }
}

/// May LU restart ComfyUI on its own once more? Forgets restarts older than
/// `window`, and books this one when the answer is yes. A ComfyUI that dies
/// on every run must not turn into a loop that starts it forever.
pub fn take_restart(history: &mut VecDeque<Instant>, now: Instant, max: usize, window: Duration) -> bool {
    while let Some(first) = history.front() {
        if now.saturating_duration_since(*first) >= window {
            history.pop_front();
        } else {
            break;
        }
    }
    if history.len() >= max {
        return false;
    }
    history.push_back(now);
    true
}

/// The ComfyUI output on disk, with one older file kept beside it.
///
/// Opened on the first line, so a machine that never runs ComfyUI never gets
/// the file. A folder that cannot be written loses lines and nothing else:
/// a missing log must never stop ComfyUI.
pub struct ComfyLog {
    path: PathBuf,
    max_bytes: u64,
    inner: Mutex<LogInner>,
}

#[derive(Default)]
struct LogInner {
    file: Option<std::fs::File>,
    size: u64,
}

impl ComfyLog {
    pub fn new(path: PathBuf, max_bytes: u64) -> Self {
        Self { path, max_bytes, inner: Mutex::new(LogInner::default()) }
    }

    /// `comfyui.log` in the app's log folder.
    pub fn in_log_dir() -> Self {
        Self::new(crate::os_paths::log_dir().join(COMFY_LOG_FILE), COMFY_LOG_MAX_BYTES)
    }

    fn previous(&self) -> PathBuf {
        self.path.with_file_name(COMFY_LOG_PREVIOUS)
    }

    fn open(&self, inner: &mut LogInner) {
        if let Some(dir) = self.path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        inner.file = std::fs::OpenOptions::new().create(true).append(true).open(&self.path).ok();
        inner.size = inner.file.as_ref().and_then(|f| f.metadata().ok()).map(|m| m.len()).unwrap_or(0);
    }

    /// Append one line with the local time in front.
    pub fn line(&self, text: &str) {
        let stamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
        let record = format!("{stamp} {}\n", text.trim_end());
        let Ok(mut inner) = self.inner.lock() else { return };
        if inner.file.is_none() {
            self.open(&mut inner);
        }
        if inner.file.is_some() && inner.size > 0 && inner.size + record.len() as u64 > self.max_bytes {
            inner.file = None;
            let previous = self.previous();
            let _ = std::fs::remove_file(&previous);
            let _ = std::fs::rename(&self.path, &previous);
            self.open(&mut inner);
        }
        if let Some(f) = inner.file.as_mut() {
            if f.write_all(record.as_bytes()).is_ok() {
                inner.size += record.len() as u64;
            }
        }
    }
}

/// The line the log gets for an exit.
pub fn exit_log_line(exit: &ComfyExit) -> String {
    format!(
        "[LU] ComfyUI (pid {}) ended on its own: {}, exit {}",
        exit.pid,
        match exit.kind {
            ComfyExitKind::GraphicsMemory => "graphics card out of memory",
            ComfyExitKind::SystemMemory => "computer out of memory",
            ComfyExitKind::Killed => "killed from outside, often the system running out of memory",
            ComfyExitKind::Crash => "native crash",
            ComfyExitKind::Ended => "no reason in the output",
        },
        exit.code.as_deref().unwrap_or("unknown"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    // 0xC0000005 as Windows hands it to Rust: a negative i32.
    const ACCESS_VIOLATION: i32 = 0xC000_0005_u32 as i32;
    const FAIL_FAST: i32 = 0xC000_0409_u32 as i32;
    const COMMIT_LIMIT: i32 = 0xC000_012D_u32 as i32;

    #[test]
    fn a_cuda_out_of_memory_line_is_the_graphics_card() {
        let tail = lines(&[
            "loaded partially; 5120.00 MB usable",
            "torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB",
        ]);
        assert_eq!(classify_exit(Some(1), None, &tail), ComfyExitKind::GraphicsMemory);
        assert_eq!(classify_exit(Some(ACCESS_VIOLATION), None, &tail), ComfyExitKind::GraphicsMemory);
    }

    #[test]
    fn the_page_file_and_the_cpu_allocator_are_the_computer() {
        for l in [
            "OSError: [WinError 1455] The paging file is too small for this operation to complete",
            "RuntimeError: [enforce fail at alloc_cpu.cpp:117] DefaultCPUAllocator: not enough memory: you tried to allocate 1073741824 bytes.",
            "MemoryError",
        ] {
            assert_eq!(classify_exit(Some(1), None, &lines(&[l])), ComfyExitKind::SystemMemory, "{l}");
        }
        assert_eq!(classify_exit(Some(COMMIT_LIMIT), None, &[]), ComfyExitKind::SystemMemory);
    }

    #[test]
    fn windows_crash_codes_without_a_line_are_a_crash() {
        assert_eq!(classify_exit(Some(ACCESS_VIOLATION), None, &[]), ComfyExitKind::Crash);
        assert_eq!(classify_exit(Some(FAIL_FAST), None, &[]), ComfyExitKind::Crash);
        let tail = lines(&["Windows fatal exception: access violation", "Thread 0x0000 (most recent call first):"]);
        assert_eq!(classify_exit(Some(1), None, &tail), ComfyExitKind::Crash);
    }

    #[test]
    fn every_windows_fault_code_is_a_crash_and_a_closed_console_is_not() {
        // In-page error (the model file could not be read), illegal
        // instruction, an uncaught C++ exception.
        for code in [0xC000_0006_u32, 0xC000_001D, 0xE06D_7363, 3] {
            assert_eq!(classify_exit(Some(code as i32), None, &[]), ComfyExitKind::Crash, "{code:#X}");
        }
        // Closed with its console, ended by a tool with -1, or by exit 1.
        for code in [0xC000_013A_u32, 0xFFFF_FFFF, 1] {
            assert_eq!(classify_exit(Some(code as i32), None, &[]), ComfyExitKind::Ended, "{code:#X}");
        }
    }

    #[test]
    fn the_page_file_in_another_language_and_the_allocator_on_linux_are_the_computer() {
        for l in [
            "SafetensorError: Die Auslagerungsdatei ist zu klein. (os error 1455)",
            "RuntimeError: [enforce fail at alloc_cpu.cpp:118] DefaultCPUAllocator: can't allocate memory: you tried to allocate 1073741824 bytes.",
        ] {
            assert_eq!(classify_exit(Some(1), None, &lines(&[l])), ComfyExitKind::SystemMemory, "{l}");
        }
    }

    #[test]
    fn signals_read_as_killed_or_crashed() {
        assert_eq!(classify_exit(None, Some(9), &[]), ComfyExitKind::Killed);
        assert_eq!(classify_exit(None, Some(11), &[]), ComfyExitKind::Crash);
        assert_eq!(classify_exit(Some(0), None, &lines(&["Prompt executed in 3.2 seconds"])), ComfyExitKind::Ended);
    }

    #[test]
    fn an_old_out_of_memory_line_far_up_is_not_this_exit() {
        let mut tail = lines(&["torch.OutOfMemoryError: CUDA out of memory."]);
        tail.extend((0..60).map(|i| format!("Prompt executed in {i} seconds")));
        assert_eq!(classify_exit(Some(ACCESS_VIOLATION), None, &tail), ComfyExitKind::Crash);
    }

    #[test]
    fn codes_are_written_the_way_they_are_looked_up() {
        assert_eq!(exit_code_label(Some(ACCESS_VIOLATION), None).as_deref(), Some("0xC0000005"));
        assert_eq!(exit_code_label(Some(FAIL_FAST), None).as_deref(), Some("0xC0000409"));
        assert_eq!(exit_code_label(Some(1), None).as_deref(), Some("1"));
        assert_eq!(exit_code_label(None, Some(9)).as_deref(), Some("signal 9"));
        assert_eq!(exit_code_label(None, None), None);
    }

    #[test]
    fn the_telling_line_skips_traceback_files_and_colour() {
        let tail = lines(&[
            "[start] python main.py --port 8188",
            "Traceback (most recent call last):",
            "  File \"C:\\ComfyUI\\execution.py\", line 300, in execute",
            "\u{1b}[31mtorch.OutOfMemoryError: CUDA out of memory.\u{1b}[0m",
            "  File \"C:\\ComfyUI\\nodes.py\", line 12",
        ]);
        assert_eq!(telling_line(&tail).as_deref(), Some("torch.OutOfMemoryError: CUDA out of memory."));
        assert_eq!(telling_line(&lines(&["got prompt", "100%"])), None);
    }

    #[test]
    fn two_restarts_in_ten_minutes_and_no_third() {
        let mut h = VecDeque::new();
        let t0 = Instant::now();
        assert!(take_restart(&mut h, t0, RESTARTS_PER_WINDOW, RESTART_WINDOW));
        assert!(take_restart(&mut h, t0 + Duration::from_secs(60), RESTARTS_PER_WINDOW, RESTART_WINDOW));
        assert!(!take_restart(&mut h, t0 + Duration::from_secs(120), RESTARTS_PER_WINDOW, RESTART_WINDOW));
        assert!(!take_restart(&mut h, t0 + Duration::from_secs(599), RESTARTS_PER_WINDOW, RESTART_WINDOW));
        // Ten minutes after the first restart one slot is free again.
        assert!(take_restart(&mut h, t0 + Duration::from_secs(600), RESTARTS_PER_WINDOW, RESTART_WINDOW));
        assert!(!take_restart(&mut h, t0 + Duration::from_secs(610), RESTARTS_PER_WINDOW, RESTART_WINDOW));
        assert_eq!(h.len(), 2);
    }

    #[test]
    fn the_log_is_created_on_the_first_line_and_appends() {
        let dir = crate::os_paths::test_dir("comfy-log-append");
        let file = dir.join(COMFY_LOG_FILE);
        let log = ComfyLog::new(file.clone(), 1024);
        assert!(!file.exists());
        log.line("got prompt");
        log.line("Prompt executed in 3.1 seconds\n");
        let text = std::fs::read_to_string(&file).unwrap();
        let got: Vec<&str> = text.lines().collect();
        assert_eq!(got.len(), 2);
        assert!(got[0].ends_with(" got prompt"), "{text}");
        assert!(got[1].ends_with(" Prompt executed in 3.1 seconds"), "{text}");
    }

    #[test]
    fn a_full_log_moves_aside_and_only_one_old_file_stays() {
        let dir = crate::os_paths::test_dir("comfy-log-rotate");
        let log = ComfyLog::new(dir.join(COMFY_LOG_FILE), 200);
        for i in 0..40 {
            log.line(&format!("line {i:02} {}", "x".repeat(20)));
        }
        let current = std::fs::metadata(dir.join(COMFY_LOG_FILE)).unwrap().len();
        let previous = std::fs::metadata(dir.join(COMFY_LOG_PREVIOUS)).unwrap().len();
        assert!(current <= 200, "{current}");
        assert!(previous <= 200, "{previous}");
        let names: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names.len(), 2, "{names:?}");
        // The newest line is in the current file.
        assert!(std::fs::read_to_string(dir.join(COMFY_LOG_FILE)).unwrap().contains("line 39"));
    }

    #[test]
    fn a_log_that_cannot_be_written_drops_lines_quietly() {
        let dir = crate::os_paths::test_dir("comfy-log-blocked");
        // A folder where the file should be: open fails, nothing panics.
        std::fs::create_dir_all(dir.join(COMFY_LOG_FILE)).unwrap();
        let log = ComfyLog::new(dir.join(COMFY_LOG_FILE), 1024);
        log.line("lost");
        assert!(dir.join(COMFY_LOG_FILE).is_dir());
    }

    #[test]
    fn the_exit_line_names_kind_and_code() {
        let e = read_exit(42, Some(ACCESS_VIOLATION), None, &[], Instant::now());
        let line = exit_log_line(&e);
        assert!(line.contains("pid 42"), "{line}");
        assert!(line.contains("native crash"), "{line}");
        assert!(line.contains("0xC0000005"), "{line}");
    }
}
