//! W69 (Discord, 23.11.2026): several computers share one model folder, on a
//! network share or a drive they all reach.
//!
//! LU was built for one computer per folder. Three things went wrong the moment
//! a second LU pointed at the same place (reproduced with two data folders on
//! one folder, see the tests at the bottom and the report of 3.1.4):
//!
//! * The Storage folder put LU's own Python and the voice engine into
//!   `<folder>/Runtime`. The second computer then found the first one's
//!   install there (`runtime_root::found` takes the first folder that holds
//!   one) and ran on it. ComfyUI's environment is built from that Python, so
//!   when the first computer moved, repaired or removed it, the second lost
//!   its ComfyUI while the models were still plainly on the disk.
//! * Both ComfyUIs wrote their pictures into the same `<folder>/Gallery`, with
//!   ComfyUI's numbered names, so the two galleries mixed and a name could be
//!   taken twice.
//! * The guard against two transfers of one file lived in the memory of one
//!   app (`claim_download`). Two computers wrote the same `.download` part:
//!   the second "resumed" at the length the first had reached while the first
//!   kept appending, and the result was a model of the right size and the
//!   wrong content.
//!
//! What this module adds, all of it plain files in the shared folder, so it
//! works on SMB, NFS and a USB drive alike and needs no server:
//!
//! * A computer id per LU install ([`machine_id`]), kept in its own config
//!   folder. Two data folders on one Mac are two computers, which is how the
//!   real run of this change was done.
//! * A note per computer in `<model folder>/.lu-computers/` ([`announce`]),
//!   so each LU can say which other computers use the folder, and Storage
//!   keeps the Python, the voice engine and the gallery on this computer when
//!   there are others ([`others`]).
//! * A lock file beside a download in a shared folder ([`DownloadLock`]).
//!   The second computer does not write: it waits, shows the first one's
//!   progress, and uses the file when it is there.
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};

/// Folder of the computer notes, inside the model folder. A dot folder: the
/// GGUF scan reads `.gguf` files only and ComfyUI is handed named model
/// folders only, so neither ever sees it.
pub const COMPUTERS_DIR: &str = ".lu-computers";

/// A computer whose note is older than this is not counted as using the
/// folder any more (a laptop that left the network a month ago).
pub const STALE_COMPUTER: Duration = Duration::from_secs(30 * 24 * 3600);

/// A lock whose holder has not written for this long belongs to a transfer
/// that died (a crash, a cable pulled). It may be taken over.
pub const STALE_LOCK: Duration = Duration::from_secs(120);

/// How often a running transfer refreshes its lock.
pub const LOCK_BEAT: Duration = Duration::from_secs(20);

/// A lock not refreshed for this long has missed two beats: its writer is
/// probably gone. The waiting row then says so and when it takes over,
/// instead of claiming the other computer is still downloading.
pub const QUIET_LOCK: Duration = Duration::from_secs(2 * 20 + 5);

/// What the waiting row says about the lock `note` at `now`: `None` while its
/// writer refreshes it, else the seconds until it counts as stale.
pub fn takeover_in(note: &LockNote, now: u64) -> Option<u64> {
    let quiet = now.saturating_sub(note.beat);
    (note.beat != 0 && quiet >= QUIET_LOCK.as_secs()).then(|| STALE_LOCK.as_secs().saturating_sub(quiet))
}

/// The file name of this computer's id, beside `config.json`.
const ID_FILE: &str = "computer-id";

/// This LU install's id: random, made once, kept in `config_dir`.
pub fn machine_id_in(config_dir: &Path) -> String {
    let file = config_dir.join(ID_FILE);
    if let Ok(raw) = std::fs::read_to_string(&file) {
        let id = raw.trim();
        if id.len() >= 8 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return id.to_string();
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    let _ = std::fs::create_dir_all(config_dir);
    let _ = std::fs::write(&file, &id);
    id
}

pub fn machine_id() -> String {
    machine_id_in(&crate::os_paths::app_config_dir())
}

/// The computer's name, as people know it on their network.
pub fn machine_name() -> String {
    hostname::get()
        .ok()
        .and_then(|n| n.into_string().ok())
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "this computer".to_string())
}

