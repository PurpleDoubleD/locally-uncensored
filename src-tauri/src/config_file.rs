//! The one way to change `config.json`.
//!
//! Many commands keep a key in that file: the storage folder, the model
//! folder, the runtime folder, the ComfyUI path, host and port, the Ollama
//! address, the GPU picks, the trainer's folders. Each used to read the file,
//! change its key and write the whole file back with `fs::write`, which
//! empties the file before it writes. Two of them at once (the Storage setting
//! and the Settings page both pass the new model folder down after a folder
//! change) let the second one read an empty file, start from `{}` and write
//! back only its own key: the storage folder, the shared mode and the ComfyUI
//! settings were gone. Seen in the W69 run on the Mac (3.1.4).
//!
//! Here every change holds one lock for the whole read, change and write, and
//! the new file replaces the old one in one step (a temporary file, then a
//! rename), so a reader never sees half a file. A file that is there but is no
//! JSON object is kept under another name before LU starts a new one, never
//! silently overwritten.
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

static LOCK: Mutex<()> = Mutex::new(());
static NEXT: AtomicU64 = AtomicU64::new(0);

/// The file as a JSON object. Missing or empty is `{}`; anything else that is
/// no JSON object is an error that names the file.
pub fn read(path: &Path) -> Result<Value, String> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(serde_json::json!({})),
        Err(e) => return Err(format!("LU could not read {}: {}.", path.display(), crate::os_error::io_english(&e))),
    };
    if raw.trim().is_empty() {
        return Ok(serde_json::json!({}));
    }
    match serde_json::from_str::<Value>(&raw) {
        Ok(v) if v.is_object() => Ok(v),
        _ => Err(format!("{} is not a settings file LU can read.", path.display())),
    }
}

/// Change `path` with `change`, every other key as it is. The change gets a
/// JSON object.
pub fn update(path: &Path, change: impl FnOnce(&mut Value)) -> Result<(), String> {
    let _held = LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut json = match read(path) {
        Ok(json) => json,
        Err(why) => {
            // Kept for the user (and for support), then a new file.
            let kept = kept_name(path);
            if std::fs::rename(path, &kept).is_err() {
                return Err(why);
            }
            println!("[config] {why} Kept it as {} and started a new one.", kept.display());
            serde_json::json!({})
        }
    };
    change(&mut json);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("LU could not create {}: {}.", parent.display(), crate::os_error::io_english(&e)))?;
    }
    let tmp = path.with_extension(format!("json.{}-{}.tmp", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let text = serde_json::to_string_pretty(&json).unwrap_or_else(|_| "{}".to_string());
    std::fs::write(&tmp, text)
        .and_then(|_| std::fs::rename(&tmp, path))
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("LU could not save {}: {}.", path.display(), crate::os_error::io_english(&e))
        })
}

/// [`update`] for callers that have nowhere to show an error: it goes to the log.
pub fn update_or_log(path: &Path, change: impl FnOnce(&mut Value)) {
    if let Err(why) = update(path, change) {
        println!("[config] {why}");
    }
}

fn kept_name(path: &Path) -> PathBuf {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    path.with_extension(format!("json.unreadable-{secs}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_change_keeps_every_other_key() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(&path, r#"{"comfyui_port":8189,"storage_root":"/S"}"#).unwrap();
        update(&path, |j| j["custom_model_dir"] = serde_json::json!("/S/Models")).unwrap();
        let j = read(&path).unwrap();
        assert_eq!(j["comfyui_port"], 8189);
        assert_eq!(j["storage_root"], "/S");
        assert_eq!(j["custom_model_dir"], "/S/Models");
    }

    #[test]
    fn many_writers_at_once_lose_no_key() {
        // The W69 fault: two writers at once, the second read an emptied file
        // and wrote back its own key alone.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(&path, r#"{"storage_root":"/S","storage_shared":true}"#).unwrap();
        let threads: Vec<_> = (0..16)
            .map(|i| {
                let path = path.clone();
                std::thread::spawn(move || {
                    for n in 0..20 {
                        update(&path, |j| j[format!("k{i}")] = serde_json::json!(n)).unwrap();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let j = read(&path).unwrap();
        assert_eq!(j["storage_root"], "/S");
        assert_eq!(j["storage_shared"], true);
        for i in 0..16 {
            assert_eq!(j[format!("k{i}")], 19, "k{i}");
        }
        let left: Vec<_> = std::fs::read_dir(dir.path()).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left.len(), 1, "no temporary file stays: {left:?}");
    }

    #[test]
    fn a_missing_or_empty_file_starts_as_an_empty_object() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sub").join("config.json");
        update(&path, |j| j["a"] = serde_json::json!(1)).unwrap();
        assert_eq!(read(&path).unwrap()["a"], 1);
        std::fs::write(&path, "").unwrap();
        assert_eq!(read(&path).unwrap(), serde_json::json!({}));
    }

    #[test]
    fn an_unreadable_file_is_kept_before_a_new_one_is_written() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(&path, "{ half a file").unwrap();
        assert!(read(&path).is_err());
        update(&path, |j| j["a"] = serde_json::json!(1)).unwrap();
        assert_eq!(read(&path).unwrap()["a"], 1);
        let kept: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains("unreadable"))
            .collect();
        assert_eq!(kept.len(), 1);
        assert_eq!(std::fs::read_to_string(kept[0].path()).unwrap(), "{ half a file");
    }
}
