//! Opening the workspace and the sandbox's temp folder for one run, and
//! taking it back.
//!
//! Write-ahead journal: a change is written to the journal BEFORE it is made,
//! and leaves it only after it was taken back. After a crash the journal says
//! what to undo; [`recover`] does it (LU calls it at start).
//!
//! Several runs may share a folder at once. The first one makes the change,
//! the last one takes it back (a count per folder and change), so a run that
//! ends early never closes the folder under a run that still works in it, and
//! a label is never "restored" to the low label another run had set.
//!
//! What a crash leaves until the next `recover`: the access entry for LU's
//! app container SID on the workspace and the temp folder (and its inherited
//! copies below), or their low label. Files a low integrity process created
//! keep a low label of their own after the folder's label is gone (Windows
//! labels new objects of a low process low); low processes could still write
//! those files later. The app container profile itself stays on purpose
//! (fixed name, reused); `appcontainer::delete_profile` removes it.

use std::collections::HashMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use super::acl;
use super::handle::Sid;
use crate::policy::{is_reparse_point, may_change_acl, norm, plain_path, Forbidden, Way};
use crate::sddl::{journal_line, parse_journal, Change};

struct Applied {
    change: Change,
    users: usize,
}

struct State {
    dir: PathBuf,
    applied: HashMap<String, Applied>,
    /// The order in which changes were made, for the journal and for undo.
    order: Vec<String>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

/// This process's journal file: pid plus start time, so a crashed process
/// with a reused pid is never mistaken for this one.
fn journal_name() -> &'static str {
    static NAME: OnceLock<String> = OnceLock::new();
    NAME.get_or_init(|| {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        format!("journal-{}-{}.txt", std::process::id(), nanos)
    })
}

fn key(c: &Change) -> String {
    match c {
        Change::Grant { sid, path } => format!("grant\t{}\t{}", sid.to_uppercase(), norm(path)),
        Change::Label { path, .. } => format!("label\t{}", norm(path)),
    }
}

fn write_journal(st: &State) -> io::Result<()> {
    let file = st.dir.join(journal_name());
    if st.order.is_empty() {
        return match std::fs::remove_file(&file) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        };
    }
    std::fs::create_dir_all(&st.dir)?;
    let mut text = String::new();
    for k in &st.order {
        if let Some(a) = st.applied.get(k) {
            text.push_str(&journal_line(&a.change).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?);
        }
    }
    let tmp = file.with_extension("tmp");
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, &file)
}

fn gone(e: &io::Error) -> bool {
    // ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND: the folder was deleted, and
    // with it the change.
    e.kind() == io::ErrorKind::NotFound || matches!(e.raw_os_error(), Some(2) | Some(3))
}

/// Take one change back.
pub fn undo(c: &Change) -> io::Result<()> {
    let r = match c {
        Change::Grant { sid, path } => Sid::from_text(sid).and_then(|s| acl::revoke(Path::new(path), &s)),
        Change::Label { before, path } => acl::restore_label(Path::new(path), before),
    };
    match r {
        Err(e) if gone(&e) => Ok(()),
        other => other,
    }
}

fn apply(c: &Change, sid: Option<&Sid>) -> io::Result<()> {
    match c {
        Change::Grant { path, .. } => {
            let sid = sid.ok_or_else(|| io::Error::other("no app container SID"))?;
            acl::grant(Path::new(path), sid)
        }
        Change::Label { path, .. } => acl::set_low_label(Path::new(path)),
    }
}

/// The folders of one run, open while the fence lives.
pub struct Fence {
    keys: Vec<String>,
    closed: bool,
}

