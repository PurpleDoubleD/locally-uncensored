//! SIDs, SDDL texts and the journal of access list changes.
//!
//! Everything here is text, so it is tested on every system. The Windows
//! calls in `win::acl` turn these texts into security descriptors and back;
//! the probe compares the SDDL of a folder before and after a run to prove
//! that nothing stayed behind.

/// The low mandatory level. A process at this level may not write to anything
/// labelled higher (and an object without a label counts as medium).
pub const LOW_INTEGRITY_SID: &str = "S-1-16-4096";
/// The medium level, the default of a user's processes and files.
pub const MEDIUM_INTEGRITY_SID: &str = "S-1-16-8192";
/// The `internetClient` capability: outbound connections to the internet.
pub const INTERNET_CLIENT_SID: &str = "S-1-15-3-1";
/// ALL APPLICATION PACKAGES: every app container. System32 and Program Files
/// grant it read and execute, the user's profile does not.
pub const ALL_APP_PACKAGES_SID: &str = "S-1-15-2-1";

/// The low label for a folder, inherited by files (OI) and folders (CI) below
/// it: `NW`, no write up. Low processes may write here and below.
pub const LOW_LABEL_SDDL: &str = "S:(ML;OICI;NW;;;LW)";

/// The "Modify" right of the Explorer dialog (icacls `M`): read, write,
/// execute, delete. Without WRITE_DAC and WRITE_OWNER, so the container cannot
/// hand the folder on.
pub const MODIFY_MASK: u32 = 0x0013_01bf;

/// The access entry that opens a folder to an app container, as SDDL. The
/// code sets it through `SetEntriesInAclW` with the same mask and
/// inheritance; this text is what `icacls` and the probe show.
pub fn grant_ace_sddl(sid: &str) -> String {
    format!("(A;OICI;0x{MODIFY_MASK:x};;;{sid})")
}

/// `S-1-<authority>-<sub>...` with numbers only.
pub fn is_sid_text(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("S-1-") else { return false };
    let parts: Vec<&str> = rest.split('-').collect();
    parts.len() >= 2 && parts.iter().all(|p| !p.is_empty() && p.len() <= 10 && p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u64>().is_ok_and(|n| n <= u32::MAX as u64))
}

/// An app container SID: `S-1-15-2-` and seven sub authorities (a hash of
/// the container's name). `S-1-15-2-1` (all packages) is not one.
pub fn is_appcontainer_sid(s: &str) -> bool {
    is_sid_text(s) && s.starts_with("S-1-15-2-") && s.split('-').count() == 11
}

/// One ACE of an SDDL string, split into its six fields.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ace {
    pub kind: String,
    pub flags: String,
    pub rights: String,
    pub trustee: String,
}

impl Ace {
    pub fn inherited(&self) -> bool {
        // Flags are two letter codes; ID marks an inherited entry.
        self.flags.as_bytes().chunks(2).any(|c| c == b"ID")
    }
}

