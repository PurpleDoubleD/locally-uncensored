//! The agent sandbox on Windows (3.1.7).
//!
//! macOS has Seatbelt and Linux has bubblewrap: one program in front of the
//! command and a profile. Windows has no such program, so LU is its own:
//! the confined command starts as `LU.exe --lu-agent-sandbox <pid> -- program
//! args`, and that copy of LU (the launcher) does three things before it
//! starts the program and waits for it:
//!
//! 1. It puts itself into a new Job Object that ends every process in it when
//!    its last handle closes (`KILL_ON_JOB_CLOSE`), with the clipboard, the
//!    desktop switch, window handles of other programs, system settings and
//!    logoff closed (UI restrictions). Everything the command starts is in
//!    the job and cannot leave it. Stop and the timeout end the launcher, and
//!    with it the whole tree; so does the end of LU (the launcher watches its
//!    parent).
//! 2. It lowers its own token to Low integrity and drops every privilege but
//!    the one to walk folders. Windows lets a Low process write only into
//!    objects labeled Low ("no write up"): files, folders and registry keys
//!    of the user carry the Medium label and stay closed for writing.
//! 3. It starts the program, which inherits the Low token and the job.
//!
//! LU (Medium, before the start) labels the folders the command may write:
//! the workspace, the sandbox's own temp and cache folder (inheritable Low
//! label, set once, children included). Key and token folders get a Medium
//! label with "no read up": a Low process cannot read them, every normal
//! program of the user (Medium) still can, and nothing else changes for them.
//!
//! What Windows cannot do this way, and the settings page says so:
//!
//! * The network stays open. Blocking it per process needs the Windows
//!   firewall and administrator rights; the switch is refused on Windows.
//! * Browser profiles (and LU's own WebView storage) stay readable. Their
//!   sandboxed helper processes run at Low integrity themselves, and a
//!   "no read up" label would break the browser.
//! * Drives without NTFS permissions (FAT32 and exFAT USB sticks) and network
//!   shares have no integrity labels: a Low process can write there.
//! * The Windows Credential Manager answers by user, not by integrity level
//!   (a restricted token did not change that either): a command can read
//!   what other programs keep there (Git passwords, for one). LU's own
//!   entries (provider keys, the cloud session) are sealed while the sandbox
//!   is on, with the key in a file a Low process cannot read
//!   (commands/secret_seal.rs, 3.1.8).
//! * The folders Windows keeps for Low programs (`AppData\LocalLow`, the
//!   `Software\AppDataLow` registry key) are writable, as for every Low
//!   process.

// The parts below `#[cfg(windows)]` use the rest; on macOS and Linux only the
// tests do. CI runs clippy with -D warnings on all three.
#![cfg_attr(not(windows), allow(dead_code))]

use super::Fence;
use std::path::{Path, PathBuf};

/// The first argument of LU's own executable that makes it the launcher.
pub const LAUNCH_FLAG: &str = "--lu-agent-sandbox";

/// Key and token places of Windows programs, relative to the home folder, on
/// top of [`super::HOME_SECRETS`] (whose dot folders `.ssh`, `.aws`, `.azure`,
/// `.kube`, `.docker` the Windows ports use too).
pub const WINDOWS_HOME_SECRETS: &[&str] = &[
    "_netrc",
    "AppData/Roaming/gnupg",
    "AppData/Roaming/GitHub CLI",
    "AppData/Roaming/gcloud",
    "AppData/Roaming/postgresql/pgpass.conf",
    "AppData/Roaming/rclone",
    "AppData/Roaming/Docker/secrets",
];

/// The sentence for "block the internet" on Windows.
pub const NO_NETWORK_BLOCK: &str = "The agent sandbox cannot block the internet on Windows: that needs the Windows firewall and administrator rights. Nothing was run. Allow the network in Settings > Agent > Agent Permissions.";

/// `p` as Windows programs expect it: without the `\\?\` prefix that
/// `std::fs::canonicalize` puts in front (cmd.exe refuses such a folder, and
/// many tools a TEMP like that), and with `/` turned into `\` (behind that
/// prefix a `/` is no separator).
pub fn plain(p: &Path) -> PathBuf {
    let Some(s) = p.to_str() else { return p.to_path_buf() };
    let s = if cfg!(windows) { s.replace('/', "\\") } else { s.to_string() };
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        let b = rest.as_bytes();
        if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\' {
            return PathBuf::from(rest);
        }
    }
    PathBuf::from(s)
}

/// The fence with every path [`plain`].
pub fn plain_fence(f: &Fence) -> Fence {
    let all = |v: &[PathBuf]| v.iter().map(|p| plain(p)).collect::<Vec<_>>();
    Fence {
        home: plain(&f.home),
        workspace: plain(&f.workspace),
        tmp: plain(&f.tmp),
        cache: plain(&f.cache),
        extra_write: all(&f.extra_write),
        secrets: all(&f.secrets),
        no_write: all(&f.no_write),
        block_network: f.block_network,
    }
}

/// `home` joined with a `/` separated relative path, one part at a time.
fn under(home: &Path, rel: &str) -> PathBuf {
    rel.split('/').fold(home.to_path_buf(), |p, part| p.join(part))
}

/// What LU labels before a confined start.
#[derive(Debug, PartialEq, Eq)]
pub struct Plan {
    /// Folders that get the inheritable Low label: the command writes here.
    pub writable: Vec<PathBuf>,
    /// Existing key and token places that get "no read up".
    pub closed: Vec<PathBuf>,
}

/// The labels for `fence`, or why it cannot be fenced on Windows.
///
/// `exists` answers like `std::fs::metadata`: `Some(true)` for a folder,
/// `Some(false)` for a file, `None` when nothing is there. `holds_webview`
/// says whether a folder holds a WebView2 profile (`EBWebView`).
pub fn plan(
    f: &Fence,
    reopen: &[PathBuf],
    exists: &dyn Fn(&Path) -> Option<bool>,
    holds_webview: &dyn Fn(&Path) -> bool,
) -> Result<Plan, String> {
    let mut writable: Vec<PathBuf> = vec![f.workspace.clone(), f.tmp.clone(), f.cache.clone()];
    for d in reopen {
        if !writable.contains(d) {
            writable.push(d.clone());
        }
    }
    // A drive root has only a prefix and a root: labeling it would open the
    // whole drive. `fenceable` keeps the system drive out, this every other.
    for w in &writable {
        if !w.components().any(|c| matches!(c, std::path::Component::Normal(_))) {
            return Err(format!("{} is a drive root", w.display()));
        }
    }
    let mut candidates: Vec<PathBuf> = f.secrets.clone();
    candidates.extend(WINDOWS_HOME_SECRETS.iter().map(|r| under(&f.home, r)));
    let mut closed: Vec<PathBuf> = Vec::new();
    for s in candidates {
        if exists(&s).is_none() || holds_webview(&s) || closed.contains(&s) {
            continue;
        }
        closed.push(s);
    }
    // The Low label is inherited: a writable folder that holds a key folder
    // or one of LU's own would open it for writing (and the inherited label
    // would replace the closed one).
    for w in &writable {
        if let Some(inside) = closed.iter().chain(f.no_write.iter()).find(|s| s.starts_with(w)) {
            return Err(format!("{} holds {}", w.display(), inside.display()));
        }
        if let Some(around) = closed.iter().find(|s| w.starts_with(s)) {
            return Err(format!("{} lies in {}", w.display(), around.display()));
        }
    }
    Ok(Plan { writable, closed })
}

/// Whether an SDDL label string (`S:(ML;OICI;NW;;;LW)`) has a mandatory label
/// ACE with all of `rights` (`NW`, `NR`) at `level` (`LW`, `ME`), inheritable
/// to folders and files when `inherit` is set.
pub fn has_label(sddl: &str, rights: &[&str], level: &str, inherit: bool) -> bool {
    sddl.split('(').skip(1).filter_map(|ace| ace.split(')').next()).any(|ace| {
        let parts: Vec<&str> = ace.split(';').collect();
        parts.len() == 6
            && parts[0] == "ML"
            && (!inherit || (parts[1].contains("OI") && parts[1].contains("CI")))
            && rights.iter().all(|r| parts[2].contains(r))
            && parts[5] == level
    })
}

