//! The seal on LU's vault entries while the agent sandbox is on (Windows,
//! 3.1.8).
//!
//! The Windows Credential Manager answers by user, not by integrity level: a
//! command in the agent sandbox (Low integrity, agent_sandbox_win.rs) reads
//! every password the user keeps there. LU's own entries (provider keys, the
//! cloud session, the remote channel key, parked keys) are therefore sealed
//! while the sandbox is on: the vault holds `PREFIX` and a ChaCha20-Poly1305
//! box, and the key of that box sits in a file in LU's data folder under a
//! Medium label with "no read up". LU (Medium) reads it, a sandboxed command
//! (Low) cannot. The Credential Manager stays where LU keeps its secrets, so
//! nothing moves and the chunking of long values works as before.
//!
//! The seal is only on while the sandbox is on and LU runs. Switching the
//! sandbox off opens every sealed entry again, so a user who never turns it
//! on keeps the vault exactly as 3.1.7 wrote it. LU also opens them when it
//! quits, after every sandboxed process has ended, and seals them again at
//! its next start, so an older LU reads them after a downgrade. Only a quit
//! LU never saw (a crash, a power cut) leaves them sealed. Every change of an
//! entry keeps the old value in a stage entry until the new one reads back,
//! so a crash in the middle never loses both. This file is the pure part
//! (box, key format, the order of those steps), built and tested on every
//! platform; the Windows glue lives in `secret.rs`.

#![cfg_attr(not(windows), allow(dead_code))]

use base64::Engine;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};

/// Head of a sealed value. Neither a provider key, the session JSON nor the
/// chunk marker (`__lu_chunks__:`) starts with it.
pub const PREFIX: &str = "__lu_sealed1__:";

/// Length of the key in the key file.
pub const KEY_LEN: usize = 32;

/// The folder in LU's data folder that holds the key file. The sandbox lists
/// it among LU's secret places on every platform (agent_sandbox.rs).
pub const KEY_DIR: &str = "vault";

/// The key file inside [`KEY_DIR`].
pub const KEY_FILE: &str = "seal.key";

pub fn is_sealed(v: &str) -> bool {
    v.starts_with(PREFIX)
}

pub fn new_key() -> Result<[u8; KEY_LEN], String> {
    let mut k = [0u8; KEY_LEN];
    SystemRandom::new().fill(&mut k).map_err(|_| "no randomness for the vault key".to_string())?;
    Ok(k)
}

/// The key from the bytes of a key file, None for anything that is not one.
pub fn key_from(bytes: &[u8]) -> Option<[u8; KEY_LEN]> {
    bytes.try_into().ok()
}

fn cipher(key: &[u8; KEY_LEN]) -> Result<LessSafeKey, String> {
    UnboundKey::new(&CHACHA20_POLY1305, key).map(LessSafeKey::new).map_err(|_| "bad vault key".to_string())
}

/// `plain` sealed with `key`: `PREFIX` + base64(nonce, box, tag).
pub fn seal(key: &[u8; KEY_LEN], plain: &str) -> Result<String, String> {
    let mut nonce = [0u8; NONCE_LEN];
    SystemRandom::new().fill(&mut nonce).map_err(|_| "no randomness for the vault seal".to_string())?;
    let mut buf = plain.as_bytes().to_vec();
    cipher(key)?
        .seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(PREFIX.as_bytes()), &mut buf)
        .map_err(|_| "the vault seal failed".to_string())?;
    let mut out = nonce.to_vec();
    out.extend_from_slice(&buf);
    Ok(format!("{PREFIX}{}", base64::engine::general_purpose::STANDARD_NO_PAD.encode(out)))
}

