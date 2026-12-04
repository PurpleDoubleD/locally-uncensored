//! Package folders in a venv that hold Python files no installed
//! distribution claims (F44, 3.1.5).
//!
//! A customer's Mac image engine stopped every model install with "exit code
//! 1". The traceback: `filelock/asyncio.py`, line 389, `class
//! AsyncSoftFileLock(...)`: "metaclass conflict". That line exists only in
//! filelock 3.29.4 to 3.29.6. The `filelock` folder held those files AND the
//! subpackages filelock 4.3 brings (`_soft/`, `_core/`, `_filesystem/`, ...).
//! A subpackage folder wins over the module file of the same name
//! (`_soft/` over `_soft.py`), so 3.29.4's `asyncio.py` built its class on
//! 4.3's `SoftFileLock`, and the import broke (reproduced exactly on
//! 04.12.2026 with the two wheels).
//!
//! pip knows nothing of such leftovers: the installed record says 3.29.4, and
//! `pip install filelock==3.29.4` answers "already satisfied". A record that
//! is current does not mean the folder is whole. So the folder is held
//! against the `RECORD` of every installed distribution, and a package whose
//! folder carries a `.py` that no `RECORD` names is reported. The caller
//! removes that folder and its record, and pip installs it again.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};

/// One package folder that holds files no distribution installed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Stray {
    /// The folder in site-packages, e.g. `filelock`.
    pub top: String,
    /// The `.dist-info` folders whose `RECORD` names files in it.
    pub owners: Vec<String>,
    /// Some of the files nobody claims, relative to site-packages.
    pub unclaimed: Vec<String>,
}

/// The `site-packages` folders of a venv (`lib/python3.x/site-packages`).
pub(crate) fn site_packages(venv: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = std::fs::read_dir(venv.join("lib"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("python"))
        .map(|e| e.path().join("site-packages"))
        .filter(|p| p.is_dir())
        .collect();
    out.sort();
    out
}

/// The path of one `RECORD` row: the first field, quoted when it holds a comma.
fn record_path(row: &str) -> Option<String> {
    let row = row.trim_end_matches(['\r', '\n']);
    if row.is_empty() {
        return None;
    }
    let path = if let Some(rest) = row.strip_prefix('"') {
        let mut out = String::new();
        let mut chars = rest.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    out.push('"');
                    chars.next();
                } else {
                    break;
                }
            } else {
                out.push(c);
            }
        }
        out
    } else {
        row.split(',').next().unwrap_or_default().to_string()
    };
    Some(path.replace('\\', "/"))
}

fn walk_py(dir: &Path, site: &Path, out: &mut Vec<String>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            if entry.file_name() != "__pycache__" {
                walk_py(&path, site, out);
            }
        } else if path.extension().and_then(|e| e.to_str()) == Some("py") {
            if let Ok(rel) = path.strip_prefix(site) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
}

/// Every package folder in `site` that carries a `.py` file no `RECORD` names.
pub(crate) fn find_strays(site: &Path) -> Vec<Stray> {
    let mut claimed: HashSet<String> = HashSet::new();
    let mut owners_of: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for entry in std::fs::read_dir(site).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".dist-info") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(entry.path().join("RECORD")) else { continue };
        for path in text.lines().filter_map(record_path) {
            if let Some((top, _)) = path.split_once('/') {
                if !top.ends_with(".dist-info") && top != ".." {
                    owners_of.entry(top.to_string()).or_default().insert(name.clone());
                }
            }
            claimed.insert(path);
        }
    }
    let mut strays = Vec::new();
    for entry in std::fs::read_dir(site).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else { continue };
        if !kind.is_dir() || name.ends_with(".dist-info") || name.ends_with(".data") || name == "__pycache__" {
            continue;
        }
        // Only folders an installed distribution owns. A folder nobody owns
        // (a package placed by hand, a `.pth` target) is not ours to judge.
        let Some(owners) = owners_of.get(&name) else { continue };
        let mut files = Vec::new();
        walk_py(&entry.path(), site, &mut files);
        let mut unclaimed: Vec<String> = files.into_iter().filter(|f| !claimed.contains(f)).collect();
        if unclaimed.is_empty() {
            continue;
        }
        unclaimed.sort();
        unclaimed.truncate(5);
        strays.push(Stray { top: name, owners: owners.iter().cloned().collect(), unclaimed });
    }
    strays.sort_by(|a, b| a.top.cmp(&b.top));
    strays
}

/// The normalized project name of a `.dist-info` folder
/// (`filelock-3.29.4.dist-info` -> `filelock`).
pub(crate) fn dist_name(dist_info: &str) -> String {
    let stem = dist_info.trim_end_matches(".dist-info");
    let name = stem.split_once('-').map(|(n, _)| n).unwrap_or(stem);
    normalize(name)
}

/// PEP 503: lower case, runs of `-`, `_`, `.` as one `-`.
pub(crate) fn normalize(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut dash = false;
    for c in name.chars() {
        if matches!(c, '-' | '_' | '.') {
            if !dash {
                out.push('-');
            }
            dash = true;
        } else {
            out.push(c.to_ascii_lowercase());
            dash = false;
        }
    }
    out
}

