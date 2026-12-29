//! A file's bytes out of the body of a command (src/api/invoke-bytes.ts).
//!
//! Raw bytes travel only over Tauri's `ipc:` address, and the app's CSP lets
//! that through on Windows alone. On the Mac and on Linux Tauri falls back to
//! messages, where raw bytes become a JSON list of numbers. A command that took
//! only `InvokeBody::Raw` therefore turned every file down there: "not an MP4"
//! (A191), "not a 3D model LU can hand to Blender". So the window sends
//! `{"b64": "..."}` on those two, and every command that takes a file reads its
//! body here.

use tauri::ipc::{InvokeBody, Request};

/// Never the file's fault, so it must not read like it.
pub(crate) const NO_BYTES: &str = "LU could not hand this file from its window to the app.";

pub(crate) fn bytes_of(request: &Request<'_>) -> Result<Vec<u8>, String> {
    bytes_in(request.body())
}

fn bytes_in(body: &InvokeBody) -> Result<Vec<u8>, String> {
    use base64::Engine;
    match body {
        InvokeBody::Raw(b) => Ok(b.clone()),
        InvokeBody::Json(v) => v
            .get("b64")
            .and_then(|b| b.as_str())
            .and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok())
            .ok_or_else(|| NO_BYTES.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_arrives_raw_or_as_base64() {
        let head = b"\x00\x00\x00\x18ftypisom".to_vec();
        assert_eq!(bytes_in(&InvokeBody::Raw(head.clone())), Ok(head.clone()));
        assert_eq!(bytes_in(&InvokeBody::Json(serde_json::json!({ "b64": "AAAAGGZ0eXBpc29t" }))), Ok(head));
        for bad in [serde_json::json!({}), serde_json::json!({ "b64": "%" }), serde_json::json!([0, 0, 0, 24])] {
            assert_eq!(bytes_in(&InvokeBody::Json(bad)), Err(NO_BYTES.to_string()));
        }
    }

    /// A command that reads its body itself works on Windows and nowhere else,
    /// and no test with a stand-in for Tauri sees it.
    #[test]
    fn no_command_reads_the_body_of_a_call_itself() {
        fn walk(dir: &std::path::Path, bad: &mut Vec<String>) {
            for e in std::fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, bad);
                } else if p.extension().is_some_and(|x| x == "rs") && p.file_name().is_some_and(|n| n != "ipc_bytes.rs") {
                    let src = std::fs::read_to_string(&p).unwrap();
                    if src.contains("InvokeBody") || src.contains("request.body()") {
                        bad.push(p.display().to_string());
                    }
                }
            }
        }
        let mut bad = Vec::new();
        walk(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut bad);
        assert!(bad.is_empty(), "use ipc_bytes::bytes_of in {bad:?}");
    }
}