/// What a computer writes about itself into the shared folder.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ComputerNote {
    pub id: String,
    pub name: String,
    /// Seconds since 1970.
    pub seen: u64,
}

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn note_file(models: &Path, id: &str) -> PathBuf {
    models.join(COMPUTERS_DIR).join(format!("{id}.json"))
}

/// Write (or refresh) this computer's note into `models`. Best effort: a
/// read-only share still works as a model folder, it only cannot say who
/// uses it.
pub fn announce_in(models: &Path, id: &str, name: &str) -> std::io::Result<()> {
    let dir = models.join(COMPUTERS_DIR);
    std::fs::create_dir_all(&dir)?;
    let note = ComputerNote { id: id.to_string(), name: name.to_string(), seen: now_secs() };
    let tmp = dir.join(format!("{id}.json.tmp"));
    std::fs::write(&tmp, serde_json::to_vec_pretty(&note).unwrap_or_default())?;
    std::fs::rename(&tmp, note_file(models, id))
}

pub fn announce(models: &Path) -> std::io::Result<()> {
    announce_in(models, &machine_id(), &machine_name())
}

/// The other computers that use `models`, newest first. Notes older than
/// [`STALE_COMPUTER`] and broken ones are skipped.
pub fn others_in(models: &Path, me: &str, now: u64) -> Vec<ComputerNote> {
    let Ok(list) = std::fs::read_dir(models.join(COMPUTERS_DIR)) else { return Vec::new() };
    let mut out: Vec<ComputerNote> = list
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| std::fs::read(e.path()).ok())
        .filter_map(|raw| serde_json::from_slice::<ComputerNote>(&raw).ok())
        .filter(|n| n.id != me && now.saturating_sub(n.seen) <= STALE_COMPUTER.as_secs())
        .collect();
    out.sort_by(|a, b| b.seen.cmp(&a.seen).then(a.name.cmp(&b.name)));
    out
}

pub fn others(models: &Path) -> Vec<ComputerNote> {
    others_in(models, &machine_id(), now_secs())
}

/// A folder name for this computer below a shared folder (its gallery).
/// Letters, digits, `-` and `_` only, so every file system takes it.
pub fn folder_name_for(name: &str, id: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    let short: String = id.chars().filter(|c| c.is_ascii_alphanumeric()).take(6).collect();
    if clean.is_empty() { format!("computer-{short}") } else { format!("{clean}-{short}") }
}

// ── the download lock ──────────────────────────────────────────────────────

/// What a lock file says about the transfer that holds it.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LockNote {
    pub id: String,
    pub name: String,
    pub pid: u32,
    /// Bytes the whole file will have, 0 while unknown.
    pub total: u64,
    /// Seconds since 1970, refreshed every [`LOCK_BEAT`].
    pub beat: u64,
    /// When the holding process started (seconds since 1970) and its program
    /// name. Together with `pid` they tell the process apart from a later one
    /// that got the same number. 0 and "" in a lock written before they were
    /// added; such a lock is judged by its beat alone.
    #[serde(default)]
    pub started: u64,
    #[serde(default)]
    pub prog: String,
}

impl LockNote {
    /// A lock of nobody known: a broken file, or a take that lost twice.
    fn unknown(now: u64) -> LockNote {
        LockNote { name: "another computer".to_string(), beat: now, ..Default::default() }
    }
}

// ── is the process behind a lock of this computer still there ──────────────
//
// 3.1.4, found in the Windows run of the integration (report 314, 6e): after
// a crash in the middle of a download, the lock of the dead process stayed
// beside the part. The restarted app took it for a living writer, waited the
// whole STALE_LOCK (122 s measured) and said meanwhile "<this computer> is
// downloading this into the shared model folder". The lock names this
// computer and a process number; this computer can simply look whether that
// process still runs. Another computer's processes it cannot see, so their
// locks keep the beat rule.

