//! The one way a file goes to the system's Trash or Recycle Bin.
//!
//! Shared code (a download that cannot resume, the model check, the runtime
//! folder move) calls this, so it is built on every platform. A phone has no
//! Trash and the `trash` crate does not compile there: the call says so and
//! the file stays. Nothing here deletes for good.
//!
//! Every move runs on a thread of its own (A147, Discord: a few quick
//! deletes in the gallery while a video was loading took the whole app
//! down). On Windows the `trash` crate sets COM up for the calling thread as
//! single threaded and panics when that thread already has COM set up the
//! other way, which is what the spell check (`spell.rs`) and UI Automation
//! (computer use) leave behind on a thread of the blocking pool. The release
//! build aborts on any panic, so a delete that landed on such a pooled thread
//! ended the app. A thread that no other command has used has no COM state
//! yet, so the crate's own set up cannot clash with anything.

use std::path::Path;

/// The system's Trash. On macOS through NSFileManager and not through
/// Finder: asking Finder shows the user a permission prompt for a click on
/// Delete, and fails where the prompt is declined. The LoRA folder takes a
/// file out the same way (`mlx_loras.rs`).
#[cfg(desktop)]
pub(crate) fn system_trash(file: &Path) -> Result<(), String> {
    system_trash_with(file, trash_on_this_thread)
}

/// `system_trash` with the move itself handed in, so a test can see on which
/// thread it runs without touching the real Trash.
#[cfg(desktop)]
fn system_trash_with(file: &Path, bin: fn(&Path) -> Result<(), String>) -> Result<(), String> {
    let file = file.to_path_buf();
    on_own_thread(move || bin(&file))
}

#[cfg(desktop)]
fn trash_on_this_thread(file: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        let mut ctx = trash::TrashContext::default();
        ctx.set_delete_method(DeleteMethod::NsFileManager);
        ctx.delete(file).map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        trash::delete(file).map_err(|e| e.to_string())
    }
}

/// Runs `work` on a new thread and waits for its answer.
#[cfg(desktop)]
fn on_own_thread<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    std::thread::Builder::new()
        .name("lu-trash".into())
        .spawn(work)
        .map_err(|e| format!("Could not start moving the file to the Trash: {e}"))?
        .join()
        .map_err(|_| "Moving the file to the Trash failed.".to_string())?
}

/// A phone: no Trash to move it to, so nothing is moved and nothing deleted.
/// The commands that would get here are blocked on a phone (mobile_guard.rs).
#[cfg(mobile)]
pub(crate) fn system_trash(file: &Path) -> Result<(), String> {
    let _ = file;
    Err("This phone has no Trash, so the file was left where it is.".to_string())
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::sync::Mutex;

    thread_local! {
        /// Stands in for the COM state Windows keeps per thread: what the
        /// spell check or UI Automation set up earlier on a pooled thread.
        static COM_SET_UP: Cell<Option<&'static str>> = const { Cell::new(None) };
    }

    static SEEN: Mutex<Vec<(Option<&'static str>, Option<String>)>> = Mutex::new(Vec::new());

    fn record(_: &Path) -> Result<(), String> {
        let state = COM_SET_UP.with(Cell::get);
        SEEN.lock().unwrap_or_else(|e| e.into_inner()).push((state, std::thread::current().name().map(str::to_string)));
        Ok(())
    }

    #[test]
    fn the_move_runs_on_a_thread_no_earlier_command_has_set_up_a147() {
        // The pooled thread an earlier spell check set COM up on, multithreaded.
        COM_SET_UP.with(|c| c.set(Some("multithreaded")));
        system_trash_with(Path::new("/nowhere/clip.mp4"), record).unwrap();
        let seen = SEEN.lock().unwrap_or_else(|e| e.into_inner()).pop().expect("the move ran");
        assert_eq!(seen.0, None, "the move must not inherit the calling thread's COM state");
        assert_eq!(seen.1.as_deref(), Some("lu-trash"));
    }

    #[test]
    fn the_answer_of_the_move_comes_back() {
        let refused = system_trash_with(Path::new("/nowhere/a.png"), |_| Err("no bin here".into())).unwrap_err();
        assert_eq!(refused, "no bin here");
        assert_eq!(on_own_thread(|| Ok(7)).unwrap(), 7);
    }

    #[test]
    fn only_this_file_talks_to_the_trash_crate_a147() {
        // A direct call would run on whatever thread it is on, pooled or not.
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut stack = vec![root];
        let mut offenders = Vec::new();
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().is_some_and(|e| e == "rs") && !path.ends_with("commands/os_trash.rs") {
                    let body = std::fs::read_to_string(&path).unwrap();
                    if body.contains("trash::delete") || body.contains("trash::TrashContext") || body.contains("trash::macos") {
                        offenders.push(path.display().to_string());
                    }
                }
            }
        }
        assert!(offenders.is_empty(), "call os_trash::system_trash instead: {offenders:?}");
    }
}
