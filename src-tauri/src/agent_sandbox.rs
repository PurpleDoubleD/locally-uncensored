//! The agent's commands in an operating system sandbox (314, 26.11.2026).
//!
//! `shell_execute`, the background twin `shell_task_start` and `execute_code`
//! hand their finished `Command` to [`confine`] right before the spawn. With
//! the setting on, the command runs:
//!
//! * macOS: under Seatbelt (`/usr/bin/sandbox-exec -p <profile>`),
//! * Linux: under bubblewrap (`bwrap`), when a probe run shows that it works
//!   here (missing binary, AppArmor rules for unprivileged user namespaces on
//!   Ubuntu 24.04 and later, a container without namespaces all fail it),
//! * Windows: at Low integrity in a Job Object, started by LU's own
//!   executable (3.1.7, `agent_sandbox_win.rs`, which also says what Windows
//!   cannot close this way).
//!
//! Inside the sandbox the command writes only in its workspace and in a temp
//! and cache folder of its own, reads the rest of the disk except the places
//! that hold keys, tokens and browser profiles (and LU's own stores), and keeps
//! the network unless the user blocked it. On Windows browser profiles stay
//! readable and the network cannot be blocked.
//!
//! THE SETTING LIVES HERE, NOT IN THE CALL. No command parameter turns the
//! sandbox off: `confine` reads [`current`], which comes from a file in LU's
//! data folder and changes only through `agent_sandbox_set`. Loosening it
//! (off, or the network back on) asks in a window of the system, which a
//! script in the WebView cannot click.
//!
//! The default stays OFF until the sandbox is proven on all three systems
//! (Zentrale, 26.11.2026).

// On Windows the Seatbelt and bubblewrap builders are compiled for the tests
// and nothing else. CI runs clippy with -D warnings on Windows too.
#![cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[path = "agent_sandbox_win.rs"]
pub(crate) mod win;
use std::process::Command;
use std::sync::Mutex;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Off,
    Workspace,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Setting {
    pub mode: Mode,
    #[serde(default)]
    pub block_network: bool,
}

/// Off until the sandbox is proven on macOS, Linux and Windows.
pub const DEFAULT_MODE: Mode = Mode::Off;

impl Default for Setting {
    fn default() -> Self {
        Self { mode: DEFAULT_MODE, block_network: false }
    }
}

impl Setting {
    /// Whether `next` gives a command more than `self` does.
    pub fn loosened_by(&self, next: &Setting) -> bool {
        (self.mode == Mode::Workspace && next.mode == Mode::Off)
            || (self.mode == Mode::Workspace && self.block_network && !next.block_network)
    }
}

const SETTING_FILE: &str = "agent-sandbox.json";

static SETTING: Mutex<Option<Setting>> = Mutex::new(None);

fn setting_path() -> PathBuf {
    crate::os_paths::data_dir().join(SETTING_FILE)
}

fn load_from(path: &Path) -> Setting {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Setting>(&b).ok())
        .unwrap_or_default()
}

fn save_to(path: &Path, s: &Setting) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| crate::os_error::english(&e))?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_vec_pretty(s).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| crate::os_error::english(&e))?;
    std::fs::rename(&tmp, path).map_err(|e| crate::os_error::english(&e))
}

/// The setting every spawn reads. Loaded from disk once, then kept.
pub fn current() -> Setting {
    let mut slot = SETTING.lock().unwrap_or_else(|p| p.into_inner());
    slot.get_or_insert_with(|| load_from(&setting_path())).clone()
}

/// LU is quitting: the sandbox takes no new command (Windows, where the
/// vault opens at quit, commands/secret.rs `open_for_quit`).
#[cfg_attr(not(windows), allow(dead_code))]
static QUITTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg_attr(not(windows), allow(dead_code))]
pub fn begin_quit() {
    QUITTING.store(true, std::sync::atomic::Ordering::SeqCst);
}

/// An update that did not happen after all: LU goes on.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn cancel_quit() {
    QUITTING.store(false, std::sync::atomic::Ordering::SeqCst);
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn quitting() -> bool {
    QUITTING.load(std::sync::atomic::Ordering::SeqCst)
}

fn store(s: Setting) -> Result<(), String> {
    save_to(&setting_path(), &s)?;
    *SETTING.lock().unwrap_or_else(|p| p.into_inner()) = Some(s);
    Ok(())
}

// ─── What this machine can do ───

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Support {
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Seatbelt,
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    Bubblewrap,
    /// Low integrity and a Job Object (agent_sandbox_win.rs).
    #[cfg_attr(not(windows), allow(dead_code))]
    Windows,
    None,
}

/// What the sandbox can be on this machine, and why not when it cannot.
pub fn support() -> (Support, Option<String>) {
    #[cfg(target_os = "macos")]
    {
        if Path::new(SANDBOX_EXEC).exists() {
            (Support::Seatbelt, None)
        } else {
            (Support::None, Some(format!("{SANDBOX_EXEC} is missing on this Mac. Agent commands run without a sandbox.")))
        }
    }
    #[cfg(target_os = "linux")]
    {
        match linux::probe() {
            Ok(_) => (Support::Bubblewrap, None),
            Err(why) => (Support::None, Some(why)),
        }
    }
    #[cfg(windows)]
    {
        (Support::Windows, None)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        (Support::None, Some("This system has no agent sandbox.".to_string()))
    }
}

// ─── The fence ───

/// Everything a profile needs, as plain paths, so the profile builders stay
/// pure and testable on every platform.
#[derive(Clone, Debug)]
pub struct Fence {
    // Linux run 27.11.: only the Seatbelt profile reads `home` and
    // `extra_write`; clippy on Linux called them dead.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub home: PathBuf,
    /// Readable and writable.
    pub workspace: PathBuf,
    /// The sandbox's own temp folder (TMPDIR), readable and writable.
    pub tmp: PathBuf,
    /// The sandbox's own cache folder (npm, pip, uv, cargo), readable and writable.
    pub cache: PathBuf,
    /// Further writable folders: on a Mac the per-user temp folder
    /// (`DARWIN_USER_TEMP_DIR`), which `mktemp` and Apple's tools use no
    /// matter what TMPDIR says.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub extra_write: Vec<PathBuf>,
    /// Never read, never written: keys, tokens, browser profiles, LU's stores.
    pub secrets: Vec<PathBuf>,
    /// Never written even when inside the workspace: LU's own folders.
    pub no_write: Vec<PathBuf>,
    pub block_network: bool,
}

/// Folders under the home that hold keys, tokens, passwords or browser data.
/// Shared by both profiles; a path that does not exist costs nothing.
pub const HOME_SECRETS: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    ".azure",
    ".kube",
    ".docker",
    ".config/gcloud",
    ".config/gh",
    ".config/hub",
    ".config/op",
    ".config/1Password",
    ".config/Bitwarden",
    ".netrc",
    ".git-credentials",
    ".npmrc",
    ".yarnrc",
    ".pypirc",
    ".pgpass",
    ".huggingface",
    ".cache/huggingface/token",
    ".cache/huggingface/stored_tokens",
    ".password-store",
    ".local/share/keyrings",
    ".mozilla",
    ".thunderbird",
    ".config/google-chrome",
    ".config/chromium",
    ".config/BraveSoftware",
    ".config/microsoft-edge",
    ".config/vivaldi",
    ".lu",
    "Library/Keychains",
    "Library/Cookies",
    "Library/Mail",
    "Library/Messages",
    "Library/Safari",
    "Library/Application Support/Google/Chrome",
    "Library/Application Support/Chromium",
    "Library/Application Support/BraveSoftware",
    "Library/Application Support/Microsoft Edge",
    "Library/Application Support/Arc",
    "Library/Application Support/Vivaldi",
    "Library/Application Support/Firefox",
    "Library/Group Containers/2BUA8C4S2C.com.1password",
];

