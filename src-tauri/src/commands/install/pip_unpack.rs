//! What pip does after the last download, package by package (GH #402).
//!
//! pip prints one line, "Installing collected packages: a, b, c", and then
//! nothing until all of them are in place. For ComfyUI that is thousands of
//! small files, and on Windows a virus scanner reads each one. The install
//! card stood at 100 % the whole time, and nobody could tell which package
//! was being written or whether anything was.
//!
//! pip works through that list in order and leaves `INSTALLER` in the
//! `.dist-info` folder of a package as one of the last files. So the folder
//! says how far it is, without a word from pip.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// How far the unpacking is, for the install state.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct UnpackStep {
    /// One line for the card and the Downloads tray, empty while pip downloads.
    pub line: String,
    pub done: u32,
    /// 0 where nothing can be counted.
    pub total: u32,
}

/// One "Installing collected packages" of one pip run.
pub(crate) struct Unpacking {
    names: Vec<String>,
    site: Option<PathBuf>,
    /// What was there before, so an older version of a package does not count.
    before: HashMap<String, SystemTime>,
}

/// The names pip is about to unpack, in its order, from its own line.
pub(crate) fn collected_packages(line: &str) -> Option<Vec<String>> {
    let rest = line.trim().strip_prefix("Installing collected packages:")?;
    Some(rest.split(',').map(|n| n.trim().to_string()).filter(|n| !n.is_empty()).collect())
}

/// The site-packages folder of a venv, from its interpreter. `None` for any
/// other Python: where that one writes depends on `--user` and on its build.
fn venv_site_packages(python_bin: &Path) -> Option<PathBuf> {
    let root = python_bin.parent()?.parent()?;
    if !root.join("pyvenv.cfg").is_file() {
        return None;
    }
    let windows = root.join("Lib").join("site-packages");
    if windows.is_dir() {
        return Some(windows);
    }
    std::fs::read_dir(root.join("lib")).ok()?.flatten().map(|e| e.path().join("site-packages")).find(|p| p.is_dir())
}

/// "Foo.Bar_baz" and "foo-bar-baz" are one package (PEP 503).
fn normalized(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for c in name.chars() {
        let c = if matches!(c, '-' | '_' | '.') { '-' } else { c.to_ascii_lowercase() };
        if !(c == '-' && out.ends_with('-')) {
            out.push(c);
        }
    }
    out
}

/// Every package that is completely in place: its normalized name and when.
fn in_place(site: &Path) -> HashMap<String, SystemTime> {
    let mut found = HashMap::new();
    for entry in std::fs::read_dir(site).into_iter().flatten().flatten() {
        let file = entry.file_name().to_string_lossy().to_string();
        let Some(stem) = file.strip_suffix(".dist-info") else { continue };
        let Ok(at) = entry.path().join("INSTALLER").metadata().and_then(|m| m.modified()) else { continue };
        found.insert(normalized(stem.split('-').next().unwrap_or(stem)), at);
    }
    found
}

impl Unpacking {
    pub(crate) fn start(names: Vec<String>, python_bin: &str) -> Self {
        let site = venv_site_packages(Path::new(python_bin));
        let before = site.as_deref().map(in_place).unwrap_or_default();
        Self { names, site, before }
    }

    pub(crate) fn step(&self) -> UnpackStep {
        let total = self.names.len() as u32;
        let packages = if total == 1 { "package" } else { "packages" };
        let Some(site) = &self.site else {
            return UnpackStep { line: format!("Installing {total} {packages}"), done: 0, total: 0 };
        };
        let now = in_place(site);
        let is_done = |name: &str| {
            let key = normalized(name);
            now.get(&key).is_some_and(|at| self.before.get(&key) != Some(at))
        };
        let done = self.names.iter().filter(|n| is_done(n)).count() as u32;
        let line = match self.names.iter().find(|n| !is_done(n)) {
            Some(name) => format!("Installing package {} of {total}: {name}", done + 1),
            None => format!("Finishing {total} {packages}"),
        };
        UnpackStep { line, done, total }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn package(site: &Path, dist_info: &str, finished: bool) {
        let dir = site.join(dist_info);
        std::fs::create_dir_all(&dir).unwrap();
        if finished {
            std::fs::write(dir.join("INSTALLER"), "pip\n").unwrap();
        }
    }

    /// Both layouts of a venv, and the interpreter in it.
    fn venv(windows: bool) -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("pyvenv.cfg"), "").unwrap();
        let (site, python) = if windows {
            (dir.path().join("Lib").join("site-packages"), dir.path().join("Scripts").join("python.exe"))
        } else {
            (dir.path().join("lib").join("python3.12").join("site-packages"), dir.path().join("bin").join("python"))
        };
        std::fs::create_dir_all(&site).unwrap();
        (dir, site, python)
    }

    #[test]
    fn the_names_come_from_pips_own_line() {
        assert_eq!(
            collected_packages("Installing collected packages: mpmath, comfyui_workflow_templates, torch"),
            Some(vec!["mpmath".into(), "comfyui_workflow_templates".into(), "torch".into()])
        );
        assert_eq!(collected_packages("Collecting torch"), None);
    }

    #[test]
    fn it_names_the_package_pip_is_at_and_counts_the_finished_ones() {
        for windows in [true, false] {
            let (_dir, site, python) = venv(windows);
            // An older torch is there and must not count as this run's.
            package(&site, "torch-2.0.dist-info", true);
            let run = Unpacking::start(vec!["Jinja2".into(), "comfyui-workflow-templates".into(), "torch".into()], python.to_str().unwrap());
            assert_eq!(run.step(), UnpackStep { line: "Installing package 1 of 3: Jinja2".into(), done: 0, total: 3 });
            package(&site, "jinja2-3.1.dist-info", true);
            package(&site, "comfyui_workflow_templates-0.9.dist-info", false);
            assert_eq!(run.step(), UnpackStep { line: "Installing package 2 of 3: comfyui-workflow-templates".into(), done: 1, total: 3 });
            package(&site, "comfyui_workflow_templates-0.9.dist-info", true);
            assert_eq!(run.step().line, "Installing package 3 of 3: torch");
            std::fs::remove_dir_all(site.join("torch-2.0.dist-info")).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(20));
            package(&site, "torch-2.1.dist-info", true);
            assert_eq!(run.step(), UnpackStep { line: "Finishing 3 packages".into(), done: 3, total: 3 });
        }
    }

    #[test]
    fn a_python_that_is_no_venv_gets_the_line_without_a_count() {
        let dir = tempfile::tempdir().unwrap();
        let python = dir.path().join("bin").join("python");
        let run = Unpacking::start(vec!["torch".into()], python.to_str().unwrap());
        assert_eq!(run.step(), UnpackStep { line: "Installing 1 package".into(), done: 0, total: 0 });
    }
}
