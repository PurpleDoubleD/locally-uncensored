//! An Ollama address as LU can connect to it.
//!
//! `OLLAMA_HOST` says where Ollama LISTENS. `0.0.0.0` and `::` mean "every
//! interface" there and are no place to connect to (Windows refuses them),
//! and a missing port means 11434. The rules follow Ollama's own reading of
//! the variable (envconfig/config.go, `Host`): without a scheme the port is
//! 11434, with http:// it is 80 and with https:// 443.
//!
//! Twin of src/lib/ollama-address.ts. Both run ollama-address-cases.json.

pub(crate) const DEFAULT_BASE: &str = "http://localhost:11434";
const DEFAULT_PORT: &str = "11434";

/// Where an address comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Source {
    /// `OLLAMA_HOST`, read the way Ollama reads it.
    Env,
    /// LU's settings. LU itself used to save `http://0.0.0.0` there for
    /// `OLLAMA_HOST=0.0.0.0`, so a listen address without a port gets 11434.
    Saved,
}

/// The loopback address for a listen address, `None` for any other host.
fn loopback_for(host: &str) -> Option<&'static str> {
    if host.is_empty() || host == "0.0.0.0" {
        return Some("127.0.0.1");
    }
    let v6 = host.strip_prefix('[')?.strip_suffix(']')?;
    v6.parse::<std::net::Ipv6Addr>().ok()?.is_unspecified().then_some("[::1]")
}

/// `http://` or `https://` in any case, and what follows it.
fn split_scheme(raw: &str) -> Option<(&'static str, &str)> {
    ["http", "https"].into_iter().find_map(|scheme| {
        let head = raw.get(..scheme.len() + 3)?;
        head.eq_ignore_ascii_case(&format!("{scheme}://")).then(|| (scheme, &raw[head.len()..]))
    })
}

/// A full URL without a trailing slash. Empty input gives the default.
pub(crate) fn target(input: &str, from: Source) -> String {
    let raw = input.trim().trim_matches(['"', '\'']).trim().trim_end_matches('/');
    if raw.is_empty() {
        return DEFAULT_BASE.to_string();
    }
    if raw == "ollama.com" {
        return "https://ollama.com".to_string();
    }

    let schemed = split_scheme(raw);
    let (scheme, rest) = schemed.unwrap_or(("http", raw));
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));

    // An IPv6 address may come without brackets; a URL needs them.
    let (host, mut port) = if authority.parse::<std::net::Ipv6Addr>().is_ok() {
        (format!("[{authority}]"), "")
    } else {
        match authority.rsplit_once(':') {
            Some((host, port)) if !port.contains(']') => (host.to_string(), port),
            _ => (authority.to_string(), ""),
        }
    };
    // "http://" and "http://:1234" name no host. They stay as they are.
    if schemed.is_some() && host.is_empty() {
        return format!("{scheme}://{rest}");
    }

    let loopback = loopback_for(&host);
    if port.is_empty() {
        if schemed.is_none() {
            port = DEFAULT_PORT;
        } else if loopback.is_some() && scheme == "http" {
            port = if from == Source::Saved { DEFAULT_PORT } else { "80" };
        }
    }
    let colon = if port.is_empty() { "" } else { ":" };
    format!("{scheme}://{}{colon}{port}{path}", loopback.unwrap_or(&host))
}

/// The address LU uses: the saved one, else `OLLAMA_HOST`, else the default.
///
/// Up to 3.1.8 LU wrote `OLLAMA_HOST=192.168.1.50` into its settings as
/// `http://192.168.1.50`, which is port 80. A saved address that is exactly
/// this copy of the variable is read from the variable again.
pub(crate) fn resolve(saved: Option<&str>, env: Option<&str>) -> String {
    let from_env = target(env.unwrap_or(""), Source::Env);
    let Some(saved) = saved else { return from_env };
    let old_copy = env
        .map(|e| e.trim().trim_end_matches('/'))
        .filter(|e| !e.is_empty() && split_scheme(e).is_none())
        .map(|e| format!("http://{e}"));
    if old_copy.as_deref() == Some(saved.trim().trim_end_matches('/')) {
        return from_env;
    }
    target(saved, Source::Saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Case {
        raw: String,
        env: String,
        saved: Option<String>,
    }

    fn cases() -> Vec<Case> {
        serde_json::from_str(include_str!("../../src/lib/ollama-address-cases.json")).unwrap()
    }

    #[test]
    fn every_form_of_ollama_host_becomes_an_address_to_connect_to() {
        for c in cases() {
            assert_eq!(target(&c.raw, Source::Env), c.env, "OLLAMA_HOST={:?}", c.raw);
            let saved = c.saved.as_ref().unwrap_or(&c.env);
            assert_eq!(&target(&c.raw, Source::Saved), saved, "saved {:?}", c.raw);
            assert_eq!(&target(saved, Source::Saved), saved, "a second pass over {saved}");
            assert!(url::Url::parse(saved).is_ok(), "{saved}");
        }
    }

    #[test]
    fn an_address_an_older_lu_saved_from_ollama_host_is_healed() {
        for (saved, env, want) in [
            ("http://0.0.0.0", Some("0.0.0.0"), "http://127.0.0.1:11434"),
            // The variable is gone, the saved copy is still there.
            ("http://0.0.0.0", None, "http://127.0.0.1:11434"),
            ("http://0.0.0.0:11434", Some("0.0.0.0:11434"), "http://127.0.0.1:11434"),
            ("http://192.168.1.50", Some("192.168.1.50"), "http://192.168.1.50:11434"),
        ] {
            assert_eq!(resolve(Some(saved), env), want, "{saved} with {env:?}");
        }
    }

    #[test]
    fn the_saved_address_wins_over_ollama_host_and_keeps_its_own_port() {
        assert_eq!(resolve(Some("http://localhost:11434"), Some("0.0.0.0")), "http://localhost:11434");
        assert_eq!(resolve(Some("http://192.168.1.50"), Some("0.0.0.0")), "http://192.168.1.50");
        assert_eq!(resolve(Some("http://192.168.1.50"), None), "http://192.168.1.50");
        assert_eq!(resolve(None, Some("0.0.0.0")), "http://127.0.0.1:11434");
        assert_eq!(resolve(None, None), DEFAULT_BASE);
    }

    /// The whole way: something answers on loopback, the variable names the
    /// listen address, and a connection to LU's address arrives.
    #[test]
    fn lu_reaches_a_server_behind_its_listen_address() {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        let base = url::Url::parse(&target(&format!("0.0.0.0:{port}"), Source::Env)).unwrap();
        assert_eq!(base.host_str(), Some("127.0.0.1"));
        let addr = base.socket_addrs(|| None).unwrap()[0];
        assert!(std::net::TcpStream::connect(addr).is_ok());
    }
}