/// The ACEs in `sddl`, in order. Conditional ACEs and resource attributes
/// (nested parentheses) are skipped, they never come from this package.
pub fn aces(sddl: &str) -> Vec<Ace> {
    let mut out = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (i, c) in sddl.char_indices() {
        match c {
            '(' => {
                if depth == 0 {
                    start = i + 1;
                }
                depth += 1;
            }
            ')' if depth > 0 => {
                depth -= 1;
                if depth == 0 {
                    let body = &sddl[start..i];
                    let f: Vec<&str> = body.split(';').collect();
                    if f.len() == 6 && !body.contains('(') {
                        out.push(Ace { kind: f[0].into(), flags: f[1].into(), rights: f[2].into(), trustee: f[5].into() });
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// How many entries in `sddl` name `sid`, inherited ones included.
pub fn aces_for(sddl: &str, sid: &str) -> usize {
    aces(sddl).iter().filter(|a| a.trustee.eq_ignore_ascii_case(sid)).count()
}

/// Whether two SDDL texts hold the same entries in the same order, label
/// included. Flags of the lists themselves (`AI`, an empty `S:`) are ignored:
/// Windows adds them on a write without changing who may do what.
pub fn same_entries(a: &str, b: &str) -> bool {
    aces(a) == aces(b)
}

/// The mandatory label of an object, as (level, inherited): `LW` low, `ME`
/// medium, `HI` high, or a SID text. None when there is no label (medium by
/// default).
pub fn label_of(sddl: &str) -> Option<(String, bool)> {
    aces(sddl).into_iter().find(|a| a.kind == "ML").map(|a| {
        let inherited = a.inherited();
        (a.trustee, inherited)
    })
}

/// Whether a folder's SDDL says low processes may write in it.
pub fn is_low_labelled(sddl: &str) -> bool {
    matches!(label_of(sddl), Some((l, _)) if l == "LW" || l == LOW_INTEGRITY_SID)
}

/// The part of a label SDDL to put back: the explicit label ACE as `S:(...)`,
/// or None when the object had none of its own (then the label is cleared,
/// and an inherited one, if any, comes back from the parent).
pub fn explicit_label(before: &str) -> Option<String> {
    let a = aces(before).into_iter().find(|a| a.kind == "ML" && !a.inherited())?;
    let flags = a.flags.as_bytes().chunks(2).filter(|c| *c != b"ID").map(|c| String::from_utf8_lossy(c).to_string()).collect::<String>();
    Some(format!("S:(ML;{};{};;;{})", flags, a.rights, a.trustee))
}

// ─── The journal ───

/// One change to a folder's security, written down BEFORE it is made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Change {
    /// An access entry for `sid` on `path` (the app container way).
    Grant { sid: String, path: String },
    /// A low label on `path`; `before` is the label SDDL it had (may be empty).
    Label { before: String, path: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum JournalError {
    /// A tab, a line break or a NUL in a field: Windows file names cannot hold
    /// them, so such a path is not one LU picked.
    BadField(String),
}

impl std::fmt::Display for JournalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            JournalError::BadField(s) => write!(f, "cannot write {s:?} into the sandbox journal"),
        }
    }
}

impl std::error::Error for JournalError {}

fn clean(s: &str) -> Result<&str, JournalError> {
    if s.chars().any(|c| matches!(c, '\t' | '\n' | '\r' | '\0')) {
        return Err(JournalError::BadField(s.to_string()));
    }
    Ok(s)
}

/// One line, tab separated: `grant <sid> <path>` or `label <before|-> <path>`.
pub fn journal_line(c: &Change) -> Result<String, JournalError> {
    Ok(match c {
        Change::Grant { sid, path } => format!("grant\t{}\t{}\n", clean(sid)?, clean(path)?),
        Change::Label { before, path } => {
            let b = if before.is_empty() { "-" } else { clean(before)? };
            format!("label\t{}\t{}\n", b, clean(path)?)
        }
    })
}

/// The changes in a journal, in the order they were made. A line that cannot
/// be read (a torn last line after a crash) is skipped.
pub fn parse_journal(text: &str) -> Vec<Change> {
    text.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\t').collect();
            match f.as_slice() {
                ["grant", sid, path] if is_sid_text(sid) && !path.is_empty() => Some(Change::Grant { sid: sid.to_string(), path: path.to_string() }),
                ["label", before, path] if !path.is_empty() => {
                    let before = if *before == "-" { String::new() } else { before.to_string() };
                    Some(Change::Label { before, path: path.to_string() })
                }
                _ => None,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const AC: &str = "S-1-15-2-2994312146-3213318372-1349853451-1386357418-1340282548-1773433524-3218437245";

    #[test]
    fn sids_are_checked_by_shape() {
        assert!(is_sid_text(LOW_INTEGRITY_SID));
        assert!(is_sid_text(INTERNET_CLIENT_SID));
        assert!(is_sid_text(AC));
        assert!(is_appcontainer_sid(AC));
        assert!(!is_appcontainer_sid(ALL_APP_PACKAGES_SID));
        assert!(!is_appcontainer_sid(INTERNET_CLIENT_SID));
        for bad in ["", "S-1", "S-1-", "S-1-15-", "S-1-x-2", "s-1-5-32", "S-1-5-99999999999", "S-1-5-32;(A"] {
            assert!(!is_sid_text(bad), "{bad}");
        }
    }

    #[test]
    fn the_well_known_texts_are_what_windows_uses() {
        assert_eq!(LOW_INTEGRITY_SID, "S-1-16-4096");
        assert_eq!(MEDIUM_INTEGRITY_SID, "S-1-16-8192");
        assert_eq!(INTERNET_CLIENT_SID, "S-1-15-3-1");
        assert_eq!(LOW_LABEL_SDDL, "S:(ML;OICI;NW;;;LW)");
        assert_eq!(grant_ace_sddl(AC), format!("(A;OICI;0x1301bf;;;{AC})"));
    }

    #[test]
    fn aces_are_read_out_of_a_real_looking_dacl() {
        let sddl = format!("O:S-1-5-21-1-2-3-1001G:S-1-5-21-1-2-3-513D:AI(A;OICI;0x1301bf;;;{AC})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;S-1-5-21-1-2-3-1001)S:AI(ML;OICIID;NW;;;LW)");
        let a = aces(&sddl);
        assert_eq!(a.len(), 5);
        assert_eq!(a[0].trustee, AC);
        assert!(!a[0].inherited());
        assert!(a[1].inherited());
        assert_eq!(aces_for(&sddl, AC), 1);
        assert_eq!(aces_for(&sddl, &AC.to_lowercase()), 1);
        assert_eq!(label_of(&sddl), Some(("LW".into(), true)));
        assert!(is_low_labelled(&sddl));
        assert_eq!(explicit_label(&sddl), None, "an inherited label is not put back by hand");
    }

    #[test]
    fn a_conditional_ace_does_not_confuse_the_reader() {
        let sddl = "D:(XA;;FX;;;S-1-1-0;(@User.Title == \"PM\"))(A;;FA;;;SY)";
        let a = aces(sddl);
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].trustee, "SY");
    }

    #[test]
    fn list_flags_do_not_count_as_a_change_but_entries_do() {
        let before = "D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;S-1-5-21-1-2-3-1001)";
        assert!(same_entries(before, "D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;S-1-5-21-1-2-3-1001)S:"));
        assert!(!same_entries(before, &format!("D:AI(A;OICI;0x1301bf;;;{AC})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;S-1-5-21-1-2-3-1001)")));
        assert!(!same_entries(before, &format!("{before}S:(ML;OICIID;NW;;;LW)")));
    }

    #[test]
    fn an_explicit_label_is_kept_without_the_id_flag() {
        assert_eq!(explicit_label("S:(ML;OICI;NW;;;LW)"), Some("S:(ML;OICI;NW;;;LW)".into()));
        assert_eq!(explicit_label("S:(ML;;NW;;;ME)"), Some("S:(ML;;NW;;;ME)".into()));
        assert_eq!(explicit_label(""), None);
        assert_eq!(label_of(""), None);
        assert!(!is_low_labelled("S:(ML;;NW;;;ME)"));
    }

    #[test]
    fn the_journal_round_trips_and_skips_a_torn_line() {
        let changes = vec![
            Change::Grant { sid: AC.into(), path: r"C:\Users\u\code\app".into() },
            Change::Label { before: String::new(), path: r"C:\Users\u\AppData\Local\lu\agent-sandbox\tmp".into() },
            Change::Label { before: "S:(ML;;NW;;;ME)".into(), path: r"D:\work".into() },
        ];
        let mut text = String::new();
        for c in &changes {
            text.push_str(&journal_line(c).unwrap());
        }
        assert_eq!(parse_journal(&text), changes);
        text.push_str("grant\tS-1-15-2-12");
        assert_eq!(parse_journal(&text), changes, "a line without its path is skipped");
        assert_eq!(parse_journal("grant\tnot-a-sid\tC:\\x\n"), vec![]);
    }

    #[test]
    fn a_field_with_a_tab_or_line_break_is_refused() {
        for bad in ["C:\\a\tb", "C:\\a\nb", "C:\\a\rb", "C:\\a\0b"] {
            assert!(journal_line(&Change::Grant { sid: AC.into(), path: bad.into() }).is_err());
        }
    }
}