/// LU's own places that carry keys, tokens and the remote seal. Filled at
/// start from the app handle (`remember_app_dirs`); `lu_secret_dirs` adds the
/// fixed ones from `os_paths`.
static APP_DIRS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// The Tauri folders of this app (identifier based): the remote seal lives in
/// `app_data_dir`, the WebView keeps its storage under the identifier too.
pub fn remember_app_dirs(dirs: Vec<PathBuf>) {
    *APP_DIRS.lock().unwrap_or_else(|p| p.into_inner()) = dirs;
}

/// The WebView's storage folders for this identifier and binary name.
pub fn webview_dirs(home: &Path, identifier: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for name in [identifier, env!("CARGO_PKG_NAME")] {
        out.push(home.join("Library/WebKit").join(name));
        out.push(home.join("Library/HTTPStorages").join(name));
        out.push(home.join("Library/Caches").join(name));
        out.push(home.join(".local/share").join(name));
        out.push(home.join(".cache").join(name));
        out.push(home.join(".config").join(name));
    }
    out
}

pub(crate) fn lu_secret_dirs() -> Vec<PathBuf> {
    let data = crate::os_paths::data_dir();
    let mut out = vec![
        data.join("stores"),
        // The Linux fallback store of the keychain commands (commands/secret_file.rs).
        data.join("secrets.json"),
        // The key of the sealed vault entries (Windows, commands/secret_seal.rs).
        data.join(crate::commands::secret_seal::KEY_DIR),
    ];
    out.extend(APP_DIRS.lock().unwrap_or_else(|p| p.into_inner()).iter().cloned());
    out
}

pub(crate) fn lu_no_write_dirs() -> Vec<PathBuf> {
    let mut out = vec![
        crate::os_paths::data_dir(),
        crate::os_paths::config_root(),
        crate::os_paths::app_config_dir(),
    ];
    // The folder under the app's display name: the built-in engine's models
    // live in it. With `~/.local/share` as the workspace a command could
    // replace a model file (second Linux run, 27.11.2026).
    if let Some(display) = crate::os_paths::builtin_models_dir().parent() {
        out.push(display.to_path_buf());
    }
    out
}

