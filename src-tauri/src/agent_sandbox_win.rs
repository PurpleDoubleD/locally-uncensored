//! The agent sandbox on Windows (3.1.7).
//!
//! macOS has Seatbelt and Linux has bubblewrap: one program in front of the
//! command and a profile. Windows has no such program, so LU is its own:
//! the confined command starts as `LU.exe --lu-agent-sandbox <pid> -- program
//! args`, and that copy of LU (the launcher):
//!
//! 1. puts itself into a new Job Object that ends every process in it when
//!    its last handle closes (`KILL_ON_JOB_CLOSE`), with the clipboard, the
//!    desktop switch, window handles of other programs, system settings and
//!    logoff closed (UI restrictions). Everything started from here on is in
//!    the job and cannot leave it. Stop and the timeout end the launcher, and
//!    with it the whole tree; so does the end of LU (the launcher watches its
//!    parent).
//! 2. makes the command's token: a restricted copy of its own (all the
//!    user's groups and the RESTRICTED group as the second list, no
//!    privilege but the one to walk into a folder) at Low integrity. Windows lets a Low process write only
//!    into objects labeled Low ("no write up"): files, folders and registry
//!    keys of the user carry the Medium label and stay closed for writing.
//!    The Credential Manager (where LU keeps provider keys and the cloud
//!    session, and Git its passwords) answers no restricted token.
//! 3. starts itself once more under that token (`--lu-agent-sandbox-run`,
//!    the same command line otherwise), and that second stage starts the
//!    program the way LU always does, so program lookup and quoting stay
//!    those of Rust's standard library.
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

/// The first argument of the launcher's second stage.
pub const STAGE2_FLAG: &str = "--lu-agent-sandbox-run";

/// The launcher's own command line with its flag swapped for the second
/// stage's: LU built it once with the quoting of Rust's standard library, and
/// taking it as it is spares quoting it a second time.
pub fn stage2_line(launcher_line: &str) -> Option<String> {
    let flag = format!(" {LAUNCH_FLAG} ");
    let at = launcher_line.find(&flag)?;
    Some(format!("{} {STAGE2_FLAG} {}", &launcher_line[..at], &launcher_line[at + flag.len()..]))
}

#[cfg(windows)]
pub use imp::*;

