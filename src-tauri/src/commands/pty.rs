//! The Terminal view of the right panel (4.0.0): a real shell of the user.
//!
//! It is not an agent tool. No tool definition names these commands, the
//! agent keeps `shell_execute` and `shell_task_start` with their approvals.
//! But the window can call them, and a shell is the way around any approval:
//! so with LU's approval guard on (agent_approval.rs, either position) every
//! new terminal asks first in a window of the system, which a script in the
//! WebView cannot click.
//!
//! A shell lives until it exits, the user ends it, or LU quits: then the
//! pseudo terminal closes and the system hangs up on what still runs in it.
//!
//! portable-pty (MIT, from wezterm) opens the pseudo terminal: openpty on
//! macOS and Linux, ConPTY on Windows.

use once_cell::sync::Lazy;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;
use tauri::ipc::Channel;

/// More than this is a leak, not a way to work.
const MAX_TERMINALS: usize = 20;
/// Output that waits for the window. Full means the shell waits, so a
/// command that prints without end slows down instead of drowning the window.
const PENDING_MAX: usize = 128 * 1024;
/// How often output goes to the window.
const FLUSH_EVERY: Duration = Duration::from_millis(12);
/// After the shell is gone: time for its last output to arrive.
const LAST_OUTPUT: Duration = Duration::from_millis(150);

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PtyEvent {
    Data { text: String },
    Exit { code: Option<u32> },
}

#[derive(Debug, Serialize)]
pub struct PtyOpened {
    pub id: String,
    pub cwd: String,
}

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    pid: Option<u32>,
}

static SESSIONS: Lazy<Mutex<HashMap<String, Session>>> = Lazy::new(|| Mutex::new(HashMap::new()));

fn sessions() -> MutexGuard<'static, HashMap<String, Session>> {
    SESSIONS.lock().unwrap_or_else(|p| p.into_inner())
}

/// Bytes between the reader and the sender, and what they tell each other.
#[derive(Default)]
struct Pending {
    bytes: Vec<u8>,
    /// Set when the shell is gone, with its exit code.
    exited: Option<Option<u32>>,
}

/// The part of `buf` that is whole UTF-8. A character cut by the end of a
/// read stays in `buf` for the next one; bytes that are no text at all are
/// replaced, not kept forever.
fn take_text(buf: &mut Vec<u8>, last: bool) -> String {
    let keep = if last { 0 } else { cut_tail(buf) };
    let rest = buf.split_off(buf.len() - keep);
    let whole = std::mem::replace(buf, rest);
    String::from_utf8_lossy(&whole).into_owned()
}

/// How many bytes at the end are the start of a character that is not whole.
fn cut_tail(buf: &[u8]) -> usize {
    for back in 1..=buf.len().min(3) {
        let b = buf[buf.len() - back];
        if b & 0b1100_0000 == 0b1000_0000 {
            continue; // the middle of a character, look further back
        }
        let need = match b {
            0xC0..=0xDF => 2,
            0xE0..=0xEF => 3,
            0xF0..=0xF7 => 4,
            _ => 1,
        };
        return if need > back { back } else { 0 };
    }
    0
}

/// The folder of the chat: the picked one, or its own sandbox, which is made
/// when nothing has written to it yet.
fn terminal_dir(working_directory: Option<&str>, chat_id: Option<&str>) -> Result<PathBuf, String> {
    let picked = working_directory.map(str::trim).filter(|w| !w.is_empty());
    let root = crate::commands::filesystem::workspace_root(chat_id, picked);
    if picked.is_none() && !root.is_dir() {
        std::fs::create_dir_all(&root).map_err(|e| crate::os_error::english(&e))?;
    }
    if !root.is_dir() {
        return Err(format!("This folder does not exist: {}", root.display()));
    }
    Ok(root)
}

/// The user's own shell, as their terminal app would start it.
fn user_shell(dir: &Path) -> CommandBuilder {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = CommandBuilder::new("powershell.exe");
        c.arg("-NoLogo");
        c
    };
    // $SHELL as a login shell, so a Mac app started from Finder gets the
    // PATH of the user's profile.
    #[cfg(not(windows))]
    let mut cmd = CommandBuilder::new_default_prog();
    // What an AppImage puts into the environment for itself breaks foreign
    // programs (process_util.rs): the same cleaning as for every other child.
    for (key, value) in crate::process_util::foreign_system_command("sh").get_envs() {
        match value {
            Some(v) => cmd.env(key, v),
            None => cmd.env_remove(key),
        }
    }
    #[cfg(not(windows))]
    {
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
    }
    // An app started from Finder has no language, and a shell without one
    // shows umlauts as question marks.
    #[cfg(target_os = "macos")]
    if std::env::var_os("LANG").is_none() && std::env::var_os("LC_ALL").is_none() {
        cmd.env("LANG", "en_US.UTF-8");
    }
    cmd.cwd(dir);
    cmd
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { cols: cols.clamp(2, 1000), rows: rows.clamp(1, 1000), pixel_width: 0, pixel_height: 0 }
}