/// The SDDL that makes a folder writable for Low processes, children included.
pub const LOW_WRITABLE: &str = "S:(ML;OICI;NW;;;LW)";
/// Medium with "no read up" and "no write up", for a folder and its children.
pub const CLOSED_DIR: &str = "S:(ML;OICI;NRNW;;;ME)";
/// The same for a single file.
pub const CLOSED_FILE: &str = "S:(ML;;NRNW;;;ME)";

/// `[LAUNCH_FLAG, parent, "--", program, args…]` back into the parent's pid
/// and the program with its arguments. None for anything else.
pub fn parse_launch_args(args: &[std::ffi::OsString]) -> Option<(u32, Vec<std::ffi::OsString>)> {
    if args.len() < 4 || args[0] != LAUNCH_FLAG || args[2] != "--" {
        return None;
    }
    let parent: u32 = args[1].to_str()?.parse().ok()?;
    Some((parent, args[3..].to_vec()))
}

/// The event LU sets when it quits: every launcher of it ends its job, and a
/// launcher that starts after that runs nothing (`end_all_sandboxed`).
pub fn stop_event_name(parent: u32) -> String {
    format!("Local\\lu-agent-sandbox-stop-{parent}")
}

/// A process counts as started by `parent` only if it is not older than it:
/// a process id is reused, and an older process whose parent id happens to
/// match was started by somebody else.
pub fn started_by(parent_created: u64, child_created: u64) -> bool {
    child_created >= parent_created
}

#[cfg(windows)]
pub use imp::*;

