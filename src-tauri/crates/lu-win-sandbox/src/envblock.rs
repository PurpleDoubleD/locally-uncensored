//! The environment a sandboxed command gets, as the block `CreateProcessW`
//! takes with `CREATE_UNICODE_ENVIRONMENT`.
//!
//! Windows names are case insensitive: `Path` and `PATH` are one variable. A
//! change for `TEMP` therefore replaces a `Temp` from the parent, and the block
//! is sorted the way Windows sorts it (by the upper case name).

/// What the sandbox changes in the parent's environment.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EnvPlan {
    pub set: Vec<(String, String)>,
    pub remove: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EnvError {
    /// Empty, holds a NUL, or holds `=` after the first character.
    BadName(String),
    /// The value holds a NUL.
    BadValue(String),
}

impl std::fmt::Display for EnvError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EnvError::BadName(n) => write!(f, "invalid environment variable name {n:?}"),
            EnvError::BadValue(n) => write!(f, "the value of {n} contains a NUL character"),
        }
    }
}

impl std::error::Error for EnvError {}

fn same_name(a: &str, b: &str) -> bool {
    a.to_uppercase() == b.to_uppercase()
}

/// `base` with `plan` applied: removals first, then every `set` replaces a
/// variable of the same name in any case.
pub fn merge(base: &[(String, String)], plan: &EnvPlan) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = base
        .iter()
        .filter(|(k, _)| !plan.remove.iter().any(|r| same_name(r, k)))
        .filter(|(k, _)| !plan.set.iter().any(|(s, _)| same_name(s, k)))
        .cloned()
        .collect();
    out.extend(plan.set.iter().cloned());
    out
}

fn check_name(name: &str) -> Result<(), EnvError> {
    // `=C:` style names (the current folder per drive) start with `=`.
    let rest = name.strip_prefix('=').unwrap_or(name);
    if rest.is_empty() || rest.contains('=') || name.contains('\0') {
        return Err(EnvError::BadName(name.to_string()));
    }
    Ok(())
}

/// The UTF-16 block: `NAME=value\0` per variable, sorted, then one more `\0`.
/// An empty environment is two NULs, as Windows wants it.
pub fn block(vars: &[(String, String)]) -> Result<Vec<u16>, EnvError> {
    let mut sorted: Vec<&(String, String)> = Vec::with_capacity(vars.len());
    for v in vars {
        check_name(&v.0)?;
        if v.1.contains('\0') {
            return Err(EnvError::BadValue(v.0.clone()));
        }
        if sorted.iter().any(|s| same_name(&s.0, &v.0)) {
            // The first one wins, as in `merge`; a later twin is dropped.
            continue;
        }
        sorted.push(v);
    }
    sorted.sort_by_cached_key(|(k, _)| k.to_uppercase().encode_utf16().collect::<Vec<u16>>());
    let mut out: Vec<u16> = Vec::new();
    for (k, v) in sorted {
        out.extend(k.encode_utf16());
        out.push(u16::from(b'='));
        out.extend(v.encode_utf16());
        out.push(0);
    }
    if out.is_empty() {
        out.push(0);
    }
    out.push(0);
    Ok(out)
}

/// Variables the sandbox never passes on: they lead to agents outside it
/// (ssh, gpg) or to the desktop session.
pub const REMOVED: &[&str] = &["SSH_AUTH_SOCK", "GPG_AGENT_INFO", "DBUS_SESSION_BUS_ADDRESS"];

