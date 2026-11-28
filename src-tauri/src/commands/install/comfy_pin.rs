//! The ComfyUI release LU installs, and how an LU install stays on it.
//!
//! Until 3.0.9 the installer cloned whatever `master` was at that minute and
//! Update ran `git pull --ff-only`, so two customers who installed a day
//! apart ran different ComfyUIs, and a bad commit upstream reached every new
//! install the moment it landed. Now a fresh install clones the tag below
//! (full history, so a later move to a newer tag is a local checkout) and
//! Update sets an LU install to that tag again, fetching it first.
//!
//! Only a ComfyUI that LU itself cloned is pinned. It is recognised by a
//! marker file inside its `.git` folder, written right after LU's clone:
//! inside `.git` so `git status` never lists it (Update refuses a dirty tree,
//! see `git_dirty_lines`) and it moves with the folder when the customer
//! moves it. A ComfyUI the customer brought along (a portable, Stability
//! Matrix, their own clone) has no marker and keeps the old behaviour, a
//! fast-forward pull of its own branch, or no update at all without git.
//!
//! Model gates on the TypeScript side ("needs ComfyUI X or newer" in
//! `src/api`) ask for up to ComfyUI 0.45.0 today (MiniMax H3 Image); the pin
//! has to stay at or above the highest of them, or "Update ComfyUI" can never
//! open the gate for an LU install. A test below reads the gates.

use std::path::Path;

/// Where ComfyUI comes from.
pub(crate) const COMFYUI_REPO_URL: &str = "https://github.com/comfyanonymous/ComfyUI.git";

/// One ComfyUI release: the tag and the commit LU tested under that tag.
///
/// A tag is a movable pointer (the same reason `scripts/build-llama.sh` keeps
/// tag AND commit for llama.cpp): upstream can delete and re-create it on
/// another commit. The commit is the checksum. A clone or an update whose
/// HEAD is not exactly this commit is refused and rolled back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ComfyPin {
    pub(crate) tag: &'static str,
    pub(crate) commit: &'static str,
}

/// 314-PINS, 26.11.2026: the pin LU 3.1.4 ships. Raised from v0.42.4
/// because MiniMax H3 Image needs 0.45.0 (MiniMaxH3ImageConditioning, PR
/// #17655) and the old pin kept every LU install below it. Commit resolved
/// with `git ls-remote --tags` on 27.11.2026 (lightweight tag, no `^{}`).
///
/// Evidence so far: on a Mac (CPU) the app's own clone and update code
/// reached this commit, ComfyUI 0.46.0 started from it and ran a graph
/// without a model, and /prompt accepted the H3 Image graphs
/// (uebergabe-314/314-PINS). Not rendered on a GPU yet: that run belongs to
/// the Windows block (uebergabe-310/314-WINDOWS/314-PINS.md).
const V0_46_0: ComfyPin = ComfyPin { tag: "v0.46.0", commit: "a277b5bf213e8a44fa34817b7770b54f86ef4cea" };

/// The way back: the pin of LU 3.0.9 to 3.1.3 (22.10.2026). Going back is
/// the one line `COMFYUI_PIN = V0_42_4`, plus lowering the MiniMax H3 Image
/// gate in `src/api`, which `the_pin_opens_every_model_gate` will demand.
/// An LU install already on 0.46.0 is set back by Update like any move.
#[allow(dead_code)]
const V0_42_4: ComfyPin = ComfyPin { tag: "v0.42.4", commit: "3f438ca69f3d0efc5f748de055daeea9ba26ee50" };

/// The ComfyUI release LU installs and updates its own install to.
pub(crate) const COMFYUI_PIN: ComfyPin = V0_46_0;

/// What `git clone` of the pinned release fetches, for the bar of the first
/// install step. git says no size into a pipe, so this is the pack of a
/// full clone of v0.46.0, measured on 28.11.2026 (107,988,058 bytes). The
/// repository grows a little with every release: the bar is clamped to this
/// number and the step ends when git does, so a slightly larger clone stands
/// at the end of the bar for a moment instead of running past it.
pub(crate) const COMFYUI_CLONE_BYTES: u64 = 108_000_000;