/// Start `cmd` in a new pseudo terminal. `send` gets the output and, last,
/// the exit; false from it means nobody listens any more.
fn open<F>(cmd: CommandBuilder, at: PtySize, send: F) -> Result<String, String>
where
    F: Fn(PtyEvent) -> bool + Send + 'static,
{
    if sessions().len() >= MAX_TERMINALS {
        return Err("Too many terminals are open. End one of them first.".into());
    }
    let pair = native_pty_system().openpty(at).map_err(|e| e.to_string())?;
    let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    // Held open here, the reader would never see the end.
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let id = uuid::Uuid::new_v4().to_string();
    sessions().insert(
        id.clone(),
        Session { master: pair.master, writer: Arc::new(Mutex::new(writer)), pid: child.process_id() },
    );

    let shared = Arc::new((Mutex::new(Pending::default()), Condvar::new()));

    let to = shared.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            let (lock, room) = &*to;
            let mut p = lock.lock().unwrap_or_else(|e| e.into_inner());
            while p.bytes.len() >= PENDING_MAX && p.exited.is_none() {
                p = room.wait(p).unwrap_or_else(|e| e.into_inner());
            }
            p.bytes.extend_from_slice(&buf[..n]);
        }
    });

    let to = shared.clone();
    let mine = id.clone();
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code());
        std::thread::sleep(LAST_OUTPUT);
        // Closing the pseudo terminal ends the reader; on Windows nothing
        // else does.
        let gone = sessions().remove(&mine);
        drop(gone);
        let (lock, room) = &*to;
        lock.lock().unwrap_or_else(|e| e.into_inner()).exited = Some(code);
        room.notify_all();
    });

    let from = shared;
    std::thread::spawn(move || {
        let mut held: Vec<u8> = Vec::new();
        loop {
            std::thread::sleep(FLUSH_EVERY);
            let (lock, room) = &*from;
            let exited = {
                let mut p = lock.lock().unwrap_or_else(|e| e.into_inner());
                held.append(&mut p.bytes);
                p.exited
            };
            room.notify_all();
            let text = take_text(&mut held, exited.is_some());
            if !text.is_empty() {
                // A window that is gone still leaves the shell running; it
                // ends with LU or with its own exit.
                let _ = send(PtyEvent::Data { text });
            }
            if let Some(code) = exited {
                let _ = send(PtyEvent::Exit { code });
                return;
            }
        }
    });
    Ok(id)
}

fn write_to(id: &str, data: &str) -> Result<(), String> {
    // Not under the lock of the list: a shell that does not read would hold
    // every other terminal.
    let writer = sessions().get(id).map(|s| s.writer.clone()).ok_or("This terminal has ended.")?;
    let mut w = writer.lock().unwrap_or_else(|p| p.into_inner());
    w.write_all(data.as_bytes()).and_then(|_| w.flush()).map_err(|e| crate::os_error::english(&e))
}

fn close(id: &str) {
    let pid = sessions().get(id).and_then(|s| s.pid);
    if let Some(pid) = pid {
        crate::commands::shell::kill_tree(pid);
    }
}

