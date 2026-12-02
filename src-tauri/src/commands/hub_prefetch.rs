//! The weights of a Hugging Face repository, fetched by LU itself so that a
//! stopped download continues where it stopped.
//!
//! Every lane that pulls a repository (the MLX image packs, the video and
//! music engines, the diffusers image models, the training bases) goes through
//! `huggingface_hub`. Since its release 1.18 the hub client writes each file
//! to `<hash>.<etag>.<random>.incomplete` and never opens such a piece again:
//! after a cut line, a quit or a restart it fetches the file from its first
//! byte. On a line under 1 MB/s a 20 GB pack then never arrives (Krea 2 on the
//! Mac, 3.1.4 integration, 27.11.2026: 11.8 GB of pieces up to 2.1 GB each,
//! none of them of any use).
//!
//! So the large files, the ones the hub keeps in LFS and lists with a sha256,
//! come through `voice_loop::fetch` first, the one resumable fetcher LU has:
//! a `.download` twin under a fixed name, a Range request for the rest, the
//! size and the sha256 checked before the file gets its real name. A piece
//! the hub client left is taken over as the twin, its name carries the sha256
//! of the file it belongs to. Afterwards the hub client runs as before; it
//! finds every large file in place and fetches only the small ones:
//!
//! - into a folder (`local_dir`): beside the file, the hub's own record
//!   `.cache/huggingface/download/<path>.metadata` (commit, etag, time) says
//!   the file is the one at that commit,
//! - into the hub cache: the file is `blobs/<sha256>`, and the hub client only
//!   links it into the snapshot.
//!
//! A twin is removed only when it cannot be the file: a wrong sha256 at the
//! end, more bytes than the file has, a server that continues at the wrong
//! place. A stop keeps it.

use std::path::{Path, PathBuf};
use std::time::Instant;

use crate::commands::mlx_snapshot::{human_bytes, RepoFile};
use crate::commands::voice_loop::{fetch, layout::twin, manifest::RemoteFile};
use crate::install_state::InstallSlot;
use crate::os_error;

/// Where the files of one repository go.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Place<'a> {
    /// `snapshot_download(local_dir=...)`: the files at their repo paths.
    LocalDir(&'a Path),
    /// The hub cache folder of the repository (`hub/models--org--name`).
    Cache(&'a Path),
}

/// Who moves the bar while the weights come in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Meter {
    /// A folder watcher (`watch_dir_size`) already measures the folder the
    /// twins grow in.
    Watched,
    /// Nobody else: the bar follows these files.
    Own,
}

