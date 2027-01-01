//! Files dropped onto the window on Linux (issue #498, A62).
//!
//! The page takes drops itself (`dragDropEnabled` is off). WebKitGTK tells it
//! that something was dropped and can leave out the file: then every drop
//! place in LU did nothing. GTK, however, tells the window which files they
//! are. `linux_drop.rs` notes them here, and the page collects them
//! (src/lib/linux-file-drop.ts).
//!
//! The page never names a path. It gets the files of the last drop the user
//! made, once, within [`FRESH`], and after that only parts of those already
//! open files.
//!
//! Outside Linux nothing is ever noted, and the page does not ask.

use std::collections::BTreeSet;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// A drop nobody collected in this time is forgotten.
const FRESH: Duration = Duration::from_secs(10);
/// How long the page's question waits for GTK to name the files.
const WAIT: Duration = Duration::from_secs(1);
/// How long after a drop GTK's second naming of it is not a new drag.
const ONCE_MORE: Duration = Duration::from_secs(1);
/// Most files one drop hands over, a dropped folder's files included.
const MAX_FILES: usize = 500;
/// One part of a file, as the page asks for them.
const PART: u64 = 8 * 1024 * 1024;

#[derive(Default)]
struct Drops {
    /// The files being dragged over the window right now.
    over: Vec<PathBuf>,
    /// GTK said "dropped" before it named the files.
    waiting: bool,
    dropped: Option<(Instant, Vec<PathBuf>)>,
    /// The last drop: GTK may name its files once more, after it.
    last: Option<(Instant, Vec<PathBuf>)>,
    /// The files the page collected, open for reading. The id changes with
    /// every drop, so an old reader never gets a part of a newer file.
    id: u64,
    open: Vec<File>,
}

static DROPS: Mutex<Option<Drops>> = Mutex::new(None);

fn with<T>(f: impl FnOnce(&mut Drops) -> T) -> T {
    let mut guard = DROPS.lock().unwrap_or_else(|e| e.into_inner());
    f(guard.get_or_insert_with(Drops::default))
}

impl Drops {
    fn named(&mut self, paths: Vec<PathBuf>) {
        if self.waiting {
            self.waiting = false;
            self.last = Some((Instant::now(), paths));
            self.dropped = self.last.clone();
        } else if !self.last.as_ref().is_some_and(|(at, last)| at.elapsed() < ONCE_MORE && *last == paths) {
            self.over = paths;
        }
    }

    fn let_go(&mut self) {
        let paths = std::mem::take(&mut self.over);
        self.waiting = paths.is_empty();
        self.last = (!paths.is_empty()).then(|| (Instant::now(), paths));
        self.dropped = self.last.clone();
    }

    fn take(&mut self) -> Option<Vec<PathBuf>> {
        let (at, paths) = self.dropped.take()?;
        (at.elapsed() < FRESH).then_some(paths)
    }
}

/// GTK named the files of the drag that is over the window.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn note_files(paths: Vec<PathBuf>) {
    with(|d| d.named(paths));
}

/// They left the window again without a drop.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn note_gone() {
    with(|d| d.over.clear());
}

/// The user let go of them over the window.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn note_drop() {
    with(|d| d.let_go());
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct DroppedFile {
    name: String,
    size: u64,
}

#[derive(Debug, serde::Serialize)]
pub struct DroppedFiles {
    id: u64,
    files: Vec<DroppedFile>,
}

/// The dropped files opened, in order. A folder gives its own files, not the
/// ones in folders below it, as in the page (batchFiles.ts). Only regular
/// files: a pipe or a device would never end.
fn open_all(paths: &[PathBuf]) -> Vec<(DroppedFile, File)> {
    let mut out = Vec::new();
    for path in paths {
        let found: Vec<PathBuf> = if path.is_dir() {
            let Ok(entries) = std::fs::read_dir(path) else { continue };
            entries.flatten().map(|e| e.path()).collect::<BTreeSet<_>>().into_iter().collect()
        } else {
            vec![path.clone()]
        };
        for file in found {
            if out.len() >= MAX_FILES {
                return out;
            }
            out.extend(open_one(&file));
        }
    }
    out
}

fn open_one(path: &Path) -> Option<(DroppedFile, File)> {
    if !std::fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let file = File::open(path).ok()?;
    let size = file.metadata().ok().filter(|m| m.is_file())?.len();
    Some((DroppedFile { name: path.file_name()?.to_string_lossy().into_owned(), size }, file))
}

