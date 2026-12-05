//! Free space on the file system that holds a given path.
//!
//! One answer, asked from two places: the download guard, which refuses a
//! model that will not fit, and the troubleshoot panel, which shows the number.
//!
//! On a desktop sysinfo's disk list is right and carries mount points, so the
//! longest matching prefix wins and a model folder on a mounted volume is
//! measured against that volume.
//!
//! On a phone sysinfo cannot answer. It builds the list out of /proc and /dev,
//! and an app sandbox does not get to read those: on Android SELinux denies
//! an untrusted app /proc/diskstats, /dev/block and /dev/fuse. What comes back
//! is not the file system the models live on. Measured on the old Android
//! branch (finding A11): sysinfo reported 2.9 GB free where `df` reported
//! 8.3 GB, so every local model download was refused with "free up some
//! space" on a device with plenty of it, and the troubleshoot panel showed
//! "0 GB". `statvfs` asks the kernel about the exact path instead, and it
//! exists on Android and on iOS alike.

use std::path::{Path, PathBuf};

/// Free and total bytes of the file system holding a path, and the folder it
/// was measured on (for a message to the user).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Space {
    pub free: u64,
    pub total: u64,
    pub at: PathBuf,
}

/// Free bytes on the file system holding `path`, or `None` if nobody can say.
/// `path` need not exist yet: the first ancestor that does is asked.
pub fn available_bytes(path: &Path) -> Option<u64> {
    space_for(path).map(|s| s.free)
}

/// Free and total space of the file system holding `path`. `path` need not
/// exist yet: the nearest ancestor that does is measured. A relative path is
/// `None`: nobody can say where it lives.
///
/// A109 (GitHub #290, Bazzite, 3.1.6): on Fedora's atomic desktops `/home` is
/// a symlink to `/var/home`. `/home/<user>/...` matched no mount point but
/// `/`, which there is a read-only image with 0 bytes free, so every download
/// was refused for "0 GB free". The kernel follows the link itself, so Linux
/// asks `statvfs` about the path, like the phones do (A11). Other desktops
/// keep sysinfo's disk list, measured on the resolved path.
pub fn space_for(path: &Path) -> Option<Space> {
    if !path.is_absolute() {
        return None;
    }
    #[cfg(mobile)]
    {
        statvfs_space(path)
    }
    #[cfg(all(desktop, target_os = "linux"))]
    {
        statvfs_space(path).or_else(|| sysinfo_space(path))
    }
    #[cfg(all(desktop, not(target_os = "linux")))]
    {
        sysinfo_space(path)
    }
}

/// The kernel's answer for `path`, named after the resolved folder it was
/// measured on. What phones and Linux desktops use; compiled into every unix
/// test build, so a Mac run executes it too.
#[cfg(all(unix, any(mobile, target_os = "linux", test)))]
fn statvfs_space(path: &Path) -> Option<Space> {
    let (free, total) = statvfs_free_and_total(path)?;
    Some(Space { free, total, at: resolved(path).and_then(|p| existing_ancestor(&p))? })
}

/// The nearest ancestor of `path` that exists (`path` itself if it does).
fn existing_ancestor(path: &Path) -> Option<PathBuf> {
    path.ancestors().find(|p| p.exists()).map(Path::to_path_buf)
}

/// `path` with every symlink of its existing part resolved, and the part that
/// does not exist yet put back on. Windows keeps the path as given:
/// `canonicalize` there answers with a `\\?\` path that matches no drive in
/// sysinfo's list.
#[cfg_attr(mobile, allow(dead_code))]
fn resolved(path: &Path) -> Option<PathBuf> {
    if cfg!(windows) {
        return Some(path.to_path_buf());
    }
    let base = existing_ancestor(path)?;
    let rest = path.strip_prefix(&base).ok()?;
    Some(std::fs::canonicalize(&base).ok()?.join(rest))
}

/// sysinfo's disk list: the longest mount point that is a prefix of the
/// resolved path.
#[cfg_attr(mobile, allow(dead_code))]
fn sysinfo_space(path: &Path) -> Option<Space> {
    let disks = sysinfo::Disks::new_with_refreshed_list();
    let mounts: Vec<Space> = disks
        .iter()
        .map(|d| Space { free: d.available_space(), total: d.total_space(), at: d.mount_point().to_path_buf() })
        .collect();
    longest_mount(&resolved(path)?, &mounts)
}

/// The mount (`at`) that is the longest prefix of an already resolved path.
#[cfg_attr(mobile, allow(dead_code))]
fn longest_mount(path: &Path, mounts: &[Space]) -> Option<Space> {
    mounts.iter().filter(|m| path.starts_with(&m.at)).max_by_key(|m| m.at.as_os_str().len()).cloned()
}