/// What the process table says about a process number: when the process
/// that has it now started, and its program name. `None` when no process
/// has the number.
pub type Seen = Option<(u64, String)>;

/// The process with number `pid` right now, from the system's table. Works
/// the same on Windows, macOS, Linux and Android (sysinfo).
pub fn look_up_process(pid: u32) -> Seen {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let wanted = Pid::from_u32(pid);
    let mut sys = System::new();
    sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[wanted]), true, ProcessRefreshKind::nothing());
    sys.process(wanted).map(|p| (p.start_time(), p.name().to_string_lossy().to_string()))
}

/// This process as a lock records it: number, start, program name.
fn this_process() -> &'static (u32, u64, String) {
    static ME: std::sync::OnceLock<(u32, u64, String)> = std::sync::OnceLock::new();
    ME.get_or_init(|| {
        let pid = std::process::id();
        let (started, prog) = look_up_process(pid).unwrap_or_default();
        (pid, started, prog)
    })
}

/// Whether the writer `note` names is still the process `seen` describes.
/// No process with that number: gone. A process with another start time or
/// another program: the number was given again after the writer died. Where
/// either side does not know a start or a name (an old lock, a process whose
/// details the system keeps to itself), that part is not held against it.
pub fn writer_still_runs(note: &LockNote, seen: &Seen) -> bool {
    let Some((started, prog)) = seen else { return false };
    if note.started != 0 && *started != 0 && note.started.abs_diff(*started) > 1 {
        return false;
    }
    if !note.prog.is_empty() && !prog.is_empty() && note.prog != *prog {
        return false;
    }
    true
}

const LOCK_SUFFIX: &str = ".lu-lock";

/// The lock file beside `dest`: `<file name>.lu-lock`, so two files that
/// differ only in their ending never share one.
pub fn lock_path(dest: &Path) -> PathBuf {
    let name = dest.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    dest.with_file_name(format!("{name}{LOCK_SUFFIX}"))
}

/// Who holds the lock of `dest` right now, if anyone else does.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Holder {
    /// Nobody, or a lock that is ours or stale: this transfer may write.
    Free,
    /// Another computer (or another LU on this one) is writing the file.
    Other(LockNote),
}

/// Read the lock of `dest` as `me` sees it at `now`.
pub fn holder_at(dest: &Path, me: &str, now: u64) -> Holder {
    holder_with(dest, me, now, std::process::id(), look_up_process)
}

/// [`holder_at`] with this process's number and the process table handed in,
/// so the tests can be the second LU, the restarted one and the computer
/// whose old number went to another program, on every system.
pub fn holder_with(dest: &Path, me: &str, now: u64, my_pid: u32, look: impl Fn(u32) -> Seen) -> Holder {
    let Ok(raw) = std::fs::read(lock_path(dest)) else { return Holder::Free };
    let Ok(note) = serde_json::from_slice::<LockNote>(&raw) else {
        // A lock being written this very moment reads as half a file. It
        // is somebody's, unless it stays broken past the stale time.
        let age = std::fs::metadata(lock_path(dest))
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok())
            .unwrap_or_default();
        return if age > STALE_LOCK { Holder::Free } else { Holder::Other(LockNote::unknown(now)) };
    };
    if note.id == me {
        // This computer's lock. Ours (or that of a dead run whose number this
        // process got), or one whose process is gone or is now another
        // program: free at once, the part is continued. A second LU on this
        // computer that is still writing keeps it.
        if note.pid == my_pid || !writer_still_runs(&note, &look(note.pid)) {
            return Holder::Free;
        }
    }
    if now.saturating_sub(note.beat) > STALE_LOCK.as_secs() {
        return Holder::Free;
    }
    Holder::Other(note)
}

pub fn holder(dest: &Path) -> Holder {
    holder_at(dest, &machine_id(), now_secs())
}

