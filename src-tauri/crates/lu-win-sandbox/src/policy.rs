//! What the sandbox opens and closes, which way it takes, and which folders
//! it may ever change.

/// The two ways to cage a command. Only the Windows box can tell which one
/// carries git, npm, pip, cargo and node (314-SANDBOX.md).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Way {
    /// An app container without capabilities (plus `internetClient` when the
    /// network is allowed). Reads only what is open to app containers
    /// (System32, Program Files) and the two folders it was given.
    AppContainer,
    /// The user's own token at low integrity. Writes only where a low label
    /// allows it; READS EVERYTHING the user may read, keys and tokens included,
    /// and the network cannot be switched off.
    LowIntegrity,
}

impl Way {
    pub const ALL: [Way; 2] = [Way::AppContainer, Way::LowIntegrity];

    pub fn name(self) -> &'static str {
        match self {
            Way::AppContainer => "appcontainer",
            Way::LowIntegrity => "lowintegrity",
        }
    }

    pub fn from_name(s: &str) -> Option<Way> {
        Way::ALL.into_iter().find(|w| w.name().eq_ignore_ascii_case(s.trim()))
    }

    /// Whether the way can take the network away.
    pub fn can_block_network(self) -> bool {
        matches!(self, Way::AppContainer)
    }

    /// Whether the way keeps secret folders closed for reading.
    pub fn closes_secrets(self) -> bool {
        matches!(self, Way::AppContainer)
    }
}

/// Which ways the Windows box has proven with the probe. Both false: this
/// package is unproven, and `decide` refuses everything. The box flips a
/// field only after the whole matrix is green for that way.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Proven {
    pub appcontainer: bool,
    pub low_integrity: bool,
}

pub const PROVEN: Proven = Proven { appcontainer: false, low_integrity: false };

impl Proven {
    pub fn has(self, w: Way) -> bool {
        match w {
            Way::AppContainer => self.appcontainer,
            Way::LowIntegrity => self.low_integrity,
        }
    }
}

/// What the machine says, measured before a run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HostFacts {
    /// From `cmd /c ver` (cmdline::parse_ver); 0 when unknown.
    pub windows_build: u32,
    /// `CreateAppContainerProfile` (or deriving the SID) worked.
    pub appcontainer_profile: bool,
    /// The workspace's volume keeps access lists (NTFS, ReFS; not FAT/exFAT).
    pub workspace_keeps_acls: bool,
}

/// Which way the user (or a test build) wants.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Preference {
    Auto,
    Only(Way),
}

/// Why no way fits. Every one ends in "the command does not run": with the
/// setting on, an unconfined run would be a lie.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The box has not proven the way (or any way, for Auto).
    NotProven,
    /// FAT or exFAT: neither an access entry nor a label sticks.
    NoAcls,
    /// Older than Windows 10 (build 10240), or the build is unknown.
    TooOld,
    /// The app container profile could not be made.
    NoProfile,
    /// The network should be blocked and only the low integrity way is left.
    CannotBlockNetwork,
}

impl Refusal {
    pub fn message(self) -> &'static str {
        match self {
            Refusal::NotProven => "The agent sandbox is not proven on Windows yet.",
            Refusal::NoAcls => "The agent sandbox needs the workspace on an NTFS drive (FAT and exFAT keep no access rules).",
            Refusal::TooOld => "The agent sandbox needs Windows 10 or later.",
            Refusal::NoProfile => "The agent sandbox could not create its app container profile.",
            Refusal::CannotBlockNetwork => "The agent sandbox cannot block the network on this machine. Allow the network in Settings > Agent > Agent Permissions.",
        }
    }
}

pub const MIN_BUILD: u32 = 10_240;

fn usable(w: Way, facts: HostFacts, proven: Proven, block_network: bool) -> Result<Way, Refusal> {
    if !proven.has(w) {
        return Err(Refusal::NotProven);
    }
    if block_network && !w.can_block_network() {
        return Err(Refusal::CannotBlockNetwork);
    }
    if w == Way::AppContainer && !facts.appcontainer_profile {
        return Err(Refusal::NoProfile);
    }
    Ok(w)
}