/// Free and total bytes straight from the kernel, for the nearest existing
/// ancestor of `path`. The kernel follows symlinks on the way.
///
/// Phones and Linux desktops call it in production. It is also compiled into
/// the test build of every unix.
// The field types differ per system (u32 here, u64 there), so one of the two
// casts is always a no-op on some platform.
#[cfg(all(unix, any(mobile, target_os = "linux", test)))]
#[allow(clippy::unnecessary_cast)]
pub(crate) fn statvfs_free_and_total(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let dir = path.ancestors().find(|p| p.exists())?;
    let c = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    // SAFETY: `st` is a plain C struct that statvfs fills in completely on
    // success, and `c` is a NUL-terminated path that outlives the call.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    let block = st.f_frsize as u64;
    Some((
        (st.f_bavail as u64).saturating_mul(block),
        (st.f_blocks as u64).saturating_mul(block),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_something_for_a_path_that_exists() {
        let here = Path::new(env!("CARGO_MANIFEST_DIR"));
        let free = available_bytes(here).expect("a mounted file system");
        assert!(free > 0, "free space came back as zero for {}", here.display());
    }

    #[test]
    fn answers_for_a_file_that_does_not_exist_yet() {
        // The download guard asks before the file, and often before its whole
        // directory chain, has been created.
        let ghost = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("no")
            .join("such")
            .join("dir")
            .join("model.gguf");
        assert!(available_bytes(&ghost).is_some());
    }

    /// The code a phone runs, run here: it has to answer for a real folder
    /// and for one that is not there yet, and free can never exceed total.
    #[cfg(unix)]
    #[test]
    fn the_phone_path_answers_from_the_kernel() {
        let here = Path::new(env!("CARGO_MANIFEST_DIR"));
        let (free, total) = statvfs_free_and_total(here).expect("statvfs answers");
        assert!(free > 0 && total >= free, "free {free}, total {total}");
        let ghost = here.join("no").join("such").join("model.gguf");
        assert_eq!(
            statvfs_free_and_total(&ghost).map(|(_, t)| t),
            Some(total),
            "a path that does not exist yet is measured on its nearest ancestor"
        );
    }

    /// Guard for Android finding A11, which v3.0.5 would have brought back:
    /// `download::available_space_for` asked `sysinfo::Disks` itself.
    ///
    /// A phone build must take the statvfs arm. Read from the source, because
    /// the arm is not compiled in the build this test runs in.
    #[test]
    fn a_phone_never_asks_sysinfo_for_free_space() {
        let src = include_str!("disk.rs");
        let f = &src[src.find("pub fn available_bytes(").expect("available_bytes exists")..];
        let f = &f[..f.find("\n}\n").expect("the function ends")];
        assert!(f.contains("space_for(path)"), "{f}");
        let f = &src[src.find("pub fn space_for(").expect("space_for exists")..];
        let f = &f[..f.find("\n}\n").expect("the function ends")];
        let mobile = &f[f.find("#[cfg(mobile)]").expect("a phone arm exists")
            ..f.find("#[cfg(all(desktop").expect("a desktop arm exists")];
        assert!(mobile.contains("statvfs_space(path)"), "{mobile}");
        assert!(!mobile.contains("Disks"), "the phone arm must not touch sysinfo's disk list:\n{mobile}");

        // And the download guard really goes through here, on every platform.
        let download = include_str!("commands/download.rs");
        let g = &download[download.find("pub(crate) fn available_space_for(").expect("exists")..];
        let g = &g[..g.find("\n}\n").expect("the function ends")];
        assert!(g.contains("crate::disk::available_bytes(dest)"), "{g}");
        assert!(!g.contains("Disks"), "the download guard must not keep its own copy:\n{g}");

        // The troubleshoot panel shows the same number, so it has the same arm.
        let health = include_str!("commands/health.rs");
        assert!(
            health.contains("crate::disk::available_bytes(&crate::os_paths::data_dir())"),
            "the troubleshoot panel must measure the app's own folder on a phone"
        );
    }

    /// A109, the shape of Fedora's atomic desktops (Bazzite, GitHub #290):
    /// `/home` is a symlink to `/var/home`, `/var` is its own file system
    /// with room, and `/` is a read-only image with 0 free. A path through
    /// the link has to be measured on `/var`, not on `/`.
    #[cfg(unix)]
    #[test]
    fn a_path_through_a_symlink_is_measured_where_it_really_lives() {
        let tmp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join("var/home/u")).unwrap();
        std::os::unix::fs::symlink(root.join("var/home"), root.join("home")).unwrap();
        let mounts = [
            Space { free: 0, total: 1, at: PathBuf::from("/") },
            Space { free: 100, total: 200, at: root.join("var") },
        ];
        // The model file and its folder do not exist yet.
        let target = root.join("home/u/.local/share/models/model.gguf");
        let measured = longest_mount(&resolved(&target).unwrap(), &mounts).unwrap();
        assert_eq!(measured.at, root.join("var"), "measured on {:?}", measured.at);
        assert_eq!(measured.free, 100);
        // The Linux and phone arm: the kernel follows the link, and the
        // folder it names is the real one.
        let kernel = statvfs_space(&target).expect("statvfs answers");
        assert_eq!(kernel.at, root.join("var/home/u"));
        assert_eq!(Some(kernel.total), statvfs_free_and_total(&root.join("var/home/u")).map(|(_, t)| t));
    }

    #[test]
    fn a_relative_path_names_no_file_system() {
        assert_eq!(space_for(Path::new("relative/model.gguf")), None);
    }

    #[test]
    fn space_for_names_where_it_measured() {
        let here = Path::new(env!("CARGO_MANIFEST_DIR"));
        let s = space_for(here).expect("a mounted file system");
        assert!(s.total >= s.free && s.total > 0, "{s:?}");
        // Windows keeps the path as given (see `resolved`): `canonicalize`
        // there answers `\\?\C:\…`, which starts with no drive in the list.
        let real = if cfg!(windows) { here.to_path_buf() } else { here.canonicalize().unwrap() };
        assert!(real.starts_with(&s.at) || s.at.starts_with("/"), "{s:?}");
    }

}
