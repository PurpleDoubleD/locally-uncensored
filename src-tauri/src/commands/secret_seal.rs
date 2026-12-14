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
//! The seal is only on while the sandbox is on. Switching the sandbox off
//! opens every sealed entry again, so a user who never turns it on keeps the
//! vault exactly as 3.1.7 wrote it, and an older LU reads it after a
//! downgrade. This file is the pure part (box and key format), built and
//! tested on every platform; the Windows glue lives in `secret.rs`.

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

#[cfg(test)]
mod tests {
    use super::*;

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