/// Bytes and bytes per second of a running clone: what has arrived in the
/// folder, never more than `total`, over the time it took.
pub(crate) fn clone_reading(arrived: u64, total: u64, elapsed_secs: f64) -> (u64, f64) {
    let done = arrived.min(total);
    (done, if elapsed_secs > 0.5 { done as f64 / elapsed_secs } else { 0.0 })
}

/// The pinned tag, for clone arguments and messages.
pub(crate) const COMFYUI_PINNED_TAG: &str = COMFYUI_PIN.tag;

/// The commit the pinned tag has to point at.
pub(crate) const COMFYUI_PINNED_COMMIT: &str = COMFYUI_PIN.commit;

/// The marker's name inside `.git`.
const LU_INSTALL_MARKER: &str = "lu-installed";

/// The arguments after `git clone` for a pinned install, without the target
/// folder. `--branch` takes a tag as well and leaves the checkout detached on
/// it; without `--depth` or `--single-branch` the whole history and every
/// branch come along, so an update to a later tag needs no reclone.
pub(crate) fn pinned_clone_args() -> [&'static str; 3] {
    ["--branch", COMFYUI_PINNED_TAG, COMFYUI_REPO_URL]
}

/// Note in `comfy_dir/.git` that LU cloned this ComfyUI. An error only when
/// `.git` is not a folder or cannot be written; the caller logs it and goes
/// on, an unmarked install simply keeps updating the old way.
pub(crate) fn mark_lu_installed(comfy_dir: &Path) -> Result<(), String> {
    let git_dir = comfy_dir.join(".git");
    if !git_dir.is_dir() {
        return Err(format!("{} is not a git folder", git_dir.display()));
    }
    std::fs::write(
        git_dir.join(LU_INSTALL_MARKER),
        format!("Installed by LU on ComfyUI {COMFYUI_PINNED_TAG}. LU keeps this ComfyUI on its tested release.\n"),
    )
    .map_err(|e| crate::os_error::english(&e))
}

/// Did LU clone this ComfyUI? Only then may Update move it to the pin.
pub(crate) fn is_lu_installed(comfy_dir: &Path) -> bool {
    comfy_dir.join(".git").join(LU_INSTALL_MARKER).is_file()
}

/// `git` inside `dir`, output captured, never waiting for a password.
fn git_ok(dir: &Path, args: &[&str]) -> Result<String, String> {
    let output = super::custom_nodes::git_in(dir, args)?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// The commit a tag points at, if the checkout knows the tag.
fn tag_commit(dir: &Path, tag: &str) -> Option<String> {
    git_ok(dir, &["rev-parse", "--verify", "--quiet", &format!("refs/tags/{tag}^{{commit}}")]).ok()
}

/// What [`checkout_pinned_tag`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PinOutcome {
    /// HEAD already was the tag's commit; nothing moved.
    AlreadyThere,
    /// HEAD moved to the tag's commit.
    Moved,
}

/// The first 8 characters of a commit, for a message a customer reads.
fn short(commit: &str) -> &str {
    &commit[..commit.len().min(8)]
}

/// Is HEAD of `dir` exactly `commit`?
fn head_is(dir: &Path, commit: &str) -> Result<(), String> {
    let head = git_ok(dir, &["rev-parse", "HEAD"])?;
    if head.eq_ignore_ascii_case(commit) {
        Ok(())
    } else {
        Err(head)
    }
}

/// Right after LU's own clone: is the checkout exactly on the pinned commit?
/// Err is the finished sentence for the install log.
pub(crate) fn verify_pinned_clone(dir: &Path, pin: ComfyPin) -> Result<(), String> {
    match head_is(dir, pin.commit) {
        Ok(()) => Ok(()),
        Err(head) => Err(format!(
            "The downloaded ComfyUI {tag} is on commit {got}, but LU tested {tag} at commit {want}. \
             The release was changed upstream, so LU does not install it and removed the download. \
             Nothing else was changed. Try again later, or report this if it keeps happening.",
            tag = pin.tag,
            got = short(&head),
            want = short(pin.commit),
        )),
    }
}