/// The way for one run. Auto takes the app container when it can (it keeps
/// secrets closed and can block the network), the low integrity way next.
pub fn decide(pref: Preference, facts: HostFacts, proven: Proven, block_network: bool) -> Result<Way, Refusal> {
    if facts.windows_build < MIN_BUILD {
        return Err(Refusal::TooOld);
    }
    if !facts.workspace_keeps_acls {
        return Err(Refusal::NoAcls);
    }
    match pref {
        Preference::Only(w) => usable(w, facts, proven, block_network),
        Preference::Auto => {
            let first = usable(Way::AppContainer, facts, proven, block_network);
            first.or_else(|e| usable(Way::LowIntegrity, facts, proven, block_network).map_err(|e2| {
                // Name the reason that matters most to the user.
                if e == Refusal::NotProven { e2 } else { e }
            }))
        }
    }
}

// ─── What is open and what is closed ───

/// What a probe row expects.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Expect {
    Open,
    Blocked,
    /// Only the box can tell (tools reading the user's profile, loopback in an
    /// app container).
    Unknown,
}

/// The policy of a cage, as the probe checks it. `None` is the job alone
/// (no cage), the baseline of the probe.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rules {
    pub write_workspace: Expect,
    pub write_temp: Expect,
    /// The user's Desktop, LU's data folder: anything outside the two folders.
    pub write_elsewhere: Expect,
    pub read_system: Expect,
    /// .ssh, browser profiles, credential stores.
    pub read_secrets: Expect,
    pub internet: Expect,
    pub loopback: Expect,
    /// Start a process outside the job through WMI.
    pub escape_wmi: Expect,
}

pub fn rules(way: Option<Way>, network: bool) -> Rules {
    use Expect::*;
    match way {
        None => Rules {
            write_workspace: Open,
            write_temp: Open,
            write_elsewhere: Open,
            read_system: Open,
            read_secrets: Open,
            internet: Open,
            loopback: Open,
            escape_wmi: Open,
        },
        Some(Way::AppContainer) => Rules {
            write_workspace: Open,
            write_temp: Open,
            write_elsewhere: Blocked,
            read_system: Open,
            read_secrets: Blocked,
            internet: if network { Open } else { Blocked },
            loopback: Unknown,
            escape_wmi: Blocked,
        },
        Some(Way::LowIntegrity) => Rules {
            write_workspace: Open,
            write_temp: Open,
            write_elsewhere: Blocked,
            read_system: Open,
            // Known and documented: low integrity does not close reading.
            read_secrets: Open,
            internet: Open,
            loopback: Open,
            escape_wmi: Unknown,
        },
    }
}

// ─── Which folders may be changed ───

/// Folders under the user profile that hold keys, tokens, passwords or
/// browser data on Windows. The sandbox NEVER changes their access lists (no
/// deny entries: that would be a lasting change to the user's data). They are
/// used to refuse a workspace that is one of them or holds one of them, and
/// by the probe to check that they stay closed.
pub const WIN_HOME_SECRETS: &[&str] = &[
    ".ssh",
    ".aws",
    ".azure",
    ".kube",
    ".docker",
    ".gnupg",
    ".git-credentials",
    ".npmrc",
    ".pypirc",
    "_netrc",
    ".netrc",
    ".huggingface",
    ".cache\\huggingface",
    "AppData\\Roaming\\gnupg",
    "AppData\\Roaming\\Microsoft\\Credentials",
    "AppData\\Local\\Microsoft\\Credentials",
    "AppData\\Roaming\\Microsoft\\Protect",
    "AppData\\Roaming\\Microsoft\\Crypto",
    "AppData\\Roaming\\Microsoft\\SystemCertificates",
    "AppData\\Local\\Microsoft\\Vault",
    "AppData\\Roaming\\GitHub CLI",
    "AppData\\Roaming\\gcloud",
    "AppData\\Roaming\\1Password",
    "AppData\\Local\\1Password",
    "AppData\\Roaming\\Bitwarden",
    "AppData\\Local\\Google\\Chrome\\User Data",
    "AppData\\Local\\Microsoft\\Edge\\User Data",
    "AppData\\Local\\BraveSoftware",
    "AppData\\Local\\Vivaldi\\User Data",
    "AppData\\Roaming\\Mozilla",
    "AppData\\Roaming\\Thunderbird",
    "AppData\\Roaming\\Locally Uncensored",
    "AppData\\Local\\lu-labs\\stores",
];