#[cfg(windows)]
mod imp {
    use super::{has_label, plain, plain_fence, plan, Plan, CLOSED_DIR, CLOSED_FILE, LAUNCH_FLAG, LOW_WRITABLE, NO_NETWORK_BLOCK};
    use crate::agent_sandbox::{fence_for, rewrap, sandbox_env, Confined, Fence, Setting};
    use std::collections::HashSet;
    use std::ffi::{OsStr, OsString};
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::ptr::{null, null_mut};
    use std::sync::Mutex;
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, LUID};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        ConvertStringSidToSidW, GetNamedSecurityInfoW, SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        AdjustTokenPrivileges, GetLengthSid, GetSecurityDescriptorSacl, GetSidSubAuthority, GetSidSubAuthorityCount,
        GetTokenInformation, LookupPrivilegeValueW, SetTokenInformation, TokenIntegrityLevel, TokenPrivileges, ACL,
        LABEL_SECURITY_INFORMATION, LUID_AND_ATTRIBUTES, PSECURITY_DESCRIPTOR, PSID, SE_CHANGE_NOTIFY_NAME,
        SE_PRIVILEGE_REMOVED, TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_PRIVILEGES, TOKEN_MANDATORY_LABEL, TOKEN_PRIVILEGES,
        TOKEN_QUERY,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicUIRestrictions, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_BASIC_UI_RESTRICTIONS, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_UILIMIT_DESKTOP,
        JOB_OBJECT_UILIMIT_DISPLAYSETTINGS, JOB_OBJECT_UILIMIT_EXITWINDOWS, JOB_OBJECT_UILIMIT_HANDLES,
        JOB_OBJECT_UILIMIT_NONE, JOB_OBJECT_UILIMIT_READCLIPBOARD, JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS,
        JOB_OBJECT_UILIMIT_WRITECLIPBOARD,
    };
    use windows_sys::Win32::Foundation::{FILETIME, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        CreateEventW, GetCurrentProcess, GetProcessTimes, OpenEventW, OpenProcess, OpenProcessToken, SetEvent,
        TerminateProcess, WaitForMultipleObjects, WaitForSingleObject, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };

    /// `SE_GROUP_INTEGRITY` (winnt.h), here so no further windows-sys
    /// feature is needed for one number.
    const SE_GROUP_INTEGRITY: u32 = 0x20;

    /// The RID of the Low mandatory level (S-1-16-4096).
    pub const LOW_RID: u32 = 0x1000;

    fn wide(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    fn last_error() -> String {
        crate::os_error::english(&std::io::Error::last_os_error())
    }

    fn win_error(code: u32) -> String {
        crate::os_error::english(&std::io::Error::from_raw_os_error(code as i32))
    }

    // ─── Labels (LU's side, Medium) ───

    /// The label of `path` as SDDL, or None when it cannot be read.
    pub fn label_of(path: &Path) -> Option<String> {
        let name = wide(path.as_os_str());
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        let mut sacl: *mut ACL = null_mut();
        // SAFETY: the name is NUL terminated; the out pointers are valid; the
        // descriptor is freed with LocalFree as the API asks.
        unsafe {
            let rc = GetNamedSecurityInfoW(
                name.as_ptr(),
                SE_FILE_OBJECT,
                LABEL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                null_mut(),
                &mut sacl,
                &mut sd,
            );
            if rc != 0 || sd.is_null() {
                return None;
            }
            let mut text: *mut u16 = null_mut();
            let mut len: u32 = 0;
            let ok = ConvertSecurityDescriptorToStringSecurityDescriptorW(
                sd,
                SDDL_REVISION_1,
                LABEL_SECURITY_INFORMATION,
                &mut text,
                &mut len,
            );
            LocalFree(sd as _);
            if ok == 0 || text.is_null() {
                return None;
            }
            let mut n = 0usize;
            while *text.add(n) != 0 {
                n += 1;
            }
            let s = String::from_utf16_lossy(std::slice::from_raw_parts(text, n));
            LocalFree(text as _);
            Some(s)
        }
    }

    /// Set the label of `path` to `sddl` (one ML ACE). Windows carries an
    /// inheritable label on to the children that inherit, the existing ones
    /// included.
    pub fn set_label(path: &Path, sddl: &str) -> Result<(), String> {
        let text = wide(OsStr::new(sddl));
        let name = wide(path.as_os_str());
        // SAFETY: both strings are NUL terminated; the descriptor from the
        // conversion is freed with LocalFree; the SACL points into it and is
        // used before that.
        unsafe {
            let mut sd: PSECURITY_DESCRIPTOR = null_mut();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(text.as_ptr(), SDDL_REVISION_1, &mut sd, null_mut()) == 0 {
                return Err(last_error());
            }
            let mut present = 0;
            let mut defaulted = 0;
            let mut sacl: *mut ACL = null_mut();
            if GetSecurityDescriptorSacl(sd, &mut present, &mut sacl, &mut defaulted) == 0 || present == 0 {
                let e = last_error();
                LocalFree(sd as _);
                return Err(e);
            }
            let rc = SetNamedSecurityInfoW(
                name.as_ptr(),
                SE_FILE_OBJECT,
                LABEL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                null(),
                sacl,
            );
            LocalFree(sd as _);
            if rc != 0 {
                return Err(win_error(rc));
            }
        }
        Ok(())
    }

    /// Folders labeled in this run of LU. A folder labeled in an earlier run
    /// is found by its label and left alone: the label is inherited by what
    /// is created in it later, and walking a big project again on every
    /// command would cost seconds each time.
    static DONE: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

    fn ensure(path: &Path, rights: &[&str], level: &str, inherit: bool, sddl: &str) -> Result<(), String> {
        {
            let done = DONE.lock().unwrap_or_else(|p| p.into_inner());
            if done.as_ref().is_some_and(|d| d.contains(path)) {
                return Ok(());
            }
        }
        let already = label_of(path).is_some_and(|l| has_label(&l, rights, level, inherit));
        if !already {
            set_label(path, sddl)?;
        }
        DONE.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_with(HashSet::new).insert(path.to_path_buf());
        Ok(())
    }

    /// Label everything `plan` names. A key folder that cannot be closed
    /// stops the command: a sandbox that left it open would only look like one.
    pub fn apply(plan: &Plan) -> Result<(), String> {
        for w in &plan.writable {
            std::fs::create_dir_all(w).map_err(|e| format!("cannot create {}: {}", w.display(), crate::os_error::english(&e)))?;
            ensure(w, &["NW"], "LW", true, LOW_WRITABLE).map_err(|e| format!("cannot open {} for the sandbox: {e}", w.display()))?;
        }
        for c in &plan.closed {
            let (sddl, inherit) = if c.is_dir() { (CLOSED_DIR, true) } else { (CLOSED_FILE, false) };
            ensure(c, &["NR"], "ME", inherit, sddl).map_err(|e| format!("cannot close {} to the sandbox: {e}", c.display()))?;
        }
        Ok(())
    }

    fn exists(p: &Path) -> Option<bool> {
        std::fs::metadata(p).ok().map(|m| m.is_dir())
    }

    fn holds_webview(p: &Path) -> bool {
        p.join("EBWebView").is_dir()
    }

    fn refusal(workspace: &Path, why: &str) -> String {
        format!(
            "The agent sandbox cannot run this command in {} ({}). Pick a project folder in LU's folder picker, or turn the sandbox off in Settings > Agent > Agent Permissions.",
            workspace.display(),
            why
        )
    }

    // ─── The wrapper (LU's side) ───

    /// The program and the arguments in front of `-- program args` that make
    /// a launcher. In a test build the test binary is the launcher (see the
    /// `launcher_entry` test): it reads its orders from the environment.
    fn launcher_command(inner: &Command, fence: &Fence, parent: u32) -> Result<Command, String> {
        let exe = std::env::current_exe().map_err(|e| format!("Agent sandbox: {}", crate::os_error::english(&e)))?;
        let mut out = if cfg!(test) {
            // libtest would read the program and its arguments as filters
            // and options: the orders go into the environment instead.
            let mut argv: Vec<String> = vec![inner.get_program().to_string_lossy().to_string()];
            argv.extend(inner.get_args().map(|a| a.to_string_lossy().to_string()));
            let mut out = crate::process_util::hidden_command(&exe);
            out.args(["launcher_entry", "--nocapture", "--test-threads=1", "-q"]);
            for (k, v) in inner.get_envs() {
                match v {
                    Some(v) => out.env(k, v),
                    None => out.env_remove(k),
                };
            }
            if let Some(d) = inner.get_current_dir() {
                out.current_dir(d);
            }
            out.env(TEST_LAUNCH_ENV, serde_json::to_string(&(parent, argv)).map_err(|e| e.to_string())?);
            out
        } else {
            rewrap(inner, &exe, vec![LAUNCH_FLAG.into(), parent.to_string(), "--".into()])
        };
        if inner.get_current_dir().is_none() {
            out.current_dir(&fence.workspace);
        }
        sandbox_env(&mut out, fence);
        Ok(out)
    }

    /// Set it, and the launcher says on stderr what holds.
    pub const REPORT_ENV: &str = "LU_AGENT_SANDBOX_REPORT";

    /// The test build's way to hand the launcher its orders.
    pub const TEST_LAUNCH_ENV: &str = "LU_AGENT_SANDBOX_TEST_LAUNCH";

    /// `cmd` behind the launcher, with the fence labeled.
    pub fn wrap(cmd: Command, fence: &Fence, reopen: &[PathBuf]) -> Result<Confined, String> {
        if crate::agent_sandbox::quitting() {
            return Err("LU is quitting: the agent sandbox starts no new command.".into());
        }
        stop_event()?;
        let fence = &plain_fence(fence);
        let reopen: Vec<PathBuf> = reopen.iter().map(|p| plain(p)).collect();
        if fence.block_network {
            return Err(NO_NETWORK_BLOCK.to_string());
        }
        for a in std::iter::once(cmd.get_program()).chain(cmd.get_args()) {
            if a.to_str().is_none() {
                return Err("The agent sandbox cannot pass an argument that is not valid Unicode.".into());
            }
        }
        // LU's own entries in the Credential Manager, which the command
        // could read otherwise (commands/secret.rs, vault_seal).
        crate::commands::secret::vault_seal::seal_all()
            .map_err(|why| refusal(&fence.workspace, &format!("LU's saved keys could not be sealed: {why}")))?;
        let p = plan(fence, &reopen, &exists, &holds_webview).map_err(|why| refusal(&fence.workspace, &why))?;
        apply(&p).map_err(|why| refusal(&fence.workspace, &why))?;
        let out = launcher_command(&cmd, fence, std::process::id())?;
        Ok(Confined { cmd: out, active: true })
    }

    /// [`crate::agent_sandbox::confine_with`] on Windows.
    pub fn confine(cmd: Command, workspace: &Path, setting: &Setting) -> Result<Confined, String> {
        if setting.block_network {
            return Err(NO_NETWORK_BLOCK.to_string());
        }
        let fence = fence_for(workspace, false)?;
        wrap(cmd, &fence, &[])
    }

    /// [`crate::agent_sandbox::confine_in`] on Windows.
    pub fn confine_fenced(cmd: Command, fence: &Fence, reopen: &[PathBuf]) -> Result<Confined, String> {
        wrap(cmd, fence, reopen)
    }

    // ─── Quit: every sandboxed process ends before LU opens its vault ───

    /// LU's stop event, made before its first launcher starts.
    static STOP_EVENT: Mutex<Option<usize>> = Mutex::new(None);

    fn stop_event() -> Result<(), String> {
        let mut slot = STOP_EVENT.lock().unwrap_or_else(|p| p.into_inner());
        if slot.is_none() {
            let name = wide(OsStr::new(&super::stop_event_name(std::process::id())));
            // SAFETY: the name is NUL terminated; the handle stays open for
            // the life of LU, which is what keeps the event alive.
            let h = unsafe { CreateEventW(null(), 1, 0, name.as_ptr()) };
            if h.is_null() {
                return Err(format!("Agent sandbox: cannot make its stop event: {}", last_error()));
            }
            *slot = Some(h as usize);
        }
        Ok(())
    }

    /// The handle stays in its slot: a launcher that starts late still finds
    /// the event set.
    fn set_stop_event() {
        if let Some(h) = *STOP_EVENT.lock().unwrap_or_else(|p| p.into_inner()) {
            // SAFETY: the handle is LU's own and never closed.
            unsafe { SetEvent(h as HANDLE) };
        }
    }

    struct Proc {
        pid: u32,
        parent: u32,
        exe: String,
    }

    /// Every process of the system, with its parent and file name.
    fn processes() -> Vec<Proc> {
        let mut out = Vec::new();
        // SAFETY: the snapshot handle is owned and closed; the entry is a
        // plain struct with its size set as the API wants.
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE || snap.is_null() {
                return out;
            }
            let mut e: PROCESSENTRY32W = std::mem::zeroed();
            e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut more = Process32FirstW(snap, &mut e) != 0;
            while more {
                let n = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                out.push(Proc {
                    pid: e.th32ProcessID,
                    parent: e.th32ParentProcessID,
                    exe: String::from_utf16_lossy(&e.szExeFile[..n]),
                });
                more = Process32NextW(snap, &mut e) != 0;
            }
            CloseHandle(snap);
        }
        out
    }

    /// An open process and when it started.
    struct Held {
        pid: u32,
        handle: HANDLE,
        created: u64,
    }

    impl Drop for Held {
        fn drop(&mut self) {
            // SAFETY: the handle is owned.
            unsafe { CloseHandle(self.handle) };
        }
    }

    fn hold(pid: u32, rights: u32) -> Option<Held> {
        // SAFETY: the handle is owned by `Held`; the times are plain structs.
        unsafe {
            let handle = OpenProcess(rights | PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let (mut c, mut x, mut k, mut u) = (zero, zero, zero, zero);
            let created = if GetProcessTimes(handle, &mut c, &mut x, &mut k, &mut u) != 0 {
                (u64::from(c.dwHighDateTime) << 32) | u64::from(c.dwLowDateTime)
            } else {
                0
            };
            Some(Held { pid, handle, created })
        }
    }

    /// The launchers of LU: its children that are LU's own program.
    fn own_launchers(all: &[Proc]) -> Vec<u32> {
        let me = std::process::id();
        let own = std::env::current_exe()
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
            .unwrap_or_default();
        all.iter()
            .filter(|p| p.parent == me && !own.is_empty() && p.exe.eq_ignore_ascii_case(&own))
            .map(|p| p.pid)
            .collect()
    }

    /// End the launchers `pids` and wait, up to `timeout`, until they and
    /// everything they started are gone. Every process of the trees is
    /// opened before anything ends, so none of them can be missed while it
    /// goes. True when all of them are gone.
    fn end_launchers(pids: &[u32], all: &[Proc], timeout: std::time::Duration) -> bool {
        let mut held: Vec<Held> = pids.iter().filter_map(|&p| hold(p, PROCESS_TERMINATE)).collect();
        let mut i = 0;
        while i < held.len() {
            let (parent, parent_created) = (held[i].pid, held[i].created);
            for c in all.iter().filter(|c| c.parent == parent) {
                if held.iter().any(|h| h.pid == c.pid) {
                    continue;
                }
                if let Some(h) = hold(c.pid, 0) {
                    if super::started_by(parent_created, h.created) {
                        held.push(h);
                    }
                }
            }
            i += 1;
        }
        for h in held.iter().filter(|h| pids.contains(&h.pid)) {
            // SAFETY: the handle carries PROCESS_TERMINATE. Ending the
            // launcher closes its job, and the job ends the rest.
            unsafe { TerminateProcess(h.handle, 1) };
        }
        let until = std::time::Instant::now() + timeout;
        for chunk in held.chunks(64) {
            let handles: Vec<HANDLE> = chunk.iter().map(|h| h.handle).collect();
            let left = until.saturating_duration_since(std::time::Instant::now()).as_millis().min(u128::from(u32::MAX - 1)) as u32;
            // SAFETY: at most 64 owned handles, all with SYNCHRONIZE.
            let r = unsafe { WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 1, left) };
            if r == WAIT_TIMEOUT || r >= WAIT_OBJECT_0 + handles.len() as u32 {
                return false;
            }
        }
        true
    }

    /// LU quits: the stop event goes up (a launcher starting now runs
    /// nothing), every launcher ends with its job, and this waits up to
    /// `timeout` until all of them and their children are gone. True when
    /// no sandboxed process is left.
    pub fn end_all_sandboxed(timeout: std::time::Duration) -> bool {
        set_stop_event();
        let all = processes();
        let launchers = own_launchers(&all);
        end_launchers(&launchers, &all, timeout)
    }

    // ─── The launcher (its own process) ───

    /// The launcher's job: kill on close, no way out, the UI closed. The
    /// flag says whether the UI restrictions hold (see below).
    fn job_for_self() -> Result<(HANDLE, bool), String> {
        // SAFETY: plain Win32 calls with valid, owned structures. The handle
        // is not inheritable (no security attributes), so only this process
        // holds it and its end ends the job.
        unsafe {
            let job = CreateJobObjectW(null(), null());
            if job.is_null() {
                return Err(format!("cannot create a job: {}", last_error()));
            }
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                let e = last_error();
                CloseHandle(job);
                return Err(format!("cannot set the job limits: {e}"));
            }
            let ui = JOBOBJECT_BASIC_UI_RESTRICTIONS {
                UIRestrictionsClass: JOB_OBJECT_UILIMIT_READCLIPBOARD
                    | JOB_OBJECT_UILIMIT_WRITECLIPBOARD
                    | JOB_OBJECT_UILIMIT_DESKTOP
                    | JOB_OBJECT_UILIMIT_DISPLAYSETTINGS
                    | JOB_OBJECT_UILIMIT_EXITWINDOWS
                    | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS
                    | JOB_OBJECT_UILIMIT_HANDLES,
            };
            let ui_set = SetInformationJobObject(
                job,
                JobObjectBasicUIRestrictions,
                &ui as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_BASIC_UI_RESTRICTIONS>() as u32,
            ) != 0;
            if AssignProcessToJobObject(job, GetCurrentProcess()) != 0 {
                return Ok((job, ui_set));
            }
            // A process that is in a job already (LU puts a command that may
            // run on into its own kill-on-close job) can join a nested job
            // only when that one has no UI restrictions.
            if ui_set {
                let none = JOBOBJECT_BASIC_UI_RESTRICTIONS { UIRestrictionsClass: JOB_OBJECT_UILIMIT_NONE };
                SetInformationJobObject(
                    job,
                    JobObjectBasicUIRestrictions,
                    &none as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_BASIC_UI_RESTRICTIONS>() as u32,
                );
                if AssignProcessToJobObject(job, GetCurrentProcess()) != 0 {
                    return Ok((job, false));
                }
            }
            let e = last_error();
            CloseHandle(job);
            Err(format!("cannot join the job: {e}"))
        }
    }

    /// Lower this process to Low integrity and drop its privileges, except
    /// the one every program needs to walk into a folder.
    fn lower_self() -> Result<(), String> {
        // SAFETY: the token handle is owned and closed; the buffers are sized
        // by the first GetTokenInformation call and outlive their use.
        unsafe {
            let mut token: HANDLE = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token) == 0 {
                return Err(format!("cannot open the token: {}", last_error()));
            }
            let r = drop_privileges(token).and_then(|_| set_low(token)).and_then(|_| {
                if integrity_rid(token) == Some(LOW_RID) {
                    Ok(())
                } else {
                    Err("the token did not take the Low integrity level".to_string())
                }
            });
            CloseHandle(token);
            r
        }
    }

    unsafe fn drop_privileges(token: HANDLE) -> Result<(), String> {
        let mut need = 0u32;
        GetTokenInformation(token, TokenPrivileges, null_mut(), 0, &mut need);
        if need == 0 {
            return Err(format!("cannot read the privileges: {}", last_error()));
        }
        // u64 for the alignment of the LUIDs inside.
        let mut buf = vec![0u64; (need as usize).div_ceil(8)];
        if GetTokenInformation(token, TokenPrivileges, buf.as_mut_ptr() as *mut _, need, &mut need) == 0 {
            return Err(format!("cannot read the privileges: {}", last_error()));
        }
        let tp = buf.as_mut_ptr() as *mut TOKEN_PRIVILEGES;
        let count = (*tp).PrivilegeCount as usize;
        let mut keep = LUID { LowPart: 0, HighPart: 0 };
        LookupPrivilegeValueW(null(), SE_CHANGE_NOTIFY_NAME, &mut keep);
        let entries: *mut LUID_AND_ATTRIBUTES = std::ptr::addr_of_mut!((*tp).Privileges) as *mut LUID_AND_ATTRIBUTES;
        // Move the ones to remove to the front and hand only those over: an
        // entry AdjustTokenPrivileges gets is changed, one it does not get
        // stays as it is.
        let mut removed = 0usize;
        for i in 0..count {
            let e = *entries.add(i);
            if e.Luid.LowPart == keep.LowPart && e.Luid.HighPart == keep.HighPart {
                continue;
            }
            *entries.add(removed) = LUID_AND_ATTRIBUTES { Luid: e.Luid, Attributes: SE_PRIVILEGE_REMOVED };
            removed += 1;
        }
        if removed == 0 {
            return Ok(());
        }
        (*tp).PrivilegeCount = removed as u32;
        if AdjustTokenPrivileges(token, 0, tp, 0, null_mut(), null_mut()) == 0 {
            return Err(format!("cannot drop the privileges: {}", last_error()));
        }
        Ok(())
    }

    unsafe fn set_low(token: HANDLE) -> Result<(), String> {
        let text = wide(OsStr::new("S-1-16-4096"));
        let mut sid: PSID = null_mut();
        if ConvertStringSidToSidW(text.as_ptr(), &mut sid) == 0 {
            return Err(format!("cannot build the Low SID: {}", last_error()));
        }
        let mut label: TOKEN_MANDATORY_LABEL = std::mem::zeroed();
        label.Label.Sid = sid;
        label.Label.Attributes = SE_GROUP_INTEGRITY;
        let size = std::mem::size_of::<TOKEN_MANDATORY_LABEL>() as u32 + GetLengthSid(sid);
        let ok = SetTokenInformation(token, TokenIntegrityLevel, &label as *const _ as *const _, size);
        let e = last_error();
        LocalFree(sid as _);
        if ok == 0 {
            return Err(format!("cannot lower the integrity level: {e}"));
        }
        Ok(())
    }

    /// The RID of the token's integrity level (0x1000 Low, 0x2000 Medium).
    ///
    /// # Safety
    /// `token` is an open token handle with TOKEN_QUERY.
    unsafe fn integrity_rid(token: HANDLE) -> Option<u32> {
        let mut need = 0u32;
        GetTokenInformation(token, TokenIntegrityLevel, null_mut(), 0, &mut need);
        if need == 0 {
            return None;
        }
        let mut buf = vec![0u64; (need as usize).div_ceil(8)];
        if GetTokenInformation(token, TokenIntegrityLevel, buf.as_mut_ptr() as *mut _, need, &mut need) == 0 {
            return None;
        }
        let label = &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL);
        let n = *GetSidSubAuthorityCount(label.Label.Sid);
        if n == 0 {
            return None;
        }
        Some(*GetSidSubAuthority(label.Label.Sid, n as u32 - 1))
    }

    /// The integrity RID of this process.
    pub fn own_integrity_rid() -> Option<u32> {
        // SAFETY: the token handle is owned and closed.
        unsafe {
            let mut token: HANDLE = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return None;
            }
            let r = integrity_rid(token);
            CloseHandle(token);
            r
        }
    }

    /// End this launcher (and with it the job) when `parent` ends or sets
    /// its stop event (LU quits): the command must not outlive LU, and none
    /// may run while LU opens its vault. Runs before the token is lowered,
    /// so the event opens.
    fn watch_parent(parent: u32) -> Result<(), String> {
        // SAFETY: the handles are owned by the thread, which waits on them.
        let h = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, parent) };
        if h.is_null() {
            return Err(format!("cannot watch LU (process {parent}): {}", last_error()));
        }
        let name = wide(OsStr::new(&super::stop_event_name(parent)));
        // SAFETY: the name is NUL terminated. No event: an LU without one.
        let ev = unsafe { OpenEventW(windows_sys::Win32::Storage::FileSystem::SYNCHRONIZE, 0, name.as_ptr()) };
        if !ev.is_null() && unsafe { WaitForSingleObject(ev, 0) } == WAIT_OBJECT_0 {
            return Err("LU is quitting".into());
        }
        let (h, ev) = (h as usize, ev as usize);
        std::thread::spawn(move || {
            // SAFETY: see above.
            unsafe {
                if ev == 0 {
                    WaitForSingleObject(h as HANDLE, INFINITE);
                } else {
                    let both = [h as HANDLE, ev as HANDLE];
                    WaitForMultipleObjects(2, both.as_ptr(), 0, INFINITE);
                }
            }
            std::process::exit(1);
        });
        Ok(())
    }

    /// The launcher: job, Low token, then the program. Returns its exit code.
    pub fn run_confined(parent: u32, argv: Vec<OsString>) -> i32 {
        let fail = |why: String| {
            eprintln!("[LU sandbox] The agent sandbox could not start this command: {why}");
            1
        };
        let Some((program, args)) = argv.split_first() else {
            return fail("no program".into());
        };
        if let Err(e) = watch_parent(parent) {
            return fail(e);
        }
        let (_job, ui_limits) = match job_for_self() {
            Ok(j) => j,
            Err(e) => return fail(e),
        };
        if let Err(e) = lower_self() {
            return fail(e);
        }
        // For a check by hand (the release check on a Windows machine): what
        // holds, on stderr, before the program's own output.
        if std::env::var_os(REPORT_ENV).is_some() {
            std::env::remove_var(REPORT_ENV);
            eprintln!(
                "[LU sandbox] integrity: {}, job: kill on close, ui limits: {}",
                if own_integrity_rid() == Some(LOW_RID) { "low" } else { "NOT LOW" },
                if ui_limits { "on" } else { "off (LU runs inside a job of its own)" }
            );
        }
        let mut cmd = crate::process_util::hidden_command(program);
        cmd.args(args);
        match cmd.status() {
            Ok(status) => status.code().unwrap_or(1),
            Err(e) => fail(format!("{}: {}", program.to_string_lossy(), crate::os_error::english(&e))),
        }
        // The job handle closes when this process ends, and the job takes
        // everything the program left running with it.
    }

    /// The start of LU.exe: `Some(exit code)` when it was started as the
    /// launcher, None for a normal start.
    pub fn launcher_main() -> Option<i32> {
        let args: Vec<OsString> = std::env::args_os().skip(1).collect();
        if args.first().map(|a| a.as_os_str()) != Some(OsStr::new(LAUNCH_FLAG)) {
            return None;
        }
        Some(match super::parse_launch_args(&args) {
            Some((parent, argv)) => run_confined(parent, argv),
            None => {
                eprintln!("[LU sandbox] usage: {LAUNCH_FLAG} <pid> -- program [args]");
                2
            }
        })
    }

    /// The test build's launcher (`launcher_entry`): `Some(exit code)` when
    /// this test binary was started as one.
    pub fn test_launcher_main() -> Option<i32> {
        let spec = std::env::var(TEST_LAUNCH_ENV).ok()?;
        std::env::remove_var(TEST_LAUNCH_ENV);
        let (parent, argv): (u32, Vec<String>) = serde_json::from_str(&spec).ok()?;
        Some(run_confined(parent, argv.into_iter().map(OsString::from).collect()))
    }

    // Real runs on the Windows CI runner: the launcher is this test binary
    // (`launcher_entry`), the commands are cmd.exe, reg.exe and whoami.exe.
    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::agent_sandbox::real;
        use std::process::Stdio;
        use std::time::{Duration, Instant};

        /// This test binary as the launcher; a plain pass in a normal run.
        #[test]
        fn launcher_entry() {
            if let Some(code) = test_launcher_main() {
                std::process::exit(code);
            }
        }

        /// The Credential Manager probe, run inside the sandbox by
        /// `what_the_credential_manager_answers_the_sandbox`; a plain pass
        /// otherwise.
        #[test]
        fn cred_probe_entry() {
            if let Ok(user) = std::env::var(CRED_PROBE_ENV) {
                let read = || match keyring::Entry::new(CRED_PROBE_SERVICE, &user).and_then(|e| e.get_password()) {
                    Ok(p) => format!("read:{p}"),
                    Err(e) => format!("failed:{e}"),
                };
                println!("probe-{}", read());
                if let Some(key) = std::env::var_os(KEY_PROBE_ENV) {
                    match std::fs::read(&key) {
                        Ok(_) => println!("key-read"),
                        Err(e) => println!("key-denied:{}", crate::os_error::english(&e)),
                    }
                }
                std::process::exit(0);
            }
        }

        const CRED_PROBE_ENV: &str = "LU_SANDBOX_CRED_PROBE";
        const CRED_PROBE_SERVICE: &str = "lu-agent-sandbox-test";
        const KEY_PROBE_ENV: &str = "LU_SANDBOX_KEY_PROBE";

        struct Scratch {
            root: PathBuf,
            fence: Fence,
            outside: PathBuf,
            secret: PathBuf,
        }

        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }

        fn scratch(name: &str) -> Scratch {
            let root = std::env::temp_dir().join(format!("lu-win-sandbox-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            let ws = root.join("ws");
            let tmp = root.join("sbx").join("tmp");
            let cache = root.join("sbx").join("cache");
            let outside = root.join("outside");
            let secret = root.join("secret");
            for d in [&ws, &tmp, &cache, &outside, &secret] {
                std::fs::create_dir_all(d).unwrap();
            }
            std::fs::write(secret.join("key.txt"), "top secret").unwrap();
            let fence = Fence {
                home: root.clone(),
                workspace: real(&ws),
                tmp: real(&tmp),
                cache: real(&cache),
                extra_write: vec![],
                secrets: vec![real(&secret)],
                no_write: vec![],
                block_network: false,
            };
            Scratch { root, fence: plain_fence(&fence), outside: plain(&real(&outside)), secret: plain(&real(&secret)) }
        }

        fn confined(s: &Scratch, line: &str) -> Command {
            let mut inner = crate::process_util::hidden_command("cmd");
            inner.args(["/C", line]).current_dir(&s.fence.workspace);
            let c = confine_fenced(inner, &s.fence, &[]).expect("the sandbox takes the command");
            assert!(c.active);
            c.cmd
        }

        fn run(s: &Scratch, line: &str) -> (i32, String, String) {
            let out = confined(s, line).stdin(Stdio::null()).output().expect("the launcher starts");
            let text = |b: &[u8]| String::from_utf8_lossy(b).to_string();
            (out.status.code().unwrap_or(-1), text(&out.stdout), text(&out.stderr))
        }

        fn wait_until(secs: u64, mut done: impl FnMut() -> bool) -> bool {
            let until = Instant::now() + Duration::from_secs(secs);
            while Instant::now() < until {
                if done() {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            done()
        }

        fn pings_below(root: u32) -> Vec<u32> {
            use sysinfo::{Pid, ProcessesToUpdate, System};
            let mut sys = System::new();
            sys.refresh_processes(ProcessesToUpdate::All, true);
            crate::commands::shell::descendants(root, &sys)
                .into_iter()
                .filter(|p| {
                    sys.process(Pid::from_u32(*p))
                        .is_some_and(|pr| pr.name().to_string_lossy().to_lowercase().starts_with("ping"))
                })
                .collect()
        }

        fn alive(pids: &[u32]) -> Vec<u32> {
            use sysinfo::{Pid, ProcessesToUpdate, System};
            let mut sys = System::new();
            sys.refresh_processes(ProcessesToUpdate::All, true);
            pids.iter().copied().filter(|p| sys.process(Pid::from_u32(*p)).is_some()).collect()
        }

        #[test]
        fn it_runs_at_low_integrity() {
            let s = scratch("low");
            let mut cmd = confined(&s, "whoami /groups");
            cmd.env(REPORT_ENV, "1").stdin(Stdio::null());
            let o = cmd.output().unwrap();
            let (code, out, err) = (o.status.code().unwrap_or(-1), String::from_utf8_lossy(&o.stdout).to_string(), String::from_utf8_lossy(&o.stderr).to_string());
            println!("{}", err.lines().find(|l| l.contains("integrity:")).unwrap_or("(no report)"));
            assert!(err.contains("[LU sandbox] integrity: low"), "{err}");
            assert_eq!(code, 0, "{out}\n{err}");
            assert!(out.contains("Low Mandatory Level"), "{out}");
            assert!(!out.contains("Medium Mandatory Level"), "{out}");
            assert!(own_integrity_rid().is_some_and(|r| r >= 0x2000), "the tests themselves stay Medium or above");
        }

        #[test]
        fn writes_land_in_the_workspace_and_nowhere_else() {
            let s = scratch("write");
            let (code, out, err) = run(&s, "echo in> in.txt");
            assert_eq!(code, 0, "{out}\n{err}");
            assert!(s.fence.workspace.join("in.txt").is_file());

            let target = s.outside.join("out.txt");
            // No quotes around a path for cmd: the argument quoting of a
            // Windows program turns them into \" and cmd reads that as part
            // of the path. The paths here hold no spaces.
            let (code, out, err) = run(&s, &format!("echo out> {}", target.display()));
            assert_ne!(code, 0, "{out}\n{err}");
            assert!(!target.exists(), "a write outside the workspace got through");
            assert!(crate::agent_sandbox::block_note(true, code, &out, &err).is_some(), "no note for: {out}\n{err}");
        }

        #[test]
        fn the_home_folder_of_the_user_stays_closed_for_writing() {
            let s = scratch("home");
            let target = crate::os_paths::home().join(format!("lu-sandbox-probe-{}.txt", std::process::id()));
            let (code, out, err) = run(&s, &format!("echo x> {}", target.display()));
            let there = target.exists();
            let _ = std::fs::remove_file(&target);
            assert_ne!(code, 0);
            assert!(!there, "the sandbox wrote into the home folder");
            assert!(crate::agent_sandbox::block_note(true, code, &out, &err).is_some(), "not blocked but failed otherwise: {out}\n{err}");
        }

        #[test]
        fn a_file_that_was_there_before_can_be_changed() {
            let s = scratch("before");
            std::fs::create_dir_all(s.fence.workspace.join("sub")).unwrap();
            std::fs::write(s.fence.workspace.join("sub").join("old.txt"), "old").unwrap();
            let (code, out, err) = run(&s, "echo new> sub\\old.txt");
            assert_eq!(code, 0, "{out}\n{err}");
            let now = std::fs::read_to_string(s.fence.workspace.join("sub").join("old.txt")).unwrap();
            assert!(now.starts_with("new"), "{now}");
        }

        #[test]
        fn temp_is_the_sandbox_s_own_folder_and_writable() {
            let s = scratch("temp");
            let (code, out, err) = run(&s, "echo t> %TEMP%\\t.txt");
            assert_eq!(code, 0, "{out}\n{err}");
            assert!(s.fence.tmp.join("t.txt").is_file());
        }

        #[test]
        fn key_folders_are_closed_for_reading_and_stay_readable_for_the_user() {
            let s = scratch("secret");
            let (code, out, err) = run(&s, &format!("type {}", s.secret.join("key.txt").display()));
            assert_ne!(code, 0, "{out}\n{err}");
            assert!(!out.contains("top secret"), "{out}");
            assert!(crate::agent_sandbox::block_note(true, code, &out, &err).is_some(), "no note for: {out}\n{err}");
            assert_eq!(std::fs::read_to_string(s.secret.join("key.txt")).unwrap(), "top secret");
        }

        #[test]
        fn the_registry_of_the_user_stays_closed() {
            let s = scratch("reg");
            let key = format!("HKCU\\Software\\LU-agent-sandbox-test-{}", std::process::id());
            let (code, out, err) = run(&s, &format!("reg add {key} /f"));
            let mut q = crate::process_util::hidden_command("reg");
            q.args(["query", &key]).stdout(Stdio::null()).stderr(Stdio::null());
            let exists = q.status().map(|st| st.success()).unwrap_or(false);
            if exists {
                let mut d = crate::process_util::hidden_command("reg");
                d.args(["delete", &key, "/f"]).stdout(Stdio::null()).stderr(Stdio::null());
                let _ = d.status();
            }
            assert_ne!(code, 0, "{out}\n{err}");
            assert!(!exists, "the sandbox wrote into HKCU");
        }

        #[test]
        fn powershell_runs_and_a_blocked_write_there_gets_the_note() {
            // PowerShell is the agent's default shell on Windows.
            let s = scratch("pwsh");
            let target = s.outside.join("ps.txt");
            let mut inner = crate::process_util::hidden_command("powershell");
            inner
                .args(["-NoProfile", "-NonInteractive", "-Command", &format!("Write-Output ok-from-ps; Set-Content -Path '{}' -Value x", target.display())])
                .current_dir(&s.fence.workspace);
            let c = confine_fenced(inner, &s.fence, &[]).unwrap();
            let out = { let mut c = c.cmd; c.stdin(Stdio::null()).output().unwrap() };
            let (o, e) = (String::from_utf8_lossy(&out.stdout).to_string(), String::from_utf8_lossy(&out.stderr).to_string());
            assert!(o.contains("ok-from-ps"), "{o}\n{e}");
            assert!(!target.exists(), "PowerShell wrote outside the workspace");
            let code = out.status.code().unwrap_or(-1);
            assert!(crate::agent_sandbox::looks_blocked(&e) || crate::agent_sandbox::looks_blocked(&o), "{o}\n{e}");
            let _ = code;
        }

        #[test]
        fn the_exit_code_comes_through() {
            let s = scratch("exit");
            let (code, _, _) = run(&s, "exit 7");
            assert_eq!(code, 7);
        }

        #[test]
        fn stop_ends_the_whole_tree() {
            let s = scratch("tree");
            let mut cmd = confined(&s, "start /b ping -n 120 127.0.0.1 >nul & ping -n 120 127.0.0.1 >nul");
            cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            let mut child = cmd.spawn().unwrap();
            let root = child.id();
            assert!(wait_until(30, || pings_below(root).len() >= 2), "the two pings did not start");
            let pings = pings_below(root);
            // Only the launcher is ended, as Stop and the timeout do in the
            // worst case: the job has to take the rest.
            child.kill().unwrap();
            let _ = child.wait();
            assert!(wait_until(10, || alive(&pings).is_empty()), "still running after Stop: {:?}", alive(&pings));
        }

        #[test]
        fn the_end_of_lu_ends_the_sandbox() {
            let s = scratch("parent");
            let mut lu = crate::process_util::hidden_command("ping");
            lu.args(["-n", "120", "127.0.0.1"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            let mut lu = lu.spawn().unwrap();
            let mut cmd = confined(&s, "ping -n 120 127.0.0.1 >nul");
            // The same orders with the stand-in for LU as the parent.
            let argv = vec!["cmd".to_string(), "/C".into(), "ping -n 120 127.0.0.1 >nul".into()];
            cmd.env(TEST_LAUNCH_ENV, serde_json::to_string(&(lu.id(), argv)).unwrap());
            cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            let mut child = cmd.spawn().unwrap();
            let root = child.id();
            assert!(wait_until(30, || !pings_below(root).is_empty()), "the ping did not start");
            let pings = pings_below(root);
            lu.kill().unwrap();
            let _ = lu.wait();
            let ended = wait_until(10, || child.try_wait().ok().flatten().is_some());
            if !ended {
                let _ = child.kill();
            }
            let _ = child.wait();
            assert!(ended, "the launcher outlived LU");
            assert!(wait_until(10, || alive(&pings).is_empty()), "still running after LU ended: {:?}", alive(&pings));
        }

        // A Low process (and a restricted token too, tried in 3.1.7) still
        // reads the Credential Manager: it answers by user, not by integrity.
        // The settings text says so for other programs' passwords; LU's own
        // are sealed (the next test). This shows the answer in the CI log, so
        // a Windows that closes it someday is noticed.
        #[test]
        fn what_the_credential_manager_answers_the_sandbox() {
            let s = scratch("cred");
            let user = format!("probe-{}", std::process::id());
            let entry = keyring::Entry::new(CRED_PROBE_SERVICE, &user).unwrap();
            if let Err(e) = entry.set_password("cred-secret") {
                println!("no Credential Manager on this machine, nothing to prove: {e}");
                return;
            }
            let exe = std::env::current_exe().unwrap();
            let mut inner = crate::process_util::hidden_command(&exe);
            inner.args(["cred_probe_entry", "--nocapture", "--test-threads=1", "-q"]).env(CRED_PROBE_ENV, &user);
            inner.current_dir(&s.fence.workspace);
            let c = confine_fenced(inner, &s.fence, &[]).unwrap();
            let out = { let mut c = c.cmd; c.stdin(Stdio::null()).output().unwrap() };
            let _ = entry.delete_credential();
            let text = String::from_utf8_lossy(&out.stdout).to_string();
            for l in text.lines().filter(|l| l.starts_with("probe-")) {
                println!("credential manager from the sandbox: {l}");
            }
            assert!(text.contains("probe-"), "the probe did not run: {text}\n{}", String::from_utf8_lossy(&out.stderr));
        }

        // What 3.1.8 does about the answer above: LU's entries are sealed
        // while the sandbox is on, and the key lies where a Low process
        // cannot read (commands/secret_seal.rs). The sandbox gets the box,
        // not the value, and not the key.
        #[test]
        fn a_sealed_entry_stays_closed_to_the_sandbox() {
            use crate::commands::secret_seal::{new_key, seal, unseal, PREFIX};
            let s = scratch("seal");
            let key_file = s.secret.join("seal.key");
            let k = new_key().unwrap();
            let user = format!("seal-{}", std::process::id());
            let entry = keyring::Entry::new(CRED_PROBE_SERVICE, &user).unwrap();
            if let Err(e) = entry.set_password(&seal(&k, "cred-secret").unwrap()) {
                println!("no Credential Manager on this machine, nothing to prove: {e}");
                return;
            }
            std::fs::write(&key_file, k).expect("the key file");
            let exe = std::env::current_exe().unwrap();
            let mut inner = crate::process_util::hidden_command(&exe);
            inner
                .args(["cred_probe_entry", "--nocapture", "--test-threads=1", "-q"])
                .env(CRED_PROBE_ENV, &user)
                .env(KEY_PROBE_ENV, &key_file);
            inner.current_dir(&s.fence.workspace);
            let c = confine_fenced(inner, &s.fence, &[]).unwrap();
            let out = { let mut c = c.cmd; c.stdin(Stdio::null()).output().unwrap() };
            let stored = entry.get_password().unwrap();
            let _ = entry.delete_credential();
            let text = String::from_utf8_lossy(&out.stdout).to_string();
            for l in text.lines().filter(|l| l.starts_with("probe-") || l.starts_with("key-")) {
                println!("sealed entry from the sandbox: {}", l.chars().take(60).collect::<String>());
            }
            assert!(text.contains(&format!("probe-read:{PREFIX}")), "the sandbox sees the box only: {text}\n{}", String::from_utf8_lossy(&out.stderr));
            assert!(!text.contains("cred-secret"), "{text}");
            assert!(text.contains("key-denied"), "the key stays closed: {text}");
            let key = std::fs::read(&key_file).expect("LU itself reads the key");
            let key = crate::commands::secret_seal::key_from(&key).unwrap();
            assert_eq!(unseal(&key, &stored).as_deref(), Some("cred-secret"), "and opens the entry");
        }

        /// 3.1.8, the downgrade fix: LU opens its vault at quit only after
        /// `end_launchers` came back true, and by then the launcher and
        /// everything it started are gone, without any wait after it. So no
        /// sandboxed process is left to read the open vault.
        #[test]
        fn at_quit_every_sandboxed_process_is_gone_before_the_vault_opens() {
            let s = scratch("quit");
            let mut launcher = confined(&s, "ping -n 120 127.0.0.1 >NUL").stdin(Stdio::null()).spawn().unwrap();
            let pid = launcher.id();
            assert!(wait_until(20, || !pings_below(pid).is_empty()), "the command did not start");
            let pings = pings_below(pid);
            let all = processes();
            assert!(own_launchers(&all).contains(&pid), "LU does not find its own launcher");
            assert!(end_launchers(&[pid], &all, Duration::from_secs(10)), "the sandboxed processes did not end");
            // Right after: nothing left, no sleep in between.
            let left = alive(&pings.iter().copied().chain([pid]).collect::<Vec<_>>());
            assert!(left.is_empty(), "still running when the vault would open: {left:?}");
            let _ = launcher.wait();
        }

        /// The stop event: a running launcher ends with its command when LU
        /// sets it, and one that starts after it runs nothing.
        #[test]
        fn the_stop_event_ends_a_launcher_and_a_late_one_runs_nothing() {
            let s = scratch("stop");
            // A stand in for LU: the launchers watch it and its event, and
            // the other tests' launchers (which watch this test binary) are
            // not touched.
            let mut stand_in = crate::process_util::hidden_command("ping");
            let mut lu = stand_in.args(["-n", "120", "127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap();
            let name = wide(OsStr::new(&super::super::stop_event_name(lu.id())));
            // SAFETY: the name is NUL terminated; the handle is closed below.
            let ev = unsafe { CreateEventW(null(), 1, 0, name.as_ptr()) };
            assert!(!ev.is_null());
            // The fence labeled as for a real command, then a launcher of the
            // stand in.
            let _ = confined(&s, "echo labels");
            let launcher_of = |line: &str| {
                let mut inner = crate::process_util::hidden_command("cmd");
                inner.args(["/C", line]).current_dir(&s.fence.workspace);
                launcher_command(&inner, &s.fence, lu.id()).unwrap()
            };
            let mut running = launcher_of("ping -n 120 127.0.0.1 >NUL").stdin(Stdio::null()).spawn().unwrap();
            let pid = running.id();
            assert!(wait_until(20, || !pings_below(pid).is_empty()), "the command did not start");
            let pings = pings_below(pid);
            // SAFETY: the event is ours.
            unsafe { SetEvent(ev) };
            assert!(wait_until(10, || alive(&pings.iter().copied().chain([pid]).collect::<Vec<_>>()).is_empty()), "the launcher went on after the stop event");
            assert_eq!(running.wait().unwrap().code(), Some(1));

            let marker = s.fence.workspace.join("late.txt");
            let late = launcher_of("echo late> late.txt").stdin(Stdio::null()).output().unwrap();
            assert_eq!(late.status.code(), Some(1), "{}", String::from_utf8_lossy(&late.stderr));
            assert!(String::from_utf8_lossy(&late.stderr).contains("LU is quitting"));
            assert!(!marker.exists(), "a launcher started after the stop event ran its command");

            // SAFETY: owned handle.
            unsafe { CloseHandle(ev) };
            let _ = lu.kill();
            let _ = lu.wait();
        }

        #[test]
        fn blocking_the_network_is_refused_and_says_why() {
            let mut s = scratch("net");
            s.fence.block_network = true;
            let mut inner = crate::process_util::hidden_command("cmd");
            inner.args(["/C", "echo hi"]);
            let e = confine_fenced(inner, &s.fence, &[]).err().expect("refused");
            assert_eq!(e, NO_NETWORK_BLOCK);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_stop_event_belongs_to_one_lu_and_older_processes_are_not_its_children() {
        assert_eq!(stop_event_name(4242), "Local\\lu-agent-sandbox-stop-4242");
        assert!(started_by(100, 100));
        assert!(started_by(100, 101));
        assert!(!started_by(100, 99), "a process older than its parent id got that id from somebody else");
    }

    fn fence() -> Fence {
        let home = PathBuf::from("C:/Users/u");
        let local = home.join("AppData/Local/LU");
        Fence {
            home: home.clone(),
            workspace: home.join("ws/chat1"),
            tmp: local.join("agent-sandbox/tmp"),
            cache: local.join("agent-sandbox/cache"),
            extra_write: vec![],
            secrets: vec![
                home.join(".ssh"),
                home.join(".aws"),
                home.join(".netrc"),
                local.join("stores"),
                home.join("AppData/Local/com.example.lu"),
                home.join("AppData/Roaming/com.example.lu"),
            ],
            no_write: vec![local.clone()],
            block_network: false,
        }
    }

    /// A disk with these places on it; a name with a dot is a file unless it
    /// is one of the dot folders.
    fn on_disk(places: &'static [&'static str]) -> impl Fn(&Path) -> Option<bool> {
        move |p: &Path| {
            let s = p.to_string_lossy().replace('\\', "/");
            places.iter().find(|q| s.ends_with(*q)).map(|q| !q.contains('.') || q.starts_with('.'))
        }
    }

    #[test]
    fn the_plan_opens_workspace_temp_and_cache_and_closes_what_exists() {
        let f = fence();
        let exists = on_disk(&[".ssh", "stores", "AppData/Local/com.example.lu", "AppData/Roaming/com.example.lu", "AppData/Roaming/gnupg"]);
        let webview = |p: &Path| p.ends_with("AppData/Local/com.example.lu");
        let p = plan(&f, &[], &exists, &webview).unwrap();
        assert_eq!(p.writable, vec![f.workspace.clone(), f.tmp.clone(), f.cache.clone()]);
        assert!(p.closed.contains(&f.home.join(".ssh")));
        assert!(p.closed.contains(&f.home.join("AppData/Local/LU/stores")));
        assert!(p.closed.contains(&f.home.join("AppData/Roaming/com.example.lu")));
        assert!(p.closed.contains(&f.home.join("AppData/Roaming/gnupg")), "the Windows places come on top: {:?}", p.closed);
        assert!(!p.closed.contains(&f.home.join(".aws")), "what does not exist is not labeled");
        assert!(!p.closed.contains(&f.home.join("AppData/Local/com.example.lu")), "a WebView profile stays as it is");
    }

    #[test]
    fn reopened_folders_are_writable_too_and_once() {
        let f = fence();
        let own = f.home.join("AppData/Local/LU/mcp/server1");
        let p = plan(&f, &[own.clone(), own.clone(), f.workspace.clone()], &|_| None, &|_| false).unwrap();
        assert_eq!(p.writable.iter().filter(|w| **w == own).count(), 1);
        assert_eq!(p.writable.iter().filter(|w| **w == f.workspace).count(), 1);
    }

    #[test]
    fn a_workspace_that_holds_a_key_folder_or_lu_s_own_is_refused() {
        let mut f = fence();
        f.workspace = f.home.join("AppData");
        let e = plan(&f, &[], &on_disk(&[".ssh"]), &|_| false).unwrap_err();
        assert!(e.contains("holds"), "{e}");
        let mut f = fence();
        f.workspace = f.home.join(".ssh/keys");
        let e = plan(&f, &[], &on_disk(&[".ssh"]), &|_| false).unwrap_err();
        assert!(e.contains("lies in"), "{e}");
    }

    #[test]
    fn a_drive_root_is_never_writable() {
        let mut f = fence();
        f.workspace = PathBuf::from("D:/");
        if cfg!(windows) {
            let e = plan(&f, &[], &|_| None, &|_| false).unwrap_err();
            assert!(e.contains("drive root"), "{e}");
        } else {
            // A Mac or Linux reads `D:\` as one file name; the rule is about
            // the Windows path components and is proven on the Windows runner.
            assert!(Path::new("/").components().all(|c| !matches!(c, std::path::Component::Normal(_))));
        }
    }

    #[test]
    fn labels_are_read_from_sddl() {
        assert!(has_label("S:(ML;OICI;NW;;;LW)", &["NW"], "LW", true));
        assert!(has_label("S:(ML;OICIID;NW;;;LW)", &["NW"], "LW", true), "an inherited label counts");
        assert!(!has_label("S:(ML;;NW;;;LW)", &["NW"], "LW", true), "not inheritable");
        assert!(has_label("S:(ML;;NW;;;LW)", &["NW"], "LW", false));
        assert!(!has_label("S:(ML;OICI;NW;;;ME)", &["NW"], "LW", true));
        assert!(has_label("S:(ML;OICI;NRNW;;;ME)", &["NR"], "ME", true));
        assert!(!has_label("S:(ML;OICI;NW;;;ME)", &["NR"], "ME", true));
        assert!(!has_label("", &["NW"], "LW", false));
        assert!(!has_label("S:", &["NW"], "LW", false));
        assert!(has_label(LOW_WRITABLE, &["NW"], "LW", true));
        assert!(has_label(CLOSED_DIR, &["NR", "NW"], "ME", true));
        assert!(has_label(CLOSED_FILE, &["NR"], "ME", false));
    }

    #[test]
    fn verbatim_paths_become_plain_ones() {
        assert_eq!(plain(Path::new(r"\\?\C:\Users\u\ws")), PathBuf::from(r"C:\Users\u\ws"));
        assert_eq!(plain(Path::new(r"\\?\UNC\server\share\ws")), PathBuf::from(r"\\server\share\ws"));
        assert_eq!(plain(Path::new(r"\\?\Volume{abc}\ws")), PathBuf::from(r"\\?\Volume{abc}\ws"), "no drive letter, nothing to strip");
        assert_eq!(plain(Path::new("/Users/u/ws")), PathBuf::from(if cfg!(windows) { r"\Users\u\ws" } else { "/Users/u/ws" }));
        assert_eq!(under(Path::new("h"), "AppData/Roaming/gnupg"), Path::new("h").join("AppData").join("Roaming").join("gnupg"));
    }

    #[test]
    fn the_launch_arguments_go_back_and_forth() {
        use std::ffi::OsString;
        let a = |v: &[&str]| v.iter().map(OsString::from).collect::<Vec<_>>();
        let (pid, argv) = parse_launch_args(&a(&[LAUNCH_FLAG, "4242", "--", "powershell", "-Command", "echo \"a b\""])).unwrap();
        assert_eq!(pid, 4242);
        assert_eq!(argv, a(&["powershell", "-Command", "echo \"a b\""]));
        assert_eq!(parse_launch_args(&a(&[LAUNCH_FLAG, "4242", "--"])), None, "no program");
        assert_eq!(parse_launch_args(&a(&[LAUNCH_FLAG, "x", "--", "cmd"])), None);
        assert_eq!(parse_launch_args(&a(&[LAUNCH_FLAG, "1", "cmd", "/C"])), None);
        assert_eq!(parse_launch_args(&a(&["--othe", "1", "--", "cmd"])), None);
    }
}