/// `p` with symlinks resolved when it exists (Seatbelt and bwrap both see the
/// real path: /tmp is /private/tmp on a Mac), as it is otherwise.
pub(crate) fn real(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

/// The sandbox's own folder. Throwaway by design: a cleaning tool that
/// empties it costs one download. The one place that names it
/// (media_store's test counts the callers of the cache folder).
fn sandbox_base() -> PathBuf {
    crate::os_paths::cache_dir().join("agent-sandbox")
}

fn sandbox_dirs() -> Result<(PathBuf, PathBuf), String> {
    let base = sandbox_base();
    let tmp = base.join("tmp");
    let cache = base.join("cache");
    for d in [&tmp, &cache] {
        std::fs::create_dir_all(d).map_err(|e| format!("Agent sandbox: cannot create {}: {}", d.display(), crate::os_error::english(&e)))?;
    }
    Ok((real(&tmp), real(&cache)))
}

/// The sentence a refused workspace gets.
fn refusal(workspace: &Path, why: &str) -> String {
    format!(
        "The agent sandbox cannot run this command in {} ({}). Pick a project folder in LU's folder picker, or turn the sandbox off in Settings > Agent > Agent Permissions.",
        workspace.display(),
        why
    )
}

fn fence_for(workspace: &Path, block_network: bool) -> Result<Fence, String> {
    // The workspace arrives from the WebView. With the sandbox on it must be
    // a folder the file tools would accept as their root: an app work dir or
    // one a human picked in the native dialog. Otherwise a crafted call could
    // name `/` or the home folder and get it writable.
    crate::commands::filesystem::check_workspace_root(workspace).map_err(|e| refusal(workspace, &e))?;
    std::fs::create_dir_all(workspace).map_err(|e| refusal(workspace, &crate::os_error::english(&e)))?;
    let home = real(&crate::os_paths::home());
    let ws = real(workspace);
    if !fenceable(&home, &ws) {
        return Err(refusal(workspace, "the home folder or a folder above it"));
    }
    let (tmp, cache) = sandbox_dirs()?;
    let mut secrets: Vec<PathBuf> = HOME_SECRETS.iter().map(|r| home.join(r)).collect();
    secrets.extend(lu_secret_dirs().iter().map(|p| real(p)));
    Ok(Fence {
        home,
        workspace: ws,
        tmp,
        cache,
        extra_write: system_temp(),
        secrets,
        no_write: lu_no_write_dirs().iter().map(|p| real(p)).collect(),
        block_network,
    })
}

/// The per-user temp folder of a Mac, as the system names it.
#[cfg(target_os = "macos")]
pub(crate) fn system_temp() -> Vec<PathBuf> {
    let mut buf = vec![0u8; 1024];
    // SAFETY: the buffer is valid for its length; confstr writes at most that
    // many bytes and returns the length it needed, terminator included.
    let n = unsafe { libc::confstr(libc::_CS_DARWIN_USER_TEMP_DIR, buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
    if n == 0 || n > buf.len() {
        return Vec::new();
    }
    buf.truncate(n - 1);
    match String::from_utf8(buf) {
        Ok(p) if p.starts_with("/") => vec![real(Path::new(&p))],
        _ => Vec::new(),
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn system_temp() -> Vec<PathBuf> {
    Vec::new()
}

/// A workspace can be fenced unless it is the disk root, the home folder or
/// a folder above the home (the fence would open everything again).
pub fn fenceable(home: &Path, workspace: &Path) -> bool {
    workspace.components().count() > 1 && !home.starts_with(workspace)
}

// ─── Seatbelt ───

// Linux run 26.11.: without this the Linux build warned (dead code), and
// CI runs clippy with -D warnings on Linux and Windows.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

/// A string literal for an SBPL profile.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn sb(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{s}\"")
}

/// The Seatbelt profile. Seatbelt takes the LAST rule that matches, so the
/// order below is the policy:
///
/// 1. everything allowed (processes, reading the disk, mach services the
///    toolchains need), then
/// 2. writing closed everywhere, opened again for the workspace, the
///    sandbox's own temp and cache folders and the terminal devices,
/// 3. `.env` files closed outside the workspace,
/// 4. keys, tokens, browser profiles and LU's stores closed for reading and
///    writing, inside the workspace too, LU's folders closed for writing,
/// 5. the ways out of a sandbox on a Mac closed: Apple Events (`osascript`
///    telling Terminal to run something), LaunchServices (`open`), launchctl,
///    the clipboard, the keychain daemon and the ssh and gpg agents,
/// 6. optionally the network, with loopback kept for local dev servers.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn seatbelt_profile(f: &Fence) -> String {
    let mut p: Vec<String> = vec!["(version 1)".into(), "(allow default)".into()];
    p.push("(deny file-write*)".into());
    let extra: String = f.extra_write.iter().map(|d| format!(" (subpath {})", sb(d))).collect();
    p.push(format!(
        "(allow file-write* (subpath {}) (subpath {}) (subpath {}){} {})",
        sb(&f.workspace),
        sb(&f.tmp),
        sb(&f.cache),
        extra,
        r#"(literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (regex #"^/dev/fd/[0-9]+$") (regex #"^/dev/ttys[0-9]+$")"#
    ));
    p.push(r#"(deny file-read* file-write* (regex #"/\.env(\.[^/]*)?$"))"#.into());
    p.push(format!("(allow file-read* file-write* (subpath {}))", sb(&f.workspace)));
    if !f.secrets.is_empty() {
        let list: Vec<String> = f.secrets.iter().map(|s| format!("(subpath {})", sb(s))).collect();
        p.push(format!("(deny file-read* file-write* {})", list.join(" ")));
    }
    if !f.no_write.is_empty() {
        let list: Vec<String> = f.no_write.iter().map(|s| format!("(subpath {})", sb(s))).collect();
        p.push(format!("(deny file-write* {})", list.join(" ")));
    }
    p.push("(deny appleevent-send)".into());
    p.push(
        r#"(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.pasteboard.1") (global-name "com.apple.SecurityServer"))"#.into(),
    );
    p.push(r#"(deny process-exec (literal "/bin/launchctl") (literal "/usr/bin/osascript") (literal "/usr/bin/open"))"#.into());
    p.push(format!(
        r#"(deny network-outbound (remote unix-socket (path-regex #"^/private/tmp/com\.apple\.launchd\.[^/]+/Listeners$")) (remote unix-socket (subpath {})))"#,
        sb(&f.home.join(".gnupg"))
    ));
    if f.block_network {
        p.push("(deny network-outbound)".into());
        p.push(r#"(allow network-outbound (remote ip "localhost:*") (remote unix-socket))"#.into());
    }
    p.join("\n")
}

// ─── bubblewrap ───

/// How a covered secret answers inside the bwrap sandbox.
///
/// The first Linux version covered a secret folder with an empty tmpfs and a
/// secret file with /dev/null: `ls ~/.ssh` ended well with an empty list, and
/// a model read that as "there is no key" (Linux run, 26.11.2026). A cover
/// nobody may open says "Permission denied" instead, the command fails, and
/// [`block_note`] names the sandbox, as Seatbelt does on a Mac.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
#[derive(Clone, Copy, Default)]
pub struct Cover<'a> {
    /// bwrap knows `--perms` (0.5.0, 2021) and a probe run proved it here.
    pub closed_folders: bool,
    /// A file with mode 000 outside everything the sandbox may write.
    pub closed_file: Option<&'a Path>,
}

/// The bwrap arguments in front of the program. The whole disk read-only,
/// the workspace and the sandbox's folders writable, the sandbox's temp
/// folder as /tmp, every secret folder covered by a tmpfs nobody may open (a
/// secret FILE by a file nobody may read; see [`Cover`] for the fallback), the
/// user's runtime folder (D-Bus with the Secret Service, the keyring and gpg
/// sockets) hidden, the network optional.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn bwrap_args(f: &Fence, uid: u32, exists: &dyn Fn(&Path) -> Option<bool>, cover: Cover) -> Vec<String> {
    let s = |p: &Path| p.to_string_lossy().to_string();
    let mut a: Vec<String> = vec![
        "--die-with-parent".into(),
        "--new-session".into(),
        // Its own process ids (Linux run 27.11.): /proc shows the sandbox and
        // nothing else, a command cannot signal the user's other programs,
        // and when bwrap ends the kernel ends everything that was started in
        // there. Without it a server's detached child outlived the kill:
        // `--new-session` takes it out of the group LU signals.
        "--unshare-pid".into(),
        "--ro-bind".into(), "/".into(), "/".into(),
        "--dev".into(), "/dev".into(),
        "--proc".into(), "/proc".into(),
        "--bind".into(), s(&f.tmp), "/tmp".into(),
        "--bind".into(), s(&f.tmp), s(&f.tmp),
        "--bind".into(), s(&f.cache), s(&f.cache),
        "--bind".into(), s(&f.workspace), s(&f.workspace),
    ];
    // LU's own folders stay closed for writing when the workspace holds them
    // (Seatbelt denies the same). Before the covers: a bind laid over a
    // covered secret would open it again.
    for dir in f.no_write.iter().filter(|d| d.starts_with(&f.workspace)) {
        if exists(dir) == Some(true) {
            a.extend(["--ro-bind".into(), s(dir), s(dir)]);
            // The sandbox's own folders stay writable when they sit below one.
            for own in [&f.tmp, &f.cache].into_iter().filter(|o| o.starts_with(dir)) {
                a.extend(["--bind".into(), s(own), s(own)]);
            }
        }
    }
    let run_user = PathBuf::from(format!("/run/user/{uid}"));
    if exists(&run_user) == Some(true) {
        a.extend(["--tmpfs".into(), s(&run_user)]);
    }
    for secret in &f.secrets {
        match exists(secret) {
            Some(true) => {
                if cover.closed_folders {
                    a.extend(["--perms".into(), "000".into()]);
                }
                a.extend(["--tmpfs".into(), s(secret)]);
            }
            Some(false) => {
                let over = cover.closed_file.map(s).unwrap_or_else(|| "/dev/null".into());
                a.extend(["--ro-bind".into(), over, s(secret)]);
            }
            None => {}
        }
    }
    if f.block_network {
        a.push("--unshare-net".into());
    }
    a
}

// Compiled into the Mac test build too, so the Linux path is at least type
// checked where LU is developed (a cross check needs the GTK libraries).
#[cfg(any(target_os = "linux", all(test, unix)))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod linux {
    use super::{bwrap_args, fence_for, real, rewrap, sandbox_base, sandbox_env, Confined, Cover, Setting};
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::OnceLock;

    pub fn bwrap_path() -> Option<PathBuf> {
        ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"]
            .iter()
            .map(PathBuf::from)
            .find(|p| p.is_file())
    }

    fn try_run(extra: &[&str]) -> Result<(), String> {
        let bwrap = bwrap_path().ok_or_else(|| {
            "bubblewrap (bwrap) is not installed. Agent commands run without a sandbox. Install the bubblewrap package to use it.".to_string()
        })?;
        let mut cmd = crate::process_util::foreign_system_command(&bwrap);
        cmd.args(["--die-with-parent", "--new-session", "--unshare-pid", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]);
        cmd.args(extra);
        cmd.args(["--", "/bin/sh", "-c", "echo lu-sandbox-ok"]);
        match crate::commands::shell::output_bounded(cmd, std::time::Duration::from_secs(5)) {
            Some(out) if out.contains("lu-sandbox-ok") => Ok(()),
            _ => {
                let restrict = std::fs::read_to_string(APPARMOR_USERNS_SWITCH).ok();
                Err(cannot_start(&bwrap, restrict.as_deref()))
            }
        }
    }

    /// Ubuntu 23.10 and later: 1 means a program without an AppArmor profile
    /// that allows it may not create a user namespace, which is the one thing
    /// an unprivileged bwrap has to do.
    const APPARMOR_USERNS_SWITCH: &str = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";

    /// Why the probe run failed, as exactly as this machine tells it.
    pub fn cannot_start(bwrap: &Path, apparmor_userns_switch: Option<&str>) -> String {
        if apparmor_userns_switch.map(str::trim) == Some("1") {
            return format!(
                "bubblewrap is installed at {} but may not start a sandbox on this system: AppArmor restricts unprivileged user namespaces here (kernel.apparmor_restrict_unprivileged_userns is 1, the default since Ubuntu 24.04) and bwrap has no AppArmor profile that allows them. Agent commands run without a sandbox.",
                bwrap.display()
            );
        }
        format!(
            "bubblewrap is installed at {} but cannot start a sandbox here (user namespaces are not available, or LU runs inside a container). Agent commands run without a sandbox.",
            bwrap.display()
        )
    }

    /// A real run, once per start of the app: the binary alone says nothing.
    pub fn probe() -> Result<(), String> {
        static R: OnceLock<Result<(), String>> = OnceLock::new();
        R.get_or_init(|| try_run(&[])).clone()
    }

    /// The same with its own network namespace, for "block network".
    pub fn probe_net() -> Result<(), String> {
        static R: OnceLock<Result<(), String>> = OnceLock::new();
        R.get_or_init(|| try_run(&["--unshare-net"])).clone()
    }

    /// The file that covers a secret file: mode 000, beside the sandbox's
    /// folders and not inside them, so the read-only bind of `/` keeps it
    /// closed. None when it cannot be made; the cover is /dev/null then.
    fn closed_file() -> Option<PathBuf> {
        use std::os::unix::fs::PermissionsExt;
        let dir = sandbox_base();
        std::fs::create_dir_all(&dir).ok()?;
        let file = dir.join("closed");
        if !file.is_file() {
            std::fs::write(&file, b"").ok()?;
        }
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o000)).ok()?;
        Some(real(&file))
    }

    /// Whether this bwrap takes the closed covers: `--perms` came with 0.5.0,
    /// and an older bwrap ends on the unknown option. One real run decides;
    /// without it the covers are the empty ones of the first version.
    fn closed_cover() -> Option<PathBuf> {
        static R: OnceLock<Option<PathBuf>> = OnceLock::new();
        R.get_or_init(|| {
            let file = closed_file()?;
            let f = file.to_string_lossy().to_string();
            try_run(&["--perms", "000", "--tmpfs", "/tmp", "--ro-bind", &f, "/etc/passwd"]).ok().map(|_| file)
        })
        .clone()
    }

    pub fn uid() -> u32 {
        // SAFETY: getuid cannot fail.
        unsafe { libc::getuid() }
    }

    /// `cmd` behind bwrap, or as it is when bwrap cannot run here.
    pub fn confine(cmd: Command, workspace: &Path, setting: &Setting) -> Result<Confined, String> {
        if probe().is_err() {
            return Ok(Confined { cmd, active: false });
        }
        if setting.block_network {
            probe_net().map_err(|e| format!("The agent sandbox cannot block the network here: {e} Allow the network in Settings > Agent > Agent Permissions."))?;
        }
        let Some(bwrap) = bwrap_path() else { return Ok(Confined { cmd, active: false }) };
        let fence = fence_for(workspace, setting.block_network)?;
        let exists = |p: &Path| std::fs::metadata(p).ok().map(|m| m.is_dir());
        let closed = closed_cover();
        let cover = Cover { closed_folders: closed.is_some(), closed_file: closed.as_deref() };
        let mut prefix = bwrap_args(&fence, uid(), &exists, cover);
        // No folder on the command means its workspace did not exist when the
        // caller looked (the first command of a new chat; `fence_for` made it
        // just now). Without this it ran in the home and could not write.
        let dir = cmd.get_current_dir().map(real).unwrap_or_else(|| fence.workspace.clone());
        prefix.extend(["--chdir".into(), dir.to_string_lossy().to_string()]);
        prefix.push("--".into());
        let mut out = rewrap(&cmd, &bwrap, prefix);
        sandbox_env(&mut out, &fence);
        Ok(Confined { cmd: out, active: true })
    }

    /// [`super::confine_in`] on Linux: the fence as given, the `reopen`
    /// folders bound writable after it. bwrap binds the whole disk read-only,
    /// so LU's own folders need no rule of their own here.
    pub fn confine_fenced(cmd: Command, fence: &super::Fence, reopen: &[PathBuf]) -> Result<Confined, String> {
        if probe().is_err() {
            return Ok(Confined { cmd, active: false });
        }
        if fence.block_network {
            probe_net().map_err(|e| format!("The sandbox cannot block the network here: {e} Allow the network in Settings > Agent > Agent Permissions."))?;
        }
        let Some(bwrap) = bwrap_path() else { return Ok(Confined { cmd, active: false }) };
        let exists = |p: &Path| std::fs::metadata(p).ok().map(|m| m.is_dir());
        let closed = closed_cover();
        let cover = Cover { closed_folders: closed.is_some(), closed_file: closed.as_deref() };
        let mut prefix = bwrap_args(fence, uid(), &exists, cover);
        for d in reopen.iter().filter(|d| **d != fence.workspace) {
            let d = d.to_string_lossy().to_string();
            prefix.extend(["--bind".into(), d.clone(), d]);
        }
        if let Some(dir) = cmd.get_current_dir() {
            prefix.extend(["--chdir".into(), real(dir).to_string_lossy().to_string()]);
        }
        prefix.push("--".into());
        let mut out = rewrap(&cmd, &bwrap, prefix);
        sandbox_env(&mut out, fence);
        Ok(Confined { cmd: out, active: true })
    }
}

// ─── The wrapper ───

/// A command after [`confine`]: run it as is. `active` says whether it runs
/// in the sandbox, for the note on a failure.
pub struct Confined {
    pub cmd: Command,
    pub active: bool,
}

/// Environment the sandbox gives every command: its own temp and cache
/// folders (npm, pip, uv, cargo, go would otherwise write into the home), and
/// no handle on the ssh agent, gpg agent or the session bus.
fn sandbox_env(cmd: &mut Command, f: &Fence) {
    let c = |sub: &str| f.cache.join(sub);
    cmd.env("TMPDIR", &f.tmp)
        .env("TMP", &f.tmp)
        .env("TEMP", &f.tmp)
        .env("npm_config_cache", c("npm"))
        .env("YARN_CACHE_FOLDER", c("yarn"))
        .env("npm_config_store_dir", c("pnpm"))
        .env("PIP_CACHE_DIR", c("pip"))
        .env("UV_CACHE_DIR", c("uv"))
        .env("CARGO_HOME", c("cargo"))
        .env("GOCACHE", c("go-build"))
        .env("GOMODCACHE", c("go-mod"))
        .env("XDG_CACHE_HOME", &f.cache)
        .env("LU_AGENT_SANDBOX", "1")
        .env_remove("SSH_AUTH_SOCK")
        .env_remove("GPG_AGENT_INFO")
        .env_remove("DBUS_SESSION_BUS_ADDRESS");
    // rustup's proxies find the toolchain through RUSTUP_HOME, which defaults
    // to ~/.rustup. With CARGO_HOME moved they still do; only the registry
    // and the user's cargo config move to the sandbox's cache.
}

/// A new command that runs `inner` behind `program prefix…`, with the
/// environment and folder `inner` was given.
fn rewrap(inner: &Command, program: &Path, prefix: Vec<String>) -> Command {
    let mut out = crate::process_util::foreign_system_command(program);
    out.args(prefix);
    out.arg(inner.get_program());
    out.args(inner.get_args());
    for (k, v) in inner.get_envs() {
        match v {
            Some(v) => out.env(k, v),
            None => out.env_remove(k),
        };
    }
    if let Some(dir) = inner.get_current_dir() {
        out.current_dir(dir);
    }
    out
}

/// `inner` behind sandbox-exec with the profile for `fence`.
#[cfg(target_os = "macos")]
fn seatbelt_wrap(inner: &Command, fence: &Fence) -> Command {
    let mut out = rewrap(inner, Path::new(SANDBOX_EXEC), vec!["-p".into(), seatbelt_profile(fence)]);
    // See the bwrap twin: the first command of a new chat names no folder.
    if inner.get_current_dir().is_none() {
        out.current_dir(&fence.workspace);
    }
    sandbox_env(&mut out, fence);
    out
}

/// Put `cmd` into the sandbox when the setting asks for it and this machine
/// has one. Call it after program, arguments, environment and folder are set
/// and BEFORE the stdio (a `Command` cannot hand its stdio over).
///
/// `Err` is a refusal for the model: the setting is on, and this workspace
/// cannot be fenced.
pub fn confine(cmd: Command, workspace: &Path) -> Result<Confined, String> {
    confine_with(cmd, workspace, &current())
}

pub fn confine_with(cmd: Command, workspace: &Path, setting: &Setting) -> Result<Confined, String> {
    if setting.mode == Mode::Off {
        return Ok(Confined { cmd, active: false });
    }
    #[cfg(target_os = "macos")]
    {
        if !Path::new(SANDBOX_EXEC).exists() {
            return Ok(Confined { cmd, active: false });
        }
        let fence = fence_for(workspace, setting.block_network)?;
        Ok(Confined { cmd: seatbelt_wrap(&cmd, &fence), active: true })
    }
    #[cfg(target_os = "linux")]
    {
        linux::confine(cmd, workspace, setting)
    }
    #[cfg(windows)]
    {
        win::confine(cmd, workspace, setting)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = workspace;
        Ok(Confined { cmd, active: false })
    }
}

/// `cmd` in the sandbox behind a fence its caller built, for an external MCP
/// server (commands/mcp_stdio.rs): its own folder takes the place of the
/// workspace, and no workspace check applies because no path in the fence
/// comes from the WebView.
///
/// `reopen` are folders inside LU's own folders (closed for writing in every
/// fence) that this command may write after all: an MCP server's folder lives
/// in LU's data folder. None of them may hold a secret.
///
/// `active: false` means this machine has no sandbox; the caller decides
/// what that means for it. `Err` is a sandbox that cannot do what the
/// setting asks (Linux without a network namespace while the network is
/// blocked).
#[cfg_attr(mobile, allow(dead_code))]
pub fn confine_in(cmd: Command, fence: &Fence, reopen: &[PathBuf]) -> Result<Confined, String> {
    #[cfg(target_os = "macos")]
    {
        if !Path::new(SANDBOX_EXEC).exists() {
            return Ok(Confined { cmd, active: false });
        }
        // Seatbelt takes the last rule that matches: these come after the
        // rule that closes LU's folders for writing.
        let mut profile = seatbelt_profile(fence);
        for d in reopen {
            profile.push_str(&format!("\n(allow file-write* (subpath {}))", sb(d)));
        }
        let mut out = rewrap(&cmd, Path::new(SANDBOX_EXEC), vec!["-p".into(), profile]);
        sandbox_env(&mut out, fence);
        Ok(Confined { cmd: out, active: true })
    }
    #[cfg(target_os = "linux")]
    {
        linux::confine_fenced(cmd, fence, reopen)
    }
    #[cfg(windows)]
    {
        win::confine_fenced(cmd, fence, reopen)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = (fence, reopen);
        Ok(Confined { cmd, active: false })
    }
}

/// Words a blocked file or network access leaves in the output.
pub(crate) fn looks_blocked(text: &str) -> bool {
    let t = text.to_lowercase();
    [
        "operation not permitted",
        "permission denied",
        "read-only file system",
        "eperm",
        "eacces",
        "erofs",
        // Windows: cmd, the Win32 error text, .NET and PowerShell.
        "access is denied",
        "access to the path",
        // The exception, not the bare FullyQualifiedErrorId "UnauthorizedAccess":
        // that one is also what PowerShell says when its execution policy
        // refuses a script (npm.ps1), with or without the sandbox.
        "unauthorizedaccessexception",
        "requested registry access is not allowed",
        // The same on a Windows in another language (3.1.8, purple, German):
        // the message is translated, these parts of it are not.
        "permissiondenied",
        "permissionerror",
        "[winerror 5]",
        "0x80070005",
        "sandbox",
        "could not resolve host",
        "network is unreachable",
        "temporary failure in name resolution",
        "failed to connect",
        "couldn't connect",
        "failed to establish a new connection",
        "enotfound",
        "getaddrinfo",
    ]
    .iter()
    .any(|w| t.contains(w))
}

pub const BLOCK_NOTE: &str = "[LU sandbox] This command ran in the agent sandbox: it may write only in the agent's folder, and key, token and browser folders are closed. If the sandbox blocked it, the setting is in Settings > Agent > Agent Permissions > Agent works only in its folder (sandbox).";

/// The same for Windows, where browser profiles stay readable and the
/// registry and the user's other programs are closed too.
pub const WINDOWS_BLOCK_NOTE: &str = "[LU sandbox] This command ran in the agent sandbox at low integrity: it may write only in the agent's folder and the sandbox's temp folder, not in the registry or other folders of yours, and key and token folders are closed. If the sandbox blocked it, the setting is in Settings > Agent > Agent Permissions > Agent works only in its folder (sandbox).";

/// The note for this system.
pub fn this_block_note() -> &'static str {
    if cfg!(windows) {
        WINDOWS_BLOCK_NOTE
    } else {
        BLOCK_NOTE
    }
}