impl Fence {
    /// Open `folders` for `way`. `ac_sid` is the app container's SID (for
    /// `Way::AppContainer`). `journal_dir` is LU's folder for the journal.
    ///
    /// Each folder must exist, must not be a reparse point, and must pass
    /// `policy::may_change_acl`; otherwise nothing is changed at all.
    pub fn open(way: Way, ac_sid: Option<&Sid>, folders: &[&Path], forbidden: &Forbidden, journal_dir: &Path) -> io::Result<Fence> {
        let sid_text = match (way, ac_sid) {
            (Way::AppContainer, Some(s)) => Some(s.to_text()?),
            (Way::AppContainer, None) => return Err(io::Error::new(io::ErrorKind::InvalidInput, "the app container way needs its SID")),
            (Way::LowIntegrity, _) => None,
        };
        // Check every folder before changing any.
        let mut paths = Vec::new();
        for f in folders {
            let attrs = acl::attributes(f)?;
            if is_reparse_point(attrs) {
                return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("{} is a link or junction; the sandbox does not open it", f.display())));
            }
            let real = std::fs::canonicalize(f)?;
            let text = plain_path(&real.to_string_lossy());
            may_change_acl(&text, forbidden).map_err(|e| io::Error::new(io::ErrorKind::PermissionDenied, e))?;
            if !acl::keeps_acls(Path::new(&text))? {
                return Err(io::Error::new(io::ErrorKind::Unsupported, format!("{} is on a drive without access lists", f.display())));
            }
            paths.push(text);
        }

        let mut guard = STATE.lock().unwrap_or_else(|p| p.into_inner());
        let st = guard.get_or_insert_with(|| State { dir: journal_dir.to_path_buf(), applied: HashMap::new(), order: Vec::new() });
        if st.dir != journal_dir {
            return Err(io::Error::other("one process, one journal folder"));
        }
        let mut fence = Fence { keys: Vec::new(), closed: false };
        for path in paths {
            let change = match &sid_text {
                Some(sid) => Change::Grant { sid: sid.clone(), path },
                None => {
                    let before = acl::label(Path::new(&path))?;
                    Change::Label { before, path }
                }
            };
            let k = key(&change);
            if let Some(a) = st.applied.get_mut(&k) {
                a.users += 1;
                fence.keys.push(k);
                continue;
            }
            st.applied.insert(k.clone(), Applied { change: change.clone(), users: 1 });
            st.order.push(k.clone());
            let made = write_journal(st).and_then(|_| apply(&change, ac_sid));
            if let Err(e) = made {
                // Undo this one (it may be half made) and the ones before it.
                let _ = undo(&change);
                st.applied.remove(&k);
                st.order.retain(|x| x != &k);
                let _ = write_journal(st);
                drop(guard);
                fence.closed = true;
                let _ = release(&fence.keys);
                return Err(e);
            }
            fence.keys.push(k);
        }
        Ok(fence)
    }

    /// Take the changes back (the last user of a folder does it). The first
    /// error is returned; a change that could not be undone stays in the
    /// journal for `recover`.
    pub fn close(mut self) -> io::Result<()> {
        self.closed = true;
        release(&self.keys)
    }
}

impl Drop for Fence {
    fn drop(&mut self) {
        if !self.closed {
            let _ = release(&self.keys);
        }
    }
}

fn release(keys: &[String]) -> io::Result<()> {
    let mut guard = STATE.lock().unwrap_or_else(|p| p.into_inner());
    let Some(st) = guard.as_mut() else { return Ok(()) };
    let mut first_err = None;
    for k in keys.iter().rev() {
        let Some(a) = st.applied.get_mut(k) else { continue };
        a.users = a.users.saturating_sub(1);
        if a.users > 0 {
            continue;
        }
        match undo(&a.change) {
            Ok(()) => {
                st.applied.remove(k);
                st.order.retain(|x| x != k);
            }
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    let j = write_journal(st);
    match first_err {
        Some(e) => Err(e),
        None => j,
    }
}

/// Undo what crashed runs left: every journal in `journal_dir` except this
/// process's own. A journal is deleted once all its changes are undone and
/// kept otherwise. Returns how many changes were taken back.
pub fn recover(journal_dir: &Path) -> io::Result<usize> {
    let entries = match std::fs::read_dir(journal_dir) {
        Ok(e) => e,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e),
    };
    let own = journal_name();
    let mut undone = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !(name.starts_with("journal-") && name.ends_with(".txt")) || name == own {
            continue;
        }
        let text = std::fs::read_to_string(entry.path())?;
        let mut all = true;
        for c in parse_journal(&text).iter().rev() {
            match undo(c) {
                Ok(()) => undone += 1,
                Err(_) => all = false,
            }
        }
        if all {
            std::fs::remove_file(entry.path())?;
        }
    }
    Ok(undone)
}