#[cfg(windows)]
mod imp {
    use super::{
        has_label, plain, plain_fence, plan, stage2_line, Plan, CLOSED_DIR, CLOSED_FILE, LAUNCH_FLAG, LOW_WRITABLE,
        NO_NETWORK_BLOCK, STAGE2_FLAG,
    };
    use crate::agent_sandbox::{fence_for, rewrap, sandbox_env, Confined, Fence, Setting};
    use std::collections::HashSet;
    use std::ffi::{OsStr, OsString};
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::ptr::{null, null_mut};
    use std::sync::Mutex;
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertSidToStringSidW,
        ConvertStringSecurityDescriptorToSecurityDescriptorW,
        ConvertStringSidToSidW, GetNamedSecurityInfoW, SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        CreateRestrictedToken, GetLengthSid, GetSecurityDescriptorDacl, GetSecurityDescriptorSacl, GetSidSubAuthority,
        GetSidSubAuthorityCount, GetTokenInformation, IsTokenRestricted, SetTokenInformation, TokenGroups,
        TokenDefaultDacl, TokenIntegrityLevel, TokenUser, ACL, DISABLE_MAX_PRIVILEGE, LABEL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
        PSID, SID_AND_ATTRIBUTES, TOKEN_ADJUST_DEFAULT, TOKEN_ASSIGN_PRIMARY,
        TOKEN_DEFAULT_DACL, TOKEN_DUPLICATE, TOKEN_GROUPS, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Environment::GetCommandLineW;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicUIRestrictions, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_BASIC_UI_RESTRICTIONS, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_UILIMIT_DESKTOP,
        JOB_OBJECT_UILIMIT_DISPLAYSETTINGS, JOB_OBJECT_UILIMIT_EXITWINDOWS, JOB_OBJECT_UILIMIT_HANDLES,
        JOB_OBJECT_UILIMIT_NONE, JOB_OBJECT_UILIMIT_READCLIPBOARD, JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS,
        JOB_OBJECT_UILIMIT_WRITECLIPBOARD,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, OpenProcess, OpenProcessToken, WaitForSingleObject,
        CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, INFINITE, PROCESS_INFORMATION, PROCESS_SYNCHRONIZE,
        STARTF_USESTDHANDLES, STARTUPINFOW,
    };

    /// `SE_GROUP_INTEGRITY` (winnt.h), here so no further windows-sys
    /// feature is needed for one number.
    const SE_GROUP_INTEGRITY: u32 = 0x20;
    /// `SE_GROUP_USE_FOR_DENY_ONLY` (winnt.h), the same.
    const SE_GROUP_USE_FOR_DENY_ONLY: u32 = 0x10;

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

    /// The token for the command: a restricted copy of this process's token
    /// (the user and every group as the second list too, plus RESTRICTED),
    /// without privileges except the one to walk into a folder, at Low
    /// integrity. Windows' Credential Manager
    /// answers no restricted token, and a Low one writes only where the
    /// label allows it.
    ///
    /// # Safety
    /// Plain Win32 calls; every handle and buffer is owned here.
    unsafe fn sandbox_token() -> Result<HANDLE, String> {
        let mut token: HANDLE = null_mut();
        if OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT,
            &mut token,
        ) == 0
        {
            return Err(format!("cannot open the token: {}", last_error()));
        }
        let r = restrict(token);
        CloseHandle(token);
        let restricted = r?;
        if let Err(e) = set_low(restricted) {
            CloseHandle(restricted);
            return Err(e);
        }
        if integrity_rid(restricted) != Some(LOW_RID) {
            CloseHandle(restricted);
            return Err("the token did not take the Low integrity level".into());
        }
        Ok(restricted)
    }

    unsafe fn token_info(token: HANDLE, class: i32) -> Result<Vec<u64>, String> {
        let mut need = 0u32;
        GetTokenInformation(token, class, null_mut(), 0, &mut need);
        if need == 0 {
            return Err(format!("cannot read the token: {}", last_error()));
        }
        // u64 for the alignment of the structures inside.
        let mut buf = vec![0u64; (need as usize).div_ceil(8)];
        if GetTokenInformation(token, class, buf.as_mut_ptr() as *mut _, need, &mut need) == 0 {
            return Err(format!("cannot read the token: {}", last_error()));
        }
        Ok(buf)
    }

    unsafe fn restrict(token: HANDLE) -> Result<HANDLE, String> {
        let user = token_info(token, TokenUser)?;
        let groups = token_info(token, TokenGroups)?;
        let sid = |text: &str| {
            let w = wide(OsStr::new(text));
            let mut p: PSID = null_mut();
            ConvertStringSidToSidW(w.as_ptr(), &mut p);
            p
        };
        let restricted_sid = sid("S-1-5-12");
        if restricted_sid.is_null() {
            return Err(format!("cannot build a SID: {}", last_error()));
        }
        let mut allow: Vec<SID_AND_ATTRIBUTES> =
            vec![SID_AND_ATTRIBUTES { Sid: (*(user.as_ptr() as *const TOKEN_USER)).User.Sid, Attributes: 0 }];
        let g = groups.as_ptr() as *const TOKEN_GROUPS;
        let list = std::ptr::addr_of!((*g).Groups) as *const SID_AND_ATTRIBUTES;
        for i in 0..(*g).GroupCount as usize {
            let e = *list.add(i);
            // The integrity label is no group, a deny-only one grants nothing.
            if e.Attributes & (SE_GROUP_INTEGRITY | SE_GROUP_USE_FOR_DENY_ONLY) != 0 {
                continue;
            }
            allow.push(SID_AND_ATTRIBUTES { Sid: e.Sid, Attributes: 0 });
        }
        allow.push(SID_AND_ATTRIBUTES { Sid: restricted_sid, Attributes: 0 });
        let mut out: HANDLE = null_mut();
        let ok = CreateRestrictedToken(
            token,
            DISABLE_MAX_PRIVILEGE,
            0,
            null(),
            0,
            null(),
            allow.len() as u32,
            allow.as_ptr(),
            &mut out,
        );
        let e = last_error();
        LocalFree(restricted_sid as _);
        if ok == 0 {
            return Err(format!("cannot restrict the token: {e}"));
        }
        if let Err(e) = own_objects_open(out, (*(user.as_ptr() as *const TOKEN_USER)).User.Sid) {
            CloseHandle(out);
            return Err(e);
        }
        Ok(out)
    }

    /// The default DACL of the command's token: what the command creates
    /// (its own threads, sections, pipes) is open to the user, SYSTEM and
    /// RESTRICTED, so the second access check of a restricted token passes
    /// on the command's own objects. Chromium does the same.
    unsafe fn own_objects_open(token: HANDLE, user: PSID) -> Result<(), String> {
        let mut text: windows_sys::core::PWSTR = null_mut();
        if ConvertSidToStringSidW(user, &mut text) == 0 {
            return Err(format!("cannot read the user SID: {}", last_error()));
        }
        let mut n = 0usize;
        while *text.add(n) != 0 {
            n += 1;
        }
        let user_text = String::from_utf16_lossy(std::slice::from_raw_parts(text, n));
        LocalFree(text as _);
        let sddl = wide(OsStr::new(&format!("D:(A;;GA;;;SY)(A;;GA;;;{user_text})(A;;GA;;;RC)")));
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut sd, null_mut()) == 0 {
            return Err(format!("cannot build the default DACL: {}", last_error()));
        }
        let (mut present, mut defaulted) = (0, 0);
        let mut dacl: *mut ACL = null_mut();
        let got = GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted) != 0 && present != 0;
        let ok = got && {
            let d = TOKEN_DEFAULT_DACL { DefaultDacl: dacl };
            SetTokenInformation(token, TokenDefaultDacl, &d as *const _ as *const _, std::mem::size_of::<TOKEN_DEFAULT_DACL>() as u32)
                != 0
        };
        let e = last_error();
        LocalFree(sd as _);
        if !ok {
            return Err(format!("cannot set the default DACL: {e}"));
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

    /// End this launcher (and with it the job) when `parent` ends: the
    /// command must not outlive LU.
    fn watch_parent(parent: u32) -> Result<(), String> {
        // SAFETY: the handle is owned by the thread, which waits on it.
        let h = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, parent) };
        if h.is_null() {
            return Err(format!("cannot watch LU (process {parent}): {}", last_error()));
        }
        let h = h as usize;
        std::thread::spawn(move || {
            // SAFETY: see above.
            unsafe {
                WaitForSingleObject(h as HANDLE, INFINITE);
            }
            std::process::exit(1);
        });
        Ok(())
    }

    /// The exit status of a process whose DLLs could not start: what a
    /// token that may not open its window station or desktop ends with.
    const STATUS_DLL_INIT_FAILED: u32 = 0xC000_0142;

    /// How the launcher starts its second stage: the program and the whole
    /// command line, plus orders through the environment in a test build.
    struct Stage2 {
        app: PathBuf,
        command_line: String,
        env: Option<(&'static str, String)>,
    }

    /// The launcher: job and token, then the second stage under that token,
    /// which starts the program. Returns the program's exit code.
    fn run_launcher(parent: u32, stage2: Stage2) -> i32 {
        let fail = |why: String| {
            eprintln!("[LU sandbox] The agent sandbox could not start this command: {why}");
            1
        };
        if let Err(e) = watch_parent(parent) {
            return fail(e);
        }
        let (_job, ui_limits) = match job_for_self() {
            Ok(j) => j,
            Err(e) => return fail(e),
        };
        // SAFETY: see sandbox_token.
        let token = match unsafe { sandbox_token() } {
            Ok(t) => t,
            Err(e) => return fail(e),
        };
        if std::env::var_os(REPORT_ENV).is_some() {
            eprintln!(
                "[LU sandbox] job: kill on close, ui limits: {}",
                if ui_limits { "on" } else { "off (LU runs inside a job of its own)" }
            );
        }
        if let Some((k, v)) = &stage2.env {
            std::env::set_var(k, v);
        }
        // SAFETY: the token is owned; the structures live across the call;
        // the command line buffer is writable as CreateProcessAsUserW wants.
        let code = unsafe {
            use std::os::windows::io::AsRawHandle;
            let mut si: STARTUPINFOW = std::mem::zeroed();
            si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = std::io::stdin().as_raw_handle() as HANDLE;
            si.hStdOutput = std::io::stdout().as_raw_handle() as HANDLE;
            si.hStdError = std::io::stderr().as_raw_handle() as HANDLE;
            let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
            let app = wide(stage2.app.as_os_str());
            let mut line = wide(OsStr::new(&stage2.command_line));
            let ok = CreateProcessAsUserW(
                token,
                app.as_ptr(),
                line.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                null(),
                null(),
                &si,
                &mut pi,
            );
            let e = last_error();
            CloseHandle(token);
            if ok == 0 {
                return fail(format!("cannot start the confined stage: {e}"));
            }
            CloseHandle(pi.hThread);
            WaitForSingleObject(pi.hProcess, INFINITE);
            let mut code: u32 = 1;
            GetExitCodeProcess(pi.hProcess, &mut code);
            CloseHandle(pi.hProcess);
            if code == STATUS_DLL_INIT_FAILED {
                return fail("Windows did not let the confined stage start (0xC0000142)".into());
            }
            code as i32
        };
        code
        // The job handle closes when this process ends, and the job takes
        // everything the program left running with it.
    }

    /// The second stage, already restricted, Low and in the job: start the
    /// program and hand its exit code back.
    fn run_stage2(argv: Vec<OsString>) -> i32 {
        let fail = |why: String| {
            eprintln!("[LU sandbox] The agent sandbox could not start this command: {why}");
            1
        };
        let Some((program, args)) = argv.split_first() else {
            return fail("no program".into());
        };
        let low = own_integrity_rid() == Some(LOW_RID);
        // SAFETY: a pseudo handle and an owned token handle.
        let restricted = unsafe {
            let mut token: HANDLE = null_mut();
            let r = OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) != 0 && IsTokenRestricted(token) != 0;
            if !token.is_null() {
                CloseHandle(token);
            }
            r
        };
        if !low || !restricted {
            return fail("the second stage did not run confined".into());
        }
        if std::env::var_os(REPORT_ENV).is_some() {
            std::env::remove_var(REPORT_ENV);
            eprintln!("[LU sandbox] integrity: low, restricted token: yes");
        }
        let mut cmd = crate::process_util::hidden_command(program);
        cmd.args(args);
        match cmd.status() {
            Ok(status) => status.code().unwrap_or(1),
            Err(e) => fail(format!("{}: {}", program.to_string_lossy(), crate::os_error::english(&e))),
        }
    }

    /// The start of LU.exe: `Some(exit code)` when it was started as the
    /// launcher or its second stage, None for a normal start.
    pub fn launcher_main() -> Option<i32> {
        let args: Vec<OsString> = std::env::args_os().skip(1).collect();
        let first = args.first()?.clone();
        if first == OsStr::new(STAGE2_FLAG) {
            let mut as_launch = args.clone();
            as_launch[0] = LAUNCH_FLAG.into();
            return Some(match super::parse_launch_args(&as_launch) {
                Some((_, argv)) => run_stage2(argv),
                None => 2,
            });
        }
        if first != OsStr::new(LAUNCH_FLAG) {
            return None;
        }
        Some(match super::parse_launch_args(&args) {
            Some((parent, _)) => {
                // SAFETY: GetCommandLineW returns this process's command line,
                // NUL terminated, valid for its life.
                let line = unsafe {
                    let p = GetCommandLineW();
                    let mut n = 0usize;
                    while *p.add(n) != 0 {
                        n += 1;
                    }
                    String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
                };
                let (Some(command_line), Ok(app)) = (stage2_line(&line), std::env::current_exe()) else {
                    eprintln!("[LU sandbox] The agent sandbox could not read its own command line.");
                    return Some(1);
                };
                run_launcher(parent, Stage2 { app, command_line, env: None })
            }
            None => {
                eprintln!("[LU sandbox] usage: {LAUNCH_FLAG} <pid> -- program [args]");
                2
            }
        })
    }

    /// The test build's orders for the second stage.
    pub const TEST_STAGE2_ENV: &str = "LU_AGENT_SANDBOX_TEST_STAGE2";

    /// The test build's launcher and second stage (`launcher_entry`):
    /// `Some(exit code)` when this test binary was started as one.
    pub fn test_launcher_main() -> Option<i32> {
        if let Ok(spec) = std::env::var(TEST_STAGE2_ENV) {
            std::env::remove_var(TEST_STAGE2_ENV);
            let argv: Vec<String> = serde_json::from_str(&spec).ok()?;
            return Some(run_stage2(argv.into_iter().map(OsString::from).collect()));
        }
        let spec = std::env::var(TEST_LAUNCH_ENV).ok()?;
        std::env::remove_var(TEST_LAUNCH_ENV);
        let (parent, argv): (u32, Vec<String>) = serde_json::from_str(&spec).ok()?;
        let app = std::env::current_exe().ok()?;
        let command_line = format!("\"{}\" launcher_entry --nocapture --test-threads=1 -q", app.display());
        let env = Some((TEST_STAGE2_ENV, serde_json::to_string(&argv).ok()?));
        Some(run_launcher(parent, Stage2 { app, command_line, env }))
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
        /// `the_credential_manager_is_closed`; a plain pass otherwise.
        #[test]
        fn cred_probe_entry() {
            if let Ok(user) = std::env::var(CRED_PROBE_ENV) {
                let read = || match keyring::Entry::new(CRED_PROBE_SERVICE, &user).and_then(|e| e.get_password()) {
                    Ok(p) => format!("read:{p}"),
                    Err(e) => format!("failed:{e}"),
                };
                println!("probe-{}", read());
                std::process::exit(0);
            }
        }

        const CRED_PROBE_ENV: &str = "LU_SANDBOX_CRED_PROBE";
        const CRED_PROBE_SERVICE: &str = "lu-agent-sandbox-test";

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
            for l in err.lines().filter(|l| l.starts_with("[LU sandbox]")) {
                println!("{l}");
            }
            assert!(err.contains("[LU sandbox] job: kill on close"), "{err}");
            assert!(err.contains("[LU sandbox] integrity: low, restricted token: yes"), "{err}");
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

        #[test]
        fn the_credential_manager_is_closed() {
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
            assert!(!text.contains("cred-secret"), "the sandbox read a password from the Credential Manager: {text}");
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
    fn the_second_stage_gets_the_launcher_s_line_with_its_own_flag() {
        let line = r#""C:\Program Files\LU\lu.exe" --lu-agent-sandbox 4242 -- powershell -Command "echo \"a b\" --lu-agent-sandbox x""#;
        assert_eq!(
            stage2_line(line).unwrap(),
            r#""C:\Program Files\LU\lu.exe" --lu-agent-sandbox-run 4242 -- powershell -Command "echo \"a b\" --lu-agent-sandbox x""#,
            "only the first flag, the program's own text stays"
        );
        assert_eq!(stage2_line(r#""lu.exe" --other 1 -- cmd"#), None);
        let (pid, argv) = parse_launch_args(&[LAUNCH_FLAG.into(), "7".into(), "--".into(), "cmd".into()]).unwrap();
        assert_eq!((pid, argv.len()), (7, 1));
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