#[tauri::command]
pub async fn pty_open(
    window: tauri::WebviewWindow,
    working_directory: Option<String>,
    chat_id: Option<String>,
    cols: u16,
    rows: u16,
    on_event: Channel<PtyEvent>,
) -> Result<PtyOpened, String> {
    crate::agent_approval::only_main_window(window.label())?;
    let dir = terminal_dir(working_directory.as_deref(), chat_id.as_deref())?;
    crate::agent_approval::allow_terminal(&dir).await?;
    let cwd = dir.display().to_string();
    let id = tokio::task::spawn_blocking(move || {
        open(user_shell(&dir), size(cols, rows), move |e| on_event.send(e).is_ok())
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(PtyOpened { id, cwd })
}

#[tauri::command]
pub async fn pty_write(window: tauri::WebviewWindow, id: String, data: String) -> Result<(), String> {
    crate::agent_approval::only_main_window(window.label())?;
    tokio::task::spawn_blocking(move || write_to(&id, &data)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn pty_resize(window: tauri::WebviewWindow, id: String, cols: u16, rows: u16) -> Result<(), String> {
    crate::agent_approval::only_main_window(window.label())?;
    match sessions().get(&id) {
        Some(s) => s.master.resize(size(cols, rows)).map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

#[tauri::command]
pub async fn pty_close(window: tauri::WebviewWindow, id: String) -> Result<(), String> {
    crate::agent_approval::only_main_window(window.label())?;
    tokio::task::spawn_blocking(move || close(&id)).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    // The tests that open a shell are Unix ones; so are their helpers.
    #[cfg(unix)]
    use std::time::Instant;

    #[cfg(unix)]
    fn wait_for(what: &str, mut ok: impl FnMut() -> bool) {
        let end = Instant::now() + Duration::from_secs(20);
        while !ok() {
            assert!(Instant::now() < end, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[cfg(unix)]
    type Seen = Arc<Mutex<(String, Option<Option<u32>>)>>;
    #[cfg(unix)]
    fn listen() -> (Seen, impl Fn(PtyEvent) -> bool + Send + 'static) {
        let seen: Seen = Arc::default();
        let to = seen.clone();
        (seen, move |e| {
            let mut s = to.lock().unwrap();
            match e {
                PtyEvent::Data { text } => s.0.push_str(&text),
                PtyEvent::Exit { code } => s.1 = Some(code),
            }
            true
        })
    }

    #[test]
    fn a_character_cut_by_a_read_waits_for_its_rest() {
        let mut buf = "ab\u{fc}".as_bytes()[..3].to_vec();
        assert_eq!(take_text(&mut buf, false), "ab");
        buf.push(0xBC);
        assert_eq!(take_text(&mut buf, false), "\u{fc}");
        let mut face = "\u{1F600}".as_bytes()[..3].to_vec();
        assert_eq!(take_text(&mut face, false), "");
        assert_eq!(take_text(&mut face, true), "\u{FFFD}");
        // Bytes that are no text do not wait for ever.
        let mut junk = vec![0x80, 0x80, 0x80, 0x80];
        assert_eq!(take_text(&mut junk, false).chars().count(), 4);
        assert!(junk.is_empty());
    }

    #[test]
    fn a_folder_that_is_gone_is_said_and_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let gone = dir.path().join("gone");
        let err = terminal_dir(gone.to_str(), None).unwrap_err();
        assert!(err.contains("does not exist"), "{err}");
        assert!(!gone.exists());
        assert_eq!(terminal_dir(dir.path().to_str(), None).unwrap(), dir.path());
    }

    #[cfg(unix)]
    #[test]
    fn a_shell_runs_in_its_folder_takes_keys_and_reports_its_end() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().canonicalize().unwrap();
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.cwd(&real);
        let (seen, send) = listen();
        let id = open(cmd, size(80, 24), send).unwrap();
        write_to(&id, "pwd; test -t 0 && echo is-a-tty; stty size\n").unwrap();
        wait_for("the folder", || seen.lock().unwrap().0.contains(real.to_str().unwrap()));
        wait_for("a terminal", || seen.lock().unwrap().0.contains("\nis-a-tty"));
        wait_for("the size", || seen.lock().unwrap().0.contains("24 80"));
        write_to(&id, "exit 3\n").unwrap();
        wait_for("the end", || seen.lock().unwrap().1.is_some());
        assert_eq!(seen.lock().unwrap().1, Some(Some(3)));
        assert!(write_to(&id, "x").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn closing_takes_what_runs_in_it_along() {
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args(["-c", "sleep 60 & echo child=$!; wait"]);
        let (seen, send) = listen();
        let id = open(cmd, size(80, 24), send).unwrap();
        wait_for("the child", || seen.lock().unwrap().0.contains("child=") && seen.lock().unwrap().0.contains('\n'));
        let text = seen.lock().unwrap().0.clone();
        let pid: i32 = text.split("child=").nth(1).unwrap().trim().lines().next().unwrap().trim().parse().unwrap();
        close(&id);
        wait_for("the end", || seen.lock().unwrap().1.is_some());
        wait_for("the child to go", || unsafe { libc::kill(pid, 0) } != 0);
    }

    #[cfg(unix)]
    #[test]
    fn output_without_end_is_held_back_and_still_ends() {
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args(["-c", "yes"]);
        let (seen, send) = listen();
        let id = open(cmd, size(80, 24), send).unwrap();
        wait_for("some output", || seen.lock().unwrap().0.len() > 10_000);
        close(&id);
        wait_for("the end", || seen.lock().unwrap().1.is_some());
    }
}
