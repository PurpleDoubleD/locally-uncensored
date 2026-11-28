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

fn now_secs() -> u64 {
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
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LockNote {
    pub id: String,
    pub name: String,
    pub pid: u32,
    /// Bytes the whole file will have, 0 while unknown.
    pub total: u64,
    /// Seconds since 1970, refreshed every [`LOCK_BEAT`].
    pub beat: u64,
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
    let Ok(raw) = std::fs::read(lock_path(dest)) else { return Holder::Free };
    let Ok(note) = serde_json::from_slice::<LockNote>(&raw) else {
        // A lock being written this very moment reads as half a file. It
        // is somebody's, unless it stays broken past the stale time.
        let age = std::fs::metadata(lock_path(dest))
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok())
            .unwrap_or_default();
        return if age > STALE_LOCK {
            Holder::Free
        } else {
            Holder::Other(LockNote { id: String::new(), name: "another computer".to_string(), pid: 0, total: 0, beat: now })
        };
    };
    if note.id == me && note.pid == std::process::id() {
        return Holder::Free;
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
        let note = LockNote { id: me.to_string(), name: name.to_string(), pid: std::process::id(), total, beat: now_secs() };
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
        Err(LockNote { id: String::new(), name: "another computer".to_string(), pid: 0, total: 0, beat: now_secs() })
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
            .is_some_and(|n| n.id == self.note.id && n.pid == self.note.pid);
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
        let old = LockNote { id: "id-aaaa-1".into(), name: "STUDIO".into(), pid: 1, total: 5, beat: now_secs() - STALE_LOCK.as_secs() - 5 };
        std::fs::write(lock_path(&dest), serde_json::to_vec(&old).unwrap()).unwrap();
        assert_eq!(holder_at(&dest, "id-bbbb-2", now_secs()), Holder::Free);
        assert!(DownloadLock::take(&dest, "id-bbbb-2", "LAPTOP", 5).is_ok());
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