/// The plain value of `sealed`, None when it is no sealed value or does not
/// open with `key` (another key, changed bytes).
pub fn unseal(key: &[u8; KEY_LEN], sealed: &str) -> Option<String> {
    let body = sealed.strip_prefix(PREFIX)?;
    let raw = base64::engine::general_purpose::STANDARD_NO_PAD.decode(body).ok()?;
    if raw.len() < NONCE_LEN {
        return None;
    }
    let (n, rest) = raw.split_at(NONCE_LEN);
    let nonce = Nonce::try_assume_unique_for_key(n).ok()?;
    let mut buf = rest.to_vec();
    let plain = cipher(key).ok()?.open_in_place(nonce, Aad::from(PREFIX.as_bytes()), &mut buf).ok()?;
    String::from_utf8(plain.to_vec()).ok()
}

/// The vault account behind a Credential Manager target name, as the keyring
/// crate writes it (`{account}.{service}`), for the parked keys LU finds by
/// enumeration. None for a chunk (`account#N`, sealed with its head) and for
/// targets of other services.
pub fn account_of_target(target: &str, service: &str) -> Option<String> {
    let account = target.strip_suffix(service)?.strip_suffix('.')?;
    if account.is_empty() || account.contains('#') {
        return None;
    }
    Some(account.to_string())
}

/// The raw values of the vault, as they are stored (the Credential Manager in
/// LU, a map in the tests).
pub trait Raw {
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    fn set(&self, account: &str, value: &str) -> Result<(), String>;
    fn delete(&self, account: &str) -> Result<(), String>;
}

/// The entry that holds the old value of `account` while it is replaced.
pub const STAGE_SUFFIX: &str = "~lu-stage";

pub fn stage_of(account: &str) -> String {
    format!("{account}{STAGE_SUFFIX}")
}

pub fn is_stage(account: &str) -> bool {
    account.ends_with(STAGE_SUFFIX)
}

fn reads_back(store: &impl Raw, account: &str, value: &str) -> Result<(), String> {
    match store.get(account)? {
        Some(v) if v == value => Ok(()),
        _ => Err(format!("the vault entry {account} did not read back as written")),
    }
}

/// `account` gets `new` in place of `old`, and never loses both: the old
/// value goes into the stage entry and is read back, then the new value is
/// written and read back, and only then the stage goes. A write that does
/// not read back puts the old value back. A crash in between leaves the stage,
/// and [`recover`] puts the old value back at the next start.
pub fn replace_checked(store: &impl Raw, account: &str, old: &str, new: &str) -> Result<(), String> {
    let stage = stage_of(account);
    store.set(&stage, old)?;
    if let Err(e) = reads_back(store, &stage, old) {
        let _ = store.delete(&stage);
        return Err(e);
    }
    if let Err(e) = store.set(account, new).and_then(|_| reads_back(store, account, new)) {
        // The stage only goes when the old value is in place: still, or put
        // back.
        let in_place = reads_back(store, account, old).is_ok()
            || store.set(account, old).and_then(|_| reads_back(store, account, old)).is_ok();
        if in_place {
            let _ = store.delete(&stage);
        }
        return Err(e);
    }
    store.delete(&stage)
}

/// A stage left by a crash in [`replace_checked`]: its old value goes back
/// into the entry, then the stage goes. True when there was one.
pub fn recover(store: &impl Raw, account: &str) -> Result<bool, String> {
    let stage = stage_of(account);
    let Some(old) = store.get(&stage)? else { return Ok(false) };
    store.set(account, &old)?;
    reads_back(store, account, &old)?;
    store.delete(&stage)?;
    Ok(true)
}

/// Seal every plain entry of `accounts`. Stops at the first error: the
/// caller refuses the sandbox then. Returns how many were sealed.
pub fn seal_entries(store: &impl Raw, key: &[u8; KEY_LEN], accounts: &[String]) -> Result<usize, String> {
    let mut sealed = 0;
    for a in accounts {
        recover(store, a)?;
        if let Some(v) = store.get(a)? {
            if !is_sealed(&v) {
                replace_checked(store, a, &v, &seal(key, &v)?)?;
                sealed += 1;
            }
        }
    }
    Ok(sealed)
}