/// Remove the folders of `strays` whose owners are all named in `ours`
/// (normalized names), together with those owners' `.dist-info`. pip then
/// sees the packages as missing and installs them whole. Returns what went.
pub(crate) fn remove_strays(site: &Path, strays: &[Stray], ours: &HashSet<String>) -> Vec<String> {
    let mut removed = Vec::new();
    for stray in strays {
        if stray.owners.is_empty() || !stray.owners.iter().all(|o| ours.contains(&dist_name(o))) {
            continue;
        }
        if std::fs::remove_dir_all(site.join(&stray.top)).is_err() {
            continue;
        }
        removed.push(stray.top.clone());
        for owner in &stray.owners {
            if std::fs::remove_dir_all(site.join(owner)).is_ok() {
                removed.push(owner.clone());
            }
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    /// filelock 3.29.4 as pip leaves it: the files and the RECORD naming them.
    fn filelock_3294(site: &Path) {
        let files = ["filelock/__init__.py", "filelock/_api.py", "filelock/_soft.py", "filelock/asyncio.py", "filelock/version.py"];
        for f in files {
            write(&site.join(f), "# 3.29.4\n");
        }
        // A compiled copy is never a stray: it is not named in RECORD either.
        write(&site.join("filelock/__pycache__/_soft.cpython-312.pyc"), "");
        let mut record: String = files.iter().map(|f| format!("{f},sha256=x,1\n")).collect();
        record.push_str("filelock-3.29.4.dist-info/RECORD,,\n");
        write(&site.join("filelock-3.29.4.dist-info/RECORD"), &record);
    }

    #[test]
    fn a_whole_install_has_no_strays() {
        let tmp = tempfile::tempdir().unwrap();
        filelock_3294(tmp.path());
        assert!(find_strays(tmp.path()).is_empty());
    }

    /// The state of the customer's venv in F44: 3.29.4 recorded, 4.3's
    /// subpackages still in the folder.
    #[test]
    fn subpackages_of_a_newer_version_are_found() {
        let tmp = tempfile::tempdir().unwrap();
        let site = tmp.path();
        filelock_3294(site);
        write(&site.join("filelock/_soft/__init__.py"), "# 4.3\n");
        write(&site.join("filelock/_core/_lock.py"), "# 4.3\n");
        let strays = find_strays(site);
        assert_eq!(strays.len(), 1, "{strays:?}");
        assert_eq!(strays[0].top, "filelock");
        assert_eq!(strays[0].owners, vec!["filelock-3.29.4.dist-info".to_string()]);
        assert_eq!(strays[0].unclaimed, vec!["filelock/_core/_lock.py".to_string(), "filelock/_soft/__init__.py".to_string()]);
    }

    #[test]
    fn the_repair_takes_the_folder_and_its_record_and_nothing_else() {
        let tmp = tempfile::tempdir().unwrap();
        let site = tmp.path();
        filelock_3294(site);
        write(&site.join("filelock/_soft/__init__.py"), "# 4.3\n");
        // A neighbour that is whole stays.
        write(&site.join("tqdm/__init__.py"), "");
        write(&site.join("tqdm-4.68.3.dist-info/RECORD"), "tqdm/__init__.py,sha256=x,1\n");
        let ours: HashSet<String> = ["filelock", "tqdm"].iter().map(|s| s.to_string()).collect();
        let removed = remove_strays(site, &find_strays(site), &ours);
        assert_eq!(removed, vec!["filelock".to_string(), "filelock-3.29.4.dist-info".to_string()]);
        assert!(!site.join("filelock").exists());
        assert!(!site.join("filelock-3.29.4.dist-info").exists());
        assert!(site.join("tqdm/__init__.py").is_file());
        assert!(find_strays(site).is_empty());
    }

    /// A package this engine did not install (the video engine's mlx_video,
    /// say) is reported but never removed here.
    #[test]
    fn a_package_of_someone_else_is_left_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let site = tmp.path();
        write(&site.join("mlx_video/__init__.py"), "");
        write(&site.join("mlx_video/extra.py"), "");
        write(&site.join("mlx_video-0.1.dist-info/RECORD"), "mlx_video/__init__.py,,\n");
        let strays = find_strays(site);
        assert_eq!(strays.len(), 1);
        let ours: HashSet<String> = ["filelock"].iter().map(|s| s.to_string()).collect();
        assert!(remove_strays(site, &strays, &ours).is_empty());
        assert!(site.join("mlx_video/extra.py").is_file());
    }

    #[test]
    fn record_rows_and_names_are_read_like_pip_writes_them() {
        assert_eq!(record_path("filelock/_api.py,sha256=abc,123").as_deref(), Some("filelock/_api.py"));
        assert_eq!(record_path("\"odd,name/x.py\",sha256=abc,1").as_deref(), Some("odd,name/x.py"));
        assert_eq!(record_path("").as_deref(), None);
        assert_eq!(dist_name("huggingface_hub-1.21.0.dist-info"), "huggingface-hub");
        assert_eq!(dist_name("PyYAML-6.0.3.dist-info"), "pyyaml");
        assert_eq!(normalize("typing_extensions"), "typing-extensions");
    }

    #[test]
    fn a_venv_names_its_site_packages() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("lib/python3.12/site-packages")).unwrap();
        std::fs::create_dir_all(tmp.path().join("lib/other")).unwrap();
        assert_eq!(site_packages(tmp.path()), vec![tmp.path().join("lib/python3.12/site-packages")]);
    }
}