/// The note for a failed command that ran in the sandbox and printed what a
/// blocked access prints, or None.
pub fn block_note(active: bool, exit_code: i32, stdout: &str, stderr: &str) -> Option<&'static str> {
    (active && exit_code != 0 && (looks_blocked(stderr) || looks_blocked(stdout))).then(this_block_note)
}

// ─── Commands ───

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub mode: Mode,
    pub block_network: bool,
    pub support: Support,
    pub note: Option<String>,
}

fn status() -> Status {
    let s = current();
    let (support, note) = support();
    Status { mode: s.mode, block_network: s.block_network, support, note }
}

#[cfg(desktop)]
#[tauri::command]
pub async fn agent_sandbox_status() -> Status {
    tokio::task::spawn_blocking(status).await.unwrap_or(Status {
        mode: current().mode,
        block_network: current().block_network,
        support: Support::None,
        note: Some("The sandbox check did not finish.".into()),
    })
}

/// An update is about to replace LU. On Windows the updater ends the process
/// itself, past the quit path, so the vault opens here: every sandboxed
/// process ends first (commands/secret.rs `open_for_quit`). Nothing to do
/// on the other systems, whose vault is never sealed.
#[cfg(desktop)]
#[tauri::command]
pub async fn agent_sandbox_before_update() {
    #[cfg(windows)]
    let _ = tokio::task::spawn_blocking(crate::commands::secret::vault_seal::open_for_quit).await;
}