/// The computer that is writing the `.download` part `part` right now, if it
/// is another one. The part does not name its file (`x.download` for
/// `x.gguf`), the lock beside it does (`x.gguf.lu-lock`).
pub fn part_writer_at(part: &Path, me: &str, now: u64) -> Option<LockNote> {
    let dir = part.parent()?;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let name = entry.file_name();
        let Some(dest_name) = name.to_str().and_then(|n| n.strip_suffix(LOCK_SUFFIX)) else { continue };
        let dest = dir.join(dest_name);
        if dest.with_extension("download") != part {
            continue;
        }
        if let Holder::Other(note) = holder_at(&dest, me, now) {
            return Some(note);
        }
    }
    None
}

pub fn part_writer(part: &Path) -> Option<LockNote> {
    part_writer_at(part, &machine_id(), now_secs())
}

/// A held lock. Dropping it removes the file, on every way out of a transfer
/// (done, failed, paused, cancelled), so a pause on one computer lets the
/// other one continue.
pub struct DownloadLock {
    path: PathBuf,
    note: LockNote,
    last_beat: std::time::Instant,
}

impl DownloadLock {
    /// Take the lock of `dest`, or say who has it. `create_new` is the one
    /// step that decides between two computers: SMB, NFS and local disks all
    /// refuse it when the file is there.
    pub fn take(dest: &Path, me: &str, name: &str, total: u64) -> Result<DownloadLock, LockNote> {
        let path = lock_path(dest);
        let (pid, started, prog) = this_process().clone();
        let note = LockNote { id: me.to_string(), name: name.to_string(), pid, total, beat: now_secs(), started, prog };
        for _ in 0..2 {
            match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(mut f) => {
                    use std::io::Write;
                    let _ = f.write_all(&serde_json::to_vec(&note).unwrap_or_default());
                    let _ = f.sync_all();
                    return Ok(DownloadLock { path, note, last_beat: std::time::Instant::now() });
                }
                Err(_) => match holder_at(dest, me, now_secs()) {
                    Holder::Other(other) => return Err(other),
                    // Stale, or ours from a run that crashed: clear and try once more.
                    Holder::Free => {
                        let _ = std::fs::remove_file(&path);
                    }
                },
            }
        }
        Err(LockNote::unknown(now_secs()))
    }

    /// Refresh the lock, at most every [`LOCK_BEAT`].
    pub fn beat(&mut self, total: u64) {
        if self.last_beat.elapsed() < LOCK_BEAT && self.note.total == total {
            return;
        }
        self.last_beat = std::time::Instant::now();
        self.note.total = total;
        self.note.beat = now_secs();
        let tmp = self.path.with_extension("lu-lock-tmp");
        if std::fs::write(&tmp, serde_json::to_vec(&self.note).unwrap_or_default()).is_ok() {
            let _ = std::fs::rename(&tmp, &self.path);
        }
    }
}

impl Drop for DownloadLock {
    fn drop(&mut self) {
        // Only our own lock goes: a stale one taken over by a third computer
        // in the meantime is that computer's now.
        let ours = std::fs::read(&self.path)
            .ok()
            .and_then(|raw| serde_json::from_slice::<LockNote>(&raw).ok())
            .is_some_and(|n| n.id == self.note.id && n.pid == self.note.pid && n.started == self.note.started);
        if ours {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

// ── for Settings and the uninstall dialog ──────────────────────────────────

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedStatus {
    /// The model folder asked about.
    pub folder: String,
    pub me: String,
    /// The other computers that use it.
    pub others: Vec<ComputerNote>,
}

/// Which other computers use `folder` (the model folder of Settings). Also
/// refreshes this computer's own note there.
#[tauri::command]
pub async fn shared_folder_status(folder: String) -> Result<SharedStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(folder.trim());
        if folder.trim().is_empty() || !path.is_dir() {
            return Ok(SharedStatus { folder, me: machine_name(), others: Vec::new() });
        }
        let _ = announce(&path);
        Ok(SharedStatus { folder, me: machine_name(), others: others(&path) })
    })
    .await
    .map_err(|_| "The folder check ended unexpectedly.".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_computer_keeps_its_id_and_two_data_folders_are_two_computers() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let first = machine_id_in(a.path());
        assert_eq!(machine_id_in(a.path()), first, "read back, not made again");
        assert_ne!(machine_id_in(b.path()), first);
    }