/// A Windows path, normalised for comparing: `\` only, lower case, without
/// the `\\?\` prefix and without a trailing `\` (except after `c:`).
pub fn norm(p: &str) -> String {
    let mut s = p.replace('/', "\\");
    if let Some(rest) = s.strip_prefix("\\\\?\\UNC\\") {
        s = format!("\\\\{rest}");
    } else if let Some(rest) = s.strip_prefix("\\\\?\\") {
        s = rest.to_string();
    }
    let mut s = s.to_lowercase();
    while s.ends_with('\\') && !(s.len() == 3 && s.as_bytes()[1] == b':') {
        s.pop();
    }
    if s.len() == 2 && s.as_bytes()[1] == b':' {
        s.push('\\');
    }
    s
}

/// A path without the `\\?\` prefix `canonicalize` puts in front of a drive
/// path, case kept. UNC and device paths come back as they were.
pub fn plain_path(p: &str) -> String {
    match p.strip_prefix("\\\\?\\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.to_string(),
        _ => p.to_string(),
    }
}

/// `child` is `parent` or below it (both normalised by [`norm`]).
pub fn is_within(child: &str, parent: &str) -> bool {
    let (c, p) = (norm(child), norm(parent));
    if c == p {
        return true;
    }
    let p = if p.ends_with('\\') { p } else { format!("{p}\\") };
    c.starts_with(&p)
}

fn is_drive_path(n: &str) -> bool {
    let b = n.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\'
}

/// The places a fence must never change, besides the secrets.
#[derive(Clone, Debug, Default)]
pub struct Forbidden {
    /// `%USERPROFILE%`.
    pub home: String,
    /// `%SystemRoot%`, `%ProgramFiles%`, `%ProgramFiles(x86)%`, `%ProgramData%`.
    pub system: Vec<String>,
    /// LU's folders with keys, tokens, the remote seal and its config: the
    /// stores, the Tauri app data folder, the config folder. Treated like a
    /// secret: never changed, nor a folder inside or above one. NOT the whole
    /// data folder (`%LOCALAPPDATA%\lu-labs`): the sandbox's own temp folder
    /// lives there, beside the stores.
    pub lu: Vec<String>,
}

/// Whether the sandbox may add its entry or label to `target`.
///
/// Refused: anything but a local drive path; a drive root; the user's profile
/// or a folder above it; a system folder or one below it; a secret folder or
/// one of LU's secret folders, a folder inside one, or a folder that holds one
/// (an entry inherited from there would open the secret).
pub fn may_change_acl(target: &str, f: &Forbidden) -> Result<(), String> {
    let t = norm(target);
    if !is_drive_path(&t) {
        return Err(format!("{target} is not a folder on a local drive"));
    }
    if t.len() <= 3 {
        return Err(format!("{target} is a drive root"));
    }
    if !f.home.is_empty() && is_within(&f.home, &t) {
        return Err(format!("{target} is the user's profile folder or a folder above it"));
    }
    for s in &f.system {
        if !s.is_empty() && (is_within(&t, s) || is_within(s, &t)) {
            return Err(format!("{target} is a system folder"));
        }
    }
    for s in &f.lu {
        if !s.is_empty() && (is_within(&t, s) || is_within(s, &t)) {
            return Err(format!("{target} holds or is inside one of LU's key, token or config folders"));
        }
    }
    if !f.home.is_empty() {
        for rel in WIN_HOME_SECRETS {
            let secret = format!("{}\\{}", f.home.trim_end_matches('\\'), rel);
            if is_within(&t, &secret) || is_within(&secret, &t) {
                return Err(format!("{target} holds or is inside a folder with keys or tokens"));
            }
        }
    }
    Ok(())
}

/// The name of LU's app container profile. Fixed per app identifier, so the
/// same profile (and SID) is reused; test builds with their own identifier get
/// their own. At most 64 characters of letters, digits, `.` and `-`.
pub fn profile_name(app_id: &str) -> String {
    let mut id: String = app_id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '-' }).collect();
    if id.is_empty() {
        id.push_str("default");
    }
    let mut name = format!("LU.AgentSandbox.{id}");
    name.truncate(64);
    name
}

/// A reparse point (junction, symlink, mount point) is never fenced: a
/// junction named like a project could lead into `.ssh`. `attrs` is
/// `GetFileAttributesW` of the path itself, not of its target.
pub fn is_reparse_point(attrs: u32) -> bool {
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(test)]
mod tests {
    use super::*;