/// Remove a clone [`verify_pinned_clone`] refused, so no half install stays
/// behind. `existed_before`: the target folder was already there (empty, or
/// git would not have cloned into it) and stays, emptied; otherwise it goes.
pub(crate) fn discard_refused_clone(dir: &Path, existed_before: bool) -> Result<(), String> {
    if !existed_before {
        return std::fs::remove_dir_all(dir).map_err(|e| crate::os_error::english(&e));
    }
    for entry in std::fs::read_dir(dir).map_err(|e| crate::os_error::english(&e))? {
        let path = entry.map_err(|e| crate::os_error::english(&e))?.path();
        let removed = if path.is_dir() && !path.is_symlink() {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
        removed.map_err(|e| crate::os_error::english(&e))?;
    }
    Ok(())
}

/// Where HEAD was before a move: the branch, if any, and the commit.
struct Before {
    branch: Option<String>,
    commit: String,
}

/// Put the checkout back on `before`. A plain checkout, never a hard reset:
/// the Install path calls this without Update's clean tree check, and a
/// customer's local change must survive a failed move.
fn go_back(dir: &Path, before: &Before) -> String {
    let target = before.branch.as_deref().unwrap_or(&before.commit);
    let mut args = vec!["-c", "advice.detachedHead=false", "checkout"];
    if before.branch.is_none() {
        args.push("--detach");
    }
    args.push(target);
    let result = git_ok(dir, &args).and_then(|_| head_is(dir, &before.commit).map_err(|head| format!("HEAD is on {}", short(&head))));
    match result {
        Ok(()) => format!("ComfyUI is back on the commit it had before ({}).", short(&before.commit)),
        Err(e) => format!(
            "Going back to the commit it had before ({}) failed as well, so ComfyUI may be between \
             two versions. Run Update ComfyUI again.\n{e}",
            short(&before.commit)
        ),
    }
}

/// Put an LU install on `pin`, detached, and nowhere else.
///
/// `fetch` is the Update case: `git fetch --tags origin` first, so a newer
/// LU with a newer pin finds its tag. A fetch that fails (offline box, a
/// firewall) is not fatal while the tag is already known locally, the
/// install case where the clone brought it; without the tag it is the error.
///
/// 314-PINS: the tag has to point at `pin.commit` before anything moves (a
/// re-created tag is refused, nothing changed), and HEAD has to be exactly
/// that commit after the checkout. A checkout that fails, or lands anywhere
/// else, is undone: the checkout goes back to its branch or commit from
/// before, and the Err says whether that worked.
pub(crate) fn checkout_pinned_tag(dir: &Path, pin: ComfyPin, fetch: bool) -> Result<PinOutcome, String> {
    let tag = pin.tag;
    let mut fetch_error = None;
    if fetch || tag_commit(dir, tag).is_none() {
        if let Err(e) = git_ok(dir, &["fetch", "--tags", "origin"]) {
            fetch_error = Some(e);
        }
    }
    let Some(target) = tag_commit(dir, tag) else {
        return Err(match fetch_error {
            Some(e) => format!("Could not fetch the ComfyUI release {tag}: {e}"),
            None => format!("The ComfyUI release {tag} does not exist in this checkout's origin."),
        });
    };
    if !target.eq_ignore_ascii_case(pin.commit) {
        return Err(format!(
            "The ComfyUI release {tag} points at commit {got}, but LU tested {tag} at commit {want}. \
             The release was changed upstream, so LU does not move to it.",
            got = short(&target),
            want = short(pin.commit),
        ));
    }
    let before = Before {
        branch: git_ok(dir, &["symbolic-ref", "-q", "--short", "HEAD"]).ok().filter(|b| !b.is_empty()),
        commit: git_ok(dir, &["rev-parse", "HEAD"])?,
    };
    if before.commit.eq_ignore_ascii_case(pin.commit) {
        return Ok(PinOutcome::AlreadyThere);
    }
    if let Err(e) = git_ok(dir, &["-c", "advice.detachedHead=false", "checkout", "--detach", pin.commit]) {
        return Err(format!("Could not check out the ComfyUI release {tag}: {e}\n{}", go_back(dir, &before)));
    }
    if let Err(head) = head_is(dir, pin.commit) {
        return Err(format!(
            "After the checkout ComfyUI is on commit {got}, not on the tested commit {want} of {tag}.\n{}",
            go_back(dir, &before),
            got = short(&head),
            want = short(pin.commit),
        ));
    }
    Ok(PinOutcome::Moved)
}

#[cfg(test)]
mod tests {
    /// David, 25.11.2026: every download shows a bar, MB of MB, a speed and
    /// the time left. The clone was the one install step with a line only.
    #[test]
    fn a_running_clone_has_bytes_and_a_speed() {
        assert_eq!(clone_reading(54_000_000, COMFYUI_CLONE_BYTES, 20.0), (54_000_000, 2_700_000.0));
        // A clone that grew past the measured size stands at the end.
        assert_eq!(clone_reading(130_000_000, COMFYUI_CLONE_BYTES, 40.0).0, COMFYUI_CLONE_BYTES);
        assert_eq!(clone_reading(1_000, COMFYUI_CLONE_BYTES, 0.2), (1_000, 0.0));
        let install = include_str!("comfy_install.rs");
        assert!(install.contains("clone_reading(crate::install_state::dir_size(&target_dir), super::comfy_pin::COMFYUI_CLONE_BYTES"), "the clone step no longer measures");
    }

    use super::*;
    use std::path::PathBuf;

    fn git(dir: &Path, args: &[&str]) -> String {
        let mut all = vec!["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
        all.extend_from_slice(args);
        git_ok(dir, &all).unwrap_or_else(|e| panic!("git {args:?} failed: {e}"))
    }

    /// An origin with three commits: `v0.41.0`, then the pinned tag, then a
    /// newer master commit nobody tested. Returns the temp dir, the origin and
    /// the three commit ids in that order.
    fn origin() -> (tempfile::TempDir, PathBuf, [String; 3]) {
        let tmp = tempfile::tempdir().unwrap();
        let origin = tmp.path().join("origin");
        std::fs::create_dir(&origin).unwrap();
        git(&origin, &["init", "-b", "master"]);
        git(&origin, &["config", "core.autocrlf", "false"]);
        let mut ids = Vec::new();
        for (content, tag) in [("old", Some("v0.41.0")), ("pinned", Some(COMFYUI_PINNED_TAG)), ("untested", None)] {
            std::fs::write(origin.join("main.py"), content).unwrap();
            git(&origin, &["add", "."]);
            git(&origin, &["commit", "-m", content]);
            if let Some(t) = tag {
                git(&origin, &["tag", t]);
            }
            ids.push(git(&origin, &["rev-parse", "HEAD"]));
        }
        (tmp, origin, ids.try_into().unwrap())
    }

    /// A pin on a test origin's commit. Leaked: `ComfyPin` holds statics,
    /// and a test process lives for a few seconds.
    fn pin(tag: &str, commit: &str) -> ComfyPin {
        ComfyPin { tag: Box::leak(tag.to_string().into_boxed_str()), commit: Box::leak(commit.to_string().into_boxed_str()) }
    }

    fn clone_pinned(origin: &Path, target: &Path) {
        // The real argument list with the test origin in place of GitHub.
        let mut args: Vec<&str> = pinned_clone_args().to_vec();
        assert_eq!(args[2], COMFYUI_REPO_URL);
        let origin_str = origin.to_string_lossy().to_string();
        args[2] = &origin_str;
        let target_str = target.to_string_lossy().to_string();
        let mut all = vec!["clone"];
        all.extend(args);
        all.push(&target_str);
        git(origin.parent().unwrap(), &all);
    }

    #[test]
    fn the_pin_is_the_checked_release() {
        assert_eq!(COMFYUI_PINNED_TAG, "v0.46.0");
        assert_eq!(COMFYUI_PINNED_COMMIT, "a277b5bf213e8a44fa34817b7770b54f86ef4cea");
        // Full hashes only: a short one could match a second commit later.
        for p in [COMFYUI_PIN, V0_42_4] {
            assert_eq!(p.commit.len(), 40, "{p:?}");
            assert!(p.commit.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()), "{p:?}");
        }
        // The way back is an older release than the pin.
        assert!(version_of(V0_42_4.tag) < version_of(COMFYUI_PINNED_TAG));
        assert_eq!(pinned_clone_args(), ["--branch", "v0.46.0", "https://github.com/comfyanonymous/ComfyUI.git"]);
        // Never shallow: an update to a later tag must not need a reclone.
        assert!(!pinned_clone_args().iter().any(|a| a.starts_with("--depth") || *a == "--single-branch"));
    }

    fn version_of(s: &str) -> (u32, u32, u32) {
        let mut parts = s.trim_start_matches('v').split('.').map(|p| p.parse::<u32>().unwrap());
        (parts.next().unwrap(), parts.next().unwrap(), parts.next().unwrap())
    }

    /// 314-PINS: the pin is at or above every "needs ComfyUI X or newer"
    /// the model gates say. Below it, "Update ComfyUI" sets an LU install to
    /// a release the gate still refuses, and the model never runs.
    #[test]
    fn the_pin_opens_every_model_gate() {
        let api = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../src/api");
        let pin = version_of(COMFYUI_PINNED_TAG);
        let mut highest = (0, 0, 0);
        for file in ["dynamic-workflow.ts", "vram-handoff.ts", "qwen-enhancer.ts"] {
            let text = std::fs::read_to_string(api.join(file)).unwrap_or_else(|e| panic!("{file}: {e}"));
            for (at, _) in text.match_indices("needs ComfyUI ") {
                let rest = &text[at + "needs ComfyUI ".len()..];
                let ver: String = rest.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
                let ver = ver.trim_end_matches('.');
                if ver.split('.').count() == 3 {
                    highest = highest.max(version_of(ver));
                }
            }
        }
        assert!(highest >= (0, 45, 0), "the MiniMax H3 Image gate (0.45.0) was not found");
        assert!(pin >= highest, "pin {COMFYUI_PINNED_TAG} is below the gate {highest:?}");
    }

    #[test]
    fn a_pinned_clone_sits_on_the_tag_with_the_full_history() {
        let (tmp, origin, [old, pinned, untested]) = origin();
        let target = tmp.path().join("ComfyUI");
        clone_pinned(&origin, &target);
        assert_eq!(git(&target, &["rev-parse", "HEAD"]), pinned, "the clone is not on the pinned tag");
        assert_eq!(std::fs::read_to_string(target.join("main.py")).unwrap(), "pinned");
        // History before and after the tag came along.
        git(&target, &["cat-file", "-e", &format!("{old}^{{commit}}")]);
        git(&target, &["cat-file", "-e", &format!("{untested}^{{commit}}")]);
        assert_eq!(checkout_pinned_tag(&target, pin(COMFYUI_PINNED_TAG, &pinned), false).unwrap(), PinOutcome::AlreadyThere);
        verify_pinned_clone(&target, pin(COMFYUI_PINNED_TAG, &pinned)).unwrap();
    }

    #[test]
    fn update_moves_an_lu_install_to_the_pin_and_not_to_master() {
        let (tmp, origin, [_old, pinned, untested]) = origin();
        let target = tmp.path().join("ComfyUI");
        // The state every install before the pin left behind: master.
        git(tmp.path(), &["clone", &origin.to_string_lossy(), &target.to_string_lossy()]);
        assert_eq!(git(&target, &["rev-parse", "HEAD"]), untested);
        assert_eq!(checkout_pinned_tag(&target, pin(COMFYUI_PINNED_TAG, &pinned), true).unwrap(), PinOutcome::Moved);
        assert_eq!(git(&target, &["rev-parse", "HEAD"]), pinned);
        // A second update has nothing to do.
        assert_eq!(checkout_pinned_tag(&target, pin(COMFYUI_PINNED_TAG, &pinned), true).unwrap(), PinOutcome::AlreadyThere);
    }

    #[test]
    fn a_tag_that_arrives_later_is_fetched() {
        let (tmp, origin, _) = origin();
        let target = tmp.path().join("ComfyUI");
        clone_pinned(&origin, &target);
        // A newer LU pins a release that did not exist at install time.
        std::fs::write(origin.join("main.py"), "next").unwrap();
        git(&origin, &["commit", "-am", "next"]);
        git(&origin, &["tag", "v9.0.0"]);
        let next = git(&origin, &["rev-parse", "HEAD"]);
        assert_eq!(checkout_pinned_tag(&target, pin("v9.0.0", &next), true).unwrap(), PinOutcome::Moved);
        assert_eq!(git(&target, &["rev-parse", "HEAD"]), next);
    }

    #[test]
    fn a_missing_tag_is_an_error_and_moves_nothing() {
        let (tmp, origin, [_, pinned, _]) = origin();
        let target = tmp.path().join("ComfyUI");
        clone_pinned(&origin, &target);
        let err = checkout_pinned_tag(&target, pin("v99.0.0", &pinned), true).unwrap_err();
        assert!(err.contains("v99.0.0"), "{err}");
        assert_eq!(git(&target, &["rev-parse", "HEAD"]), pinned, "a failed pin moved the checkout");
    }

    #[test]
    fn an_offline_update_still_pins_with_a_tag_the_clone_brought() {
        let (tmp, origin, [_, pinned, _]) = origin();
        let target = tmp.path().join("ComfyUI");
        git(tmp.path(), &["clone", &origin.to_string_lossy(), &target.to_string_lossy()]);
        // Origin gone: every fetch fails from here on.
        std::fs::remove_dir_all(&origin).unwrap();
        assert_eq!(checkout_pinned_tag(&target, pin(COMFYUI_PINNED_TAG, &pinned), true).unwrap(), PinOutcome::Moved);
        assert_eq!(git(&target, &["rev-parse", "HEAD"]), pinned);
        let err = checkout_pinned_tag(&target, pin("v99.0.0", &pinned), true).unwrap_err();
        assert!(err.contains("Could not fetch"), "{err}");
    }

    #[test]
    fn only_a_folder_lu_marked_counts_as_an_lu_install_and_the_marker_stays_out_of_git_status() {
        let (tmp, origin, _) = origin();
        let target = tmp.path().join("ComfyUI");
        clone_pinned(&origin, &target);
        assert!(!is_lu_installed(&target), "a clone without the marker counts as LU's");
        mark_lu_installed(&target).unwrap();
        assert!(is_lu_installed(&target));
        assert_eq!(git(&target, &["status", "--porcelain"]), "", "the marker made the tree dirty, Update would refuse it");

        // A folder without git (a portable) cannot be marked and is never LU's.
        let portable = tmp.path().join("portable");
        std::fs::create_dir(&portable).unwrap();
        assert!(mark_lu_installed(&portable).is_err());
        assert!(!is_lu_installed(&portable));
    }

    /// 314-PINS: the commit is the checksum. A tag re-created upstream on
    /// another commit moves nothing, and the checkout keeps its branch.
    #[test]
    fn a_tag_on_another_commit_than_the_tested_one_is_refused_and_moves_nothing() {
        let (tmp, origin, [old, _pinned, untested]) = origin();
        let target = tmp.path().join("ComfyUI");
        git(tmp.path(), &["clone", &origin.to_string_lossy(), &target.to_string_lossy()]);
        let err = checkout_pinned_tag(&target, pin(COMFYUI_PINNED_TAG, &old), true).unwrap_err();
        assert!(err.contains("changed upstream") && err.contains(&old[..8]), "{err}");
        assert_eq!(git(&target, &["rev-parse", "HEAD"]), untested, "a refused pin moved the checkout");
        assert_eq!(git(&target, &["symbolic-ref", "--short", "HEAD"]), "master");
    }

    /// A fresh clone of a re-created tag is refused and leaves no half
    /// install: a folder LU created is gone, a folder that was there (empty)
    /// stays empty.
    #[test]
    fn a_fresh_clone_off_the_tested_commit_is_refused_and_removed() {
        let (tmp, origin, [_old, pinned, untested]) = origin();
        git(&origin, &["tag", "-f", COMFYUI_PINNED_TAG, &untested]);

        let target = tmp.path().join("ComfyUI");
        clone_pinned(&origin, &target);
        assert_eq!(git(&target, &["rev-parse", "HEAD"]), untested);
        let err = verify_pinned_clone(&target, pin(COMFYUI_PINNED_TAG, &pinned)).unwrap_err();
        assert!(err.contains(&untested[..8]) && err.contains(&pinned[..8]) && err.contains("removed the download"), "{err}");
        discard_refused_clone(&target, false).unwrap();
        assert!(!target.exists(), "the refused clone is still there");

        let chosen = tmp.path().join("chosen");
        std::fs::create_dir(&chosen).unwrap();
        clone_pinned(&origin, &chosen);
        assert!(verify_pinned_clone(&chosen, pin(COMFYUI_PINNED_TAG, &pinned)).is_err());
        discard_refused_clone(&chosen, true).unwrap();
        assert!(chosen.is_dir(), "the folder the customer chose was removed");
        assert_eq!(std::fs::read_dir(&chosen).unwrap().count(), 0, "the refused clone left files behind");
    }

    /// A hook that runs once and deletes itself, so the way back is a plain
    /// checkout again.
    #[cfg(unix)]
    fn one_shot_post_checkout_hook(repo: &Path, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        let hook = repo.join(".git").join("hooks").join("post-checkout");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        std::fs::write(&hook, format!("#!/bin/sh\nrm -f \"$0\"\n{body}\n")).unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// The way back, case 1: git moved HEAD and then failed (here a failing
    /// post-checkout hook, on a customer box a locked file or a full disk).
    /// The checkout is put back on its branch and commit from before.
    #[cfg(unix)]
    #[test]
    fn a_checkout_that_fails_halfway_is_rolled_back() {
        let (tmp, origin, [_old, pinned, untested]) = origin();
        let target = tmp.path().join("ComfyUI");
        git(tmp.path(), &["clone", &origin.to_string_lossy(), &target.to_string_lossy()]);
        one_shot_post_checkout_hook(&target, "exit 1");
        let err = checkout_pinned_tag(&target, pin(COMFYUI_PINNED_TAG, &pinned), true).unwrap_err();
        assert!(err.contains("Could not check out") && err.contains("is back on"), "{err}");
        assert_eq!(git(&target, &["rev-parse", "HEAD"]), untested, "the failed move was not rolled back");
        assert_eq!(git(&target, &["symbolic-ref", "--short", "HEAD"]), "master", "the branch was lost");
        assert_eq!(git(&target, &["status", "--porcelain"]), "");
    }

    /// The way back, case 2: git reported success, but HEAD is not the
    /// tested commit. Refused and put back where it was (detached, here).
    #[cfg(unix)]
    #[test]
    fn a_checkout_that_lands_off_the_tested_commit_is_rolled_back() {
        let (tmp, origin, [old, pinned, _untested]) = origin();
        let target = tmp.path().join("ComfyUI");
        clone_pinned(&origin, &target);
        git(&target, &["-c", "advice.detachedHead=false", "checkout", "--detach", &old]);
        std::fs::write(origin.join("main.py"), "next").unwrap();
        git(&origin, &["commit", "-am", "next"]);
        git(&origin, &["tag", "v9.0.0"]);
        let next = git(&origin, &["rev-parse", "HEAD"]);
        // Lands one commit short of the target, and says nothing.
        one_shot_post_checkout_hook(&target, "git -c advice.detachedHead=false checkout -q --detach HEAD~1");
        let err = checkout_pinned_tag(&target, pin("v9.0.0", &next), true).unwrap_err();
        assert!(err.contains("not on the tested commit") && err.contains(&next[..8]) && err.contains("is back on"), "{err}");
        assert_eq!(git(&target, &["rev-parse", "HEAD"]), old, "the wrong landing was not rolled back");
        assert_ne!(git(&target, &["rev-parse", "HEAD"]), pinned);
    }
}