    #[test]
    fn each_computer_sees_the_others_and_not_itself() {
        let shared = tempfile::tempdir().unwrap();
        announce_in(shared.path(), "id-aaaa-1", "STUDIO").unwrap();
        announce_in(shared.path(), "id-bbbb-2", "LAPTOP").unwrap();
        let now = now_secs();
        let seen_by_a: Vec<String> = others_in(shared.path(), "id-aaaa-1", now).into_iter().map(|n| n.name).collect();
        assert_eq!(seen_by_a, vec!["LAPTOP"]);
        assert!(others_in(shared.path(), "id-cccc-3", now).len() == 2);
        // A month later nobody counts any more.
        assert!(others_in(shared.path(), "id-cccc-3", now + STALE_COMPUTER.as_secs() + 1).is_empty());
    }

    #[test]
    fn the_second_computer_does_not_get_the_lock_while_the_first_writes() {
        let shared = tempfile::tempdir().unwrap();
        let dest = shared.path().join("model.gguf");
        let first = DownloadLock::take(&dest, "id-aaaa-1", "STUDIO", 1000).expect("first takes it");
        let refused = DownloadLock::take(&dest, "id-bbbb-2", "LAPTOP", 1000).err().expect("second is refused");
        assert_eq!(refused.name, "STUDIO");
        assert_eq!(refused.total, 1000);
        drop(first);
        assert!(!lock_path(&dest).exists(), "dropping the lock frees the file");
        assert!(DownloadLock::take(&dest, "id-bbbb-2", "LAPTOP", 1000).is_ok(), "then the second may");
    }

    #[test]
    fn a_dead_transfer_does_not_block_the_file_for_ever() {
        let shared = tempfile::tempdir().unwrap();
        let dest = shared.path().join("model.gguf");
        let old = LockNote { id: "id-aaaa-1".into(), name: "STUDIO".into(), pid: 1, total: 5, beat: now_secs() - STALE_LOCK.as_secs() - 5, ..Default::default() };
        std::fs::write(lock_path(&dest), serde_json::to_vec(&old).unwrap()).unwrap();
        assert_eq!(holder_at(&dest, "id-bbbb-2", now_secs()), Holder::Free);
        assert!(DownloadLock::take(&dest, "id-bbbb-2", "LAPTOP", 5).is_ok());
    }

    // ── 3.1.4, report 314 6e: the lock of this computer's dead process ──

    const ME: &str = "id-purple-1";
    const PURPLE: &str = "PURPLE";

    /// A real process of this system that can be ended on demand, on every
    /// system the tests run on.
    fn a_process() -> std::process::Child {
        #[cfg(windows)]
        let child = std::process::Command::new("cmd").args(["/C", "ping -n 60 127.0.0.1 >NUL"]).spawn();
        #[cfg(not(windows))]
        let child = std::process::Command::new("sleep").arg("60").spawn();
        child.expect("a helper process")
    }

    /// The lock a process `pid` of computer `id` writes, as `DownloadLock::take` does.
    fn lock_of(dest: &Path, id: &str, name: &str, pid: u32, beat: u64) -> LockNote {
        let (started, prog) = look_up_process(pid).unwrap_or_default();
        let note = LockNote { id: id.into(), name: name.into(), pid, total: 4096, beat, started, prog };
        std::fs::write(lock_path(dest), serde_json::to_vec(&note).unwrap()).unwrap();
        note
    }

    #[test]
    fn a_lock_records_the_start_and_the_program_of_its_process() {
        let shared = tempfile::tempdir().unwrap();
        let dest = shared.path().join("model.gguf");
        let lock = DownloadLock::take(&dest, ME, PURPLE, 10).unwrap();
        let note: LockNote = serde_json::from_slice(&std::fs::read(lock_path(&dest)).unwrap()).unwrap();
        assert_eq!(note.pid, std::process::id());
        assert!(note.started > 0, "{note:?}");
        assert!(!note.prog.is_empty(), "{note:?}");
        assert_eq!(look_up_process(note.pid), Some((note.started, note.prog.clone())));
        drop(lock);
    }