fn part_of(file: &mut File, offset: u64) -> std::io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = Vec::new();
    file.take(PART).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// The files of the drop that just happened, empty when GTK named none.
#[tauri::command]
pub async fn dropped_files() -> Result<DroppedFiles, String> {
    tokio::task::spawn_blocking(|| {
        let asked = Instant::now();
        let paths = loop {
            if let Some(paths) = with(Drops::take) {
                break paths;
            }
            if asked.elapsed() >= WAIT {
                break Vec::new();
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        // Opened outside the lock: a slow network folder holds nobody up.
        let (files, open): (Vec<_>, Vec<_>) = open_all(&paths).into_iter().unzip();
        with(|d| {
            d.waiting = false;
            d.id += 1;
            d.open = open;
            DroppedFiles { id: d.id, files }
        })
    })
    .await
    .map_err(|e| e.to_string())
}

/// Up to [`PART`] bytes of one of those files. An empty answer is its end.
#[tauri::command]
pub async fn dropped_file_part(id: u64, index: usize, offset: u64) -> Result<tauri::ipc::Response, String> {
    tokio::task::spawn_blocking(move || {
        let mut file = with(|d| (d.id == id).then(|| d.open.get(index).map(File::try_clone)).flatten())
            .ok_or("This file is no longer the one that was dropped.")?
            .map_err(|e| crate::os_error::english(&e).to_string())?;
        part_of(&mut file, offset).map(tauri::ipc::Response::new).map_err(|e| format!("The dropped file could not be read: {}", crate::os_error::english(&e)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The page has all it wants: the files are closed.
#[tauri::command]
pub fn dropped_files_done(id: u64) {
    with(|d| {
        if d.id == id {
            d.open.clear();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_drop_is_handed_over_once_and_dragging_over_alone_hands_over_nothing() {
        let mut d = Drops::default();
        d.named(vec!["/a.mp4".into()]);
        assert_eq!(d.take(), None);
        d.let_go();
        assert_eq!(d.take(), Some(vec![PathBuf::from("/a.mp4")]));
        assert_eq!(d.take(), None);
    }

    #[test]
    fn files_named_after_the_drop_still_count() {
        let mut d = Drops::default();
        d.let_go();
        assert_eq!(d.take(), None);
        d.named(vec!["/a.png".into()]);
        assert_eq!(d.take(), Some(vec![PathBuf::from("/a.png")]));
        // The next drag is a new one, nothing of it is handed over.
        d.named(vec!["/b.png".into()]);
        assert_eq!(d.take(), None);
    }

    #[test]
    fn a_drop_named_twice_leaves_nothing_for_the_next_one() {
        let mut d = Drops::default();
        d.named(vec!["/a.mp4".into()]);
        d.let_go();
        d.named(vec!["/a.mp4".into()]);
        assert!(d.take().is_some());
        // The next drop has no files of this computer.
        d.let_go();
        assert_eq!(d.take(), None);
    }

    #[test]
    fn an_old_drop_is_forgotten() {
        let mut d = Drops { dropped: Some((Instant::now() - FRESH, vec!["/a.png".into()])), ..Default::default() };
        assert_eq!(d.take(), None);
    }

    #[test]
    fn a_folder_gives_its_own_files_and_a_part_starts_where_it_is_asked() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("b.png"), b"bb").unwrap();
        std::fs::write(dir.path().join("a clip.mp4"), b"0123456789").unwrap();
        std::fs::create_dir(dir.path().join("below")).unwrap();
        std::fs::write(dir.path().join("below/c.png"), b"c").unwrap();
        let mut all = open_all(&[dir.path().to_path_buf(), dir.path().join("gone.png"), dir.path().join("b.png")]);
        let names: Vec<_> = all.iter().map(|(f, _)| (f.name.as_str(), f.size)).collect();
        assert_eq!(names, [("a clip.mp4", 10), ("b.png", 2), ("b.png", 2)]);
        assert_eq!(part_of(&mut all[0].1, 4).unwrap(), b"456789");
        assert_eq!(part_of(&mut all[0].1, 10).unwrap(), b"");
    }

    #[cfg(unix)]
    #[test]
    fn a_pipe_is_not_opened() {
        let dir = tempfile::tempdir().unwrap();
        let pipe = dir.path().join("pipe.mp4");
        assert!(std::process::Command::new("mkfifo").arg(&pipe).status().unwrap().success());
        assert!(open_all(&[pipe]).is_empty());
    }
}