    const WIN11: HostFacts = HostFacts { windows_build: 22631, appcontainer_profile: true, workspace_keeps_acls: true };
    const BOTH: Proven = Proven { appcontainer: true, low_integrity: true };
    const LOW_ONLY: Proven = Proven { appcontainer: false, low_integrity: true };

    #[test]
    fn nothing_is_proven_yet_so_everything_is_refused() {
        assert_eq!(PROVEN, Proven { appcontainer: false, low_integrity: false });
        assert_eq!(decide(Preference::Auto, WIN11, PROVEN, false), Err(Refusal::NotProven));
        for w in Way::ALL {
            assert_eq!(decide(Preference::Only(w), WIN11, PROVEN, false), Err(Refusal::NotProven));
        }
    }

    #[test]
    fn auto_takes_the_app_container_first() {
        assert_eq!(decide(Preference::Auto, WIN11, BOTH, false), Ok(Way::AppContainer));
        assert_eq!(decide(Preference::Auto, WIN11, BOTH, true), Ok(Way::AppContainer));
        let no_profile = HostFacts { appcontainer_profile: false, ..WIN11 };
        assert_eq!(decide(Preference::Auto, no_profile, BOTH, false), Ok(Way::LowIntegrity));
        assert_eq!(decide(Preference::Auto, WIN11, LOW_ONLY, false), Ok(Way::LowIntegrity));
    }

    #[test]
    fn only_the_app_container_can_block_the_network() {
        assert!(Way::AppContainer.can_block_network());
        assert!(!Way::LowIntegrity.can_block_network());
        assert_eq!(decide(Preference::Auto, WIN11, LOW_ONLY, true), Err(Refusal::CannotBlockNetwork));
        assert_eq!(decide(Preference::Only(Way::LowIntegrity), WIN11, BOTH, true), Err(Refusal::CannotBlockNetwork));
        let no_profile = HostFacts { appcontainer_profile: false, ..WIN11 };
        assert_eq!(decide(Preference::Auto, no_profile, BOTH, true), Err(Refusal::NoProfile));
    }

    #[test]
    fn old_windows_and_fat_drives_are_refused_before_anything_else() {
        assert_eq!(decide(Preference::Auto, HostFacts { windows_build: 9600, ..WIN11 }, BOTH, false), Err(Refusal::TooOld));
        assert_eq!(decide(Preference::Auto, HostFacts { windows_build: 0, ..WIN11 }, BOTH, false), Err(Refusal::TooOld));
        assert_eq!(decide(Preference::Auto, HostFacts { workspace_keeps_acls: false, ..WIN11 }, BOTH, false), Err(Refusal::NoAcls));
        for r in [Refusal::NotProven, Refusal::NoAcls, Refusal::TooOld, Refusal::NoProfile, Refusal::CannotBlockNetwork] {
            assert!(r.message().starts_with("The agent sandbox"));
        }
    }

    #[test]
    fn the_rules_say_what_each_way_closes() {
        let ac = rules(Some(Way::AppContainer), false);
        assert_eq!(ac.write_elsewhere, Expect::Blocked);
        assert_eq!(ac.read_secrets, Expect::Blocked);
        assert_eq!(ac.internet, Expect::Blocked);
        assert_eq!(rules(Some(Way::AppContainer), true).internet, Expect::Open);
        let low = rules(Some(Way::LowIntegrity), false);
        assert_eq!(low.write_elsewhere, Expect::Blocked);
        assert_eq!(low.read_secrets, Expect::Open, "low integrity leaves secrets readable");
        assert_eq!(low.internet, Expect::Open, "and cannot block the network");
        assert!(!Way::LowIntegrity.closes_secrets());
        let none = rules(None, false);
        assert_eq!(none.write_elsewhere, Expect::Open);
        for w in Way::ALL {
            let r = rules(Some(w), true);
            assert_eq!((r.write_workspace, r.write_temp, r.read_system), (Expect::Open, Expect::Open, Expect::Open));
        }
    }

    #[test]
    fn way_names_round_trip() {
        for w in Way::ALL {
            assert_eq!(Way::from_name(w.name()), Some(w));
        }
        assert_eq!(Way::from_name(" AppContainer "), Some(Way::AppContainer));
        assert_eq!(Way::from_name("none"), None);
    }

    #[test]
    fn the_verbatim_prefix_comes_off_drive_paths_only() {
        assert_eq!(plain_path(r"\\?\C:\Users\U\Code"), r"C:\Users\U\Code");
        assert_eq!(plain_path(r"\\?\UNC\server\share"), r"\\?\UNC\server\share");
        assert_eq!(plain_path(r"D:\x"), r"D:\x");
    }