/// A 40 digit commit id, as the hub names a revision.
pub(crate) fn is_commit(revision: &str) -> bool {
    revision.len() == 40 && revision.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `fnmatch` as the hub applies `allow_patterns`: `*` also crosses `/`, `?`
/// is one character, `[...]` a set, and a pattern that ends in `/` is the
/// whole folder.
pub(crate) fn hub_pattern_matches(pattern: &str, path: &str) -> bool {
    let pattern = if pattern.ends_with('/') { format!("{pattern}*") } else { pattern.to_string() };
    glob(pattern.as_bytes(), path.as_bytes())
}

fn glob(p: &[u8], s: &[u8]) -> bool {
    match p.first() {
        None => s.is_empty(),
        Some(b'*') => (0..=s.len()).any(|i| glob(&p[1..], &s[i..])),
        Some(b'?') => !s.is_empty() && glob(&p[1..], &s[1..]),
        Some(b'[') => {
            let Some(close) = p.iter().skip(2).position(|&b| b == b']').map(|i| i + 2) else {
                return !s.is_empty() && s[0] == b'[' && glob(&p[1..], &s[1..]);
            };
            let Some(&c) = s.first() else { return false };
            let (negate, set) = match p[1] {
                b'!' => (true, &p[2..close]),
                _ => (false, &p[1..close]),
            };
            let mut hit = false;
            let mut i = 0;
            while i < set.len() {
                if i + 2 < set.len() && set[i + 1] == b'-' {
                    hit |= set[i] <= c && c <= set[i + 2];
                    i += 3;
                } else {
                    hit |= set[i] == c;
                    i += 1;
                }
            }
            hit != negate && glob(&p[close + 1..], &s[1..])
        }
        Some(&b) => s.first() == Some(&b) && glob(&p[1..], &s[1..]),
    }
}

/// The files of `listing` LU fetches itself: the ones the hub lists with a
/// sha256 (its LFS files, the weights) that a pattern asks for. `None` asks
/// for the whole repository.
pub(crate) fn weights_to_fetch(listing: &[RepoFile], patterns: Option<&[String]>) -> Vec<RepoFile> {
    listing
        .iter()
        .filter(|f| f.sha256.is_some() && f.size > 0)
        .filter(|f| patterns.is_none_or(|ps| ps.iter().any(|p| hub_pattern_matches(p, &f.path))))
        .cloned()
        .collect()
}

/// The address the hub serves one file of one commit at.
pub(crate) fn resolve_url(repo: &str, commit: &str, path: &str) -> String {
    let encoded: Vec<String> = path.split('/').map(encode_segment).collect();
    format!("https://huggingface.co/{repo}/resolve/{commit}/{}", encoded.join("/"))
}

fn encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for b in segment.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn sha_of(file: &RepoFile) -> &str {
    file.sha256.as_deref().unwrap_or_default()
}

/// Where the finished file lies.
pub(crate) fn dest_of(place: Place<'_>, file: &RepoFile) -> PathBuf {
    match place {
        Place::LocalDir(dir) => file.path.split('/').fold(dir.to_path_buf(), |p, part| p.join(part)),
        Place::Cache(storage) => storage.join("blobs").join(sha_of(file)),
    }
}

/// The hub's own record beside a file in a `local_dir`.
fn metadata_path(dir: &Path, file: &RepoFile) -> PathBuf {
    let base = dir.join(".cache").join("huggingface").join("download");
    let mut path = file.path.split('/').fold(base, |p, part| p.join(part));
    let mut name = path.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(".metadata");
    path.set_file_name(name);
    path
}

/// The file is in place at its size: fetched by an earlier run, by LU or by
/// the hub client. Its digest was checked when it got its name.
fn whole(place: Place<'_>, file: &RepoFile) -> bool {
    std::fs::metadata(dest_of(place, file)).map(|m| m.is_file() && m.len() == file.size).unwrap_or(false)
}

/// The pieces of `file` that the hub client left, largest first. Their
/// names carry the sha256 of the file they belong to.
fn hub_pieces(place: Place<'_>, file: &RepoFile) -> Vec<(PathBuf, u64)> {
    let sha = sha_of(file);
    let folder = match place {
        Place::LocalDir(dir) => {
            let base = dir.join(".cache").join("huggingface").join("download");
            match file.path.rsplit_once('/') {
                Some((parent, _)) => parent.split('/').fold(base, |p, part| p.join(part)),
                None => base,
            }
        }
        Place::Cache(storage) => storage.join("blobs"),
    };
    let mut pieces: Vec<(PathBuf, u64)> = std::fs::read_dir(&folder)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let ours = name.ends_with(".incomplete") && (name.starts_with(&format!("{sha}.")) || name.contains(&format!(".{sha}.")));
            let meta = entry.metadata().ok()?;
            (ours && meta.is_file() && meta.len() <= file.size).then(|| (entry.path(), meta.len()))
        })
        .collect();
    pieces.sort_by_key(|p| std::cmp::Reverse(p.1));
    pieces
}