/// Open every sealed entry of `accounts` that opens with `key`. Goes on past
/// an error, so one bad entry does not keep the others sealed, and returns
/// the first one. Ok holds (opened, left sealed because they do not open).
pub fn unseal_entries(store: &impl Raw, key: Option<&[u8; KEY_LEN]>, accounts: &[String]) -> Result<(usize, usize), String> {
    let (mut opened, mut left) = (0, 0);
    let mut first_error = None;
    for a in accounts {
        let step = (|| -> Result<(), String> {
            recover(store, a)?;
            let Some(v) = store.get(a)? else { return Ok(()) };
            if !is_sealed(&v) {
                return Ok(());
            }
            match key.and_then(|k| unseal(k, &v)) {
                Some(plain) => {
                    replace_checked(store, a, &v, &plain)?;
                    opened += 1;
                }
                None => left += 1,
            }
            Ok(())
        })();
        if let Err(e) = step {
            first_error.get_or_insert(e);
        }
    }
    match first_error {
        Some(e) => Err(e),
        None => Ok((opened, left)),
    }
}

/// LU quits: no sandboxed process may see the vault open. So the sandbox
/// takes no new command (`stop_new`), every sandboxed process ends and is
/// waited for (`end_all`), and only when all of them are gone are the
/// entries opened (`open`). If one did not end, they stay sealed.
pub fn open_for_quit(
    stop_new: impl FnOnce(),
    end_all: impl FnOnce() -> bool,
    open: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    stop_new();
    if !end_all() {
        return Err("a command of the agent sandbox did not end, LU's saved keys stay sealed".into());
    }
    open()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;

    /// A vault in memory that can be told to fail.
    #[derive(Default)]
    struct Mem {
        map: RefCell<HashMap<String, String>>,
        /// Writes to this account fail.
        fail_set: RefCell<Option<String>>,
        /// Writes to this account land changed (a torn write).
        tear: RefCell<Option<String>>,
        /// The process "crashes": every write from this count on fails.
        writes_left: RefCell<Option<usize>>,
    }

    impl Raw for Mem {
        fn get(&self, a: &str) -> Result<Option<String>, String> {
            Ok(self.map.borrow().get(a).cloned())
        }
        fn set(&self, a: &str, v: &str) -> Result<(), String> {
            if let Some(n) = self.writes_left.borrow_mut().as_mut() {
                if *n == 0 {
                    return Err("crashed".into());
                }
                *n -= 1;
            }
            if self.fail_set.borrow().as_deref() == Some(a) {
                return Err("write refused".into());
            }
            let v = if self.tear.borrow().as_deref() == Some(a) { format!("{v}#torn") } else { v.to_string() };
            self.map.borrow_mut().insert(a.to_string(), v);
            Ok(())
        }
        fn delete(&self, a: &str) -> Result<(), String> {
            if let Some(n) = self.writes_left.borrow_mut().as_mut() {
                if *n == 0 {
                    return Err("crashed".into());
                }
                *n -= 1;
            }
            self.map.borrow_mut().remove(a);
            Ok(())
        }
    }

    fn mem(entries: &[(&str, &str)]) -> Mem {
        let m = Mem::default();
        for (a, v) in entries {
            m.map.borrow_mut().insert(a.to_string(), v.to_string());
        }
        m
    }

    fn accounts(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn sealing_and_opening_come_back_to_the_same_values() {
        let k = new_key().unwrap();
        let m = mem(&[("lu-cloud-session", "{\"token\":\"t\"}"), ("openai", "sk-1")]);
        let all = accounts(&["lu-cloud-session", "openai", "missing"]);
        assert_eq!(seal_entries(&m, &k, &all).unwrap(), 2);
        assert!(m.map.borrow().values().all(|v| is_sealed(v)));
        assert!(!m.map.borrow().keys().any(|a| is_stage(a)), "no stage is left");
        assert_eq!(seal_entries(&m, &k, &all).unwrap(), 0, "a sealed entry is not sealed twice");
        assert_eq!(unseal_entries(&m, Some(&k), &all).unwrap(), (2, 0));
        assert_eq!(m.get("openai").unwrap().as_deref(), Some("sk-1"));
        assert_eq!(m.get("lu-cloud-session").unwrap().as_deref(), Some("{\"token\":\"t\"}"));
        assert_eq!(m.map.borrow().len(), 2);
    }

    #[test]
    fn a_write_that_does_not_read_back_keeps_the_old_value() {
        let k = new_key().unwrap();
        let m = mem(&[("openai", "sk-1")]);
        *m.tear.borrow_mut() = Some("openai".into());
        assert!(seal_entries(&m, &k, &accounts(&["openai"])).is_err());
        *m.tear.borrow_mut() = None;
        // The put back went through the same torn write, so the stage stays
        // and the next run puts the old value back.
        assert_eq!(m.get(&stage_of("openai")).unwrap().as_deref(), Some("sk-1"));
        assert!(recover(&m, "openai").unwrap());
        assert_eq!(m.get("openai").unwrap().as_deref(), Some("sk-1"));
        assert_eq!(m.get(&stage_of("openai")).unwrap(), None);
    }

    #[test]
    fn a_refused_write_leaves_the_entry_as_it_was() {
        let k = new_key().unwrap();
        let m = mem(&[("openai", "sk-1")]);
        *m.fail_set.borrow_mut() = Some("openai".into());
        assert!(seal_entries(&m, &k, &accounts(&["openai"])).is_err());
        assert_eq!(m.get("openai").unwrap().as_deref(), Some("sk-1"));
        assert_eq!(m.get(&stage_of("openai")).unwrap(), None, "the old value is in place, the stage went");
    }

    /// A crash after every single write of a seal and of an open: whatever
    /// is left, the next start reads the value, sealed or plain, never
    /// neither.
    #[test]
    fn a_crash_at_any_write_never_loses_the_value() {
        let k = new_key().unwrap();
        for opening in [false, true] {
            for crash_after in 0..6 {
                let start = if opening { seal(&k, "sk-1").unwrap() } else { "sk-1".to_string() };
                let m = mem(&[("openai", &start)]);
                *m.writes_left.borrow_mut() = Some(crash_after);
                let all = accounts(&["openai"]);
                let _ = if opening { unseal_entries(&m, Some(&k), &all).map(|_| ()) } else { seal_entries(&m, &k, &all).map(|_| ()) };
                *m.writes_left.borrow_mut() = None;
                // The next start.
                recover(&m, "openai").unwrap();
                let v = m.get("openai").unwrap().expect("the entry is there");
                let plain = if is_sealed(&v) { unseal(&k, &v).expect("opens") } else { v };
                assert_eq!(plain, "sk-1", "opening {opening}, crash after {crash_after} writes");
                assert_eq!(m.get(&stage_of("openai")).unwrap(), None);
            }
        }
    }

    #[test]
    fn an_entry_that_does_not_open_stays_and_the_others_open() {
        let k = new_key().unwrap();
        let other = new_key().unwrap();
        let m = mem(&[("a", &seal(&other, "x").unwrap()), ("b", &seal(&k, "y").unwrap()), ("c", "plain")]);
        assert_eq!(unseal_entries(&m, Some(&k), &accounts(&["a", "b", "c"])).unwrap(), (1, 1));
        assert!(is_sealed(&m.get("a").unwrap().unwrap()));
        assert_eq!(m.get("b").unwrap().as_deref(), Some("y"));
        assert_eq!(m.get("c").unwrap().as_deref(), Some("plain"));
        assert_eq!(unseal_entries(&m, None, &accounts(&["b"])).unwrap(), (0, 0), "no key, nothing sealed to open");
    }

    #[test]
    fn stage_names_are_known() {
        assert_eq!(stage_of("parked-key:x"), "parked-key:x~lu-stage");
        assert!(is_stage(&stage_of("openai")));
        assert!(!is_stage("openai"));
    }

    /// The order at quit: nothing new starts, every sandboxed process is
    /// gone, then the vault opens. One that does not end keeps it sealed.
    #[test]
    fn the_vault_opens_only_after_every_sandboxed_process_ended() {
        let log = RefCell::new(Vec::new());
        open_for_quit(
            || log.borrow_mut().push("stop new"),
            || {
                log.borrow_mut().push("end all");
                true
            },
            || {
                log.borrow_mut().push("open");
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(*log.borrow(), ["stop new", "end all", "open"]);

        let opened = RefCell::new(false);
        assert!(open_for_quit(|| {}, || false, || {
            *opened.borrow_mut() = true;
            Ok(())
        })
        .is_err());
        assert!(!*opened.borrow(), "a process that did not end keeps the vault sealed");
    }

    #[test]
    fn a_sealed_value_opens_with_its_key_only() {
        let k = new_key().unwrap();
        let other = new_key().unwrap();
        let v = r#"{"access_token":"a","refresh_token":"b"}"#;
        let s = seal(&k, v).unwrap();
        assert!(is_sealed(&s));
        assert!(!s.contains("access_token"), "nothing of the value is readable");
        assert_eq!(unseal(&k, &s).as_deref(), Some(v));
        assert_eq!(unseal(&other, &s), None, "another key does not open it");
    }

    #[test]
    fn two_seals_of_one_value_differ() {
        let k = new_key().unwrap();
        assert_ne!(seal(&k, "sk-1").unwrap(), seal(&k, "sk-1").unwrap(), "a fresh nonce each time");
    }

    #[test]
    fn a_changed_box_does_not_open() {
        let k = new_key().unwrap();
        let s = seal(&k, "sk-123456").unwrap();
        let mut b: Vec<char> = s.chars().collect();
        let last = b.len() - 3;
        b[last] = if b[last] == 'A' { 'B' } else { 'A' };
        let changed: String = b.into_iter().collect();
        assert_eq!(unseal(&k, &changed), None);
        assert_eq!(unseal(&k, PREFIX), None);
        assert_eq!(unseal(&k, &format!("{PREFIX}!!")), None);
    }

    #[test]
    fn plain_values_are_not_sealed_ones() {
        for v in ["sk-ant-abc", "{\"access_token\":1}", "__lu_chunks__:3", "", "hf_x"] {
            assert!(!is_sealed(v), "{v}");
            assert_eq!(unseal(&new_key().unwrap(), v), None);
        }
    }

    #[test]
    fn unicode_and_long_values_come_back() {
        let k = new_key().unwrap();
        let v = "Schlüssel ✓ ".repeat(500);
        assert_eq!(unseal(&k, &seal(&k, &v).unwrap()).as_deref(), Some(v.as_str()));
    }

    #[test]
    fn a_key_file_has_exactly_the_key_length() {
        assert!(key_from(&[1u8; KEY_LEN]).is_some());
        assert!(key_from(&[1u8; KEY_LEN - 1]).is_none());
        assert!(key_from(&[1u8; KEY_LEN + 1]).is_none());
        assert!(key_from(b"").is_none());
    }

    #[test]
    fn targets_map_back_to_accounts() {
        let svc = "com.purpledoubled.locally-uncensored";
        assert_eq!(account_of_target(&format!("parked-key:lmstudio.{svc}"), svc).as_deref(), Some("parked-key:lmstudio"));
        assert_eq!(account_of_target(&format!("parked-key:lmstudio#0.{svc}"), svc), None, "a chunk goes with its head");
        assert_eq!(account_of_target("parked-key:x.other-service", svc), None);
        assert_eq!(account_of_target(&format!(".{svc}"), svc), None);
        assert_eq!(account_of_target(svc, svc), None);
    }
}