/// The same changes the Mac and Linux sandbox make (agent_sandbox.rs,
/// `sandbox_env`): its own temp folder, the package managers' caches in its own
/// cache folder, and the marker `LU_AGENT_SANDBOX=1`. `tmp` and `cache` are the
/// folders the fence opened.
pub fn sandbox_plan(tmp: &str, cache: &str) -> EnvPlan {
    let c = |sub: &str| format!("{}\\{}", cache.trim_end_matches('\\'), sub);
    let set = vec![
        ("TEMP".to_string(), tmp.to_string()),
        ("TMP".to_string(), tmp.to_string()),
        ("TMPDIR".to_string(), tmp.to_string()),
        ("npm_config_cache".to_string(), c("npm")),
        ("YARN_CACHE_FOLDER".to_string(), c("yarn")),
        ("npm_config_store_dir".to_string(), c("pnpm")),
        ("PIP_CACHE_DIR".to_string(), c("pip")),
        ("UV_CACHE_DIR".to_string(), c("uv")),
        ("CARGO_HOME".to_string(), c("cargo")),
        ("GOCACHE".to_string(), c("go-build")),
        ("GOMODCACHE".to_string(), c("go-mod")),
        ("XDG_CACHE_HOME".to_string(), cache.to_string()),
        ("LU_AGENT_SANDBOX".to_string(), "1".to_string()),
    ];
    EnvPlan { set, remove: REMOVED.iter().map(|s| s.to_string()).collect() }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kv(k: &str, v: &str) -> (String, String) {
        (k.to_string(), v.to_string())
    }

    fn decode(b: &[u16]) -> Vec<String> {
        let s = String::from_utf16(b).unwrap();
        assert!(s.ends_with("\0\0"), "the block ends with two NULs");
        s.trim_end_matches('\0').split('\0').map(str::to_string).collect()
    }

    #[test]
    fn the_block_is_sorted_case_insensitively_and_ends_twice() {
        let b = block(&[kv("b", "2"), kv("Path", r"C:\x"), kv("A", "1"), kv("=C:", r"C:\ws")]).unwrap();
        assert_eq!(decode(&b), ["=C:=C:\\ws", "A=1", "b=2", r"Path=C:\x"]);
    }

    #[test]
    fn an_empty_environment_is_two_nuls() {
        assert_eq!(block(&[]).unwrap(), vec![0, 0]);
    }

    #[test]
    fn bad_names_and_values_are_refused() {
        for bad in ["", "=", "A=B", "A\0"] {
            assert_eq!(block(&[kv(bad, "x")]), Err(EnvError::BadName(bad.to_string())), "{bad:?}");
        }
        assert_eq!(block(&[kv("A", "x\0y")]), Err(EnvError::BadValue("A".into())));
    }

    #[test]
    fn a_change_replaces_the_variable_in_any_case() {
        let base = vec![kv("Temp", r"C:\Users\u\AppData\Local\Temp"), kv("Path", r"C:\Windows"), kv("ssh_auth_sock", "x")];
        let plan = EnvPlan { set: vec![kv("TEMP", r"C:\sbx\tmp")], remove: vec!["SSH_AUTH_SOCK".into()] };
        let m = merge(&base, &plan);
        assert_eq!(m, vec![kv("Path", r"C:\Windows"), kv("TEMP", r"C:\sbx\tmp")]);
    }

    #[test]
    fn twins_in_the_block_keep_the_first() {
        let b = block(&[kv("PATH", "first"), kv("Path", "second")]).unwrap();
        assert_eq!(decode(&b), ["PATH=first"]);
    }

    #[test]
    fn the_sandbox_plan_moves_temp_and_caches_and_keeps_systemroot() {
        let p = sandbox_plan(r"C:\lu\sbx\tmp", r"C:\lu\sbx\cache\");
        let get = |k: &str| p.set.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("TEMP"), Some(r"C:\lu\sbx\tmp"));
        assert_eq!(get("TMP"), Some(r"C:\lu\sbx\tmp"));
        assert_eq!(get("npm_config_cache"), Some(r"C:\lu\sbx\cache\npm"));
        assert_eq!(get("PIP_CACHE_DIR"), Some(r"C:\lu\sbx\cache\pip"));
        assert_eq!(get("LU_AGENT_SANDBOX"), Some("1"));
        assert!(p.remove.iter().any(|r| r == "SSH_AUTH_SOCK"));
        let base = vec![kv("SystemRoot", r"C:\Windows"), kv("PATH", r"C:\Windows\System32")];
        let m = merge(&base, &p);
        assert!(m.iter().any(|(k, _)| k == "SystemRoot"), "programs need SystemRoot");
        assert!(m.iter().any(|(k, _)| k == "PATH"));
    }
}