/// The update did not happen after all: LU goes on, and with the sandbox on
/// its vault is sealed again before the next sandboxed command.
#[cfg(desktop)]
#[tauri::command]
pub async fn agent_sandbox_update_failed() -> Result<(), String> {
    #[cfg(windows)]
    tokio::task::spawn_blocking(crate::commands::secret::vault_seal::quit_cancelled)
        .await
        .map_err(|e| e.to_string())??;
    Ok(())
}

/// What the page shows when the system window cannot come up.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const ASK_WINDOW_MISSING: &str = "LU asks this in a system window, and on Linux that window needs the program zenity, which is not installed here. Nothing was changed. Install zenity (Debian and Ubuntu: sudo apt install zenity, Fedora: sudo dnf install zenity), then try again.";

/// Whether `zenity` is in one of the folders of `path` (a PATH value).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn zenity_on(path: Option<&std::ffi::OsStr>) -> bool {
    path.is_some_and(|p| std::env::split_paths(p).any(|d| d.join("zenity").is_file()))
}

/// Every question LU asks outside the WebView goes through `rfd`, and on
/// Linux rfd shows a message window through `zenity` (its portal backend has
/// none). Without zenity the question counted as "no" in silence: nothing
/// could be loosened and the page did not say why (Linux run 27.11.2026).
/// `Some` is the sentence to answer with instead of asking.
#[cfg_attr(mobile, allow(dead_code))]
pub fn ask_window_missing() -> Option<String> {
    #[cfg(target_os = "linux")]
    if !zenity_on(std::env::var_os("PATH").as_deref()) {
        return Some(ASK_WINDOW_MISSING.to_string());
    }
    None
}