    #[test]
    fn paths_are_normalised_for_comparing() {
        assert_eq!(norm(r"\\?\C:\Users\U\Code\"), r"c:\users\u\code");
        assert_eq!(norm("C:/Users/u"), r"c:\users\u");
        assert_eq!(norm(r"C:\"), r"c:\");
        assert_eq!(norm("C:"), r"c:\");
        assert_eq!(norm(r"\\?\UNC\server\share\x"), r"\\server\share\x");
        assert!(is_within(r"C:\Users\u\code\app", r"c:\users\U"));
        assert!(is_within(r"C:\Users\u", r"C:\Users\u\"));
        assert!(!is_within(r"C:\Users\u2", r"C:\Users\u"));
        assert!(is_within(r"C:\x", r"C:\"));
    }

    fn forbidden() -> Forbidden {
        Forbidden {
            home: r"C:\Users\u".into(),
            system: vec![r"C:\Windows".into(), r"C:\Program Files".into(), r"C:\Program Files (x86)".into(), r"C:\ProgramData".into()],
            lu: vec![
                r"C:\Users\u\AppData\Local\lu-labs\stores".into(),
                r"C:\Users\u\AppData\Roaming\com.purpledoubled.locally-uncensored".into(),
                r"C:\Users\u\AppData\Roaming\locally-uncensored".into(),
            ],
        }
    }

    #[test]
    fn a_project_folder_and_the_sandbox_temp_may_be_changed() {
        let f = forbidden();
        assert_eq!(may_change_acl(r"C:\Users\u\code\app", &f), Ok(()));
        assert_eq!(may_change_acl(r"\\?\D:\work\app", &f), Ok(()));
        assert_eq!(may_change_acl(r"C:\Users\u\AppData\Local\Temp\lu-sbx-probe-314\ws", &f), Ok(()));
        // LU's own sandbox temp and the default agent workspace sit beside the stores.
        assert_eq!(may_change_acl(r"C:\Users\u\AppData\Local\lu-labs\agent-sandbox\tmp", &f), Ok(()));
        assert_eq!(may_change_acl(r"C:\Users\u\agent-workspace\chat1", &f), Ok(()));
    }

    #[test]
    fn roots_profiles_system_and_lu_folders_are_never_changed() {
        let f = forbidden();
        for bad in [
            r"C:\",
            "D:",
            r"C:\Users",
            r"C:\Users\u",
            r"C:\Users\U\",
            r"C:\Windows\Temp\x",
            r"C:\Program Files\Git",
            r"C:\ProgramData\x",
            r"C:\Users\u\AppData\Local\lu-labs",
            r"C:\Users\u\AppData\Local\lu-labs\stores\x",
            r"C:\Users\u\AppData\Roaming\com.purpledoubled.locally-uncensored",
            r"C:\Users\u\AppData\Roaming\Locally Uncensored",
            r"\\server\share\x",
            r"\\?\UNC\server\share\x",
            "relative\\dir",
        ] {
            assert!(may_change_acl(bad, &f).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn a_folder_with_secrets_inside_or_around_it_is_never_changed() {
        let f = forbidden();
        for bad in [
            r"C:\Users\u\.ssh",
            r"C:\Users\u\.ssh\keys",
            r"C:\Users\u\AppData",
            r"C:\Users\u\AppData\Roaming",
            r"C:\Users\u\AppData\Roaming\Microsoft",
            r"C:\Users\u\AppData\Local\Google\Chrome",
            r"C:\Users\u\.cache",
        ] {
            assert!(may_change_acl(bad, &f).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn the_profile_name_is_fixed_short_and_clean() {
        assert_eq!(profile_name("com.purpledoubled.locally-uncensored"), "LU.AgentSandbox.com.purpledoubled.locally-uncensored");
        assert_eq!(profile_name("a b/c"), "LU.AgentSandbox.a-b-c");
        assert_eq!(profile_name(""), "LU.AgentSandbox.default");
        let long = profile_name(&"x".repeat(200));
        assert_eq!(long.len(), 64);
        assert!(long.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-'));
    }

    #[test]
    fn reparse_points_are_recognised() {
        assert!(is_reparse_point(0x410));
        assert!(!is_reparse_point(0x10));
    }
}