    #[test]
    fn the_lock_of_this_computers_dead_process_is_taken_over_at_once_and_the_part_stays() {
        let shared = tempfile::tempdir().unwrap();
        let dest = shared.path().join("model.gguf");
        std::fs::write(dest.with_extension("download"), vec![7u8; 1500]).unwrap();
        let mut crashed = a_process();
        // Written a second ago: by the beat alone it would block for two minutes.
        lock_of(&dest, ME, PURPLE, crashed.id(), now_secs());
        crashed.kill().unwrap();
        crashed.wait().unwrap();
        let at = std::time::Instant::now();
        assert_eq!(holder_at(&dest, ME, now_secs()), Holder::Free);
        let lock = DownloadLock::take(&dest, ME, PURPLE, 4096).expect("taken over without waiting");
        assert!(at.elapsed() < Duration::from_secs(2), "{:?}", at.elapsed());
        assert_eq!(std::fs::metadata(dest.with_extension("download")).unwrap().len(), 1500, "the part is continued, not started again");
        let note: LockNote = serde_json::from_slice(&std::fs::read(lock_path(&dest)).unwrap()).unwrap();
        assert_eq!(note.pid, std::process::id(), "the lock is this process's now");
        drop(lock);
    }

    #[test]
    fn a_restart_that_got_the_old_process_number_takes_its_lock_too() {
        let shared = tempfile::tempdir().unwrap();
        let dest = shared.path().join("model.gguf");
        let old = LockNote { id: ME.into(), name: PURPLE.into(), pid: 4242, total: 1, beat: now_secs(), started: 1, prog: "lu".into() };
        std::fs::write(lock_path(&dest), serde_json::to_vec(&old).unwrap()).unwrap();
        let table = |_: u32| -> Seen { Some((now_secs() - 3, "lu".into())) };
        assert_eq!(holder_with(&dest, ME, now_secs(), 4242, table), Holder::Free);
    }

    #[test]
    fn a_second_lu_on_this_computer_that_still_writes_keeps_its_lock() {
        let shared = tempfile::tempdir().unwrap();
        let dest = shared.path().join("model.gguf");
        let mut second = a_process();
        let note = lock_of(&dest, ME, PURPLE, second.id(), now_secs());
        assert_eq!(holder_at(&dest, ME, now_secs()), Holder::Other(note.clone()));
        let refused = DownloadLock::take(&dest, ME, PURPLE, 4096).err().expect("refused while it lives");
        assert_eq!(refused.id, ME, "the row learns it is this computer, not another one");
        second.kill().unwrap();
        second.wait().unwrap();
        assert_eq!(holder_at(&dest, ME, now_secs()), Holder::Free, "and free the moment it is gone");
    }

    #[test]
    fn a_process_number_given_to_another_program_does_not_hold_the_lock() {
        let shared = tempfile::tempdir().unwrap();
        let dest = shared.path().join("model.gguf");
        // The number of a process that runs, recorded with another start:
        // the writer died and the system gave its number away.
        let mut stranger = a_process();
        let (started, prog) = look_up_process(stranger.id()).unwrap();
        let reused = LockNote { id: ME.into(), name: PURPLE.into(), pid: stranger.id(), total: 1, beat: now_secs(), started: started - 600, prog: prog.clone() };
        std::fs::write(lock_path(&dest), serde_json::to_vec(&reused).unwrap()).unwrap();
        assert_eq!(holder_at(&dest, ME, now_secs()), Holder::Free, "another start time");
        let renamed = LockNote { started, prog: "locally-uncensored".into(), ..reused };
        std::fs::write(lock_path(&dest), serde_json::to_vec(&renamed).unwrap()).unwrap();
        assert_eq!(holder_at(&dest, ME, now_secs()), Holder::Free, "another program");
        stranger.kill().unwrap();
        stranger.wait().unwrap();
    }