/// Change the setting. Loosening it asks in a window of the system first.
#[cfg(desktop)]
#[tauri::command]
#[allow(non_snake_case)]
pub async fn agent_sandbox_set(mode: Mode, blockNetwork: bool) -> Result<Status, String> {
    let next = Setting { mode, block_network: blockNetwork };
    if cfg!(windows) && next.block_network {
        return Err(win::NO_NETWORK_BLOCK.to_string());
    }
    let now = current();
    if now.loosened_by(&next) {
        let what = if next.mode == Mode::Off {
            "Agent commands will run without the sandbox: they can write anywhere you can and read your key and token folders."
        } else {
            "Agent commands in the sandbox will reach the internet again."
        };
        if let Some(why) = ask_window_missing() {
            return Err(why);
        }
        let answer = rfd::AsyncMessageDialog::new()
            .set_level(rfd::MessageLevel::Warning)
            .set_title("Loosen the agent sandbox?")
            .set_description(what)
            .set_buttons(rfd::MessageButtons::OkCancelCustom("Loosen".to_string(), "Cancel".to_string()))
            .show()
            .await;
        let yes = matches!(&answer, rfd::MessageDialogResult::Ok)
            || matches!(&answer, rfd::MessageDialogResult::Custom(label) if label == "Loosen");
        if !yes {
            return tokio::task::spawn_blocking(status).await.map_err(|e| e.to_string());
        }
    }
    #[cfg(windows)]
    let off = next.mode == Mode::Off;
    store(next)?;
    // Windows: LU's saved keys are sealed while the sandbox is on and plain
    // again when it is off (commands/secret.rs, vault_seal). A failure here
    // is logged; the next sandboxed command seals again or refuses to run.
    #[cfg(windows)]
    {
        let done = tokio::task::spawn_blocking(move || {
            if off {
                crate::commands::secret::vault_seal::unseal_all()
            } else {
                crate::commands::secret::vault_seal::seal_all()
            }
        })
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r);
        if let Err(e) = done {
            tracing::warn!(error = %e, off, "agent sandbox: the saved keys could not be switched");
        }
    }
    tokio::task::spawn_blocking(status).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fence(block_network: bool) -> Fence {
        Fence {
            home: PathBuf::from("/Users/u"),
            workspace: PathBuf::from("/Users/u/agent-workspace/chat1"),
            tmp: PathBuf::from("/Users/u/Library/Caches/lu-x/agent-sandbox/tmp"),
            cache: PathBuf::from("/Users/u/Library/Caches/lu-x/agent-sandbox/cache"),
            extra_write: vec![PathBuf::from("/private/var/folders/ab/cd/T")],
            secrets: HOME_SECRETS.iter().map(|r| PathBuf::from("/Users/u").join(r)).chain([
                PathBuf::from("/Users/u/Library/Application Support/lu-x/stores"),
            ]).collect(),
            no_write: vec![PathBuf::from("/Users/u/Library/Application Support/lu-x")],
            block_network,
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_linux_secret_file_name_is_the_store_s() {
        assert_eq!(crate::commands::secret_file::FILE_NAME, "secrets.json");
    }

    #[test]
    fn the_default_is_off() {
        assert_eq!(DEFAULT_MODE, Mode::Off);
        assert_eq!(Setting::default(), Setting { mode: Mode::Off, block_network: false });
    }

    #[test]
    fn the_setting_survives_a_restart_and_a_broken_file_is_off() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTING_FILE);
        assert_eq!(load_from(&path), Setting::default());
        let on = Setting { mode: Mode::Workspace, block_network: true };
        save_to(&path, &on).unwrap();
        assert_eq!(load_from(&path), on);
        std::fs::write(&path, b"{not json").unwrap();
        assert_eq!(load_from(&path), Setting::default());
    }

    #[test]
    fn only_a_looser_setting_counts_as_loosening() {
        let on = Setting { mode: Mode::Workspace, block_network: false };
        let tight = Setting { mode: Mode::Workspace, block_network: true };
        let off = Setting::default();
        assert!(on.loosened_by(&off));
        assert!(tight.loosened_by(&on));
        assert!(!off.loosened_by(&on));
        assert!(!on.loosened_by(&tight));
        assert!(!off.loosened_by(&Setting { mode: Mode::Off, block_network: true }));
    }

    #[test]
    fn off_hands_the_command_back_untouched() {
        let mut cmd = Command::new("bash");
        cmd.args(["-c", "true"]);
        let c = confine_with(cmd, Path::new("/nowhere"), &Setting::default()).unwrap();
        assert!(!c.active);
        assert_eq!(c.cmd.get_program(), "bash");
    }

    #[test]
    fn the_home_and_its_parents_cannot_be_fenced() {
        let home = Path::new("/Users/u");
        assert!(!fenceable(home, Path::new("/")));
        assert!(!fenceable(home, Path::new("/Users")));
        assert!(!fenceable(home, Path::new("/Users/u")));
        assert!(fenceable(home, Path::new("/Users/u/code/app")));
        assert!(fenceable(home, Path::new("/Volumes/Work/app")));
    }

    #[test]
    fn seatbelt_writes_only_in_workspace_temp_and_cache() {
        let p = seatbelt_profile(&fence(false));
        let deny_all = p.find("(deny file-write*)").unwrap();
        let allow = p.find("(allow file-write* (subpath \"/Users/u/agent-workspace/chat1\")").unwrap();
        assert!(deny_all < allow, "the workspace must be opened after writing is closed");
        assert!(p.contains("agent-sandbox/tmp"));
        assert!(p.contains("agent-sandbox/cache"));
        assert!(p.contains("(subpath \"/private/var/folders/ab/cd/T\")"));
        assert!(!p.contains("(deny network-outbound)"));
    }

    // Unix paths in, Unix paths out: on Windows the joins use a backslash and
    // neither fence exists there.
    #[cfg(unix)]
    #[test]
    fn seatbelt_closes_secrets_after_it_opens_the_workspace() {
        let p = seatbelt_profile(&fence(false));
        let ws = p.find("(allow file-read* file-write* (subpath \"/Users/u/agent-workspace/chat1\"))").unwrap();
        let secrets = p.find("(subpath \"/Users/u/.ssh\")").unwrap();
        assert!(ws < secrets, "a secret inside the workspace stays closed: the last match wins");
        for s in [".aws", ".gnupg", "Library/Keychains", "Library/Application Support/Google/Chrome", "lu-x/stores"] {
            assert!(p.contains(s), "{s} is not closed");
        }
        let env = p.find(r#"\.env("#).unwrap();
        assert!(env < ws, ".env must be open again inside the workspace");
        assert!(p.rfind("(deny file-write* (subpath \"/Users/u/Library/Application Support/lu-x\"))").unwrap() > ws);
    }

    #[test]
    fn seatbelt_closes_the_ways_out_of_a_mac_sandbox() {
        let p = seatbelt_profile(&fence(false));
        for needle in ["(deny appleevent-send)", "com.apple.coreservices.launchservicesd", "com.apple.pasteboard.1", "/bin/launchctl", "/usr/bin/osascript", "Listeners"] {
            assert!(p.contains(needle), "{needle}");
        }
    }

    #[test]
    fn seatbelt_blocks_the_network_but_keeps_loopback() {
        let p = seatbelt_profile(&fence(true));
        let deny = p.find("(deny network-outbound)\n").unwrap();
        let lo = p.find(r#"(allow network-outbound (remote ip "localhost:*")"#).unwrap();
        assert!(deny < lo);
    }

    #[test]
    fn a_quote_in_a_path_cannot_close_the_profile_string() {
        let mut f = fence(false);
        f.workspace = PathBuf::from("/Users/u/a\") (allow file-write* (subpath \"/");
        let p = seatbelt_profile(&f);
        assert!(p.contains(r#"(subpath "/Users/u/a\") (allow file-write* (subpath \"/")"#));
    }

    // Unix paths in, Unix paths out: on Windows the joins use a backslash and
    // neither fence exists there.
    #[cfg(unix)]
    #[test]
    fn bwrap_binds_the_disk_read_only_and_the_workspace_writable() {
        let f = fence(false);
        let exists = |p: &Path| {
            let s = p.to_string_lossy();
            if s.ends_with(".ssh") || s.starts_with("/run/user") { Some(true) }
            else if s.ends_with(".netrc") { Some(false) }
            else { None }
        };
        let a = bwrap_args(&f, 1000, &exists, Cover::default()).join(" ");
        assert!(a.starts_with("--die-with-parent --new-session --unshare-pid --ro-bind / / --dev /dev --proc /proc"));
        assert!(a.contains("--bind /Users/u/agent-workspace/chat1 /Users/u/agent-workspace/chat1"));
        assert!(a.contains("--bind /Users/u/Library/Caches/lu-x/agent-sandbox/tmp /tmp"));
        assert!(a.contains("--tmpfs /run/user/1000"));
        assert!(a.contains("--tmpfs /Users/u/.ssh"));
        assert!(a.contains("--ro-bind /dev/null /Users/u/.netrc"));
        assert!(!a.contains(".aws"), "a missing path is not mounted over");
        assert!(!a.contains("--unshare-net"));
        assert!(bwrap_args(&fence(true), 1000, &exists, Cover::default()).contains(&"--unshare-net".to_string()));
    }

    // Unix paths in, Unix paths out: on Windows the joins use a backslash and
    // neither fence exists there.
    #[cfg(unix)]
    #[test]
    fn a_covered_secret_refuses_instead_of_looking_empty() {
        let f = fence(false);
        let exists = |p: &Path| {
            let s = p.to_string_lossy();
            if s.ends_with(".ssh") || s.starts_with("/run/user") { Some(true) }
            else if s.ends_with(".netrc") { Some(false) }
            else { None }
        };
        let closed = PathBuf::from("/Users/u/Library/Caches/lu-x/agent-sandbox/closed");
        let cover = Cover { closed_folders: true, closed_file: Some(&closed) };
        let a = bwrap_args(&f, 1000, &exists, cover).join(" ");
        assert!(a.contains("--perms 000 --tmpfs /Users/u/.ssh"), "{a}");
        assert!(a.contains("--ro-bind /Users/u/Library/Caches/lu-x/agent-sandbox/closed /Users/u/.netrc"), "{a}");
        assert!(!a.contains("/dev/null"), "{a}");
        // The runtime folder stays an open empty one: programs expect
        // XDG_RUNTIME_DIR to be there and theirs.
        assert!(a.contains("--tmpfs /run/user/1000") && !a.contains("--perms 000 --tmpfs /run/user/1000"), "{a}");
        // What the closed covers print is what the note listens for.
        assert_eq!(block_note(true, 2, "", "ls: cannot open directory '/home/u/.ssh': Permission denied"), Some(this_block_note()));
        assert_eq!(block_note(true, 1, "", "cat: /home/u/.netrc: Permission denied"), Some(this_block_note()));
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_probe_names_the_apparmor_switch_only_when_it_is_on() {
        let bwrap = Path::new("/usr/bin/bwrap");
        let on = linux::cannot_start(bwrap, Some("1\n"));
        assert!(on.contains("kernel.apparmor_restrict_unprivileged_userns is 1"), "{on}");
        assert!(on.contains("Agent commands run without a sandbox."), "{on}");
        for other in [Some("0\n"), None] {
            let text = linux::cannot_start(bwrap, other);
            assert!(!text.contains("AppArmor"), "{text}");
            assert!(text.contains("/usr/bin/bwrap") && text.contains("Agent commands run without a sandbox."), "{text}");
        }
    }

    // Unix paths in, Unix paths out: on Windows the joins use a backslash and
    // neither fence exists there.
    #[cfg(unix)]
    #[test]
    fn bwrap_covers_secrets_after_it_binds_the_workspace() {
        let f = fence(false);
        let exists = |_: &Path| Some(true);
        let a = bwrap_args(&f, 1000, &exists, Cover::default());
        let ws = a.iter().position(|x| x == "/Users/u/agent-workspace/chat1").unwrap();
        let ssh = a.iter().position(|x| x == "/Users/u/.ssh").unwrap();
        assert!(ws < ssh, "later mounts cover earlier ones");
    }

    #[test]
    fn the_models_folder_is_one_of_lu_s_own() {
        let own = lu_no_write_dirs();
        let models = crate::os_paths::builtin_models_dir();
        assert!(own.iter().any(|d| models.starts_with(d)), "{own:?} does not hold {}", models.display());
        assert!(own.contains(&crate::os_paths::data_dir()));
    }

    #[cfg(unix)]
    #[test]
    fn the_ask_window_is_missing_only_without_zenity() {
        let dir = tempfile::tempdir().unwrap();
        let (with, without) = (dir.path().join("a"), dir.path().join("b"));
        std::fs::create_dir_all(&with).unwrap();
        std::fs::create_dir_all(&without).unwrap();
        std::fs::write(with.join("zenity"), b"").unwrap();
        let path = |dirs: &[&Path]| std::env::join_paths(dirs).unwrap();
        assert!(zenity_on(Some(&path(&[&without, &with]))));
        assert!(!zenity_on(Some(&path(&[&without]))));
        assert!(!zenity_on(None));
        assert!(ASK_WINDOW_MISSING.contains("Nothing was changed."));
        // A Mac and Windows bring their own window.
        #[cfg(not(target_os = "linux"))]
        assert_eq!(ask_window_missing(), None);
    }

    /// Linux run 27.11.: bwrap never read `no_write`, so LU's own folders
    /// were writable when the workspace held them.
    #[test]
    fn bwrap_keeps_lu_s_folders_read_only_inside_the_workspace() {
        let mut f = fence(false);
        f.workspace = PathBuf::from("/Users/u/Library");
        f.secrets = vec![PathBuf::from("/Users/u/Library/Application Support/lu-x/stores")];
        let exists = |_: &Path| Some(true);
        let a = bwrap_args(&f, 1000, &exists, Cover::default());
        let text = a.join(" ");
        let lu = "/Users/u/Library/Application Support/lu-x";
        assert!(text.contains(&format!("--ro-bind {lu} {lu}")), "{text}");
        let at = |needle: &str| a.iter().position(|x| x == needle).unwrap();
        assert!(at("/Users/u/Library") < at(lu), "after the workspace, or the workspace opens it again");
        assert!(at(lu) < at("/Users/u/Library/Application Support/lu-x/stores"), "before the cover, or the bind opens the stores again");
        // Outside the workspace the read-only disk already holds; no mount.
        let outside = bwrap_args(&fence(false), 1000, &exists, Cover::default()).join(" ");
        assert!(!outside.contains(&format!("--ro-bind {lu}")), "{outside}");
        // The sandbox's own folders below such a folder stay writable.
        f.no_write = vec![PathBuf::from("/Users/u/Library/Caches/lu-x")];
        let own = bwrap_args(&f, 1000, &exists, Cover::default()).join(" ");
        let tmp = "/Users/u/Library/Caches/lu-x/agent-sandbox/tmp";
        assert!(own.contains(&format!("--ro-bind /Users/u/Library/Caches/lu-x /Users/u/Library/Caches/lu-x --bind {tmp} {tmp}")), "{own}");
    }

    #[test]
    fn a_blocked_write_gets_the_note_and_nothing_else_does() {
        let note = Some(this_block_note());
        assert_eq!(block_note(true, 1, "", "touch: /Users/u/Desktop/x: Operation not permitted"), note);
        assert_eq!(block_note(true, 1, "", "cannot create x: Read-only file system"), note);
        assert_eq!(block_note(false, 1, "", "Operation not permitted"), None);
        assert_eq!(block_note(true, 0, "", "Operation not permitted"), None);
        assert_eq!(block_note(true, 1, "", "error[E0425]: cannot find value"), None);
        // What Windows prints for a blocked file and registry write.
        assert_eq!(block_note(true, 1, "", "Access is denied."), note);
        assert_eq!(block_note(true, 1, "Out-File : Access to the path 'C:\\x.txt' is denied.", ""), note);
        assert_eq!(block_note(true, 1, "", "ERROR: Access is denied."), note);
        assert_eq!(block_note(true, 1, "PermissionError: [WinError 5] Access is denied: 'C:\\x'", ""), note);
        // A German Windows: PowerShell and Python keep their English ids.
        assert_eq!(
            block_note(true, 1, "", "New-Item : Der angeforderte Registrierungszugriff ist unzulässig.\r\n    + CategoryInfo          : PermissionDenied: (HKEY_CURRENT_USER\\Software:String) [New-Item], SecurityException"),
            note
        );
        assert_eq!(block_note(true, 1, "", "Set-Content : Der Zugriff auf den Pfad \"C:\\x.txt\" wurde verweigert.\r\n + FullyQualifiedErrorId : System.UnauthorizedAccessException"), note);
        // 3.1.8: a script PowerShell's execution policy refuses (npm.ps1) fails
        // the same without the sandbox, so it gets no sandbox note.
        for refused in [
            "npm : File C:\\Program Files\\nodejs\\npm.ps1 cannot be loaded because running scripts is disabled on this system. For more information, see about_Execution_Policies at https:/go.microsoft.com/fwlink/?LinkID=135170.\r\nAt line:1 char:1\r\n+ npm install\r\n+ ~~~\r\n    + CategoryInfo          : SecurityError: (:) [], PSSecurityException\r\n    + FullyQualifiedErrorId : UnauthorizedAccess",
            "npm : Die Datei \"C:\\Program Files\\nodejs\\npm.ps1\" kann nicht geladen werden, da die Ausführung von Skripts auf diesem System deaktiviert ist.\r\n    + CategoryInfo          : Sicherheitsfehler: (:) [], PSSecurityException\r\n    + FullyQualifiedErrorId : UnauthorizedAccess",
        ] {
            assert_eq!(block_note(true, 1, "", refused), None, "{refused}");
        }
        assert_eq!(block_note(true, 1, "PermissionError: [WinError 5] Zugriff verweigert: 'C:\\x'", ""), note);
        for n in [BLOCK_NOTE, WINDOWS_BLOCK_NOTE] {
            assert!(n.contains("Settings > Agent > Agent Permissions > Agent works only in its folder (sandbox)"), "{n}");
        }
        assert!(!WINDOWS_BLOCK_NOTE.contains("browser"), "browser profiles stay readable on Windows");
    }

    #[test]
    fn the_rewrapped_command_keeps_program_arguments_env_and_folder() {
        let mut inner = Command::new("bash");
        inner.args(["-c", "echo hi"]).env("A", "1").env_remove("B").current_dir("/tmp");
        let out = rewrap(&inner, Path::new("/usr/bin/sandbox-exec"), vec!["-p".into(), "(version 1)".into()]);
        assert_eq!(out.get_program(), "/usr/bin/sandbox-exec");
        let args: Vec<_> = out.get_args().map(|a| a.to_string_lossy().to_string()).collect();
        assert_eq!(args, ["-p", "(version 1)", "bash", "-c", "echo hi"]);
        let envs: Vec<_> = out.get_envs().map(|(k, v)| (k.to_string_lossy().to_string(), v.map(|v| v.to_string_lossy().to_string()))).collect();
        assert!(envs.contains(&("A".into(), Some("1".into()))));
        assert!(envs.contains(&("B".into(), None)));
        assert_eq!(out.get_current_dir(), Some(Path::new("/tmp")));
    }

    /// Without bwrap the Linux path says so and hands the command back as it
    /// was (on a Mac there is no bwrap, which makes this runnable here).
    #[cfg(target_os = "macos")]
    #[test]
    fn without_bwrap_the_linux_path_says_so_and_runs_unconfined() {
        let why = linux::probe().unwrap_err();
        assert!(why.contains("bubblewrap (bwrap) is not installed"), "{why}");
        let on = Setting { mode: Mode::Workspace, block_network: false };
        let c = linux::confine(Command::new("bash"), Path::new("/nowhere"), &on).unwrap();
        assert!(!c.active);
        assert_eq!(c.cmd.get_program(), "bash");
    }

    /// A real Seatbelt run on a Mac: the wrapped command writes in its
    /// workspace and its temp folder, not next to them, and does not read a
    /// closed folder.
    #[cfg(target_os = "macos")]
    #[test]
    fn seatbelt_really_fences_a_command() {
        let root = tempfile::tempdir().unwrap();
        let base = real(root.path());
        let (ws, tmp, cache, outside, closed) =
            (base.join("ws"), base.join("tmp"), base.join("cache"), base.join("outside"), base.join("closed"));
        for d in [&ws, &tmp, &cache, &outside, &closed] {
            std::fs::create_dir_all(d).unwrap();
        }
        let f = Fence {
            home: base.join("home"),
            workspace: ws.clone(),
            tmp,
            cache,
            extra_write: Vec::new(),
            secrets: vec![closed.clone()],
            no_write: Vec::new(),
            block_network: false,
        };
        let run = |script: &str| {
            let mut inner = crate::process_util::foreign_system_command("/bin/sh");
            inner.args(["-c", script]).current_dir(&ws);
            let out = seatbelt_wrap(&inner, &f).output().unwrap();
            (out.status.success(), String::from_utf8_lossy(&out.stderr).to_string())
        };
        assert!(run("echo x > inside.txt && mktemp \"$TMPDIR/x.XXXX\"").0, "the workspace and TMPDIR are writable");
        let (ok, err) = run(&format!("touch {}/nope.txt", outside.display()));
        assert!(!ok && err.contains("Operation not permitted"), "{err}");
        assert!(!outside.join("nope.txt").exists());
        // 3.1.8: this real refusal is what sets `sandboxBlocked` on the
        // command's answer (shell.rs, agent.rs), the flag the step card
        // shows its line for (lib/agent-block.ts, source "os").
        println!("seatbelt refused a write outside the folder: {}", err.trim());
        assert_eq!(block_note(true, 1, "", &err), Some(this_block_note()));
        assert!(!run(&format!("ls {}", closed.display())).0, "a closed folder is not listed");
        assert!(run("cat /etc/hosts > /dev/null").0, "the rest of the disk stays readable");
    }

    /// Linux run 27.11.: the first command of a new chat names no folder (the
    /// workspace did not exist when shell.rs looked), ran in the app's folder
    /// and could not write there.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_command_without_a_folder_runs_in_the_workspace() {
        let root = tempfile::tempdir().unwrap();
        let base = real(root.path());
        let (ws, tmp, cache) = (base.join("ws"), base.join("tmp"), base.join("cache"));
        for d in [&ws, &tmp, &cache] {
            std::fs::create_dir_all(d).unwrap();
        }
        let f = Fence {
            home: base.join("home"),
            workspace: ws.clone(),
            tmp,
            cache,
            extra_write: Vec::new(),
            secrets: Vec::new(),
            no_write: Vec::new(),
            block_network: false,
        };
        let mut inner = crate::process_util::foreign_system_command("/bin/sh");
        inner.args(["-c", "pwd && echo x > first.txt"]);
        let out = seatbelt_wrap(&inner, &f).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), ws.to_string_lossy());
        assert!(ws.join("first.txt").is_file());
        // A folder the caller chose is kept.
        let sub = ws.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        let mut inner = crate::process_util::foreign_system_command("/bin/sh");
        inner.args(["-c", "pwd"]).current_dir(&sub);
        let out = seatbelt_wrap(&inner, &f).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), sub.to_string_lossy());
    }

    /// Writes the real profile for a given workspace, for the manual matrix
    /// on a Mac (BERICHT 314). Run:
    /// LU_SANDBOX_WS=<dir> LU_SANDBOX_OUT=<file> cargo test print_profile -- --ignored
    #[test]
    #[ignore]
    fn print_profile() {
        let ws = PathBuf::from(std::env::var("LU_SANDBOX_WS").unwrap());
        let out = PathBuf::from(std::env::var("LU_SANDBOX_OUT").unwrap());
        let home = real(&crate::os_paths::home());
        let base = ws.parent().unwrap().join("sandbox-own");
        let (tmp, cache) = (base.join("tmp"), base.join("cache"));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::create_dir_all(&cache).unwrap();
        let lu_data = home.join("Library/Application Support").join(crate::app_identity::APP_DIR);
        let mut secrets: Vec<PathBuf> = HOME_SECRETS.iter().map(|r| home.join(r)).collect();
        secrets.extend([lu_data.join("stores"), lu_data.join("secrets.json")]);
        secrets.push(home.join("Library/Application Support/com.purpledoubled.locally-uncensored"));
        secrets.extend(webview_dirs(&home, "com.purpledoubled.locally-uncensored"));
        let f = Fence {
            home: home.clone(),
            workspace: real(&ws),
            tmp: real(&tmp),
            cache: real(&cache),
            extra_write: system_temp(),
            secrets,
            no_write: vec![lu_data, home.join("Library/Application Support").join(crate::app_identity::APP_CONFIG_DIR)],
            block_network: std::env::var("LU_SANDBOX_NONET").is_ok(),
        };
        std::fs::write(out, seatbelt_profile(&f)).unwrap();
    }
}