/// Take over the largest piece the hub client left as the twin, when it holds
/// more than the twin. The other pieces of the same file are of no use then.
/// Returns the bytes taken over.
pub(crate) fn adopt_hub_piece(place: Place<'_>, file: &RepoFile) -> u64 {
    let dest = dest_of(place, file);
    let partial = twin(&dest);
    let have = std::fs::metadata(&partial).map(|m| m.len()).unwrap_or(0);
    let pieces = hub_pieces(place, file);
    let Some((best, len)) = pieces.first().cloned() else { return 0 };
    if len <= have {
        return 0;
    }
    if let Some(parent) = partial.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return 0;
        }
    }
    if std::fs::rename(&best, &partial).is_err() {
        return 0;
    }
    for (other, _) in pieces.iter().skip(1) {
        let _ = std::fs::remove_file(other);
    }
    len
}

/// The hub's record for a file LU fetched into a `local_dir`, in the form
/// `huggingface_hub/_local_folder.py` writes and reads it: commit, etag (the
/// sha256 for an LFS file), the time. Written after the file got its name, so
/// the time is not older than the file and the record counts.
fn write_hub_record(dir: &Path, file: &RepoFile, commit: &str) -> Result<(), String> {
    let path = metadata_path(dir, file);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| os_error::english(&e))?;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    std::fs::write(&path, format!("{commit}\n{}\n{now}\n", sha_of(file))).map_err(|e| os_error::english(&e))
}

/// The commit `revision` stands for. A commit id is its own answer.
fn commit_of(repo: &str, revision: Option<&str>) -> Result<String, String> {
    match revision {
        Some(rev) if is_commit(rev) => Ok(rev.to_string()),
        Some(rev) => crate::commands::mlx::fetch_revision_commit(repo, rev),
        None => crate::commands::mlx::fetch_revision_commit(repo, "main"),
    }
}

/// What is on disk of `files` already: whole files and twins (after taking
/// over the hub client's pieces).
fn on_disk(place: Place<'_>, files: &[RepoFile]) -> (u64, bool) {
    let mut bytes = 0;
    let mut partial = false;
    for f in files {
        if whole(place, f) {
            bytes += f.size;
            continue;
        }
        adopt_hub_piece(place, f);
        let have = std::fs::metadata(twin(&dest_of(place, f))).map(|m| m.len()).unwrap_or(0).min(f.size);
        partial |= have > 0;
        bytes += have;
    }
    (bytes, partial)
}

/// Fetch the weights of `repo` that `patterns` ask for, then leave the rest
/// to the hub client. A listing or a commit that cannot be read leaves all
/// of it to the hub client, as before.
pub(crate) fn prefetch_patterns(
    slot: &InstallSlot,
    repo: &str,
    revision: Option<&str>,
    patterns: Option<&[String]>,
    place: Place<'_>,
    meter: Meter,
) -> Result<(), String> {
    let listing = match crate::commands::mlx::fetch_repo_listing(repo, revision.unwrap_or("main")) {
        Ok(listing) => listing,
        Err(e) if crate::commands::mlx::is_hub_denied(&e) => return Err(e),
        Err(e) => {
            slot.log(format!("could not list {repo} ({e}), the hub client fetches it on its own"));
            return Ok(());
        }
    };
    prefetch(slot, repo, revision, &weights_to_fetch(&listing, patterns), place, meter)
}

/// Fetch `files` (LFS files of `repo`, with their sha256) to `place`.
pub(crate) fn prefetch(
    slot: &InstallSlot,
    repo: &str,
    revision: Option<&str>,
    files: &[RepoFile],
    place: Place<'_>,
    meter: Meter,
) -> Result<(), String> {
    let files: Vec<RepoFile> = files.iter().filter(|f| f.sha256.is_some() && f.size > 0).cloned().collect();
    if files.is_empty() {
        return Ok(());
    }
    let commit = match commit_of(repo, revision) {
        Ok(commit) => commit,
        Err(e) if crate::commands::mlx::is_hub_denied(&e) => return Err(e),
        Err(e) => {
            slot.log(format!("could not pin {repo} to a commit ({e}), the hub client fetches it on its own"));
            return Ok(());
        }
    };
    fetch_into(slot, &files, place, meter, &commit, &|f: &RepoFile| resolve_url(repo, &commit, &f.path))
}