    #[test]
    fn the_judgement_on_a_process_on_every_system() {
        let note = LockNote { id: ME.into(), pid: 77, started: 1_000, prog: "Locally Uncensored.exe".into(), ..Default::default() };
        assert!(!writer_still_runs(&note, &None), "gone");
        assert!(writer_still_runs(&note, &Some((1_000, "Locally Uncensored.exe".into()))), "the same process");
        assert!(writer_still_runs(&note, &Some((1_001, "Locally Uncensored.exe".into()))), "a second of rounding");
        assert!(!writer_still_runs(&note, &Some((5_000, "Locally Uncensored.exe".into()))), "number reused, same program");
        assert!(!writer_still_runs(&note, &Some((1_000, "svchost.exe".into()))), "number reused by another program");
        // What nobody can tell is not held against the writer.
        assert!(writer_still_runs(&note, &Some((0, String::new()))));
        let old = LockNote { id: ME.into(), pid: 77, ..Default::default() };
        assert!(writer_still_runs(&old, &Some((5_000, "x".into()))), "a lock without start and name");
        assert!(!writer_still_runs(&old, &None));
    }

    #[test]
    fn another_computers_lock_is_judged_by_its_beat_alone() {
        let shared = tempfile::tempdir().unwrap();
        let dest = shared.path().join("model.gguf");
        // Its process number means nothing here: no such process on this
        // computer, and still its fresh lock holds.
        let nobody = |_: u32| -> Seen { None };
        let fresh = LockNote { id: "id-studio-2".into(), name: "STUDIO".into(), pid: 4242, total: 9, beat: now_secs(), started: 1, prog: "lu".into() };
        std::fs::write(lock_path(&dest), serde_json::to_vec(&fresh).unwrap()).unwrap();
        assert_eq!(holder_with(&dest, ME, now_secs(), 1, nobody), Holder::Other(fresh.clone()));
        assert_eq!(takeover_in(&fresh, now_secs()), None, "it writes: no countdown");
        // Two beats missed: still held, and the row learns when it ends.
        let quiet = LockNote { beat: now_secs() - 60, ..fresh.clone() };
        std::fs::write(lock_path(&dest), serde_json::to_vec(&quiet).unwrap()).unwrap();
        assert_eq!(holder_with(&dest, ME, now_secs(), 1, nobody), Holder::Other(quiet.clone()));
        assert_eq!(takeover_in(&quiet, quiet.beat + 60), Some(STALE_LOCK.as_secs() - 60));
        // Past the stale time: free, and the part is continued here.
        let stale = LockNote { beat: now_secs() - STALE_LOCK.as_secs() - 1, ..fresh };
        std::fs::write(lock_path(&dest), serde_json::to_vec(&stale).unwrap()).unwrap();
        assert_eq!(holder_with(&dest, ME, now_secs(), 1, nobody), Holder::Free);
    }

    #[test]
    fn a_lock_of_before_this_change_still_reads() {
        let raw = br#"{"id":"id-a","name":"STUDIO","pid":12,"total":5,"beat":99}"#;
        let note: LockNote = serde_json::from_slice(raw).unwrap();
        assert_eq!((note.started, note.prog.as_str()), (0, ""));
    }

    #[test]
    fn the_lock_name_never_collides_with_a_sibling_of_another_ending() {
        let d = Path::new("/m/flux.safetensors");
        assert_eq!(lock_path(d), Path::new("/m/flux.safetensors.lu-lock"));
        assert_ne!(lock_path(d), lock_path(Path::new("/m/flux.gguf")));
    }

    #[test]
    fn a_gallery_folder_name_any_file_system_takes() {
        assert_eq!(folder_name_for("Studio PC (2)", "ab12cd34-ef"), "Studio-PC--2-ab12cd");
        assert_eq!(folder_name_for("", "ab12cd34"), "computer-ab12cd");
    }
}