/// The part of `prefetch` after the commit is known; `url_of` names where
/// each file is served (a loopback server in the tests).
fn fetch_into(
    slot: &InstallSlot,
    files: &[RepoFile],
    place: Place<'_>,
    meter: Meter,
    commit: &str,
    url_of: &dyn Fn(&RepoFile) -> String,
) -> Result<(), String> {
    let total: u64 = files.iter().map(|f| f.size).sum();
    let (present, partial) = on_disk(place, files);
    if partial || (present > 0 && present < total) {
        // The row says it: what is here stays, the rest comes on top.
        slot.set_resumed(present);
        slot.log(format!("resuming: {} of {} already here", human_bytes(present), human_bytes(total)));
    }
    if present >= total && !partial {
        if let Place::LocalDir(dir) = place {
            for f in files {
                if !metadata_path(dir, f).is_file() {
                    write_hub_record(dir, f, commit)?;
                }
            }
        }
        return Ok(());
    }

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("The download could not be started: {}.", os_error::io_english(&e)))?;
    let client = fetch::http_client()?;
    let token = crate::commands::mlx::hf_token();
    let cancel = slot.cancel_flag();
    let started = Instant::now();
    let mut before = 0u64;
    for file in files {
        let dest = dest_of(place, file);
        if !whole(place, file) {
            let remote = RemoteFile { url: url_of(file), size: file.size, sha256: sha_of(file).to_string() };
            let meter_slot = slot.clone();
            let offset = before;
            let mut on_progress = move |done: u64| {
                if meter == Meter::Own {
                    let all = offset + done;
                    let seconds = started.elapsed().as_secs_f64().max(0.001);
                    let fresh = all.saturating_sub(present);
                    meter_slot.set_download(all, total, (fresh as f64 / seconds) as u64);
                }
            };
            let log_slot = slot.clone();
            let path = file.path.clone();
            let size = file.size;
            let mut on_resume = move |have: u64| {
                log_slot.log(format!("continuing {path} at {} of {}", human_bytes(have), human_bytes(size)));
            };
            let fetched = runtime.block_on(fetch::fetch_verified_resuming(
                &client,
                &remote,
                &dest,
                token.as_deref(),
                &cancel,
                &mut on_progress,
                &mut on_resume,
            ));
            if let Err(e) = fetched {
                if meter == Meter::Own {
                    slot.set_download(0, 0, 0);
                }
                if let fetch::FetchError::Http(status) = e {
                    if let Some(why) = crate::commands::mlx::hub_denied_message(status, token.is_some()) {
                        return Err(why.to_string());
                    }
                }
                return Err(e.user_message(&file.path));
            }
            // The other pieces the hub client left of this file.
            for (piece, _) in hub_pieces(place, file) {
                let _ = std::fs::remove_file(piece);
            }
        }
        if let Place::LocalDir(dir) = place {
            write_hub_record(dir, file, commit)?;
        }
        before += file.size;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lfs(path: &str, size: u64, sha: char) -> RepoFile {
        RepoFile { path: path.into(), size, sha256: Some(std::iter::repeat_n(sha, 64).collect()) }
    }

    #[test]
    fn the_patterns_match_as_the_hub_matches_them() {
        assert!(hub_pattern_matches("transformer/*", "transformer/a/b.safetensors"));
        assert!(hub_pattern_matches("*.safetensors", "text_encoder/0.safetensors"));
        assert!(hub_pattern_matches("text_encoder/", "text_encoder/model.safetensors"));
        assert!(hub_pattern_matches("model-0000[1-3]-of-00003.safetensors", "model-00002-of-00003.safetensors"));
        assert!(!hub_pattern_matches("model-0000[!1]-of-00003.safetensors", "model-00001-of-00003.safetensors"));
        assert!(hub_pattern_matches("vae/config.json", "vae/config.json"));
        assert!(!hub_pattern_matches("vae/config.json", "vae/config.jsonx"));
        assert!(!hub_pattern_matches("*.gguf", "model.safetensors"));
        assert!(hub_pattern_matches("?.safetensors", "3.safetensors"));
    }

    #[test]
    fn only_the_listed_weights_a_pattern_asks_for_are_fetched_here() {
        let listing = vec![
            lfs("transformer/0.safetensors", 10, 'a'),
            lfs("vae/0.safetensors", 5, 'b'),
            RepoFile { path: "transformer/config.json".into(), size: 300, sha256: None },
        ];
        let some = weights_to_fetch(&listing, Some(&["transformer/*".to_string(), "vae/config.json".to_string()]));
        assert_eq!(some.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["transformer/0.safetensors"]);
        assert_eq!(weights_to_fetch(&listing, None).len(), 2);
    }

    #[test]
    fn the_address_is_pinned_to_the_commit_and_encoded() {
        let commit = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(
            resolve_url("org/name", commit, "text_encoder/model 1.safetensors"),
            format!("https://huggingface.co/org/name/resolve/{commit}/text_encoder/model%201.safetensors")
        );
        assert!(is_commit(commit));
        assert!(!is_commit("main"));
    }

    #[test]
    fn a_piece_the_hub_client_left_becomes_the_twin_in_a_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let file = lfs("text_encoder/0.safetensors", 1000, 'c');
        let sha = sha_of(&file).to_string();
        let pieces = dir.join(".cache/huggingface/download/text_encoder");
        std::fs::create_dir_all(&pieces).unwrap();
        std::fs::write(pieces.join(format!("13lWd3rXHrjXtEhrgKAc7_WSE5Y=.{sha}.5ea3ab58.incomplete")), vec![1u8; 600]).unwrap();
        std::fs::write(pieces.join(format!("13lWd3rXHrjXtEhrgKAc7_WSE5Y=.{sha}.4fb7a3e7.incomplete")), vec![1u8; 200]).unwrap();
        // A piece of another file stays where it is.
        std::fs::write(pieces.join(format!("x=.{}.1.incomplete", "d".repeat(64))), vec![1u8; 50]).unwrap();

        assert_eq!(adopt_hub_piece(Place::LocalDir(dir), &file), 600);
        let twin_path = twin(&dir.join("text_encoder/0.safetensors"));
        assert_eq!(std::fs::metadata(&twin_path).unwrap().len(), 600);
        let left: Vec<String> = std::fs::read_dir(&pieces).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(left.len(), 1, "{left:?}");
        assert!(left[0].starts_with("x="));
        // Nothing larger than the twin is left: a second look takes nothing.
        assert_eq!(adopt_hub_piece(Place::LocalDir(dir), &file), 0);
    }

    #[test]
    fn a_piece_in_the_hub_cache_becomes_the_twin_of_the_blob() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = tmp.path().join("models--org--name");
        let file = lfs("unet/diffusion_pytorch_model.safetensors", 1000, 'e');
        std::fs::create_dir_all(storage.join("blobs")).unwrap();
        std::fs::write(storage.join("blobs").join(format!("{}.incomplete", sha_of(&file))), vec![2u8; 700]).unwrap();
        assert_eq!(adopt_hub_piece(Place::Cache(&storage), &file), 700);
        assert_eq!(std::fs::metadata(twin(&storage.join("blobs").join(sha_of(&file)))).unwrap().len(), 700);
    }

    #[test]
    fn a_piece_larger_than_the_file_is_not_taken_over() {
        let tmp = tempfile::tempdir().unwrap();
        let file = lfs("a.safetensors", 100, 'f');
        let pieces = tmp.path().join(".cache/huggingface/download");
        std::fs::create_dir_all(&pieces).unwrap();
        std::fs::write(pieces.join(format!("h.{}.r.incomplete", sha_of(&file))), vec![0u8; 150]).unwrap();
        assert_eq!(adopt_hub_piece(Place::LocalDir(tmp.path()), &file), 0);
    }

    #[test]
    fn the_record_is_the_one_the_hub_client_reads() {
        let tmp = tempfile::tempdir().unwrap();
        let file = lfs("text_encoder/0.safetensors", 10, 'a');
        let dest = dest_of(Place::LocalDir(tmp.path()), &file);
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        std::fs::write(&dest, b"0123456789").unwrap();
        write_hub_record(tmp.path(), &file, "0123456789abcdef0123456789abcdef01234567").unwrap();
        let raw = std::fs::read_to_string(tmp.path().join(".cache/huggingface/download/text_encoder/0.safetensors.metadata")).unwrap();
        let lines: Vec<&str> = raw.lines().collect();
        assert_eq!(lines[0], "0123456789abcdef0123456789abcdef01234567");
        assert_eq!(lines[1], "a".repeat(64));
        // The hub keeps the record while the file is not newer than it
        // (`stat.st_mtime - 1 <= timestamp`).
        let stamp: f64 = lines[2].parse().unwrap();
        let mtime = std::fs::metadata(&dest).unwrap().modified().unwrap().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64();
        assert!(mtime - 1.0 <= stamp);
    }

    fn sha_hex(bytes: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
    }

    fn body(len: usize) -> Vec<u8> {
        (0..len).map(|i| (i * 7 % 253) as u8).collect()
    }

    const COMMIT: &str = "0123456789abcdef0123456789abcdef01234567";

    /// The install thread runs `prefetch` outside any runtime; the server
    /// lives on a runtime of its own.
    fn served(data: Vec<u8>) -> (tokio::runtime::Runtime, crate::commands::voice_loop::fetch::test_server::TestServer) {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
        let server = rt.block_on(crate::commands::voice_loop::fetch::test_server::start(data));
        (rt, server)
    }

    #[test]
    fn a_cut_line_and_a_restart_continue_the_file_and_the_hub_record_follows() {
        let data = body(500_000);
        let (_rt, server) = served(data.clone());
        let file = RepoFile { path: "transformer/0.safetensors".into(), size: data.len() as u64, sha256: Some(sha_hex(&data)) };
        let tmp = tempfile::tempdir().unwrap();
        let place = Place::LocalDir(tmp.path());
        let url = server.url.clone();

        // The first run: the server stops answering after a fifth. Every
        // try fails without a byte, the run gives up and keeps the twin.
        server.behaviour.lock().unwrap().cut_first_response_at = Some(100_000);
        let slot = InstallSlot::default();
        slot.start();
        {
            let b = server.behaviour.clone();
            // After the first, cut response: a dead line.
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(150));
                b.lock().unwrap().status = Some(503);
            });
        }
        let first = fetch_into(&slot, std::slice::from_ref(&file), place, Meter::Own, COMMIT, &|_| url.clone());
        assert!(first.is_err(), "{first:?}");
        let kept = std::fs::metadata(twin(&dest_of(place, &file))).unwrap().len();
        assert_eq!(kept, 100_000);

        // The app is started again, the line is back.
        server.behaviour.lock().unwrap().status = None;
        let slot = InstallSlot::default();
        slot.start();
        fetch_into(&slot, std::slice::from_ref(&file), place, Meter::Own, COMMIT, &|_| url.clone()).unwrap();
        assert_eq!(std::fs::read(dest_of(place, &file)).unwrap(), data);
        assert!(!twin(&dest_of(place, &file)).exists());
        let ranges = server.ranges.lock().unwrap().clone();
        assert_eq!(ranges.last().unwrap().as_deref(), Some("bytes=100000-"), "{ranges:?}");
        // The row says it resumed, with what was there already.
        let shown = slot.snapshot();
        assert_eq!(shown.resumed_bytes, 100_000);
        assert!(shown.logs.iter().any(|l| l.contains("resuming")), "{:?}", shown.logs);
        assert!(shown.logs.iter().any(|l| l.contains("continuing transformer/0.safetensors at")), "{:?}", shown.logs);
        // The hub client finds the file at this commit and leaves it.
        let record = std::fs::read_to_string(tmp.path().join(".cache/huggingface/download/transformer/0.safetensors.metadata")).unwrap();
        assert!(record.starts_with(&format!("{COMMIT}\n{}\n", sha_hex(&data))));
    }

    #[test]
    fn the_piece_of_the_hub_client_is_continued_not_fetched_again() {
        let data = body(400_000);
        let (_rt, server) = served(data.clone());
        let sha = sha_hex(&data);
        let file = RepoFile { path: "text_encoder/0.safetensors".into(), size: data.len() as u64, sha256: Some(sha.clone()) };
        let tmp = tempfile::tempdir().unwrap();
        let pieces = tmp.path().join(".cache/huggingface/download/text_encoder");
        std::fs::create_dir_all(&pieces).unwrap();
        std::fs::write(pieces.join(format!("13lW=.{sha}.83c768a5.incomplete")), &data[..250_000]).unwrap();
        let slot = InstallSlot::default();
        slot.start();
        let url = server.url.clone();
        fetch_into(&slot, std::slice::from_ref(&file), Place::LocalDir(tmp.path()), Meter::Watched, COMMIT, &|_| url.clone()).unwrap();
        assert_eq!(std::fs::read(tmp.path().join("text_encoder/0.safetensors")).unwrap(), data);
        assert_eq!(server.ranges.lock().unwrap().clone(), vec![Some("bytes=250000-".to_string())]);
        assert_eq!(slot.snapshot().resumed_bytes, 250_000);
        // A watcher moves the bar: this run left it alone.
        assert_eq!(slot.snapshot().download_total, 0);
    }

    #[test]
    fn a_piece_that_is_not_the_file_is_thrown_away_at_the_checksum() {
        let data = body(300_000);
        let (_rt, server) = served(data.clone());
        let sha = sha_hex(&data);
        let file = RepoFile { path: "a.safetensors".into(), size: data.len() as u64, sha256: Some(sha.clone()) };
        let tmp = tempfile::tempdir().unwrap();
        let pieces = tmp.path().join(".cache/huggingface/download");
        std::fs::create_dir_all(&pieces).unwrap();
        // Holes where bytes should be: the end shows it.
        std::fs::write(pieces.join(format!("h.{sha}.r.incomplete")), vec![0u8; 120_000]).unwrap();
        let slot = InstallSlot::default();
        slot.start();
        let url = server.url.clone();
        let result = fetch_into(&slot, std::slice::from_ref(&file), Place::LocalDir(tmp.path()), Meter::Own, COMMIT, &|_| url.clone());
        assert!(result.unwrap_err().contains("did not match its checksum"));
        assert!(!twin(&tmp.path().join("a.safetensors")).exists() && !tmp.path().join("a.safetensors").exists());
        // The next start fetches it whole and right.
        fetch_into(&slot, std::slice::from_ref(&file), Place::LocalDir(tmp.path()), Meter::Own, COMMIT, &|_| url.clone()).unwrap();
        assert_eq!(std::fs::read(tmp.path().join("a.safetensors")).unwrap(), data);
    }

    #[test]
    fn a_stop_keeps_what_arrived() {
        let data = body(300_000);
        let (_rt, server) = served(data.clone());
        server.behaviour.lock().unwrap().cut_every_response_at = Some(50_000);
        let file = RepoFile { path: "a.safetensors".into(), size: data.len() as u64, sha256: Some(sha_hex(&data)) };
        let tmp = tempfile::tempdir().unwrap();
        let slot = InstallSlot::default();
        slot.start();
        let stopper = slot.clone();
        // Stop once the first part is on disk, not after a fixed time: on a
        // slow runner 60 ms could come before the first byte.
        let watched = twin(&tmp.path().join("a.safetensors"));
        std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while std::fs::metadata(&watched).map(|m| m.len()).unwrap_or(0) < 50_000 && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            stopper.cancel();
        });
        let url = server.url.clone();
        let result = fetch_into(&slot, std::slice::from_ref(&file), Place::LocalDir(tmp.path()), Meter::Own, COMMIT, &|_| url.clone());
        assert!(result.is_err());
        assert!(std::fs::metadata(twin(&tmp.path().join("a.safetensors"))).unwrap().len() >= 50_000);
    }

    #[test]
    fn the_blob_of_the_cache_is_named_by_its_sha256() {
        let file = lfs("unet/x.safetensors", 1, 'b');
        assert_eq!(dest_of(Place::Cache(Path::new("/c/models--o--n")), &file), Path::new("/c/models--o--n/blobs").join("b".repeat(64)));
        assert_eq!(dest_of(Place::LocalDir(Path::new("/d")), &file), Path::new("/d/unet/x.safetensors"));
    }

    /// The real run on the Mac (A84): a small file of an official repository
    /// from Hugging Face itself, stopped in the middle, then started again.
    /// Run by hand with `LU_REAL_DIR=<empty folder>`; it fetches 91 MB at
    /// 3 MB/s.
    #[test]
    #[ignore = "real network, by hand"]
    fn real_run_a_stopped_hub_file_continues_where_it_stopped() {
        let Some(dir) = std::env::var_os("LU_REAL_DIR").map(PathBuf::from) else { return };
        crate::commands::download::set_download_limit(3.0).unwrap();
        let repo = "sentence-transformers/all-MiniLM-L6-v2";
        let commit = "1110a243fdf4706b3f48f1d95db1a4f5529b4d41";
        let patterns = vec!["model.safetensors".to_string(), "config.json".to_string()];
        let target = dir.join("model.safetensors");

        let slot = InstallSlot::default();
        slot.start();
        let stopper = slot.clone();
        let watched = twin(&target);
        std::thread::spawn(move || loop {
            if std::fs::metadata(&watched).map(|m| m.len()).unwrap_or(0) >= 25_000_000 {
                stopper.cancel();
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        });
        let started = Instant::now();
        let first = prefetch_patterns(&slot, repo, Some(commit), Some(&patterns), Place::LocalDir(&dir), Meter::Own);
        let kept = std::fs::metadata(twin(&target)).map(|m| m.len()).unwrap_or(0);
        println!("REAL first run: {:?} after {:.1} s, twin {kept} bytes", first, started.elapsed().as_secs_f64());
        assert!(first.is_err() && (25_000_000..90_868_376).contains(&kept));

        let slot = InstallSlot::default();
        slot.start();
        let started = Instant::now();
        prefetch_patterns(&slot, repo, Some(commit), Some(&patterns), Place::LocalDir(&dir), Meter::Own).unwrap();
        let shown = slot.snapshot();
        println!("REAL second run: {:.1} s, resumed_bytes {}, logs {:?}", started.elapsed().as_secs_f64(), shown.resumed_bytes, shown.logs);
        assert_eq!(std::fs::metadata(&target).unwrap().len(), 90_868_376);
        assert!(!twin(&target).exists());
        assert_eq!(shown.resumed_bytes, kept);
        assert!(shown.logs.iter().any(|l| l.starts_with("continuing model.safetensors at")));
        let record = std::fs::read_to_string(dir.join(".cache/huggingface/download/model.safetensors.metadata")).unwrap();
        assert!(record.starts_with(&format!("{commit}\n53aa51172d142c89d9012cce15ae4d6cc0ca6895895114379cacb4fab128d9db\n")));
        // config.json is no LFS file: the hub client fetches it.
        assert!(!dir.join("config.json").exists());
        crate::commands::download::set_download_limit(0.0).unwrap();
    }
}
