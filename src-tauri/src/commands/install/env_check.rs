//! Der Beweis, dass eine Python-Umgebung wirklich startet.
//!
//! Der geteilte Zustand ist ein einziger Lauf des Prüfskripts: `probe_targets`
//! entscheidet, was importiert wird, `import_probe_script` schreibt das
//! Skript, `run_import_probe_bounded` startet es mit Frist und Abbruch,
//! `parse_import_probe` liest seine Zeilen zurück, und `probe_verdict` fällt
//! aus genau diesem Bericht das Urteil. Sie teilen sich ein Protokoll aus vier
//! Wörtern, das nur hier steht und nirgends sonst gebraucht wird. Läge das
//! Urteil woanders, müsste das Protokoll zweimal gepflegt werden.
//!
//! Warum es ein eigenes Modul ist und nicht bei `comfy_install` liegt: die
//! Prüfung ist der letzte Schritt von DREI Wegen, nämlich Installation,
//! Reparatur und Update. Zwei davon stehen in `comfy_repair`. Ein Modul, das
//! aus zwei anderen gerufen wird, gehört keinem von beiden.
//!
//! Was hier NICHT liegt: die Deutung von pip-Ausgaben. Ob ein Fehlschlag am
//! Netz, an den Rechten oder an einer fehlenden Laufzeit-DLL liegt,
//! entscheidet `pip`, und dieses Modul fragt dort nach. Es entscheidet nur,
//! WAS geheilt wird, nicht, warum ein pip-Lauf misslang.

use std::fs;
use std::io::{BufRead, BufReader};
use std::process::Stdio;
use std::sync::atomic::AtomicU64;
use std::time::Instant;
use crate::os_error;
use crate::commands::torch_wheels;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::python::python_command;
use crate::state::InstallState;

use super::pip::{
    pip_failure_hint, pip_failure_kind, pip_install_streaming_with_retry_raw, push_install_log,
    should_retry_in_user_site, PipFailureKind,
};

/// Import names for the distributions ComfyUI's requirements.txt names.
///
/// ONLY distributions listed here are probed. Deriving an import name from a
/// distribution name is a guess (pyyaml imports as `yaml`, pillow as `PIL`),
/// and a wrong guess would turn a healthy environment into a false alarm and
/// send the customer to Repair environment for nothing. Anything the table
/// does not know is installed but not probed, which is exactly the behaviour
/// before this change.
///
/// The list is names only, it pins no version, and the third column says
/// whether the package is probed even when requirements.txt has stopped naming
/// it. `true` makes this table the floor of the check, which is the whole point
/// of it: pip buys from requirements.txt, so a check that also reads its target
/// state from requirements.txt cannot notice a line that is gone from both
/// halves at once.
///
/// `false` means "probe this one only where the file asks for it", and the two
/// PyTorch side wheels need exactly that. They come from `plan_pytorch_install`
/// and not from this file, and a trio member in `report.missing` empties the
/// heal list for the whole run (`dists_to_heal`) and fails it outright
/// (`probe_verdict`). A floor that demanded torchvision or torchaudio would
/// turn one absent side wheel into an aborted repair. `torch` itself stays on
/// the floor because it is the DLL canary and is added first regardless.
///
/// Anything added here that not every ComfyUI version ships has to be `false`
/// too, or the heal step installs a package that core never asked for.
pub(crate) const KNOWN_IMPORT_NAMES: &[(&str, &str, bool)] = &[
    ("torch", "torch", true),
    ("torchvision", "torchvision", false),
    ("torchaudio", "torchaudio", false),
    ("torchsde", "torchsde", true),
    ("numpy", "numpy", true),
    ("einops", "einops", true),
    ("transformers", "transformers", true),
    ("tokenizers", "tokenizers", true),
    ("sentencepiece", "sentencepiece", true),
    ("safetensors", "safetensors", true),
    ("aiohttp", "aiohttp", true),
    ("yarl", "yarl", true),
    ("pyyaml", "yaml", true),
    ("pillow", "PIL", true),
    ("scipy", "scipy", true),
    ("tqdm", "tqdm", true),
    ("psutil", "psutil", true),
    ("alembic", "alembic", true),
    ("sqlalchemy", "sqlalchemy", true),
    ("av", "av", true),
    ("kornia", "kornia", true),
    ("spandrel", "spandrel", true),
    ("soundfile", "soundfile", true),
    ("pydantic", "pydantic", true),
    ("pydantic-settings", "pydantic_settings", true),
    ("requests", "requests", true),
    ("filelock", "filelock", true),
    ("blake3", "blake3", true),
    ("simpleeval", "simpleeval", true),
];

/// The comment ComfyUI's own requirements.txt uses to separate the packages a
/// core needs from the ones it can start without. Everything below it is
/// reported and logged when it will not import, but it never fails an install:
/// kornia, spandrel, pydantic and friends live down there, and refusing to
/// finish over one of them would trade A3 for a worse bug.
///
/// Matched on the words, not on the exact line, so a reflow of that comment
/// does not silently turn six optional packages back into mandatory ones.
pub(crate) fn is_optional_section_marker(comment: &str) -> bool {
    let c = comment.to_ascii_lowercase();
    (c.contains("non essential") || c.contains("non-essential") || c.contains("optional"))
        && c.contains("dependencies")
}

/// One package the probe can ask about: what pip calls it, what Python calls
/// it, and whether a core can start without it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProbeTarget {
    pub(crate) dist: String,
    pub(crate) module: &'static str,
    pub(crate) essential: bool,
}

/// PEP 503 name normalisation, so `PyYAML`, `pyyaml` and `Py_YAML` are one
/// package.
pub(crate) fn normalize_dist(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut last_dash = false;
    for c in name.trim().to_ascii_lowercase().chars() {
        let c = if c == '_' || c == '.' { '-' } else { c };
        if c == '-' {
            if !last_dash {
                out.push('-');
            }
            last_dash = true;
        } else {
            out.push(c);
            last_dash = false;
        }
    }
    out.trim_matches('-').to_string()
}

/// One line of a requirements.txt, as far as the probe cares.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RequirementLine {
    pub(crate) dist: String,
    /// False below the optional-dependencies comment: reported, never fatal.
    pub(crate) essential: bool,
    /// The line carries an environment marker, so pip decides whether it
    /// applies to this machine. Kept rather than dropped: `probe_targets` has
    /// to see that the file has spoken about the package, or its floor would
    /// put a Windows only package back on a Linux box.
    pub(crate) platform_gated: bool,
    /// The line as pip reads it, version pins included and the marker cut
    /// off: what the heal installs, so a pinned `comfy-kitchen==0.2.39` comes
    /// back as 0.2.39 and not as whatever PyPI has today.
    pub(crate) spec: String,
}

/// Distribution names a requirements.txt asks for. Options (`-r`, `-e`,
/// `--index-url`), comments, blank lines and URLs are dropped; version
/// specifiers and extras are cut off.
///
/// A line carrying an environment marker (`foo ; sys_platform == "win32"`)
/// comes back with `platform_gated` set. pip owns the marker, so the probe
/// never asks for such a line, and it has no business asking for a Windows only
/// package on Linux and then calling the environment broken. It is kept rather
/// than dropped because the floor in `probe_targets` has to be able to tell
/// "this file never mentions the package" from "this file excludes it here".
pub(crate) fn parse_requirement_lines(text: &str) -> Vec<RequirementLine> {
    let mut out: Vec<RequirementLine> = Vec::new();
    let mut essential = true;
    for raw in text.lines() {
        let (code, comment) = match raw.split_once('#') {
            Some((c, rest)) => (c.trim(), rest),
            None => (raw.trim(), ""),
        };
        if is_optional_section_marker(comment) {
            essential = false;
        }
        if code.is_empty() || code.starts_with('-') {
            continue;
        }
        let (code, platform_gated) = match code.split_once(';') {
            Some((name, _marker)) => (name.trim(), true),
            None => (code, false),
        };
        // `name @ url` is still a name; a bare URL is not.
        let head = code.split('@').next().unwrap_or("").trim();
        if head.is_empty() || head.contains("://") {
            continue;
        }
        let end = head
            .find(|c: char| "[<>=!~ \t,(".contains(c))
            .unwrap_or(head.len());
        let dist = normalize_dist(&head[..end]);
        if dist.is_empty() || out.iter().any(|l| l.dist == dist) {
            continue;
        }
        out.push(RequirementLine {
            dist,
            essential,
            platform_gated,
            spec: code.trim().to_string(),
        });
    }
    out
}

/// What the probe should import for a given requirements.txt.
///
/// The table is the floor and the file may only add to it. P3, 04.09.: the
/// tester deleted the simpleeval line from requirements.txt, pressed Repair,
/// and the check went from 28 packages to 27. pip buys from that file, so the
/// package was missing from the venv afterwards and the run still finished on
/// "ComfyUI is ready". The check has to hold a target state of its own, or it
/// can only ever confirm the shopping list it was handed.
///
/// torch always comes first and always comes along: it is installed in its own
/// step, it is the one package whose failure is a native library fault rather
/// than a missing file, and it is the canary for every DLL report in A3.
///
/// A package that only the floor asks for is never essential. `probe_verdict`
/// weighs Heal before it weighs essential, so such a package is reinstalled
/// first and only ends the run in a warning when pip cannot bring it. An older
/// or forked core that genuinely never needed it can therefore never fail a
/// repair over it.
pub(crate) fn probe_targets(requirements: &str) -> Vec<ProbeTarget> {
    let lines = parse_requirement_lines(requirements);
    let mut out = vec![ProbeTarget {
        dist: "torch".to_string(),
        module: "torch",
        essential: true,
    }];
    for line in &lines {
        if line.dist == "torch" || line.platform_gated {
            continue;
        }
        if let Some(&(_, module, _)) = KNOWN_IMPORT_NAMES.iter().find(|(d, _, _)| *d == line.dist) {
            out.push(ProbeTarget {
                dist: line.dist.clone(),
                module,
                essential: line.essential,
            });
        }
    }
    for &(dist, module, always) in KNOWN_IMPORT_NAMES {
        // A file that names the package has the last word, whether it asks for
        // it or excludes it with a marker.
        if !always
            || out.iter().any(|t| t.dist == dist)
            || lines.iter().any(|l| l.dist == dist)
        {
            continue;
        }
        out.push(ProbeTarget {
            dist: dist.to_string(),
            module,
            essential: false,
        });
    }
    out
}

/// The Python program the probe runs. It announces each module BEFORE trying
/// it and flushes, so an import that takes the whole interpreter down with it
/// (0xC0000005, reported by a user) still leaves its name in the
/// output instead of an empty log and an exit code.
pub(crate) fn import_probe_script(modules: &[&str]) -> String {
    let list = modules
        .iter()
        .map(|m| format!("\"{m}\""))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "import importlib, sys\n\
         sys.stdout.write(\"PROBE_VENV \" + (\"1\" if sys.prefix != sys.base_prefix else \"0\") + \"\\n\"); sys.stdout.flush()\n\
         for m in [{list}]:\n\
         \x20   sys.stdout.write(\"PROBE_TRY \" + m + \"\\n\"); sys.stdout.flush()\n\
         \x20   try:\n\
         \x20       importlib.import_module(m)\n\
         \x20       sys.stdout.write(\"PROBE_OK \" + m + \"\\n\")\n\
         \x20   except BaseException as e:\n\
         \x20       sys.stdout.write(\"PROBE_FAIL \" + m + \" :: \" + type(e).__name__ + \": \" + \" \".join(str(e).split()) + \"\\n\")\n\
         \x20   sys.stdout.flush()\n\
         sys.stdout.write(\"PROBE_DONE\\n\"); sys.stdout.flush()\n"
    )
}

/// How long the probe may take before it counts as hung. Twenty four imports
/// on a cold Windows drive is minutes of disk, and torch alone can take most
/// of one; a Windows loader dialog behind the app takes forever. Generous
/// enough for a slow spinning disk, short enough that 4/4 is not a dead end.
const IMPORT_PROBE_DEADLINE: std::time::Duration = std::time::Duration::from_secs(300);

/// What the probe found. `missing` is the healable half (pip can put those
/// back), everything else is not: no amount of pip fixes an absent Visual C++
/// runtime, a hung loader or an interpreter that dies on exit.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct ImportProbeReport {
    pub(crate) missing: Vec<String>,
    pub(crate) broken: Vec<(String, String)>,
    /// Every failure's own words, keyed by the module we asked for. `missing`
    /// and `broken` say what to do; this says what Python said.
    pub(crate) reasons: Vec<(String, String)>,
    pub(crate) crashed: Option<String>,
    pub(crate) finished: bool,
    /// The probe hit its deadline and was killed.
    pub(crate) timed_out: bool,
    /// The interpreter walked the whole list and still exited non zero, which
    /// is a native library dying on shutdown. Every field above can be clean
    /// and the environment still be broken, so this one has to count.
    pub(crate) exited_badly: bool,
    /// The interpreter runs inside a virtual environment, so a `--user`
    /// install would be refused. Read from the probe itself rather than
    /// guessed from the path.
    pub(crate) in_venv: bool,
}

impl ImportProbeReport {
    pub(crate) fn is_healthy(&self) -> bool {
        self.finished
            && self.missing.is_empty()
            && self.broken.is_empty()
            && self.crashed.is_none()
            && !self.timed_out
            && !self.exited_badly
    }
}

/// The module name a `No module named 'X'` blames, which is not always the
/// module we asked for: a package whose own dependency chain is broken names
/// the dependency, and quoting only our side turns that into a riddle.
pub(crate) fn module_named_in_error(reason: &str) -> Option<String> {
    let at = reason.find("No module named")? + "No module named".len();
    let rest = reason[at..].trim_start();
    let quote = rest.chars().next()?;
    if quote != '\'' && quote != '"' {
        return None;
    }
    let inner = &rest[quote.len_utf8()..];
    let end = inner.find(quote)?;
    let name = inner[..end].trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// Read the probe's output. `interpreter_survived` is the process exit status:
/// an interpreter that died mid import leaves a `PROBE_TRY` with nothing after
/// it, and that name is the module that killed it.
pub(crate) fn parse_import_probe(stdout: &str, interpreter_survived: bool) -> ImportProbeReport {
    let mut report = ImportProbeReport::default();
    let mut pending: Option<String> = None;
    for line in stdout.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("PROBE_VENV ") {
            report.in_venv = v.trim() == "1";
        } else if let Some(m) = line.strip_prefix("PROBE_TRY ") {
            pending = Some(m.trim().to_string());
        } else if let Some(m) = line.strip_prefix("PROBE_OK ") {
            if pending.as_deref() == Some(m.trim()) {
                pending = None;
            }
        } else if let Some(rest) = line.strip_prefix("PROBE_FAIL ") {
            let (module, reason) = match rest.split_once(" :: ") {
                Some((m, r)) => (m.trim().to_string(), r.trim().to_string()),
                None => (rest.trim().to_string(), "no detail from python".to_string()),
            };
            if pending.as_deref() == Some(module.as_str()) {
                pending = None;
            }
            report.reasons.push((module.clone(), reason.clone()));
            // A plain ModuleNotFoundError is a file that is not there, which
            // is the sqlalchemy / pyyaml case and the only one pip can fix.
            if reason.to_ascii_lowercase().contains("modulenotfounderror") {
                report.missing.push(module);
            } else {
                report.broken.push((module, reason));
            }
        } else if line == "PROBE_DONE" {
            report.finished = true;
            pending = None;
        }
    }
    if !report.finished || !interpreter_survived {
        report.crashed = pending;
    }
    report.exited_badly = !interpreter_survived;
    report
}

/// Move a crash into `broken` only when the interpreter's dying words say
/// something we can name.
///
/// Torch and transformers write warnings to stderr on almost every start, so
/// the LAST stderr line of a crashed run is usually a deprecation notice.
/// Promoting on that turned an access violation into "Press Repair
/// environment" with no cause named, which is the message the crash case
/// exists to avoid.
pub(crate) fn promote_crash_from_stderr(report: &mut ImportProbeReport, stderr: &str) {
    let Some(module) = report.crashed.clone() else {
        return;
    };
    let named = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .rev()
        .find(|l| pip_failure_kind(l) != PipFailureKind::Unknown);
    if let Some(line) = named {
        report.broken.push((module, line.to_string()));
        report.crashed = None;
    }
}

/// What to do about a probe result. Pure, so every branch is testable without
/// an interpreter, a network or a card.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ProbeVerdict {
    /// Nothing to do.
    Healthy,
    /// Install these distributions, then probe once more.
    Heal(Vec<String>),
    /// Say it in the log, finish anyway. Only optional packages are affected.
    Warn(String),
    /// Stop, with a finished sentence for the status line.
    Fail(String),
}

/// The distributions a heal step should install: every missing module we can
/// name a package for.
///
/// PyTorch is never in the list. It comes from a channel the card decides
/// (`plan_pytorch_install`), and a bare `pip install torch` would take whatever
/// PyPI serves by default, which is how a machine ends up with a build that has
/// no kernels for its own card. A torch that is missing after its own step is a
/// failed install, and the rebuild is the answer.
pub(crate) fn dists_to_heal(targets: &[ProbeTarget], report: &ImportProbeReport) -> Vec<String> {
    if report
        .missing
        .iter()
        .any(|m| torch_wheels::TORCH_TRIO.contains(&m.as_str()))
    {
        return Vec::new();
    }
    let mut out: Vec<String> = Vec::new();
    for module in &report.missing {
        if let Some(t) = targets.iter().find(|t| t.module == module.as_str()) {
            if !out.contains(&t.dist) {
                out.push(t.dist.clone());
            }
        }
    }
    out
}


/// True for a module the core cannot start without.
fn is_essential(targets: &[ProbeTarget], module: &str) -> bool {
    targets
        .iter()
        .find(|t| t.module == module)
        .map(|t| t.essential)
        .unwrap_or(true)
}

/// The whole decision, in one place. `already_healed` says whether the heal
/// step has already run, so a second look never sends the caller round the pip
/// loop again.
pub(crate) fn probe_verdict(
    targets: &[ProbeTarget],
    report: &ImportProbeReport,
    already_healed: bool,
) -> ProbeVerdict {
    if report.is_healthy() {
        return ProbeVerdict::Healthy;
    }
    if report.timed_out {
        let what = report
            .crashed
            .clone()
            .map(|m| format!(" It was importing {m}."))
            .unwrap_or_default();
        return ProbeVerdict::Fail(format!(
            "The check of the ComfyUI environment did not finish within {} minutes and was \
             stopped.{what} A Windows dialog from the library loader sitting behind the app will \
             do that. Bring any hidden dialog to the front and close it, then press Repair \
             environment.",
            IMPORT_PROBE_DEADLINE.as_secs() / 60
        ));
    }
    if let Some(module) = &report.crashed {
        return ProbeVerdict::Fail(format!(
            "The Python environment crashed while importing {module}, so it cannot start ComfyUI. \
             A crash at import time (0xC0000005 on Windows) means a native library the package \
             loads does not match this machine. {}",
            pip_failure_hint(PipFailureKind::NativeLoadFailure, "")
        ));
    }
    // A hard failure that is about a package the core needs beats everything
    // below, so it is asked for first.
    if let Some((module, reason)) = report
        .broken
        .iter()
        .find(|(m, _)| is_essential(targets, m))
    {
        let hint = pip_failure_hint(pip_failure_kind(reason), reason);
        let hint = if hint.is_empty() {
            "Press Repair environment to rebuild the environment from scratch.".to_string()
        } else {
            hint
        };
        return ProbeVerdict::Fail(format!(
            "The ComfyUI environment cannot import {module}: {reason}\n\n{hint}"
        ));
    }
    if report
        .missing
        .iter()
        .any(|m| torch_wheels::TORCH_TRIO.contains(&m.as_str()))
    {
        return ProbeVerdict::Fail(format!(
            "PyTorch is not in the ComfyUI environment at all ({} could not be imported), so the \
             install did not finish. Press Repair environment: it rebuilds the environment and \
             fetches the PyTorch build that matches the card in this machine.",
            report.missing.join(", ")
        ));
    }
    if !already_healed {
        let heal = dists_to_heal(targets, report);
        if !heal.is_empty() {
            return ProbeVerdict::Heal(heal);
        }
    }
    let hard: Vec<String> = report
        .missing
        .iter()
        .filter(|m| is_essential(targets, m))
        .map(|m| describe_missing(report, m))
        .collect();
    if !hard.is_empty() {
        return ProbeVerdict::Fail(format!(
            "These packages are still missing from the ComfyUI environment after a reinstall: {}. \
             ComfyUI cannot start without them. Press Repair environment to rebuild the \
             environment from scratch, and if that fails too, send us the install log.",
            hard.join(", ")
        ));
    }
    if !report.finished {
        return ProbeVerdict::Fail(
            "The check of the ComfyUI environment did not run to the end, so the environment \
             cannot be called ready. Press Repair environment to rebuild it."
                .to_string(),
        );
    }
    if report.exited_badly {
        return ProbeVerdict::Fail(format!(
            "Every package imported, but the interpreter itself then ended with an error, which \
             is a native library failing as it unloads. {}",
            pip_failure_hint(PipFailureKind::NativeLoadFailure, "")
        ));
    }
    // Only the packages below the optional-dependencies line are left. Say so
    // and finish: refusing to complete over one of those would trade A3 for a
    // worse bug.
    let soft: Vec<String> = report
        .missing
        .iter()
        .map(|m| describe_missing(report, m))
        .chain(report.broken.iter().map(|(m, r)| format!("{m} ({r})")))
        .collect();
    if !soft.is_empty() {
        return ProbeVerdict::Warn(format!(
            "These optional packages do not import: {}. ComfyUI starts without them, but the \
             nodes that use them will not appear.",
            soft.join(", ")
        ));
    }
    ProbeVerdict::Healthy
}

/// `spandrel` when spandrel itself is gone, `spandrel (needs timm)` when the
/// import died on somebody else's package.
fn describe_missing(report: &ImportProbeReport, module: &str) -> String {
    let named = report
        .reasons
        .iter()
        .find(|(m, _)| m == module)
        .and_then(|(_, r)| module_named_in_error(r));
    match named {
        Some(dep) if dep != module => format!("{module} (needs {dep})"),
        _ => module.to_string(),
    }
}

/// The line the install panel shows for a probe line, if any. Twenty four
/// silent imports on a cold drive look exactly like a hung installer, so 4/4
/// says what it is doing.
pub(crate) fn probe_progress_line(line: &str) -> Option<String> {
    if let Some(m) = line.strip_prefix("PROBE_TRY ") {
        return Some(format!("Importing {}...", m.trim()));
    }
    if let Some(rest) = line.strip_prefix("PROBE_FAIL ") {
        let module = rest.split(" :: ").next().unwrap_or(rest).trim();
        return Some(format!("{module} does not import."));
    }
    None
}

/// Run the probe against one interpreter, with a hard deadline and the same
/// cancel flag every other step honours.
///
/// `Command::output()` waits forever. Twenty four imports on a cold Windows
/// drive is a minute of disk with no output at all, and a library loader that
/// puts up a modal dialog behind the app waits for a click that will never
/// come. Both leave the installer sitting on 4/4 with no way out, which is a
/// worse failure than the one this probe exists to catch. Modelled on
/// `shell::output_bounded`, extended to carry stderr, the exit status and the
/// cancel flag.
///
/// Err is only ever "cancelled". Everything else is a report: a probe that
/// could not start, timed out or died is reported, never called healthy.
fn run_import_probe(
    python_bin: &str,
    modules: &[&str],
    install_status: Option<&Arc<Mutex<InstallState>>>,
    cancel: Option<&Arc<AtomicBool>>,
) -> Result<ImportProbeReport, String> {
    run_import_probe_bounded(python_bin, modules, install_status, cancel, IMPORT_PROBE_DEADLINE)
}

/// Same, with the deadline as a parameter so a test can drive the timeout and
/// the cancel paths in a second instead of in five minutes.
fn run_import_probe_bounded(
    python_bin: &str,
    modules: &[&str],
    install_status: Option<&Arc<Mutex<InstallState>>>,
    cancel: Option<&Arc<AtomicBool>>,
    max: std::time::Duration,
) -> Result<ImportProbeReport, String> {
    let script = import_probe_script(modules);
    let run = run_python_bounded(
        python_bin,
        &["-c", &script],
        None,
        install_status,
        probe_progress_line,
        cancel,
        max,
    )?;
    if let Some(spawn_error) = run.spawn_error {
        return Ok(ImportProbeReport {
            broken: vec![("python".to_string(), spawn_error)],
            ..Default::default()
        });
    }
    let mut report = parse_import_probe(&run.stdout, run.success);
    report.timed_out = run.timed_out;
    if run.timed_out {
        report.finished = false;
    }
    promote_crash_from_stderr(&mut report, &run.stderr);
    Ok(report)
}

/// One bounded run of a python program: everything it printed and how it ended.
///
/// `spawn_error` is set when the interpreter never started at all, and then
/// nothing else in here means anything. `success` is the exit status, and a run
/// that hit its deadline has `timed_out` set and `success` false, because a
/// probe that never finished is not a probe that passed.
pub(crate) struct BoundedRun {
    pub(crate) stdout: String,
    pub(crate) stderr: String,
    pub(crate) success: bool,
    pub(crate) timed_out: bool,
    pub(crate) spawn_error: Option<String>,
    /// How a run that did not succeed ended: "exit code 1", or the signal
    /// that killed it. GH #266: a probe that died on a signal was reported
    /// with neither, so nobody could tell a crash from a refusal.
    pub(crate) exit: Option<String>,
}

/// "exit code 1", "killed by signal 11 (SIGSEGV)", or None for a success.
pub(crate) fn describe_exit(status: &std::process::ExitStatus) -> Option<String> {
    if status.success() {
        return None;
    }
    if let Some(code) = status.code() {
        return Some(format!("exit code {code}"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return Some(describe_signal(sig));
        }
    }
    Some("it ended without an exit code".to_string())
}

/// The signals a crashing native library actually dies on, by name.
// Signals exist on Unix only; Windows keeps the function for its tests.
#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) fn describe_signal(sig: i32) -> String {
    let name = match sig {
        4 => Some("SIGILL, an instruction this processor does not have"),
        6 => Some("SIGABRT, a library aborted"),
        7 => Some("SIGBUS"),
        9 => Some("SIGKILL, often the system running out of memory"),
        11 => Some("SIGSEGV, a native library crashed"),
        _ => None,
    };
    match name {
        Some(n) => format!("killed by signal {sig} ({n})"),
        None => format!("killed by signal {sig}"),
    }
}

/// Start a python, read both pipes line by line, and stop it at the deadline or
/// on the cancel flag. Err is only ever "cancelled".
///
/// One runner for all three probes in this file. The import probe had it to
/// itself until Bug j needed the same thing twice more (the runtime probe and
/// ComfyUI's own start self test), and a second copy of the reader threads,
/// the deadline and the kill_tree would have been three places to keep in
/// step. `progress` turns a raw child line into a status line, or None for the
/// lines the user has no use for.
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_python_bounded(
    python_bin: &str,
    args: &[&str],
    cwd: Option<&Path>,
    install_status: Option<&Arc<Mutex<InstallState>>>,
    progress: fn(&str) -> Option<String>,
    cancel: Option<&Arc<AtomicBool>>,
    max: std::time::Duration,
) -> Result<BoundedRun, String> {
    // Die Begruendung fuer die Kodierung wohnt jetzt in python_command, weil
    // sie fuer jeden Python-Start gilt und nicht nur fuer diesen hier
    // (Ticket 003).
    let mut cmd = python_command(python_bin);
    cmd.args(args);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return Ok(BoundedRun {
                stdout: String::new(),
                stderr: String::new(),
                success: false,
                timed_out: false,
                spawn_error: Some(os_error::english(&e)),
                exit: None,
            })
        }
    };

    let out_lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let err_lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let readers_done = Arc::new(AtomicU64::new(0));
    if let Some(stdout) = child.stdout.take() {
        let sink = out_lines.clone();
        let done = readers_done.clone();
        let status = install_status.cloned();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                // Vor allem anderen, denn PROBE_FAIL kommt hier heraus und
                // traegt `str(e)` des Interpreters (P3, 7.3): "ImportError: DLL
                // load failed while importing _core: Das angegebene Modul wurde
                // nicht gefunden." Diese Zeile landet woertlich in der
                // Fehlermeldung, die der Kunde liest.
                let line = os_error::english_child_text(line.trim()).into_owned();
                if line.is_empty() {
                    continue;
                }
                if let (Some(state), Some(msg)) = (status.as_ref(), progress(&line)) {
                    push_install_log(state, &msg);
                }
                if let Ok(mut v) = sink.lock() {
                    v.push(line);
                }
            }
            done.fetch_add(1, Ordering::Release);
        });
    } else {
        readers_done.fetch_add(1, Ordering::Release);
    }
    if let Some(stderr) = child.stderr.take() {
        let sink = err_lines.clone();
        let done = readers_done.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                // Dieselbe Behandlung wie auf stdout: der Absturztext geht
                // ueber `promote_crash_from_stderr` in dieselbe Meldung.
                let line = os_error::english_child_text(line.trim()).into_owned();
                if !line.is_empty() {
                    if let Ok(mut v) = sink.lock() {
                        v.push(line);
                    }
                }
            }
            done.fetch_add(1, Ordering::Release);
        });
    } else {
        readers_done.fetch_add(1, Ordering::Release);
    }

    let deadline = Instant::now() + max;
    let mut timed_out = false;
    let exit = loop {
        if cancel.map(|c| c.load(Ordering::SeqCst)).unwrap_or(false) {
            crate::commands::shell::kill_tree(child.id());
            let _ = child.kill();
            let _ = child.wait();
            return Err("cancelled".to_string());
        }
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    // The tree, not just the child: a loader dialog belongs to
                    // this process, but a probe that spawned anything would
                    // otherwise keep the pipe open.
                    crate::commands::shell::kill_tree(child.id());
                    let _ = child.kill();
                    let _ = child.wait();
                    timed_out = true;
                    break None;
                }
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
            Err(_) => break None,
        }
    };
    // The reader threads are deliberately not joined: the same reason
    // `run_streamed` gives, a surviving grandchild can hold the pipe open and
    // the join would hang instead of returning what we already have.
    let settle = Instant::now() + std::time::Duration::from_millis(500);
    while readers_done.load(Ordering::Acquire) < 2 && Instant::now() < settle {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }

    Ok(BoundedRun {
        stdout: out_lines.lock().map(|v| v.join("\n")).unwrap_or_default(),
        stderr: err_lines.lock().map(|v| v.join("\n")).unwrap_or_default(),
        success: exit.map(|s| s.success()).unwrap_or(false),
        timed_out,
        spawn_error: None,
        exit: exit.as_ref().and_then(describe_exit),
    })
}

// ── Bug j: "repaired" has to mean "it starts" ──────────────────────────────
//
// A user (Discord help-chat, 2026-09-02, Windows 10, RTX 3050, 2.6.7): the
// repair ran to the end, said the environment was ready, and the next start
// failed. A user (same day, RX 9070 XT) is the other half of the
// same hole from the GPU side: everything imports, and the first call that
// touches the card dies with hipErrorInvalidValue.
//
// The import probe above cannot see either of those. It asks `import torch`,
// which succeeds on a torch with no kernels for this card, and it asks nothing
// at all about ComfyUI's own start, which imports more than requirements.txt
// names. Two more stages close that: the card is made to do one piece of real
// work, and ComfyUI is made to run its own start.

/// Does torch reach the card, and does the first real call survive?
///
/// Written as one string rather than assembled, because nothing in it varies.
/// Every stage announces itself before it runs and flushes, for the reason the
/// import probe does it: a call that takes the interpreter down with it still
/// leaves its name behind. The program always exits 0, because the verdict is in the
/// lines, not in the status, so a card that fails is not confused with an
/// interpreter that never started.
pub(crate) const RUNTIME_PROBE_SRC: &str = r#"import sys
def say(line):
    sys.stdout.write(line + "\n")
    sys.stdout.flush()
def why(e):
    return type(e).__name__ + ": " + " ".join(str(e).split())
say("RUN_VENV " + ("1" if sys.prefix != sys.base_prefix else "0"))
try:
    import torch
except BaseException as e:
    say("RUN_FAIL import :: " + why(e))
    raise SystemExit(0)
say("RUN_TORCH " + str(torch.__version__))
say("RUN_HIP " + str(getattr(torch.version, "hip", None)))
say("RUN_CUDA " + str(getattr(torch.version, "cuda", None)))
try:
    say("RUN_TRY available")
    available = bool(torch.cuda.is_available())
except BaseException as e:
    say("RUN_FAIL available :: " + why(e))
    raise SystemExit(0)
say("RUN_AVAILABLE " + ("1" if available else "0"))
if not available:
    say("RUN_DONE")
    raise SystemExit(0)
try:
    say("RUN_ARCHS " + " ".join(torch.cuda.get_arch_list()))
except BaseException as e:
    say("RUN_NOTE arch list unavailable :: " + why(e))
try:
    props = torch.cuda.get_device_properties(0)
    say("RUN_DEVICE " + str(getattr(props, "gcnArchName", "") or props.name))
except BaseException as e:
    say("RUN_NOTE device properties unavailable :: " + why(e))
try:
    say("RUN_TRY allocate")
    tensor = torch.ones(1).cuda()
    say("RUN_TRY compute")
    total = float((tensor + tensor).sum().item())
    say("RUN_MATH " + repr(total))
except BaseException as e:
    say("RUN_FAIL device :: " + why(e))
    raise SystemExit(0)
say("RUN_DONE")
"#;

/// What the runtime probe said.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct RuntimeProbe {
    pub(crate) torch: Option<String>,
    pub(crate) hip: Option<String>,
    pub(crate) available: bool,
    /// `torch.cuda.get_arch_list()`: the gfx or sm targets this build carries.
    pub(crate) archs: Vec<String>,
    /// `gcnArchName` on ROCm, the product name everywhere else.
    pub(crate) device_arch: Option<String>,
    /// Stage and the exception, for the first stage that failed.
    pub(crate) failure: Option<(String, String)>,
    pub(crate) finished: bool,
    /// The last `RUN_TRY` the program announced. When the interpreter dies
    /// without a word (GH #266), this is the only thing that says where.
    pub(crate) stage: Option<String>,
}

pub(crate) fn parse_runtime_probe(stdout: &str) -> RuntimeProbe {
    let mut p = RuntimeProbe::default();
    for line in stdout.lines().map(str::trim) {
        if let Some(v) = line.strip_prefix("RUN_TORCH ") {
            p.torch = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("RUN_HIP ") {
            // Python prints a missing value as "None"; carrying that string
            // into a customer message would read like a version.
            p.hip = (v.trim() != "None").then(|| v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("RUN_AVAILABLE ") {
            p.available = v.trim() == "1";
        } else if let Some(v) = line.strip_prefix("RUN_ARCHS ") {
            p.archs = v.split_whitespace().map(str::to_string).collect();
        } else if let Some(v) = line.strip_prefix("RUN_DEVICE ") {
            let v = v.trim();
            p.device_arch = (!v.is_empty()).then(|| v.to_string());
        } else if let Some(v) = line.strip_prefix("RUN_TRY ") {
            p.stage = Some(v.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("RUN_FAIL ") {
            if p.failure.is_none() {
                let (stage, why) = rest.split_once(" :: ").unwrap_or((rest, ""));
                p.failure = Some((stage.trim().to_string(), why.trim().to_string()));
            }
        } else if line == "RUN_DONE" {
            p.finished = true;
        }
    }
    p
}

/// Live lines for the status panel while the runtime probe runs.
pub(crate) fn runtime_progress_line(line: &str) -> Option<String> {
    match line.trim() {
        "RUN_TRY available" => Some("Asking torch whether it sees a card...".to_string()),
        "RUN_TRY allocate" => Some("Putting a tensor on the card...".to_string()),
        "RUN_TRY compute" => Some("Running one operation on the card...".to_string()),
        l => l
            .strip_prefix("RUN_AVAILABLE ")
            .map(|v| match v.trim() {
                "1" => "torch reports a usable card.".to_string(),
                _ => "torch reports no usable card; ComfyUI will run on the processor.".to_string(),
            }),
    }
}

/// The gfx target of the card, when the probe named one that looks like a gfx
/// target rather than a product name.
fn gfx_target(device_arch: Option<&str>) -> Option<&str> {
    let raw = device_arch?;
    // ROCm appends its feature flags: "gfx942:sramecc+:xnack-".
    let base = raw.split(':').next().unwrap_or(raw).trim();
    base.starts_with("gfx").then_some(base)
}

/// Does the wheel in this venv carry kernels for this card?
///
/// `get_arch_list()` prints the same feature flags the device name carries, so
/// both sides are cut back to the bare target before they are compared.
fn arch_list_carries(archs: &[String], target: &str) -> bool {
    archs
        .iter()
        .any(|a| a.split(':').next().unwrap_or(a).trim() == target)
}

/// The two failures that really do mean "this build has no kernels for this
/// card", per HIP's own error reference: `hipErrorNoBinaryForGpu` is "no
/// compatible compiled binary exists" and `hipErrorInvalidDeviceFunction` is
/// "not available for the current device". A CUDA-only wheel on an AMD card
/// says the third one.
fn is_missing_kernel(why: &str) -> bool {
    let l = why.to_lowercase();
    l.contains("nobinaryforgpu")
        || l.contains("no kernel image")
        || l.contains("invaliddevicefunction")
        || l.contains("invalid device function")
        || l.contains("not compiled with cuda enabled")
}

/// `hipErrorInvalidValue`, which is NOT the missing-kernel error and is the one
/// A user reported.
///
/// HIP's error reference calls it a bad launch parameter: a grid dimension of
/// zero, or a shared memory size over the limit. On gfx120X it has also come
/// out of a kernel that IS registered and is a null pointer, which is
/// ROCm/TheRock#5284. Either way it is not "your architecture is missing", and
/// answering it with an architecture lecture sends the user shopping for a
/// wheel he already has.
fn is_bad_launch_value(why: &str) -> bool {
    let l = why.to_lowercase();
    l.contains("hiperrorinvalidvalue") || l.contains("invalid argument")
}

/// The ROCm PyTorch index that carries this platform's kernels, named from the
/// constants `plan_pytorch_install` hands to pip so the sentence and the pip
/// call can never drift apart.
fn rocm_index_for_this_os() -> String {
    if cfg!(target_os = "windows") {
        format!(
            "{} with your card's device extra (torch[device-gfx...] and torchvision[device-gfx...])",
            torch_wheels::ROCM_WINDOWS_CHANNELS[0]
        )
    } else {
        torch_wheels::ROCM_CHANNELS[0].to_string()
    }
}

/// The ROCm build that is known to be broken for this card, and the one that
/// fixes it.
///
/// ROCm/TheRock#5284: the HIP kernel registered for `aten::_grouped_mm` on
/// gfx120X in ROCm 7.12 is a null function pointer, and every RDNA 4 card on
/// Windows hits it. Broken in torch 2.10.0+rocm7.12.0, fixed in
/// 2.11.0+rocm7.13.0. Nothing else in this file names a version, and this one
/// is read out of the torch that is actually installed rather than assumed.
fn known_bad_rocm_build(torch: Option<&str>, target: &str) -> Option<String> {
    let version = torch?;
    if !matches!(target, "gfx1200" | "gfx1201") || !version.contains("+rocm7.12") {
        return None;
    }
    Some(format!(
        "The build installed here is torch {version}, and ROCm 7.12 ships a kernel for {target} \
         that is registered and empty (ROCm/TheRock issue 5284). torch 2.11.0+rocm7.13.0 is the \
         first build without it."
    ))
}

/// What the architecture facts say, in one sentence, whatever the failure was.
fn arch_sentence(p: &RuntimeProbe, target: &str) -> String {
    if p.archs.is_empty() {
        return format!("Your card reports itself as {target} and this PyTorch build does not say which architectures it carries.");
    }
    if arch_list_carries(&p.archs, target) {
        return format!(
            "Your card reports itself as {target} and this PyTorch build does carry it ({}), so a \
             missing architecture is not the reason.",
            p.archs.join(", ")
        );
    }
    format!(
        "Your card reports itself as {target} and this PyTorch build carries {} and not {target}.",
        p.archs.join(", ")
    )
}

/// Never suggest this, and say so: it is the first thing a search turns up.
///
/// gfx1201 has been natively supported since ROCm 6.4.1, so there is nothing to
/// override to, and ComfyUI issue 7400 is an RX 9070 XT owner whose machine
/// needed a hard reset after trying it. ComfyUI's own README lists the override
/// for RDNA 2 and RDNA 3 only, with no RDNA 4 entry.
const NO_GFX_OVERRIDE: &str =
    "Do not set HSA_OVERRIDE_GFX_VERSION on an RX 9000 card. It hands RDNA 3 code to an RDNA 4 \
     chip, and the one report of it on this card ended in a hard reset.";

/// What to tell the user about a device call that failed.
///
/// The branches follow HIP's own error reference rather than the guess that
/// every AMD failure is an architecture mismatch. Only the first one is that.
fn device_failure_advice(p: &RuntimeProbe, why: &str) -> Option<String> {
    let target = gfx_target(p.device_arch.as_deref())?;
    let rdna4 = matches!(target, "gfx1200" | "gfx1201");
    let mut out = arch_sentence(p, target);
    if is_missing_kernel(why) {
        out.push(' ');
        out.push_str(&format!(
            "That is what this error means: the build has no code for this card. The ROCm index \
             that carries RDNA and CDNA targets is {}.",
            rocm_index_for_this_os()
        ));
    } else if is_bad_launch_value(why) {
        out.push(' ');
        out.push_str(
            "This error is not a missing architecture. HIP returns it for a bad launch, and on \
             RDNA 4 it has also come from a kernel that exists and is empty. Two things have \
             fixed exactly this on an RX 9070 XT: start ComfyUI with --disable-smart-memory, and \
             leave the attention setting on the PyTorch one rather than split attention.",
        );
        if let Some(bad) = known_bad_rocm_build(p.torch.as_deref(), target) {
            out.push(' ');
            out.push_str(&bad);
        }
    }
    if rdna4 {
        out.push(' ');
        out.push_str(NO_GFX_OVERRIDE);
    }
    out.push_str(
        " Settings, Hardware, ComfyUI GPU set to Force CPU renders on the processor in the \
         meantime.",
    );
    Some(out)
}

/// The verdict on one runtime probe.
pub(crate) enum RuntimeVerdict {
    /// The card did real work.
    Gpu(String),
    /// No accelerator at all. Not a failed repair: ComfyUI starts with `--cpu`,
    /// which is exactly what the launcher already decides for such a box.
    CpuOnly(String),
    /// The card is there and the first real call failed. This is the one that
    /// must never come out as "Repair finished. ComfyUI is ready."
    Fail(String),
}

pub(crate) fn runtime_verdict(p: &RuntimeProbe) -> RuntimeVerdict {
    if let Some((stage, why)) = &p.failure {
        if stage == "import" {
            return RuntimeVerdict::Fail(format!(
                "torch is installed but will not import, so ComfyUI cannot start.\n\n{why}"
            ));
        }
        let mut msg = format!("torch found the card and then the first call to it failed.\n\n{why}");
        if let Some(extra) = device_failure_advice(p, why) {
            msg.push_str("\n\n");
            msg.push_str(&extra);
        }
        return RuntimeVerdict::Fail(msg);
    }
    if !p.finished {
        return RuntimeVerdict::Fail(
            "The check that the card really works did not finish, so LU cannot say this \
             environment starts. Run Repair environment again, and if it stops here a second \
             time, send the log from this panel."
                .to_string(),
        );
    }
    if !p.available {
        return RuntimeVerdict::CpuOnly(
            "torch in this environment reports no usable card, so ComfyUI will render on the \
             processor. That is slow but it works."
                .to_string(),
        );
    }
    // The call survived and the wheel still does not name the card. Nothing is
    // promised beyond the one tensor that just worked, and the render is where
    // the user would find that out.
    if let Some(target) = gfx_target(p.device_arch.as_deref()) {
        if !p.archs.is_empty() && !arch_list_carries(&p.archs, target) {
            let mut msg = arch_sentence(p, target);
            msg.push(' ');
            msg.push_str(&format!(
                "One tensor reached the card anyway, but a render needs kernels this build does \
                 not have. The ROCm index that carries them is {}.",
                rocm_index_for_this_os()
            ));
            if matches!(target, "gfx1200" | "gfx1201") {
                msg.push(' ');
                msg.push_str(NO_GFX_OVERRIDE);
            }
            return RuntimeVerdict::Fail(msg);
        }
    }
    RuntimeVerdict::Gpu(match &p.torch {
        Some(v) => format!("The card answered and ran one operation (torch {v})."),
        None => "The card answered and ran one operation.".to_string(),
    })
}

/// A runtime probe whose interpreter died without saying why.
///
/// GH #266 (Kali Linux, Python 3.14): every package imported, then the card
/// check ended with no `RUN_DONE` and no `RUN_FAIL`, and the install stopped on
/// "The check that the card really works did not finish". The interpreter had
/// died, and its exit status and stderr were thrown away, so the sentence
/// named neither the cause nor the place. Worse, the place decides the
/// answer: a crash inside `import torch` is a broken environment, a crash
/// while torch asks the driver for a card is the driver's, and LU's own start
/// already treats that case as "no card" and runs ComfyUI on the processor.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RuntimeDeath {
    /// torch itself never finished loading. The environment is broken.
    BeforeTorch(String),
    /// torch loaded and the process died while asking the card. The packages
    /// are fine; the card or its driver is not.
    InCardCheck(String),
}

/// Whether the runtime probe died, and the sentence that says where and how.
/// None for a probe that finished or that reported its own failure.
pub(crate) fn runtime_death(p: &RuntimeProbe, exit: Option<&str>, cause: Option<&str>) -> Option<RuntimeDeath> {
    if p.finished || p.failure.is_some() {
        return None;
    }
    let place = if p.torch.is_none() {
        "while loading torch"
    } else {
        match p.stage.as_deref() {
            Some("available") => "while torch asked the driver whether there is a card",
            Some("allocate") => "while putting a tensor on the card",
            Some("compute") => "while running one operation on the card",
            _ => "while torch was talking to the card",
        }
    };
    let mut detail = format!("The Python process of the check stopped {place}");
    match exit {
        Some(how) => detail.push_str(&format!(" ({how}).")),
        None => detail.push('.'),
    }
    if let Some(line) = cause.map(str::trim).filter(|l| !l.is_empty()) {
        detail.push_str(&format!(" Its last error line: {line}"));
    }
    Some(if p.torch.is_none() {
        RuntimeDeath::BeforeTorch(detail)
    } else {
        RuntimeDeath::InCardCheck(detail)
    })
}

/// What a card check that crashed comes to, once ComfyUI's own start has been
/// tried on the processor. `start_failure` is that start's sentence, None when
/// it came up. `launcher_uses_cpu` is `needs_cpu_fallback()`: no NVIDIA driver,
/// so LU's launcher asks torch the same question before every start, reads a
/// crash as "no card" and adds `--cpu` by itself.
///
/// Ok carries the line for the log. Pure, so every branch is testable
/// without a card that crashes.
pub(crate) fn card_crash_outcome(
    detail: &str,
    start_failure: Option<&str>,
    launcher_uses_cpu: bool,
    torch_build: Option<&str>,
) -> Result<String, String> {
    if let Some(why) = start_failure {
        // The CUDA build on a machine without an NVIDIA driver: ComfyUI's own
        // packages ask the card at import, `--cpu` or not, so the processor
        // start dies the same way. Repair builds the processor build there
        // (`processor_index_for`), which never asks a driver.
        let cuda_build = torch_build.is_some_and(|v| v.contains("+cu"));
        if cuda_build && launcher_uses_cpu {
            return Err(format!(
                "torch crashed while asking for a graphics card, and ComfyUI does not start on the \
                 processor either, because its own packages ask for the card too. This environment \
                 holds the CUDA build of PyTorch ({}), and this machine has no NVIDIA driver LU \
                 can see. Press Repair environment: LU rebuilds the environment with the \
                 processor build of PyTorch, which never asks a driver. Models and custom nodes \
                 stay.\n\n{detail}\n\n{why}",
                torch_build.unwrap_or_default()
            ));
        }
        return Err(format!(
            "torch crashed while asking for the graphics card, and ComfyUI does not start on the \
             processor either.\n\n{detail}\n\n{why}"
        ));
    }
    if launcher_uses_cpu {
        return Ok(format!(
            "torch crashes when it asks this machine for a graphics card. {detail} ComfyUI \
             starts on the processor, and LU starts it that way here. That is slow but it works. \
             A graphics driver update can bring the card back."
        ));
    }
    Err(format!(
        "torch crashes when it asks the NVIDIA card for itself, so ComfyUI would crash on every \
         start. {detail}\n\nComfyUI does start on the processor. Update the NVIDIA driver and \
         restart the PC, or set Settings, Hardware to Force CPU and start ComfyUI from Settings."
    ))
}

/// Import every package we can name, install back what is missing, import
/// again. Ok means every package the environment needs is there; Err carries a
/// finished sentence for the status line.
///
/// This is the step "Repair environment" was missing. It rebuilt the venv and
/// then trusted pip's exit code, which is the same trust that produced the
/// broken environment in the first place. What it still does not prove is that
/// the environment STARTS, which is the two stages in
/// `verify_environment_really_starts`, which runs after this one.
fn verify_imports(
    python_bin: &str,
    requirements: &Path,
    install_status: &Arc<Mutex<InstallState>>,
    cancel: Option<&Arc<AtomicBool>>,
) -> Result<(), String> {
    // A file that cannot be read used to become an empty string without a
    // word, and the check then asked for a single package and called the
    // environment ready. The floor in `probe_targets` keeps the check whole,
    // and this says why it is running on the floor alone.
    let text = match fs::read_to_string(requirements) {
        Ok(t) => t,
        Err(e) => {
            push_install_log(
                install_status,
                &format!(
                    "requirements.txt could not be read ({}), checking the packages LU knows \
                     about instead.",
                    os_error::english(&e)
                ),
            );
            String::new()
        }
    };
    let targets = probe_targets(&text);
    let modules: Vec<&str> = targets.iter().map(|t| t.module).collect();
    push_install_log(
        install_status,
        &format!("Checking the environment: importing {} packages...", modules.len()),
    );

    let report = run_import_probe(python_bin, &modules, Some(install_status), cancel)?;
    let heal = match probe_verdict(&targets, &report, false) {
        ProbeVerdict::Healthy => {
            push_install_log(install_status, "All packages import cleanly.");
            return Ok(());
        }
        ProbeVerdict::Warn(msg) => {
            push_install_log(install_status, &msg);
            return Ok(());
        }
        ProbeVerdict::Fail(msg) => return Err(msg),
        ProbeVerdict::Heal(dists) => dists,
    };

    // Self-heal before the error message: the packages the mods were
    // installing by hand get installed here instead.
    push_install_log(
        install_status,
        &format!(
            "These packages are missing and are being installed now: {}.",
            heal.join(", ")
        ),
    );
    let mut args: Vec<&str> = vec!["-m", "pip", "install", "--progress-bar", "off", "--no-input"];
    args.extend(heal.iter().map(|s| s.as_str()));
    match pip_install_streaming_with_retry_raw(&args, python_bin, 3, install_status, cancel) {
        Ok(()) => {}
        Err(f) if f.diagnosis == "cancelled" => return Err("cancelled".to_string()),
        Err(f) => {
            // The same admin-only site-packages escape the requirements step
            // takes. Without it the heal dies on exactly the machine the heal
            // exists for: a python.org install under Program Files, where the
            // first wheel that is not already there cannot be written.
            let escaped = should_retry_in_user_site(report.in_venv, &f.stderr)
                && {
                    push_install_log(
                        install_status,
                        "The missing packages could not be written to the shared site-packages. \
                         Retrying into the per user site, which needs no administrator.",
                    );
                    let mut user_args = args.clone();
                    user_args.push("--user");
                    pip_install_streaming_with_retry_raw(&user_args, python_bin, 2, install_status, cancel)
                        .is_ok()
                };
            if !escaped {
                // The hint inside the diagnosis promises that Repair builds
                // from another Python. The marker is what keeps that promise.
                if matches!(
                    pip_failure_kind(&f.stderr),
                    PipFailureKind::NoMatchingWheel | PipFailureKind::UnsupportedPython
                ) {
                    if let (Some(dir), Some(v)) =
                        (requirements.parent(), super::torch::python_version_tuple(python_bin))
                    {
                        write_python_mismatch(dir, v);
                    }
                }
                return Err(format!(
                    "The ComfyUI environment is missing {} and they could not be installed.\n\n{}",
                    heal.join(", "),
                    f.diagnosis
                ));
            }
        }
    }

    let second = run_import_probe(python_bin, &modules, Some(install_status), cancel)?;
    match probe_verdict(&targets, &second, true) {
        ProbeVerdict::Healthy => {
            push_install_log(install_status, "All packages import cleanly now.");
            Ok(())
        }
        ProbeVerdict::Warn(msg) => {
            push_install_log(install_status, &msg);
            Ok(())
        }
        ProbeVerdict::Heal(_) | ProbeVerdict::Fail(_) => {
            Err(match probe_verdict(&targets, &second, true) {
                ProbeVerdict::Fail(msg) => msg,
                _ => "The ComfyUI environment still does not import. Press Repair environment."
                    .to_string(),
            })
        }
    }
}

// ── GH #266: every line of requirements.txt, not only the ones we can import ──
//
// The import probe above knows 28 packages by their import name. The rest of
// requirements.txt (comfy-kitchen, comfy-aimdo, the frontend package, the
// workflow templates, comfy-angle, PyOpenGL) was never looked at again once
// `pip install -r` had failed, so a run that fell back to "the packages LU
// knows about" could finish with core packages missing and call that a
// warning. Asking for import names would mean guessing them; asking pip's own
// metadata for the DISTRIBUTION names needs no guess at all.

/// The file next to `requirements.txt` that says which Python the packages of
/// this ComfyUI have no build for. Written when a heal fails because pip found
/// no build for this Python, read by Repair and Install, which then build the
/// environment from another Python instead of the same one again.
pub(crate) const PYTHON_MISMATCH_MARKER: &str = ".lu-python-mismatch";

/// The Python version recorded in the marker, if there is one.
pub(crate) fn read_python_mismatch(comfy_dir: &Path) -> Option<(u32, u32)> {
    let text = fs::read_to_string(comfy_dir.join(PYTHON_MISMATCH_MARKER)).ok()?;
    let mut parts = text.trim().split('.');
    let major = parts.next()?.trim().parse().ok()?;
    let minor = parts.next()?.trim().parse().ok()?;
    Some((major, minor))
}

fn write_python_mismatch(comfy_dir: &Path, version: (u32, u32)) {
    let _ = fs::write(comfy_dir.join(PYTHON_MISMATCH_MARKER), format!("{}.{}\n", version.0, version.1));
}

/// The program that asks pip's metadata whether each distribution is
/// installed. `importlib.metadata` normalises the names the way pip does.
pub(crate) fn dist_probe_script(dists: &[&str]) -> String {
    let list = dists
        .iter()
        .map(|d| format!("\"{d}\""))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "import sys\n\
         from importlib import metadata\n\
         print(\"REQ_PY %d.%d\" % sys.version_info[:2], flush=True)\n\
         for d in [{list}]:\n\
         \x20   try:\n\
         \x20       metadata.distribution(d)\n\
         \x20       print(\"REQ_OK \" + d, flush=True)\n\
         \x20   except BaseException:\n\
         \x20       print(\"REQ_MISSING \" + d, flush=True)\n\
         print(\"REQ_DONE\", flush=True)\n"
    )
}

/// What the metadata probe said.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct DistReport {
    pub(crate) missing: Vec<String>,
    pub(crate) python: Option<(u32, u32)>,
    pub(crate) finished: bool,
}

pub(crate) fn parse_dist_probe(stdout: &str) -> DistReport {
    let mut r = DistReport::default();
    for line in stdout.lines().map(str::trim) {
        if let Some(d) = line.strip_prefix("REQ_MISSING ") {
            r.missing.push(d.trim().to_string());
        } else if let Some(v) = line.strip_prefix("REQ_PY ") {
            let mut parts = v.trim().split('.');
            r.python = match (parts.next().and_then(|p| p.parse().ok()), parts.next().and_then(|p| p.parse().ok())) {
                (Some(a), Some(b)) => Some((a, b)),
                _ => None,
            };
        } else if line == "REQ_DONE" {
            r.finished = true;
        }
    }
    r
}

/// The lines of requirements.txt this check owns: everything pip installs on
/// this machine except the PyTorch trio, which comes from the channel the card
/// decides and must never be reinstalled from plain PyPI.
pub(crate) fn dist_check_lines(requirements: &str) -> Vec<RequirementLine> {
    parse_requirement_lines(requirements)
        .into_iter()
        .filter(|l| !l.platform_gated && !torch_wheels::TORCH_TRIO.contains(&l.dist.as_str()))
        .collect()
}

/// The specs a heal installs for the missing distributions, split into the
/// ones a core cannot start without and the optional ones. Two pip runs, so
/// an optional package without a build never takes a required one down with it.
pub(crate) fn heal_specs(lines: &[RequirementLine], missing: &[String]) -> (Vec<String>, Vec<String>) {
    let mut essential = Vec::new();
    let mut optional = Vec::new();
    for line in lines {
        if !missing.iter().any(|m| normalize_dist(m) == line.dist) {
            continue;
        }
        if line.essential {
            essential.push(line.spec.clone());
        } else {
            optional.push(line.spec.clone());
        }
    }
    (essential, optional)
}

/// The sentence for a required package pip could not bring back. Names the
/// Python version when that is the reason, because it is the one case where
/// pressing Repair on the same Python can never help.
pub(crate) fn missing_requirements_message(
    names: &[String],
    python: Option<(u32, u32)>,
    own_python: Option<(u32, u32)>,
    kind: PipFailureKind,
    pip_detail: &str,
) -> String {
    let joined = names.join(", ");
    let version_problem = matches!(kind, PipFailureKind::NoMatchingWheel | PipFailureKind::UnsupportedPython);
    match (version_problem, python) {
        // Already on LU's own Python: there is no other one to offer.
        (true, Some((maj, min))) if own_python == Some((maj, min)) => format!(
            "ComfyUI needs {joined}, and pip found no build of it for Python {maj}.{min}, which is \
             LU's own Python, so there is no other Python left to try. The package may not exist \
             for this system at all. Send the log from this panel.\n\n{pip_detail}"
        ),
        (true, Some((maj, min))) => format!(
            "ComfyUI needs {joined}, and pip found no build of it for Python {maj}.{min}, the \
             Python this environment runs on. Press Repair environment: LU then builds ComfyUI's \
             environment from another Python, one already on this machine or LU's own Python \
             (downloaded once, no administrator rights needed).\n\n{pip_detail}"
        ),
        _ => {
            let hint = pip_failure_hint(kind, pip_detail);
            let hint = if hint.is_empty() {
                "Press Repair environment to rebuild the environment. If it stops here again, send \
                 the log from this panel."
                    .to_string()
            } else {
                hint
            };
            format!(
                "ComfyUI needs {joined} from its requirements.txt, and it is not installed in the \
                 environment. pip could not install it.\n\n{hint}\n\n{pip_detail}"
            )
        }
    }
}

fn run_dist_probe(
    python_bin: &str,
    dists: &[&str],
    cancel: Option<&Arc<AtomicBool>>,
) -> Result<DistReport, String> {
    let script = dist_probe_script(dists);
    let run = run_python_bounded(python_bin, &["-c", &script], None, None, |_| None, cancel, IMPORT_PROBE_DEADLINE)?;
    Ok(parse_dist_probe(&run.stdout))
}

/// Every distribution requirements.txt asks for is installed, or the run
/// stops with its name. Required ones are installed again from their own line
/// first; optional ones are tried, and only reported when pip cannot bring them.
fn verify_requirement_dists(
    python_bin: &str,
    requirements: &Path,
    install_status: &Arc<Mutex<InstallState>>,
    cancel: Option<&Arc<AtomicBool>>,
) -> Result<(), String> {
    let Ok(text) = fs::read_to_string(requirements) else {
        // verify_imports has already said so and checked the floor.
        return Ok(());
    };
    let lines = dist_check_lines(&text);
    if lines.is_empty() {
        return Ok(());
    }
    let dists: Vec<&str> = lines.iter().map(|l| l.dist.as_str()).collect();
    let report = run_dist_probe(python_bin, &dists, cancel)?;
    if !report.finished {
        push_install_log(
            install_status,
            "Could not ask the environment which packages from requirements.txt it has, so that \
             check was skipped. ComfyUI's own start check below still runs.",
        );
        return Ok(());
    }
    if report.missing.is_empty() {
        push_install_log(
            install_status,
            &format!("All {} packages from requirements.txt are installed.", lines.len()),
        );
        return Ok(());
    }
    let (essential, optional) = heal_specs(&lines, &report.missing);
    push_install_log(
        install_status,
        &format!(
            "These packages from requirements.txt are not installed and are being installed now: {}.",
            report.missing.join(", ")
        ),
    );
    let comfy_dir = requirements.parent().unwrap_or(Path::new("."));
    let base = ["-m", "pip", "install", "--progress-bar", "off", "--no-input"];
    // The failure of the line pip could not bring, kept for the message.
    let mut essential_failure: Option<super::pip::PipFailure> = None;
    if !essential.is_empty() {
        let mut args: Vec<&str> = base.to_vec();
        args.extend(essential.iter().map(String::as_str));
        match pip_install_streaming_with_retry_raw(&args, python_bin, 3, install_status, cancel) {
            Ok(()) => {}
            Err(f) if f.diagnosis == "cancelled" => return Err("cancelled".to_string()),
            Err(f) if essential.len() == 1 => essential_failure = Some(f),
            Err(_) => {
                // pip resolves a batch as one: a single line without a build
                // takes every other line of the batch down with it. Measured on
                // the Linux test machine, one impossible line left comfy-kitchen, the
                // frontend and four more out, and all six were then called
                // impossible. One run per line names only the one that is.
                push_install_log(
                    install_status,
                    "Not all of them installed together. Installing them one by one to find the \
                     one that cannot be installed.",
                );
                for spec in &essential {
                    let mut one: Vec<&str> = base.to_vec();
                    one.push(spec.as_str());
                    match pip_install_streaming_with_retry_raw(&one, python_bin, 2, install_status, cancel) {
                        Ok(()) => {}
                        Err(f) if f.diagnosis == "cancelled" => return Err("cancelled".to_string()),
                        Err(f) => {
                            if essential_failure.is_none() {
                                essential_failure = Some(f);
                            }
                        }
                    }
                }
            }
        }
    }
    if !optional.is_empty() {
        let mut args: Vec<&str> = base.to_vec();
        args.extend(optional.iter().map(String::as_str));
        match pip_install_streaming_with_retry_raw(&args, python_bin, 2, install_status, cancel) {
            Ok(()) => {}
            Err(f) if f.diagnosis == "cancelled" => return Err("cancelled".to_string()),
            Err(_) => {}
        }
    }
    let after = run_dist_probe(python_bin, &dists, cancel)?;
    if !after.finished {
        return Err(
            "The packages from requirements.txt were installed, but the environment could not be \
             asked again whether they are there. Press Repair environment to rebuild it."
                .to_string(),
        );
    }
    let still_essential: Vec<String> = lines
        .iter()
        .filter(|l| l.essential && after.missing.iter().any(|m| normalize_dist(m) == l.dist))
        .map(|l| l.dist.clone())
        .collect();
    if !still_essential.is_empty() {
        let (kind, detail) = match &essential_failure {
            Some(f) => (pip_failure_kind(&f.stderr), f.diagnosis.clone()),
            None => (PipFailureKind::Unknown, String::new()),
        };
        let own = crate::private_python::version_here();
        if matches!(kind, PipFailureKind::NoMatchingWheel | PipFailureKind::UnsupportedPython) {
            // Never LU's own Python: the marker would then send the next
            // Repair back to the system Python, and the two would take turns.
            if let Some(v) = after.python.filter(|v| Some(*v) != own) {
                write_python_mismatch(comfy_dir, v);
            }
        }
        return Err(missing_requirements_message(&still_essential, after.python, own, kind, &detail));
    }
    let still_optional: Vec<String> = lines
        .iter()
        .filter(|l| !l.essential && after.missing.iter().any(|m| normalize_dist(m) == l.dist))
        .map(|l| l.dist.clone())
        .collect();
    if still_optional.is_empty() {
        push_install_log(install_status, "Every package from requirements.txt is installed now.");
    } else {
        push_install_log(
            install_status,
            &format!(
                "These optional packages from requirements.txt could not be installed: {}. \
                 ComfyUI starts without them, but the nodes that use them will not appear.",
                still_optional.join(", ")
            ),
        );
    }
    Ok(())
}

/// How long ComfyUI's own start self test may take.
///
/// The same number and the same reason as the import probe: `main.py` imports
/// for twenty to sixty seconds before it would bind a port, a custom-node-heavy
/// install takes longer, and a cold Windows drive longer again.
const START_PROBE_DEADLINE: std::time::Duration = std::time::Duration::from_secs(300);

/// The line of a failed run that says what actually went wrong.
///
/// A Python traceback puts its cause LAST, under the frames, so the search runs
/// from the end and stops at the first line that is a cause rather than noise:
/// the frames themselves are indented, `Traceback (most recent call last):` is
/// a heading, and a torch or transformers start writes warnings on nearly every
/// run, which is why the last stderr line by itself is usually a deprecation
/// notice rather than the fault.
///
/// stderr first, because that is where an uncaught exception lands; a ComfyUI
/// that logs its own refusal to stdout and exits is the fallback.
///
/// R1-8: `run_python_bounded` stores each line already `.trim()`ed (so the
/// progress-parsing and the DLL-name matching above see plain text, not
/// leading whitespace). That means a frame's own indentation is gone by the
/// time it reaches here, so the original filter (`line.starts_with(' ')`)
/// never matched anything and every traceback frame line down to
/// `File "...", line N, in <fn>` was read as if it were the cause. Every
/// Python frame line starts with `File "` even after trimming, so that is
/// the filter now.
pub(crate) fn real_error_line(stdout: &str, stderr: &str) -> Option<String> {
    fn cause(text: &str) -> Option<String> {
        text.lines().rev().find_map(|raw| {
            let trimmed = raw.trim();
            if trimmed.is_empty()
                || trimmed.starts_with("File \"")
                || trimmed.starts_with("Traceback (most recent call last)")
                || trimmed.starts_with("During handling of")
                || trimmed.starts_with("The above exception")
                || is_warning_line(trimmed)
            {
                return None;
            }
            Some(trimmed.to_string())
        })
    }
    cause(stderr).or_else(|| cause(stdout))
}

/// A line that is only a library clearing its throat.
fn is_warning_line(line: &str) -> bool {
    const NOISE: &[&str] = &[
        "Warning:",
        "warning:",
        "WARNING",
        "[W ",
        "warnings.warn",
    ];
    NOISE.iter().any(|n| line.contains(n)) && !line.contains("Error")
}

/// What ComfyUI's own start came to.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum StartVerdict {
    /// It comes up.
    Starts,
    /// A171: it comes up without the custom nodes and not with them. The
    /// environment is fine; the sentence names the node that stops the start,
    /// as far as the traceback names one.
    BlockedByNode(String),
    /// It does not come up, and the sentence says why.
    Fails(String),
}

/// One run of `main.py --quick-test-for-ci`.
enum StartRun {
    Up,
    /// The finished sentence, and for a run that exited on its own the
    /// output, so the run without custom nodes is worth trying.
    Down(String, Option<BoundedRun>),
}

/// Run ComfyUI's own start, the way ComfyUI's own CI does.
///
/// `--quick-test-for-ci` is a flag ComfyUI ships for exactly this: `main.py`
/// parses its arguments, opens its database, imports `execution`, `server`,
/// `nodes` and `comfy.model_management`, loads the custom nodes, and then exits
/// 0 without binding a port. Everything a user's start died on happens in
/// that stretch, and none of it is visible to an import probe that only knows
/// the names in requirements.txt.
///
/// A171 (Discussion 386): a custom node can stop that start too. ComfyUI
/// catches a node that fails to import, but not one that breaks the server
/// setup after the import, such as two nodes that register the same POST
/// route: `PromptServer.add_routes()` raises "Added route will never be
/// executed, method POST is already registered" and `main.py` exits 1. The
/// repair then threw away a new environment that was fine. So a start that
/// exits with an error runs a second time with `--disable-all-custom-nodes`;
/// when that one comes up, the environment stays and the user is told which
/// node it is. The node is never moved or disabled by LU.
///
/// Err is only ever "cancelled".
fn run_start_probe(
    python_bin: &str,
    comfy_dir: &Path,
    cpu: bool,
    install_status: &Arc<Mutex<InstallState>>,
    cancel: Option<&Arc<AtomicBool>>,
) -> Result<StartVerdict, String> {
    let (msg, failed) = match run_start_once(python_bin, comfy_dir, cpu, false, install_status, cancel)? {
        StartRun::Up => return Ok(StartVerdict::Starts),
        StartRun::Down(msg, failed) => (msg, failed),
    };
    let Some(failed) = failed else {
        return Ok(StartVerdict::Fails(msg));
    };
    if !has_custom_nodes(comfy_dir) {
        return Ok(StartVerdict::Fails(msg));
    }
    push_install_log(
        install_status,
        "ComfyUI does not start. LU tries once more without the custom nodes, to see whether one \
         of them is the cause.",
    );
    match run_start_once(python_bin, comfy_dir, cpu, true, install_status, cancel)? {
        StartRun::Up => {
            if let Some(reason) = real_error_line(&failed.stdout, &failed.stderr) {
                push_install_log(install_status, &format!("With the custom nodes: {reason}"));
            }
            let node = node_from_traceback(&failed.stdout, &failed.stderr);
            Ok(StartVerdict::BlockedByNode(node_blocks_start_sentence(comfy_dir, node.as_deref())))
        }
        // Without the nodes it does not start either, so the nodes are not
        // the answer: the first sentence stands, as it did before A171.
        StartRun::Down(..) => Ok(StartVerdict::Fails(msg)),
    }
}

fn run_start_once(
    python_bin: &str,
    comfy_dir: &Path,
    cpu: bool,
    without_custom_nodes: bool,
    install_status: &Arc<Mutex<InstallState>>,
    cancel: Option<&Arc<AtomicBool>>,
) -> Result<StartRun, String> {
    let main_py = comfy_dir.join("main.py");
    if !main_py.exists() {
        // repair_precheck refuses a folder without requirements.txt long before
        // this; a missing main.py here means the folder changed under the run.
        return Ok(StartRun::Down(
            format!("main.py is gone from {}, so there is nothing to start.", comfy_dir.display()),
            None,
        ));
    }
    let mut args = vec!["main.py", "--quick-test-for-ci"];
    if cpu {
        args.push("--cpu");
    }
    if without_custom_nodes {
        args.push("--disable-all-custom-nodes");
    }
    let run = run_python_bounded(
        python_bin,
        &args,
        Some(comfy_dir),
        Some(install_status),
        |_| None,
        cancel,
        START_PROBE_DEADLINE,
    )?;
    if let Some(spawn_error) = run.spawn_error {
        return Ok(StartRun::Down(
            format!("ComfyUI's own start could not be run: {spawn_error}"),
            None,
        ));
    }
    if run.timed_out {
        return Ok(StartRun::Down(
            format!(
                "ComfyUI's own start ran for {} seconds without finishing, so LU cannot say this \
                 environment starts. Start ComfyUI from Settings and read the output panel.",
                START_PROBE_DEADLINE.as_secs()
            ),
            None,
        ));
    }
    if run.success {
        return Ok(StartRun::Up);
    }
    // A fork or a core older than the flag answers argparse's own refusal and
    // exit code 2. That says nothing about the environment, and failing a
    // repair over it would be the opposite of this whole change.
    if run.stderr.contains("unrecognized arguments") {
        push_install_log(
            install_status,
            "This ComfyUI does not know --quick-test-for-ci, so LU could not run its start \
             check. Start ComfyUI from Settings to see whether it comes up.",
        );
        return Ok(StartRun::Up);
    }
    let reason = real_error_line(&run.stdout, &run.stderr)
        .unwrap_or_else(|| "it exited without saying why".to_string());
    Ok(StartRun::Down(
        format!("The packages are all there, and ComfyUI still does not start.\n\n{reason}"),
        Some(run),
    ))
}

/// Does `custom_nodes` hold a node ComfyUI would load? Without one, a second
/// start without them is the same start again, and a minute for nothing.
///
/// ComfyUI ships `websocket_image_save.py` and `example_node.py.example`
/// there itself, and skips `__pycache__` and anything ending in `.disabled`.
fn has_custom_nodes(comfy_dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(comfy_dir.join("custom_nodes")) else {
        return false;
    };
    entries.flatten().any(|e| {
        let name = e.file_name().to_string_lossy().to_string();
        if name == "__pycache__" || name.starts_with('.') || name.ends_with(".disabled") {
            return false;
        }
        let path = e.path();
        if path.is_dir() {
            return true;
        }
        name.ends_with(".py") && name != "websocket_image_save.py"
    })
}

/// The custom node a failed start names, read from its last traceback.
///
/// Only the last traceback: ComfyUI logs every node that failed to IMPORT
/// with its path and carries on, and such a node is not the one that stopped
/// the start. Inside that traceback the frame closest to the cause wins, so
/// the last `custom_nodes/<folder>` (or `custom_nodes\<folder>`) is taken.
/// None when the traceback runs only through ComfyUI and its libraries, which
/// is what the duplicate route from Discussion 386 looks like: the route is
/// added by `server.py`, not by the node that declared it.
pub(crate) fn node_from_traceback(stdout: &str, stderr: &str) -> Option<String> {
    fn last_node(text: &str) -> Option<String> {
        let at = text.rfind("Traceback (most recent call last)")?;
        let tb = &text[at..];
        let mut found = None;
        let mut rest = tb;
        while let Some(i) = rest.find("custom_nodes") {
            let after = &rest[i + "custom_nodes".len()..];
            if let Some(tail) = after.strip_prefix('/').or_else(|| after.strip_prefix('\\')) {
                let name: String = tail
                    .chars()
                    .take_while(|c| !matches!(c, '/' | '\\' | '"' | '\'' | '\n' | '\r' | ':' | ','))
                    .collect();
                let name = name.trim();
                if !name.is_empty() && name != "__init__.py" {
                    found = Some(name.to_string());
                }
            }
            rest = after;
        }
        found
    }
    last_node(stderr).or_else(|| last_node(stdout))
}

/// The one sentence for a start a custom node stops. It names the folder when
/// the traceback does, otherwise `custom_nodes` itself; it never offers to
/// remove anything, the folders are the user's.
pub(crate) fn node_blocks_start_sentence(comfy_dir: &Path, node: Option<&str>) -> String {
    let nodes_dir = comfy_dir.join("custom_nodes");
    match node {
        Some(name) => format!(
            "A custom node stops ComfyUI from starting: {}. Without it ComfyUI starts, so the \
             environment itself is fine. Update that node or move its folder out of custom_nodes.",
            nodes_dir.join(name).display()
        ),
        None => format!(
            "A custom node stops ComfyUI from starting. Without the custom nodes ComfyUI starts, so \
             the environment itself is fine. Move the folders in {} out one at a time to find it.",
            nodes_dir.display()
        ),
    }
}

/// The two stages that turn "pip is happy" into "it starts".
///
/// Bug j: the repair used to end here on "Repair finished. ComfyUI is ready."
/// with nothing behind that sentence but a list of successful imports.
///
/// Ok(Some(..)) is A171: the environment starts, a custom node does not let
/// it, and the sentence says which. The caller keeps the environment and
/// ends on that sentence instead of "ready".
fn verify_environment_really_starts(
    python_bin: &str,
    comfy_dir: &Path,
    install_status: &Arc<Mutex<InstallState>>,
    cancel: Option<&Arc<AtomicBool>>,
) -> Result<Option<String>, String> {
    push_install_log(install_status, "Checking that the card really answers...");
    // No working directory: `python -c` puts the current one at the head of
    // sys.path, and a ComfyUI folder is full of module names.
    let run = run_python_bounded(
        python_bin,
        &["-c", RUNTIME_PROBE_SRC],
        None,
        Some(install_status),
        runtime_progress_line,
        cancel,
        IMPORT_PROBE_DEADLINE,
    )?;
    if let Some(spawn_error) = run.spawn_error {
        return Err(format!(
            "The rebuilt environment's Python could not be started: {spawn_error}"
        ));
    }
    let probe = parse_runtime_probe(&run.stdout);
    // A run that hit its deadline has no lines to judge, so say that and not
    // whatever the half-written report happens to contain.
    if run.timed_out {
        return Err(
            "The check that the card really works did not finish in time. Start ComfyUI from \
             Settings and read the output panel."
                .to_string(),
        );
    }
    // GH #266: an interpreter that died says nothing on stdout, so its exit
    // and its stderr are the evidence. stdout only carries our own lines.
    let cause = real_error_line("", &run.stderr);
    match runtime_death(&probe, run.exit.as_deref(), cause.as_deref()) {
        None => {}
        Some(RuntimeDeath::BeforeTorch(detail)) => {
            return Err(format!(
                "torch could not be loaded in this environment, so ComfyUI cannot start.\n\n\
                 {detail}\n\nPress Repair environment to rebuild it. If it stops here again, \
                 send the log from this panel."
            ));
        }
        Some(RuntimeDeath::InCardCheck(detail)) => {
            push_install_log(
                install_status,
                &format!(
                    "{detail} The packages are in place, so LU checks whether ComfyUI starts on \
                     the processor instead."
                ),
            );
            let (start, blocker) = match run_start_probe(python_bin, comfy_dir, true, install_status, cancel)? {
                StartVerdict::Starts => (None, None),
                StartVerdict::BlockedByNode(b) => (None, Some(b)),
                StartVerdict::Fails(why) => (Some(why), None),
            };
            let line = card_crash_outcome(
                &detail,
                start.as_deref(),
                crate::commands::process::needs_cpu_fallback(),
                probe.torch.as_deref(),
            )?;
            push_install_log(install_status, &line);
            return Ok(starts_or_blocked(install_status, blocker));
        }
    }
    let cpu = match runtime_verdict(&probe) {
        RuntimeVerdict::Gpu(msg) => {
            push_install_log(install_status, &msg);
            false
        }
        RuntimeVerdict::CpuOnly(msg) => {
            push_install_log(install_status, &msg);
            true
        }
        RuntimeVerdict::Fail(msg) => return Err(msg),
    };

    push_install_log(
        install_status,
        "Running ComfyUI's own start check. This takes a minute.",
    );
    match run_start_probe(python_bin, comfy_dir, cpu, install_status, cancel)? {
        StartVerdict::Starts => Ok(starts_or_blocked(install_status, None)),
        StartVerdict::BlockedByNode(b) => Ok(starts_or_blocked(install_status, Some(b))),
        StartVerdict::Fails(msg) => Err(msg),
    }
}

fn starts_or_blocked(
    install_status: &Arc<Mutex<InstallState>>,
    blocker: Option<String>,
) -> Option<String> {
    match &blocker {
        None => push_install_log(install_status, "ComfyUI starts."),
        Some(b) => push_install_log(install_status, b),
    }
    blocker
}

/// Prove the environment, in the order the failures happen: every package
/// imports, the card answers, and ComfyUI itself starts.
///
/// Ok means all three. Err carries a finished sentence for the status line, and
/// the caller turns it into `update("error", ..)`, and a repair that reaches any
/// Err here must never report success. Ok(Some(..)) means all three without
/// the custom nodes, and one of them stops the start (A171): the environment
/// stays, and the run ends on that sentence as a warning.
pub(super) fn verify_and_heal_environment(
    python_bin: &str,
    comfy_dir: &Path,
    requirements: &Path,
    install_status: &Arc<Mutex<InstallState>>,
    cancel: Option<&Arc<AtomicBool>>,
) -> Result<Option<String>, String> {
    verify_imports(python_bin, requirements, install_status, cancel)?;
    verify_requirement_dists(python_bin, requirements, install_status, cancel)?;
    verify_environment_really_starts(python_bin, comfy_dir, install_status, cancel)
}

/// PYTHONPATH is process wide and the test runner is threaded, so every test
/// in this file that sets it takes this one lock. Without it they steal each
/// other's module folder and fail for a reason that has nothing to do with the
/// probe.
///
/// There used to be two locks, one in `tests` and one in `start_tests`, and
/// each only kept its own module in line. A test of the one cleared the
/// variable between the moment a test of the other had set it and the moment
/// its interpreter started, and the probe then reported "No module named
/// lu_probe_hang". Linux, 08.10.2026: seen in 1 of 100 full runs, and
/// 09.10.2026 in 1 of 300 runs of `commands::install::` with a fake torch
/// that was gone the same way.
#[cfg(test)]
static PYTHONPATH_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Ein Ordner oder eine Datei unter `temp_dir()`, die kein zweiter Testlauf
/// wegraeumen kann.
///
/// Die Proben legten ihre Attrappen unter FESTEN Namen ab (`lu-probe-hang`,
/// `lu-fake-torch-import` und so weiter) und loeschen sie am Ende wieder.
/// Laufen zwei `cargo test` gleichzeitig, und heute liefen mehrere Worktrees
/// nebeneinander, raeumt der eine Lauf die Attrappe des anderen weg. Im
/// Tor-Lauf auf 2ad64db1 fiel `a_probe_that_hangs_is_killed_at_the_deadline_
/// and_never_passes` mit "ModuleNotFoundError: No module named
/// 'lu_probe_hang'"; in der Wiederholung war derselbe Test gruen. Prozess-Id
/// und eine laufende Nummer trennen die Laeufe voneinander, das Aufraeumen
/// bleibt wie es war, und am Verhalten der App aendert sich nichts.
#[cfg(test)]
fn fixture_path(name: &str) -> std::path::PathBuf {
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("{name}-{}-{n}", std::process::id()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::pip::VC_REDIST_PAGE;

    /// The shape of ComfyUI's own requirements.txt, including the comment that
    /// splits it, the two names the mods were typing into the ticket, and the
    /// line P3 took out of the file on 04.09.
    const COMFY_REQUIREMENTS: &str = "comfyui-frontend-package\n\
                                      torch\n\
                                      torchsde\n\
                                      torchvision\n\
                                      numpy>=1.25.0\n\
                                      PyYAML\n\
                                      Pillow\n\
                                      SQLAlchemy\n\
                                      alembic\n\
                                      av\n\
                                      simpleeval>=1.0.0\n\
                                      #non essential dependencies:\n\
                                      kornia>=0.7.1\n\
                                      spandrel\n\
                                      pydantic~=2.0\n\
                                      pydantic-settings~=2.0\n";

    #[test]
    fn the_two_packages_the_mods_installed_by_hand_are_in_the_probe() {
        let targets = probe_targets(COMFY_REQUIREMENTS);
        let modules: Vec<&str> = targets.iter().map(|t| t.module).collect();
        assert!(modules.contains(&"yaml"), "pyyaml is not probed: {modules:?}");
        assert!(modules.contains(&"sqlalchemy"), "sqlalchemy is not probed: {modules:?}");
        assert!(modules.contains(&"PIL"), "pillow is not probed: {modules:?}");
        // torch leads, and it comes along even when it is installed in its own
        // step: it is the canary for every DLL report in A3.
        assert_eq!(targets[0].module, "torch");
        assert_eq!(targets.iter().filter(|t| t.module == "torch").count(), 1);
        // pip has to be handed the DISTRIBUTION name back, not the import name.
        let yaml = targets.iter().find(|t| t.module == "yaml").expect("pyyaml");
        assert_eq!(yaml.dist, "pyyaml");
    }

    #[test]
    fn the_packages_below_the_non_essential_comment_never_fail_an_install() {
        // requirements.txt splits itself, and kornia, spandrel and pydantic
        // live on the far side of that line. Treating them as mandatory would
        // trade A3 for a worse bug: an install that refuses to finish over a
        // package ComfyUI starts without.
        let targets = probe_targets(COMFY_REQUIREMENTS);
        let essential = |m: &str| targets.iter().find(|t| t.module == m).map(|t| t.essential);
        assert_eq!(essential("sqlalchemy"), Some(true), "above the line, so mandatory");
        assert_eq!(essential("yaml"), Some(true));
        assert_eq!(essential("torch"), Some(true));
        for soft in ["kornia", "spandrel", "pydantic", "pydantic_settings"] {
            assert_eq!(essential(soft), Some(false), "{soft} would fail an install");
        }
        // Negative control: without that comment the very same lines are
        // mandatory, so the split really comes from the file and not from a
        // hard-coded package list.
        let flat = COMFY_REQUIREMENTS.replace("#non essential dependencies:\n", "");
        let flat_targets = probe_targets(&flat);
        assert_eq!(
            flat_targets.iter().find(|t| t.module == "kornia").map(|t| t.essential),
            Some(true),
        );
    }

    #[test]
    fn a_line_with_an_environment_marker_is_installed_but_never_probed() {
        // pip owns the marker. Probing a Windows only package on Linux and
        // then calling the environment broken is a bug we would have shipped,
        // and the floor must not smuggle such a package back in.
        let with_marker = "torch\nsoundfile ; sys_platform == \"win32\"\n";
        let modules: Vec<&str> = probe_targets(with_marker).iter().map(|t| t.module).collect();
        assert!(!modules.contains(&"soundfile"), "a marked line was probed: {modules:?}");
        // Negative control, on the one package the table does NOT stand behind
        // on its own, so the marker rule and the floor cannot cover for each
        // other: with the marker torchaudio stays out, without it, it is
        // probed. Run against soundfile this would prove nothing, because the
        // floor asks for soundfile either way.
        let gated: Vec<&str> = probe_targets("torch\ntorchaudio ; sys_platform == \"win32\"\n")
            .iter()
            .map(|t| t.module)
            .collect();
        assert!(!gated.contains(&"torchaudio"), "{gated:?}");
        let plain: Vec<&str> = probe_targets("torch\ntorchaudio\n").iter().map(|t| t.module).collect();
        assert!(plain.contains(&"torchaudio"), "{plain:?}");
    }

    #[test]
    fn a_package_whose_import_name_we_do_not_know_is_never_guessed() {
        // Negative control: guessing would turn a healthy environment into a
        // false alarm and send the customer to Repair environment for nothing.
        let targets = probe_targets("comfyui-workflow-templates\nsome-brand-new-thing\n");
        for t in &targets {
            assert!(
                KNOWN_IMPORT_NAMES.iter().any(|(d, _, _)| *d == t.dist),
                "a package the table does not know was probed: {}",
                t.dist,
            );
        }
        let dists: Vec<&str> = targets.iter().map(|t| t.dist.as_str()).collect();
        assert!(!dists.contains(&"some-brand-new-thing"), "{dists:?}");
        assert!(!dists.contains(&"comfyui-workflow-templates"), "{dists:?}");
    }

    #[test]
    fn requirements_parsing_drops_the_lines_that_are_not_packages() {
        let reqs = "# a comment\n\n-r other.txt\n--index-url https://example.invalid/simple\nhttps://example.invalid/wheel.whl\ntorch==2.9.1\nPyYAML\nspandrel ; python_version >= \"3.10\"\nkornia[extra]>=0.7\n";
        let lines = parse_requirement_lines(reqs);
        let dists: Vec<&str> = lines.iter().map(|l| l.dist.as_str()).collect();
        assert_eq!(dists, vec!["torch", "pyyaml", "spandrel", "kornia"], "got {dists:?}");
        // The marked line keeps its name and its mark: the probe still never
        // asks for it, and the floor can tell that this file has spoken about
        // spandrel.
        let gated: Vec<&str> = lines
            .iter()
            .filter(|l| l.platform_gated)
            .map(|l| l.dist.as_str())
            .collect();
        assert_eq!(gated, vec!["spandrel"], "got {gated:?}");
    }

    #[test]
    fn a_line_that_disappears_from_the_file_is_still_probed() {
        // P3, 04.09.: simpleeval taken out of requirements.txt, Repair
        // pressed, and the check went from 28 packages to 27. pip installs
        // from the same file, so the package was gone from the venv and the
        // run still ended on "ComfyUI is ready".
        let full = probe_targets(COMFY_REQUIREMENTS);
        let short = probe_targets(&COMFY_REQUIREMENTS.replace("simpleeval>=1.0.0\n", ""));
        let modules: Vec<&str> = short.iter().map(|t| t.module).collect();
        assert!(modules.contains(&"simpleeval"), "the check shrank with the file: {modules:?}");
        assert_eq!(short.len(), full.len(), "{} against {}", short.len(), full.len());
        // Negative control one, the tester's second attempt: a name the table
        // does not know does not grow the list either, so this is not "probe
        // whatever the file says".
        let added = probe_targets(&format!("{COMFY_REQUIREMENTS}pywin32\n"));
        assert!(!added.iter().any(|t| t.dist == "pywin32"), "pywin32 became a target");
        assert_eq!(added.len(), full.len());
        // Negative control two: the floor is not "the whole table, whatever
        // the file says" either. A file that excludes a package for this
        // platform still wins.
        let gated = probe_targets(&format!("{COMFY_REQUIREMENTS}soundfile ; sys_platform == \"win32\"\n"));
        assert!(!gated.iter().any(|t| t.dist == "soundfile"), "the floor overrode a marker");
    }

    #[test]
    fn a_package_the_file_no_longer_names_is_reinstalled_and_not_just_reported() {
        // The other half of the tester's run: being probed is worth nothing
        // unless the heal step really reaches the package.
        let short = probe_targets(&COMFY_REQUIREMENTS.replace("simpleeval>=1.0.0\n", ""));
        let report = parse_import_probe(
            "PROBE_VENV 1\nPROBE_TRY torch\nPROBE_OK torch\n\
             PROBE_TRY simpleeval\nPROBE_FAIL simpleeval :: ModuleNotFoundError: No module named 'simpleeval'\n\
             PROBE_DONE\n",
            true,
        );
        assert_eq!(dists_to_heal(&short, &report), vec!["simpleeval"]);
        assert_eq!(
            probe_verdict(&short, &report, false),
            ProbeVerdict::Heal(vec!["simpleeval".to_string()]),
        );
        // Negative control one: once the heal has run, the same result is not
        // another trip round the pip loop.
        assert!(!matches!(probe_verdict(&short, &report, true), ProbeVerdict::Heal(_)));
        // Negative control two, and the reason the two PyTorch side wheels are
        // not on the floor: a missing trio member empties the heal list for
        // the WHOLE run and fails it outright, so a floor that asked for
        // torchaudio would turn one absent side wheel into an aborted repair.
        assert!(!probe_targets("").iter().any(|t| t.dist == "torchaudio"), "torchaudio is on the floor");
        let trio = parse_import_probe(
            "PROBE_VENV 1\nPROBE_TRY torchaudio\nPROBE_FAIL torchaudio :: ModuleNotFoundError: No module named 'torchaudio'\nPROBE_DONE\n",
            true,
        );
        let asked = probe_targets("torch\ntorchaudio\n");
        assert!(dists_to_heal(&asked, &trio).is_empty());
        assert!(matches!(probe_verdict(&asked, &trio, false), ProbeVerdict::Fail(_)));
    }

    #[test]
    fn a_requirements_txt_that_cannot_be_read_does_not_shrink_the_check_to_torch() {
        // The sharper edge of the same line: an unreadable file became an
        // empty string, the check asked for one package and the run said
        // ready. Now it falls back on the whole floor.
        let targets = probe_targets("");
        let modules: Vec<&str> = targets.iter().map(|t| t.module).collect();
        assert_eq!(modules[0], "torch", "{modules:?}");
        for m in ["sqlalchemy", "yaml", "PIL", "simpleeval"] {
            assert!(modules.contains(&m), "{m} fell out of the check: {modules:?}");
        }
        // Exactly the floor, so a `false` in the table means what it says.
        for &(dist, module, always) in KNOWN_IMPORT_NAMES {
            assert_eq!(modules.contains(&module), always, "{dist}");
        }
        // And a floor package can never fail a run on its own: torch stays the
        // one mandatory name, which is what keeps the DLL branch alive.
        assert!(targets[0].essential, "torch stopped being mandatory");
        assert!(
            targets.iter().skip(1).all(|t| !t.essential),
            "a package only the floor asks for could fail a repair",
        );
    }

    /// Zwei gleichzeitige `cargo test` duerfen sich die Attrappen nicht
    /// wegraeumen. Siehe den Kopf von `fixture_path`.
    #[test]
    fn fixture_names_are_unique_per_process_and_per_call() {
        let a = fixture_path("lu-probe-hang");
        let b = fixture_path("lu-probe-hang");
        assert_ne!(a, b, "zwei Aufrufe teilen sich einen Ordner");
        let pid = std::process::id().to_string();
        for p in [&a, &b] {
            let name = p.file_name().unwrap().to_string_lossy().into_owned();
            assert!(name.starts_with("lu-probe-hang-"), "{name}");
            assert!(name.contains(&pid), "ein zweiter Prozess traefe denselben Namen: {name}");
            assert_eq!(p.parent().unwrap(), std::env::temp_dir());
        }
    }

    #[test]
    fn a_requirements_file_that_will_not_open_says_so_and_checks_the_floor() {
        // The read error used to be swallowed by unwrap_or_default(), and the
        // panel then showed "importing 1 packages" with nothing to explain it.
        // No interpreter needed: the probe is handed a binary that cannot
        // start, and what is asserted is the two log lines written before it.
        let state = Arc::new(Mutex::new(InstallState::default()));
        let gone = fixture_path("lu-no-such-requirements-abc123.txt");
        let _ = std::fs::remove_file(&gone);
        let _ = verify_imports("lu-not-a-python-binary", &gone, &state, None);
        let logs = state.lock().unwrap().logs.join("\n");
        assert!(logs.contains("requirements.txt could not be read"), "{logs}");
        let count = format!("importing {} packages", probe_targets("").len());
        assert!(logs.contains(&count), "the check did not fall back on the floor: {logs}");
        // Negative control: a file that IS readable says nothing of the kind.
        let there = fixture_path("lu-a-real-requirements-abc123.txt");
        std::fs::write(&there, "torch\n").expect("fixture");
        let second = Arc::new(Mutex::new(InstallState::default()));
        let _ = verify_imports("lu-not-a-python-binary", &there, &second, None);
        let quiet = second.lock().unwrap().logs.join("\n");
        let _ = std::fs::remove_file(&there);
        assert!(!quiet.contains("could not be read"), "{quiet}");
    }

    #[test]
    fn distribution_names_are_normalised_the_way_pip_normalises_them() {
        for name in ["Py_YAML", "py.yaml", "  py--yaml ", "PY-Yaml"] {
            assert_eq!(normalize_dist(name), "py-yaml", "{name}");
        }
        assert_eq!(normalize_dist("PyYAML"), "pyyaml");
        assert_eq!(normalize_dist("pydantic_settings"), "pydantic-settings");
    }

    #[test]
    fn the_optional_marker_is_read_from_the_words_not_from_one_exact_line() {
        assert!(is_optional_section_marker("non essential dependencies:"));
        assert!(is_optional_section_marker(" Non-Essential Dependencies "));
        assert!(is_optional_section_marker("optional dependencies below"));
        // Negative control: an ordinary comment must not silently turn the
        // rest of the file optional.
        assert!(!is_optional_section_marker(" pinned for the frontend package"));
        assert!(!is_optional_section_marker(" dependencies"));
    }

    #[test]
    fn a_probe_where_everything_imports_is_healthy() {
        let out = "PROBE_VENV 1\nPROBE_TRY torch\nPROBE_OK torch\nPROBE_TRY yaml\nPROBE_OK yaml\nPROBE_DONE\n";
        let report = parse_import_probe(out, true);
        assert!(report.is_healthy(), "{report:?}");
        assert!(report.in_venv, "the venv flag was not read");
        assert_eq!(probe_verdict(&probe_targets("torch\nPyYAML\n"), &report, false), ProbeVerdict::Healthy);
    }

    #[test]
    fn a_probe_that_finished_but_exited_non_zero_is_not_healthy() {
        // A native library that dies as it unloads walks the whole list first
        // and only then takes the process down. Every field was clean and the
        // exit status was the one thing nobody looked at.
        let out = "PROBE_VENV 0\nPROBE_TRY torch\nPROBE_OK torch\nPROBE_DONE\n";
        let bad = parse_import_probe(out, false);
        assert!(!bad.is_healthy(), "a non zero exit passed as healthy: {bad:?}");
        assert!(bad.exited_badly);
        let msg = match probe_verdict(&probe_targets("torch\n"), &bad, true) {
            ProbeVerdict::Fail(m) => m,
            other => panic!("{other:?}"),
        };
        assert!(msg.contains("unloads"), "{msg}");
        // Negative control: the identical output with exit 0 is healthy, so
        // the verdict really turns on the status and not on the log.
        assert!(parse_import_probe(out, true).is_healthy());
    }

    #[test]
    fn a_module_that_is_simply_not_installed_is_healed_before_it_is_reported() {
        let out = "PROBE_VENV 1\nPROBE_TRY torch\nPROBE_OK torch\n\
                   PROBE_TRY sqlalchemy\nPROBE_FAIL sqlalchemy :: ModuleNotFoundError: No module named 'sqlalchemy'\n\
                   PROBE_TRY yaml\nPROBE_FAIL yaml :: ModuleNotFoundError: No module named 'yaml'\n\
                   PROBE_DONE\n";
        let report = parse_import_probe(out, true);
        assert!(!report.is_healthy());
        assert_eq!(report.missing, vec!["sqlalchemy", "yaml"]);
        assert!(report.broken.is_empty());
        assert!(report.crashed.is_none());
        let targets = probe_targets(COMFY_REQUIREMENTS);
        // The heal list is what pip is handed: distribution names, so yaml has
        // to come back out as pyyaml.
        assert_eq!(dists_to_heal(&targets, &report), vec!["sqlalchemy", "pyyaml"]);
        assert_eq!(
            probe_verdict(&targets, &report, false),
            ProbeVerdict::Heal(vec!["sqlalchemy".to_string(), "pyyaml".to_string()]),
        );
        // Negative control: after the heal has run, the same result is a
        // failure and not another trip round the pip loop.
        assert!(matches!(probe_verdict(&targets, &report, true), ProbeVerdict::Fail(_)));
    }

    #[test]
    fn a_missing_torch_is_never_reinstalled_from_plain_pypi() {
        // Negative control for the heal path: torch comes from the channel the
        // card decides. A bare `pip install torch` would hand a Blackwell box
        // whatever PyPI serves by default, which is the bug the wheel planner
        // exists to prevent.
        let out = "PROBE_VENV 1\nPROBE_TRY torch\nPROBE_FAIL torch :: ModuleNotFoundError: No module named 'torch'\nPROBE_DONE\n";
        let report = parse_import_probe(out, true);
        let targets = probe_targets(COMFY_REQUIREMENTS);
        assert_eq!(report.missing, vec!["torch"]);
        assert!(dists_to_heal(&targets, &report).is_empty(), "the heal would fetch a wheel nobody chose");
        let msg = match probe_verdict(&targets, &report, false) {
            ProbeVerdict::Fail(m) => m,
            other => panic!("{other:?}"),
        };
        assert!(msg.contains("Repair environment"), "{msg}");
        assert!(msg.contains("matches the card"), "{msg}");
    }

    #[test]
    fn only_the_optional_half_missing_still_finishes_the_install() {
        // kornia below the non essential line: say it, log it, complete.
        let out = "PROBE_VENV 1\nPROBE_TRY torch\nPROBE_OK torch\n\
                   PROBE_TRY kornia\nPROBE_FAIL kornia :: ModuleNotFoundError: No module named 'kornia'\n\
                   PROBE_DONE\n";
        let report = parse_import_probe(out, true);
        let targets = probe_targets(COMFY_REQUIREMENTS);
        let verdict = probe_verdict(&targets, &report, true);
        let msg = match &verdict {
            ProbeVerdict::Warn(m) => m.clone(),
            other => panic!("an optional package stopped the install: {other:?}"),
        };
        assert!(msg.contains("kornia"), "{msg}");
        assert!(msg.contains("optional"), "{msg}");
        // Negative control: the same failure for a package ABOVE the line
        // stops the install.
        let hard = parse_import_probe(
            "PROBE_VENV 1\nPROBE_TRY sqlalchemy\nPROBE_FAIL sqlalchemy :: ModuleNotFoundError: No module named 'sqlalchemy'\nPROBE_DONE\n",
            true,
        );
        assert!(matches!(probe_verdict(&targets, &hard, true), ProbeVerdict::Fail(_)));
    }

    #[test]
    fn a_dll_failure_is_never_treated_as_something_pip_can_fix() {
        // Reinstalling a package cannot put a Visual C++ runtime on the
        // machine, so the probe must not send the installer round the pip loop.
        let out = "PROBE_VENV 1\nPROBE_TRY torch\nPROBE_FAIL torch :: OSError: [WinError 1114] A dynamic link library (DLL) initialization routine failed. Error loading \"c10.dll\"\nPROBE_DONE\n";
        let report = parse_import_probe(out, true);
        let targets = probe_targets(COMFY_REQUIREMENTS);
        assert!(dists_to_heal(&targets, &report).is_empty());
        let msg = match probe_verdict(&targets, &report, false) {
            ProbeVerdict::Fail(m) => m,
            other => panic!("pip is being asked to fix a DLL: {other:?}"),
        };
        assert!(msg.contains("torch"), "{msg}");
        assert!(msg.contains(VC_REDIST_PAGE), "no way out of the DLL failure: {msg}");
    }

    #[test]
    fn ein_probe_fail_mit_deutschem_windows_satz_kommt_englisch_in_der_meldung_an() {
        // P3, 7.2 und 7.3: der Interpreter schreibt `str(e)` auf stdout, und
        // auf einem deutschen Windows ist die Haelfte davon deutsch. Diese
        // Zeile landet woertlich in {reason} der Fail-Meldung.
        //
        // Die Zeile mit der Marke steht hier, weil sie ueberall beweisbar ist:
        // die Umschrift liest die Nummer und schneidet den fremden Satz
        // strukturell ab. Die Zeile OHNE Nummer (7.3) kann nur das Windows des
        // Nutzers aufloesen, dafuer steht der Beweis mit Attrappe in
        // `os_error::tests`.
        let raw = "PROBE_FAIL torch :: OSError: [WinError 126] Das angegebene Modul wurde nicht \
                   gefunden. Error loading \
                   \"C:\\Users\\alice\\ComfyUI\\venv\\Lib\\site-packages\\torch\\lib\\c10_cuda.dll\" \
                   or one of its dependencies.";
        // Genau der Griff, den der stdout-Leser der Probe tut.
        let line = os_error::english_child_text(raw).into_owned();
        let out = format!("PROBE_VENV 1\nPROBE_TRY torch\n{line}\nPROBE_DONE\n");
        let report = parse_import_probe(&out, true);
        let msg = match probe_verdict(&probe_targets(COMFY_REQUIREMENTS), &report, false) {
            ProbeVerdict::Fail(m) => m,
            other => panic!("{other:?}"),
        };
        assert!(!msg.contains("Das angegebene Modul"), "der deutsche Satz steht in der Meldung: {msg}");
        assert!(msg.contains("the specified module could not be found"), "{msg}");
        // Und alles, was die Meldung vorher konnte, kann sie weiter.
        assert!(msg.contains("torch"), "{msg}");
        assert!(msg.contains("c10_cuda.dll"), "der DLL-Pfad ist verloren gegangen: {msg}");
        assert!(msg.contains(VC_REDIST_PAGE), "no way out of the DLL failure: {msg}");
    }

    #[test]
    fn an_interpreter_that_dies_mid_import_names_the_module_that_killed_it() {
        // A user: "Process exited with code 0xC0000005". No
        // traceback, no last line, just a dead process. The PROBE_TRY line
        // written before the import is the only thing left.
        let report = parse_import_probe("PROBE_VENV 1\nPROBE_TRY torch\n", false);
        assert_eq!(report.crashed.as_deref(), Some("torch"));
        assert!(!report.is_healthy());
        let msg = match probe_verdict(&probe_targets("torch\n"), &report, false) {
            ProbeVerdict::Fail(m) => m,
            other => panic!("{other:?}"),
        };
        assert!(msg.contains("torch"), "{msg}");
        assert!(msg.contains("0xC0000005"), "the crash is not named: {msg}");
        assert!(msg.contains(VC_REDIST_PAGE), "{msg}");
    }

    #[test]
    fn a_crash_is_only_explained_by_a_stderr_line_that_says_something() {
        // torch and transformers write warnings on nearly every start, so the
        // LAST stderr line of a crashed run is usually a deprecation notice.
        // Promoting on that turned an access violation into a shrug.
        let mut noisy = parse_import_probe("PROBE_TRY torch\n", false);
        promote_crash_from_stderr(
            &mut noisy,
            "UserWarning: torchvision is out of date\n  warnings.warn(msg)\n",
        );
        assert_eq!(noisy.crashed.as_deref(), Some("torch"), "a warning stole the crash");
        assert!(noisy.broken.is_empty());
        // And a line that DOES say something is taken, with the file named.
        let mut named = parse_import_probe("PROBE_TRY torch\n", false);
        promote_crash_from_stderr(
            &mut named,
            "UserWarning: something noisy\nImportError: VCOMP140.DLL was not found\n",
        );
        assert!(named.crashed.is_none(), "{named:?}");
        assert_eq!(named.broken.len(), 1);
        let msg = match probe_verdict(&probe_targets("torch\n"), &named, false) {
            ProbeVerdict::Fail(m) => m,
            other => panic!("{other:?}"),
        };
        assert!(msg.contains("VCOMP140.DLL"), "{msg}");
    }

    #[test]
    fn a_probe_that_never_reached_the_end_is_not_called_healthy() {
        // Negative control: exit code 0 with a truncated log used to be
        // indistinguishable from success, which is the whole class of bug A3
        // is made of.
        let report = parse_import_probe("PROBE_VENV 1\nPROBE_TRY torch\nPROBE_OK torch\n", true);
        assert!(!report.is_healthy(), "an unfinished probe passed as healthy: {report:?}");
        assert!(matches!(probe_verdict(&probe_targets("torch\n"), &report, true), ProbeVerdict::Fail(_)));
    }

    #[test]
    fn a_timed_out_probe_names_the_hidden_dialog_and_never_passes() {
        let mut report = parse_import_probe("PROBE_VENV 0\nPROBE_TRY torch\n", false);
        report.timed_out = true;
        assert!(!report.is_healthy());
        let msg = match probe_verdict(&probe_targets("torch\n"), &report, false) {
            ProbeVerdict::Fail(m) => m,
            other => panic!("a hung probe did not stop the install: {other:?}"),
        };
        assert!(msg.contains("did not finish"), "{msg}");
        assert!(msg.contains("torch"), "the module it hung on is unnamed: {msg}");
        assert!(msg.contains("dialog"), "the usual cause is unnamed: {msg}");
    }

    #[test]
    fn a_broken_dependency_chain_names_the_package_that_is_really_gone() {
        // spandrel imports and dies on timm. Quoting only our own side turns
        // that into a riddle.
        assert_eq!(
            module_named_in_error("ModuleNotFoundError: No module named 'timm'").as_deref(),
            Some("timm"),
        );
        assert_eq!(module_named_in_error("OSError: something else"), None);
        let report = parse_import_probe(
            "PROBE_VENV 1\nPROBE_TRY spandrel\nPROBE_FAIL spandrel :: ModuleNotFoundError: No module named 'timm'\nPROBE_DONE\n",
            true,
        );
        let targets = probe_targets("torch\nspandrel\n");
        let msg = match probe_verdict(&targets, &report, true) {
            ProbeVerdict::Fail(m) => m,
            other => panic!("{other:?}"),
        };
        assert!(msg.contains("spandrel (needs timm)"), "{msg}");
    }

    #[test]
    fn the_probe_script_announces_a_module_before_it_imports_it() {
        let script = import_probe_script(&["torch", "yaml"]);
        let try_at = script.find("PROBE_TRY").expect("no try marker");
        let import_at = script.find("importlib.import_module").expect("no import");
        assert!(try_at < import_at, "the name is written after the crash could happen");
        assert!(script.contains("flush()"), "an unflushed line is lost in a crash");
        assert!(script.contains("\"torch\", \"yaml\""), "modules missing: {script}");
        assert!(script.contains("BaseException"), "a SystemExit from an import would escape");
        assert!(script.contains("PROBE_VENV"), "nothing says whether --user would be refused");
    }

    #[test]
    fn the_user_site_escape_is_taken_exactly_where_it_can_work() {
        // The heal step used to lack this entirely, so it died on precisely
        // the machine it exists for: a python.org install under Program Files,
        // where the first wheel that is not already there cannot be written.
        let denied = "ERROR: Could not install packages due to an OSError: [WinError 5] Access is denied: 'C:\\Program Files\\Python312\\Lib\\site-packages'";
        assert!(should_retry_in_user_site(false, denied), "the escape is never taken");
        // Negative control one: a venv REFUSES --user, so retrying there swaps
        // one failure for another.
        assert!(!should_retry_in_user_site(true, denied), "a venv would reject --user");
        // Negative control two: a network failure would just fail again.
        assert!(!should_retry_in_user_site(false, "ConnectionResetError: connection reset by peer"));
    }

    #[test]
    fn the_install_panel_says_which_package_it_is_importing() {
        // Twenty four silent imports on a cold drive look exactly like a hung
        // installer, which is the state 4/4 must never be mistaken for.
        assert_eq!(probe_progress_line("PROBE_TRY torch").as_deref(), Some("Importing torch..."));
        assert_eq!(
            probe_progress_line("PROBE_FAIL yaml :: ModuleNotFoundError: x").as_deref(),
            Some("yaml does not import."),
        );
        // Negative control: the protocol's own bookkeeping is not shown.
        assert_eq!(probe_progress_line("PROBE_OK torch"), None);
        assert_eq!(probe_progress_line("PROBE_VENV 1"), None);
        assert_eq!(probe_progress_line("PROBE_DONE"), None);
    }

    /// Write a throwaway python module and put its folder on PYTHONPATH, so
    /// the probe can be driven against a real interpreter with a module that
    /// behaves exactly like the customer reports. Returns the module name.
    fn stage_probe_module(dir: &std::path::Path, name: &str, body: &str) -> String {
        std::fs::create_dir_all(dir).expect("probe dir");
        std::fs::write(dir.join(format!("{name}.py")), body).expect("probe module");
        std::env::set_var("PYTHONPATH", dir);
        name.to_string()
    }

    /// The interpreter the live probe tests run against, found the way the
    /// product finds it.
    ///
    /// Not the literal "python3": the CI matrix runs this suite on
    /// windows-latest too, where the interpreter is `python`, lives under
    /// Program Files, or answers only through the `py` launcher. Borrowing the
    /// product's own resolver means these tests cover Windows instead of being
    /// skipped there, and it returns the empty string when the box has no
    /// usable Python, which is the clean skip.
    fn probe_python() -> Option<String> {
        let bin = crate::python::get_python_bin();
        (!bin.is_empty() && crate::python::is_real_python(&bin)).then_some(bin)
    }

    /// The deadline the live tests use. The product waits five minutes for a
    /// cold drive; a test that waited that long would be a CI outage, and a
    /// test that never reaches its deadline proves nothing.
    const TEST_PROBE_DEADLINE: std::time::Duration = std::time::Duration::from_millis(1200);

    /// Long enough that only a broken cancel reaches it, short enough that a
    /// broken cancel fails the job in seconds instead of a minute.
    const TEST_CANCEL_DEADLINE: std::time::Duration = std::time::Duration::from_secs(8);

    /// The script is generated as text, so a stray indent or quote would only
    /// show up on a customer machine. Run it through a real interpreter here.
    /// Skipped where the test box has no python3, which is honest: this asserts
    /// nothing about Windows, only that the program we emit is valid Python.
    #[test]
    fn the_generated_script_is_valid_python_and_speaks_the_parsers_protocol() {
        let _turn = PYTHONPATH_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live probe check");
            return;
        };
        let report = run_import_probe(&python, &["json", "definitely_not_a_real_module_lu"], None, None)
            .expect("not cancelled");
        assert_eq!(report.missing, vec!["definitely_not_a_real_module_lu"], "{report:?}");
        assert!(report.broken.is_empty(), "{report:?}");
        assert!(report.finished, "the DONE marker never arrived: {report:?}");
        assert!(!report.exited_badly, "{report:?}");
    }

    /// The whole reason `promote_crash_from_stderr` is careful: a real child
    /// that warns and then dies without a traceback.
    #[test]
    fn a_real_child_that_warns_then_dies_keeps_its_crash_unexplained() {
        let _turn = PYTHONPATH_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live probe check");
            return;
        };
        let dir = fixture_path("lu-probe-crash-noisy");
        let name = stage_probe_module(
            &dir,
            "lu_probe_boom_noisy",
            "import sys, os\n\
             sys.stderr.write('UserWarning: a library being noisy\\n')\n\
             sys.stderr.flush()\n\
             os._exit(3)\n",
        );
        let report = run_import_probe(&python, &[&name], None, None).expect("not cancelled");
        std::env::remove_var("PYTHONPATH");
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(report.crashed.as_deref(), Some(name.as_str()), "{report:?}");
        assert!(report.broken.is_empty(), "a warning was sold as the cause: {report:?}");
        assert!(!report.finished, "{report:?}");
    }

    /// And the same child whose last words DO name a cause.
    #[test]
    fn a_real_child_that_names_a_dll_before_it_dies_gets_that_cause() {
        let _turn = PYTHONPATH_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live probe check");
            return;
        };
        let dir = fixture_path("lu-probe-crash-named");
        let name = stage_probe_module(
            &dir,
            "lu_probe_boom_named",
            "import sys, os\n\
             sys.stderr.write('UserWarning: a library being noisy\\n')\n\
             sys.stderr.write('ImportError: VCOMP140.DLL was not found\\n')\n\
             sys.stderr.flush()\n\
             os._exit(3)\n",
        );
        let report = run_import_probe(&python, &[&name], None, None).expect("not cancelled");
        std::env::remove_var("PYTHONPATH");
        let _ = std::fs::remove_dir_all(&dir);
        assert!(report.crashed.is_none(), "{report:?}");
        assert_eq!(report.broken.len(), 1, "{report:?}");
        assert!(report.broken[0].1.contains("VCOMP140.DLL"), "{report:?}");
    }

    /// An import that never returns is the failure mode a modal loader dialog
    /// produces on Windows, and `Command::output()` would have waited for a
    /// click that never comes.
    #[test]
    fn a_probe_that_hangs_is_killed_at_the_deadline_and_never_passes() {
        let _turn = PYTHONPATH_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live probe check");
            return;
        };
        let dir = fixture_path("lu-probe-hang");
        let name = stage_probe_module(&dir, "lu_probe_hang", "import time\ntime.sleep(120)\n");
        let started = std::time::Instant::now();
        let report = run_import_probe_bounded(&python, &[&name], None, None, TEST_PROBE_DEADLINE)
            .expect("not cancelled");
        std::env::remove_var("PYTHONPATH");
        let _ = std::fs::remove_dir_all(&dir);
        assert!(started.elapsed() < std::time::Duration::from_secs(30), "the deadline did not bite");
        assert!(report.timed_out, "{report:?}");
        assert!(!report.is_healthy(), "a hung probe passed as healthy: {report:?}");
    }

    /// Cancel has to reach the probe too, or the button stops working exactly
    /// at 4/4.
    #[test]
    fn cancel_stops_the_probe_instead_of_waiting_it_out() {
        let _turn = PYTHONPATH_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live probe check");
            return;
        };
        let dir = fixture_path("lu-probe-cancel");
        let name = stage_probe_module(&dir, "lu_probe_cancel", "import time\ntime.sleep(120)\n");
        let flag = Arc::new(AtomicBool::new(false));
        let trip = flag.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(400));
            trip.store(true, Ordering::SeqCst);
        });
        let started = std::time::Instant::now();
        let out = run_import_probe_bounded(&python, &[&name], None, Some(&flag), TEST_CANCEL_DEADLINE);
        std::env::remove_var("PYTHONPATH");
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(out.err().as_deref(), Some("cancelled"));
        assert!(started.elapsed() < TEST_CANCEL_DEADLINE, "cancel waited the probe out");
    }

}

// ── Bug j: "repaired" has to mean "it starts" ──────────────────────────────
#[cfg(test)]
mod start_tests {
    use super::*;

    fn probe_python() -> Option<String> {
        let bin = crate::python::get_python_bin();
        (!bin.is_empty() && crate::python::is_real_python(&bin)).then_some(bin)
    }

    /// A `torch` that behaves the way one broken machine behaves, put where the
    /// real one would be. `cuda_call` is the body of the call that fails, or
    /// None for a torch that works.
    fn stage_fake_torch(tag: &str, available: bool, arch: &str, version: &str, cuda_call: Option<&str>) -> (std::path::PathBuf, String) {
        let dir = fixture_path(&format!("lu-fake-torch-{tag}"));
        std::fs::create_dir_all(&dir).expect("fake torch dir");
        let body = match cuda_call {
            Some(boom) => format!("    def cuda(self):\n        raise RuntimeError({boom})\n"),
            None => "    def cuda(self):\n        return self\n".to_string(),
        };
        let src = format!(
            "import types\n\
             __version__ = \"{version}\"\n\
             version = types.SimpleNamespace(hip=\"7.12.0\", cuda=None)\n\
             class _T:\n\
             {body}\
             \x20   def __add__(self, other):\n\
             \x20       return self\n\
             \x20   def sum(self):\n\
             \x20       return self\n\
             \x20   def item(self):\n\
             \x20       return 2.0\n\
             \x20   def cpu(self):\n\
             \x20       return self\n\
             def ones(n):\n\
             \x20   return _T()\n\
             class _Props:\n\
             \x20   gcnArchName = \"{arch}\"\n\
             \x20   name = \"fake card\"\n\
             cuda = types.SimpleNamespace(\n\
             \x20   is_available=lambda: {available},\n\
             \x20   get_arch_list=lambda: [\"gfx1030\", \"gfx1100\"],\n\
             \x20   get_device_properties=lambda i: _Props(),\n\
             )\n",
            available = if available { "True" } else { "False" },
        );
        std::fs::write(dir.join("torch.py"), src).expect("fake torch");
        std::env::set_var("PYTHONPATH", &dir);
        (dir.clone(), dir.to_string_lossy().to_string())
    }

    fn run_runtime_probe(python: &str) -> RuntimeProbe {
        let run = run_python_bounded(
            python,
            &["-c", RUNTIME_PROBE_SRC],
            None,
            None,
            runtime_progress_line,
            None,
            std::time::Duration::from_secs(60),
        )
        .expect("not cancelled");
        assert!(run.spawn_error.is_none(), "python did not start: {:?}", run.spawn_error);
        parse_runtime_probe(&run.stdout)
    }

    // ── The three stages, each against a python that fails there ──────────

    #[test]
    fn a_torch_that_will_not_import_is_named_and_never_called_healthy() {
        let _turn = PYTHONPATH_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live runtime probe");
            return;
        };
        let dir = fixture_path("lu-fake-torch-import");
        std::fs::create_dir_all(&dir).expect("dir");
        std::fs::write(
            dir.join("torch.py"),
            "raise ImportError(\"DLL load failed while importing _C\")\n",
        )
        .expect("fake torch");
        std::env::set_var("PYTHONPATH", &dir);
        let probe = run_runtime_probe(&python);
        std::env::remove_var("PYTHONPATH");
        let _ = std::fs::remove_dir_all(&dir);
        let (stage, why) = probe.failure.clone().expect("{probe:?}");
        assert_eq!(stage, "import");
        assert!(why.contains("DLL load failed"), "{why}");
        match runtime_verdict(&probe) {
            RuntimeVerdict::Fail(m) => assert!(m.contains("DLL load failed"), "{m}"),
            _ => panic!("a torch that does not import is not a repaired environment"),
        }
    }

    #[test]
    fn a_torch_without_a_card_is_a_processor_run_and_not_a_failure() {
        let _turn = PYTHONPATH_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live runtime probe");
            return;
        };
        let (dir, _) = stage_fake_torch("nocard", false, "gfx1201", "2.13.0", None);
        let probe = run_runtime_probe(&python);
        std::env::remove_var("PYTHONPATH");
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!probe.available, "{probe:?}");
        assert!(probe.finished, "{probe:?}");
        assert!(probe.failure.is_none(), "{probe:?}");
        assert!(matches!(runtime_verdict(&probe), RuntimeVerdict::CpuOnly(_)));
    }

    #[test]
    fn the_first_call_to_an_rdna4_card_failing_names_the_real_cause() {
        // A user, 2026-09-02, RX 9070 XT: everything imports, the
        // card answers, and the first HIP call comes back invalid.
        let _turn = PYTHONPATH_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live runtime probe");
            return;
        };
        let (dir, _) = stage_fake_torch(
            "hip",
            true,
            "gfx1201",
            "2.10.0+rocm7.12.0",
            Some("\"HIP error: invalid argument Search for 'hipErrorInvalidValue' in the ROCm documentation\""),
        );
        let probe = run_runtime_probe(&python);
        std::env::remove_var("PYTHONPATH");
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(probe.device_arch.as_deref(), Some("gfx1201"), "{probe:?}");
        assert_eq!(probe.torch.as_deref(), Some("2.10.0+rocm7.12.0"), "{probe:?}");
        let RuntimeVerdict::Fail(msg) = runtime_verdict(&probe) else {
            panic!("a card that fails its first call is not a repaired environment");
        };
        assert!(msg.contains("hipErrorInvalidValue"), "{msg}");
        assert!(msg.contains("gfx1201"), "{msg}");
        // The correction the research forced: this error is NOT the missing
        // architecture one, and the message must not send him wheel shopping.
        assert!(msg.contains("not a missing architecture"), "{msg}");
        assert!(msg.contains("--disable-smart-memory"), "{msg}");
        assert!(msg.contains("2.11.0+rocm7.13.0"), "{msg}");
        assert!(msg.contains("Do not set HSA_OVERRIDE_GFX_VERSION"), "{msg}");
    }

    /// GH #266: an interpreter that dies while torch asks for the card leaves
    /// no RUN_DONE and no RUN_FAIL. The probe now says where it was and how it
    /// ended, and that place is the card check, not a broken environment.
    #[cfg(unix)]
    #[test]
    fn a_card_check_that_kills_the_interpreter_is_named_with_its_place_and_signal() {
        let _turn = PYTHONPATH_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live runtime probe");
            return;
        };
        let dir = fixture_path("lu-fake-torch-segv");
        std::fs::create_dir_all(&dir).expect("dir");
        std::fs::write(
            dir.join("torch.py"),
            "import os, signal, sys, types\n\
             __version__ = \"2.15.0+cu132\"\n\
             version = types.SimpleNamespace(hip=None, cuda=\"13.2\")\n\
             def _boom():\n\
             \x20   sys.stderr.write(\"Segmentation fault in libcuda.so.1\\n\"); sys.stderr.flush()\n\
             \x20   os.kill(os.getpid(), signal.SIGSEGV)\n\
             cuda = types.SimpleNamespace(is_available=_boom)\n",
        )
        .expect("fake torch");
        std::env::set_var("PYTHONPATH", &dir);
        let run = run_python_bounded(&python, &["-c", RUNTIME_PROBE_SRC], None, None, runtime_progress_line, None, std::time::Duration::from_secs(60))
            .expect("not cancelled");
        std::env::remove_var("PYTHONPATH");
        let _ = std::fs::remove_dir_all(&dir);
        let probe = parse_runtime_probe(&run.stdout);
        assert!(!probe.finished && probe.failure.is_none(), "{probe:?}");
        assert_eq!(probe.stage.as_deref(), Some("available"), "{probe:?}");
        let exit = run.exit.clone().expect("a killed probe has an exit to name");
        assert!(exit.contains("signal 11") && exit.contains("SIGSEGV"), "{exit}");
        let cause = real_error_line("", &run.stderr);
        match runtime_death(&probe, run.exit.as_deref(), cause.as_deref()) {
            Some(RuntimeDeath::InCardCheck(detail)) => {
                assert!(detail.contains("asked the driver whether there is a card"), "{detail}");
                assert!(detail.contains("SIGSEGV"), "{detail}");
                assert!(detail.contains("libcuda.so.1"), "{detail}");
            }
            other => panic!("a crash after torch loaded is the card's, got {other:?}"),
        }
    }

    #[test]
    fn a_card_that_works_is_the_only_thing_that_passes() {
        let _turn = PYTHONPATH_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live runtime probe");
            return;
        };
        // gfx1100 is in the fake arch list, so nothing is missing either.
        let (dir, _) = stage_fake_torch("ok", true, "gfx1100", "2.13.0+rocm7.2", None);
        let probe = run_runtime_probe(&python);
        std::env::remove_var("PYTHONPATH");
        let _ = std::fs::remove_dir_all(&dir);
        assert!(probe.finished && probe.available, "{probe:?}");
        assert!(matches!(runtime_verdict(&probe), RuntimeVerdict::Gpu(_)), "{probe:?}");
    }

    #[test]
    fn a_card_the_wheel_does_not_carry_fails_even_when_one_tensor_survived() {
        let _turn = PYTHONPATH_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live runtime probe");
            return;
        };
        let (dir, _) = stage_fake_torch("noarch", true, "gfx1201", "2.13.0+rocm7.2", None);
        let probe = run_runtime_probe(&python);
        std::env::remove_var("PYTHONPATH");
        let _ = std::fs::remove_dir_all(&dir);
        let RuntimeVerdict::Fail(msg) = runtime_verdict(&probe) else {
            panic!("a wheel without this card's kernels is not a repaired environment");
        };
        assert!(msg.contains("gfx1201"), "{msg}");
        assert!(msg.contains("gfx1030, gfx1100"), "{msg}");
    }

    // ── GH #266: the card check that dies without a word ───────────────────

    fn probe_lines(lines: &[&str]) -> RuntimeProbe {
        parse_runtime_probe(&lines.join("\n"))
    }

    #[test]
    fn a_death_before_torch_loaded_is_a_broken_environment() {
        let p = probe_lines(&["RUN_VENV 1"]);
        match runtime_death(&p, Some("killed by signal 4 (SIGILL, an instruction this processor does not have)"), None) {
            Some(RuntimeDeath::BeforeTorch(d)) => {
                assert!(d.contains("while loading torch"), "{d}");
                assert!(d.contains("SIGILL"), "{d}");
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn each_card_stage_is_named_where_it_died() {
        for (stage, words) in [
            ("available", "whether there is a card"),
            ("allocate", "putting a tensor on the card"),
            ("compute", "running one operation on the card"),
        ] {
            let p = probe_lines(&["RUN_VENV 1", "RUN_TORCH 2.15.0", &format!("RUN_TRY {stage}")]);
            match runtime_death(&p, Some("exit code 1"), Some("RuntimeError: driver gone")) {
                Some(RuntimeDeath::InCardCheck(d)) => {
                    assert!(d.contains(words), "{stage}: {d}");
                    assert!(d.contains("exit code 1"), "{d}");
                    assert!(d.contains("RuntimeError: driver gone"), "{d}");
                }
                other => panic!("{stage}: {other:?}"),
            }
        }
    }

    #[test]
    fn a_probe_that_finished_or_said_why_is_no_death() {
        let done = probe_lines(&["RUN_TORCH 2.15.0", "RUN_TRY available", "RUN_AVAILABLE 0", "RUN_DONE"]);
        assert_eq!(runtime_death(&done, None, None), None);
        let said = probe_lines(&["RUN_TORCH 2.15.0", "RUN_TRY available", "RUN_FAIL available :: RuntimeError: x"]);
        assert_eq!(runtime_death(&said, Some("exit code 0"), None), None);
    }

    #[test]
    fn a_crashing_card_check_falls_back_to_the_processor_where_the_launcher_does_too() {
        // No NVIDIA driver: the launcher asks torch before every start, reads a
        // crash as "no card" and adds --cpu. The install must not refuse what
        // the start would do anyway.
        let ok = card_crash_outcome("The check stopped (killed by signal 11).", None, true, Some("2.15.0+cpu")).expect("processor start works");
        assert!(ok.contains("processor"), "{ok}");
        assert!(ok.contains("signal 11"), "{ok}");
        // An NVIDIA driver: the launcher would not add --cpu, so the start
        // would crash. The answer names the two ways out.
        let nv = card_crash_outcome("x", None, false, Some("2.15.0+cu132")).expect_err("the NVIDIA start would crash");
        assert!(nv.contains("Force CPU") && nv.contains("NVIDIA driver"), "{nv}");
        // And a processor start that fails too is never a pass.
        let both = card_crash_outcome("x", Some("No module named 'yaml'"), true, Some("2.15.0+cpu")).expect_err("nothing starts");
        assert!(both.contains("No module named 'yaml'"), "{both}");
        assert!(!both.contains("CUDA build"), "{both}");
    }

    /// Measured on the Linux test machine (Kali, Python 3.14, torch 2.15.0+cu132 from
    /// plain PyPI): with a driver that crashes on `is_available()`, ComfyUI
    /// 0.42.4 dies under `--cpu` too, inside `comfy_kitchen`'s import. The way
    /// out is the processor build, and Repair is what installs it.
    #[test]
    fn the_cuda_build_without_a_driver_is_sent_to_repair_for_the_processor_build() {
        let msg = card_crash_outcome(
            "The Python process of the check stopped (killed by signal 11).",
            Some("Fatal Python error: Segmentation fault"),
            true,
            Some("2.15.0+cu132"),
        )
        .expect_err("nothing starts");
        assert!(msg.contains("Repair environment"), "{msg}");
        assert!(msg.contains("processor build"), "{msg}");
        assert!(msg.contains("2.15.0+cu132"), "{msg}");
        assert!(msg.contains("signal 11") && msg.contains("Segmentation fault"), "{msg}");
    }

    #[test]
    fn exit_statuses_are_described_by_code_and_signal() {
        assert_eq!(describe_signal(11), "killed by signal 11 (SIGSEGV, a native library crashed)");
        assert_eq!(describe_signal(64), "killed by signal 64");
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt;
            assert_eq!(describe_exit(&std::process::ExitStatus::from_raw(0)), None);
            assert_eq!(describe_exit(&std::process::ExitStatus::from_raw(1 << 8)).as_deref(), Some("exit code 1"));
            assert!(describe_exit(&std::process::ExitStatus::from_raw(9)).unwrap().contains("SIGKILL"));
        }
    }

    // ── GH #266: every line of requirements.txt ────────────────────────────

    const REQS_0_42_4: &str = "comfyui-frontend-package==1.55.18\n\
         comfyui-workflow-templates==0.11.94\n\
         torch\n\
         torchsde\n\
         torchvision\n\
         numpy>=1.25.0\n\
         pyyaml\n\
         comfy-kitchen==0.2.39\n\
         comfy-aimdo==0.5.6\n\
         \n\
         #non essential dependencies:\n\
         kornia>=0.7.1\n\
         PyOpenGL>=3.1.8\n\
         comfy-angle\n\
         windows-only ; sys_platform == \"win32\"\n";

    #[test]
    fn the_dist_check_covers_every_line_but_the_torch_trio_and_gated_ones() {
        let dists: Vec<String> = dist_check_lines(REQS_0_42_4).into_iter().map(|l| l.dist).collect();
        for want in ["comfyui-frontend-package", "comfy-kitchen", "comfy-aimdo", "pyyaml", "comfy-angle", "pyopengl"] {
            assert!(dists.iter().any(|d| d == want), "{want} missing from {dists:?}");
        }
        for never in ["torch", "torchvision", "windows-only"] {
            assert!(!dists.iter().any(|d| d == never), "{never} in {dists:?}");
        }
        // torchsde is not part of the trio: it is a plain PyPI package.
        assert!(dists.iter().any(|d| d == "torchsde"), "{dists:?}");
    }

    #[test]
    fn the_heal_installs_the_pinned_line_and_keeps_optional_apart() {
        let lines = dist_check_lines(REQS_0_42_4);
        let missing = vec!["comfy_kitchen".to_string(), "PyYAML".to_string(), "comfy-angle".to_string()];
        let (essential, optional) = heal_specs(&lines, &missing);
        assert_eq!(essential, vec!["pyyaml".to_string(), "comfy-kitchen==0.2.39".to_string()]);
        assert_eq!(optional, vec!["comfy-angle".to_string()]);
    }

    #[test]
    fn the_dist_probe_protocol_is_read_back_whole() {
        let r = parse_dist_probe("REQ_PY 3.14\nREQ_OK numpy\nREQ_MISSING pyyaml\nREQ_MISSING comfy-kitchen\nREQ_DONE\n");
        assert!(r.finished);
        assert_eq!(r.python, Some((3, 14)));
        assert_eq!(r.missing, vec!["pyyaml".to_string(), "comfy-kitchen".to_string()]);
        let cut = parse_dist_probe("REQ_PY 3.14\nREQ_OK numpy\n");
        assert!(!cut.finished);
    }

    #[test]
    fn the_dist_probe_runs_against_a_real_interpreter() {
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live dist probe");
            return;
        };
        // pip is in every Python LU accepts; the other name never exists.
        let script = dist_probe_script(&["pip", "lu-no-such-dist-266"]);
        let run = run_python_bounded(&python, &["-c", &script], None, None, |_| None, None, std::time::Duration::from_secs(60))
            .expect("not cancelled");
        let r = parse_dist_probe(&run.stdout);
        assert!(r.finished, "{}\n{}", run.stdout, run.stderr);
        assert!(r.python.is_some());
        assert_eq!(r.missing, vec!["lu-no-such-dist-266".to_string()]);
    }

    #[test]
    fn a_package_without_a_build_for_this_python_says_which_python() {
        let msg = missing_requirements_message(
            &["comfy-kitchen".to_string()],
            Some((3, 15)),
            Some((3, 12)),
            PipFailureKind::NoMatchingWheel,
            "ERROR: No matching distribution found for comfy-kitchen==0.2.39",
        );
        assert!(msg.contains("Python 3.15"), "{msg}");
        assert!(msg.contains("Repair environment"), "{msg}");
        assert!(msg.contains("comfy-kitchen"), "{msg}");
        let net = missing_requirements_message(&["pyyaml".to_string()], Some((3, 14)), Some((3, 12)), PipFailureKind::Unknown, "");
        assert!(net.contains("pyyaml") && net.contains("Repair environment"), "{net}");
        assert!(!net.contains("Python 3.14"), "a failure that is not about the version must not blame it: {net}");
    }

    /// Measured on the Linux test machine: Repair moved to LU's own Python 3.12 and the
    /// package still had no build. Offering "another Python" again would send
    /// the user round in a circle.
    #[test]
    fn on_lus_own_python_the_message_offers_no_other_python() {
        let msg = missing_requirements_message(
            &["lu-no-build-266".to_string()],
            Some((3, 12)),
            Some((3, 12)),
            PipFailureKind::NoMatchingWheel,
            "ERROR: No matching distribution found for lu-no-build-266==1.0",
        );
        assert!(msg.contains("LU's own Python"), "{msg}");
        assert!(!msg.contains("Press Repair environment"), "{msg}");
        assert!(msg.contains("Send the log"), "{msg}");
    }

    #[test]
    fn the_mismatch_marker_round_trips() {
        let dir = fixture_path("lu-mismatch-marker");
        std::fs::create_dir_all(&dir).expect("dir");
        assert_eq!(read_python_mismatch(&dir), None);
        write_python_mismatch(&dir, (3, 14));
        assert_eq!(read_python_mismatch(&dir), Some((3, 14)));
        std::fs::write(dir.join(PYTHON_MISMATCH_MARKER), "garbage").unwrap();
        assert_eq!(read_python_mismatch(&dir), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── ComfyUI's own start ───────────────────────────────────────────────

    fn stage_fake_comfy(tag: &str, main_py: &str) -> std::path::PathBuf {
        let dir = fixture_path(&format!("lu-fake-comfy-{tag}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("fake comfy dir");
        std::fs::write(dir.join("main.py"), main_py).expect("fake main.py");
        std::fs::write(dir.join("requirements.txt"), "torch\n").expect("fake requirements");
        dir
    }

    #[test]
    fn a_start_that_dies_reports_the_line_that_says_why() {
        // A user, 2026-09-02: the repair ran to the end and the start still
        // failed. Every package imported; the start imports more than the
        // packages requirements.txt names.
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live start probe");
            return;
        };
        let dir = stage_fake_comfy(
            "broken",
            "import sys\n\
             sys.stderr.write('UserWarning: torch clearing its throat\\n')\n\
             sys.stderr.write('Traceback (most recent call last):\\n')\n\
             sys.stderr.write('  File \"main.py\", line 1, in <module>\\n')\n\
             sys.stderr.write(\"ModuleNotFoundError: No module named 'sqlalchemy'\\n\")\n\
             sys.exit(1)\n",
        );
        let state = Arc::new(Mutex::new(InstallState::default()));
        let verdict = run_start_probe(&python, &dir, true, &state, None).expect("not cancelled");
        let _ = std::fs::remove_dir_all(&dir);
        let StartVerdict::Fails(msg) = verdict else { panic!("a start that exits 1 is not a start: {verdict:?}") };
        assert!(msg.contains("does not start"), "{msg}");
        assert!(msg.contains("No module named 'sqlalchemy'"), "{msg}");
        // The warning above the traceback must not be the answer.
        assert!(!msg.contains("clearing its throat"), "{msg}");
    }

    #[test]
    fn a_start_that_comes_up_is_the_only_thing_that_passes() {
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live start probe");
            return;
        };
        let dir = stage_fake_comfy("ok", "import sys\nassert '--quick-test-for-ci' in sys.argv\nsys.exit(0)\n");
        let state = Arc::new(Mutex::new(InstallState::default()));
        let verdict = run_start_probe(&python, &dir, false, &state, None).expect("not cancelled");
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(verdict, StartVerdict::Starts);
    }

    #[test]
    fn a_core_that_does_not_know_the_flag_is_not_a_failed_repair() {
        // A fork, or a core older than the flag. argparse refuses and exits 2,
        // and that says nothing at all about the environment.
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live start probe");
            return;
        };
        let dir = stage_fake_comfy(
            "oldflag",
            "import sys\n\
             sys.stderr.write('main.py: error: unrecognized arguments: --quick-test-for-ci\\n')\n\
             sys.exit(2)\n",
        );
        let state = Arc::new(Mutex::new(InstallState::default()));
        let verdict = run_start_probe(&python, &dir, false, &state, None).expect("not cancelled");
        let logs = state.lock().unwrap().logs.join("\n");
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(verdict, StartVerdict::Starts);
        assert!(logs.contains("does not know --quick-test-for-ci"), "{logs}");
    }

    #[test]
    fn a_folder_without_a_main_py_says_that_and_starts_nothing() {
        let dir = fixture_path("lu-fake-comfy-empty");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("dir");
        let state = Arc::new(Mutex::new(InstallState::default()));
        let verdict = run_start_probe("lu-not-a-python-binary", &dir, false, &state, None)
            .expect("not cancelled");
        let _ = std::fs::remove_dir_all(&dir);
        let StartVerdict::Fails(msg) = verdict else { panic!("no main.py: {verdict:?}") };
        assert!(msg.contains("main.py is gone"), "{msg}");
    }

    // ── A171: a custom node that stops the start ──────────────────────────

    /// A main.py that dies the way Discussion 386 did, unless it is started
    /// with `--disable-all-custom-nodes`. `frame` is put into the traceback
    /// as a frame line, so a test can choose whether the node is named.
    fn stage_comfy_a_node_breaks(tag: &str, frame: &str, also_without_nodes: bool) -> std::path::PathBuf {
        let guard = if also_without_nodes { "False" } else { "'--disable-all-custom-nodes' in sys.argv" };
        let dir = stage_fake_comfy(
            tag,
            &format!(
                "import sys\n\
                 if {guard}:\n\
                 \x20   sys.exit(0)\n\
                 sys.stderr.write('[INFO] Import times for custom nodes:\\n')\n\
                 sys.stderr.write('[INFO]    0.0 seconds: /x/ComfyUI/custom_nodes/innocent-node\\n')\n\
                 sys.stderr.write('Traceback (most recent call last):\\n')\n\
                 sys.stderr.write('  File \"/x/ComfyUI/main.py\", line 669, in start_comfyui\\n')\n\
                 sys.stderr.write({frame:?} + '\\n')\n\
                 sys.stderr.write('RuntimeError: Added route will never be executed, method POST is already registered\\n')\n\
                 sys.exit(1)\n"
            ),
        );
        std::fs::create_dir_all(dir.join("custom_nodes").join("ComfyUI-Broken")).expect("node dir");
        dir
    }

    #[test]
    fn a171_a_start_only_a_custom_node_stops_keeps_the_environment_and_names_the_node() {
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live start probe");
            return;
        };
        let dir = stage_comfy_a_node_breaks(
            "a171-named",
            "  File \"/x/ComfyUI/custom_nodes/ComfyUI-Broken/routes.py\", line 3, in add_routes",
            false,
        );
        let state = Arc::new(Mutex::new(InstallState::default()));
        let verdict = run_start_probe(&python, &dir, true, &state, None).expect("not cancelled");
        let logs = state.lock().unwrap().logs.join("\n");
        let _ = std::fs::remove_dir_all(&dir);
        let StartVerdict::BlockedByNode(msg) = verdict else { panic!("the environment starts without the nodes: {verdict:?}") };
        assert!(msg.contains("ComfyUI-Broken"), "{msg}");
        // The node that only showed up in the import list is not the one.
        assert!(!msg.contains("innocent-node"), "{msg}");
        assert!(msg.contains("environment itself is fine"), "{msg}");
        assert!(logs.contains("without the custom nodes"), "{logs}");
        assert!(logs.contains("method POST is already registered"), "{logs}");
    }

    #[test]
    fn a171_a_traceback_through_comfyui_only_points_at_the_custom_nodes_folder() {
        // Discussion 386 exactly: the duplicate route is raised by aiohttp
        // from server.py, so no frame names the node.
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live start probe");
            return;
        };
        let dir = stage_comfy_a_node_breaks(
            "a171-unnamed",
            "  File \"/venv/lib/python3.13/site-packages/aiohttp/web_urldispatcher.py\", line 352, in add_route",
            false,
        );
        let state = Arc::new(Mutex::new(InstallState::default()));
        let verdict = run_start_probe(&python, &dir, false, &state, None).expect("not cancelled");
        let _ = std::fs::remove_dir_all(&dir);
        let StartVerdict::BlockedByNode(msg) = verdict else { panic!("{verdict:?}") };
        assert!(msg.contains(&dir.join("custom_nodes").display().to_string()), "{msg}");
        assert!(msg.contains("one at a time"), "{msg}");
        assert!(!msg.contains("innocent-node"), "{msg}");
    }

    #[test]
    fn a171_a_start_that_fails_without_the_nodes_too_stays_a_failure() {
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live start probe");
            return;
        };
        let dir = stage_comfy_a_node_breaks(
            "a171-both",
            "  File \"/x/ComfyUI/custom_nodes/ComfyUI-Broken/routes.py\", line 3, in add_routes",
            true,
        );
        let state = Arc::new(Mutex::new(InstallState::default()));
        let verdict = run_start_probe(&python, &dir, false, &state, None).expect("not cancelled");
        let _ = std::fs::remove_dir_all(&dir);
        let StartVerdict::Fails(msg) = verdict else { panic!("{verdict:?}") };
        assert!(msg.starts_with("The packages are all there, and ComfyUI still does not start."), "{msg}");
        assert!(msg.contains("method POST is already registered"), "{msg}");
    }

    #[test]
    fn a171_without_custom_nodes_there_is_no_second_start() {
        let Some(python) = probe_python() else {
            eprintln!("no usable Python on this box, skipping the live start probe");
            return;
        };
        let dir = stage_comfy_a_node_breaks(
            "a171-none",
            "  File \"/x/ComfyUI/server.py\", line 1365, in add_routes",
            false,
        );
        std::fs::remove_dir_all(dir.join("custom_nodes").join("ComfyUI-Broken")).expect("node dir");
        // What ComfyUI ships in that folder itself is not a user's node.
        std::fs::write(dir.join("custom_nodes").join("websocket_image_save.py"), "").expect("shipped node");
        std::fs::write(dir.join("custom_nodes").join("example_node.py.example"), "").expect("example");
        std::fs::create_dir_all(dir.join("custom_nodes").join("Old.disabled")).expect("disabled");
        let state = Arc::new(Mutex::new(InstallState::default()));
        let verdict = run_start_probe(&python, &dir, false, &state, None).expect("not cancelled");
        let logs = state.lock().unwrap().logs.join("\n");
        let _ = std::fs::remove_dir_all(&dir);
        assert!(matches!(verdict, StartVerdict::Fails(_)), "{verdict:?}");
        assert!(!logs.contains("without the custom nodes"), "{logs}");
    }

    #[test]
    fn a171_the_node_is_read_from_the_last_traceback_and_its_deepest_frame() {
        let unix = "[INFO] Cannot import /c/ComfyUI/custom_nodes/import-fail module for custom nodes\n\
                    Traceback (most recent call last):\n\
                    File \"/c/ComfyUI/main.py\", line 669, in start_comfyui\n\
                    File \"/c/ComfyUI/custom_nodes/outer-node/__init__.py\", line 9, in hook\n\
                    File \"/c/ComfyUI/custom_nodes/inner-node/routes.py\", line 3, in add\n\
                    RuntimeError: boom\n";
        assert_eq!(node_from_traceback("", unix).as_deref(), Some("inner-node"));
        let windows = "Traceback (most recent call last):\n\
                       File \"C:\\ComfyUI\\custom_nodes\\ComfyUI-Win\\nodes.py\", line 1, in <module>\n\
                       KeyError: 'x'\n";
        assert_eq!(node_from_traceback("", windows).as_deref(), Some("ComfyUI-Win"));
        let single_file = "Traceback (most recent call last):\n\
                           File \"/c/ComfyUI/custom_nodes/my_node.py\", line 1, in <module>\n\
                           KeyError: 'x'\n";
        assert_eq!(node_from_traceback("", single_file).as_deref(), Some("my_node.py"));
        // A path before the traceback is an import log line, not the cause.
        let only_before = "[INFO] 0.0 seconds: /c/ComfyUI/custom_nodes/a\n\
                           Traceback (most recent call last):\n\
                           File \"/c/ComfyUI/server.py\", line 1365, in add_routes\n\
                           RuntimeError: Added route will never be executed\n";
        assert_eq!(node_from_traceback("", only_before), None);
        assert_eq!(node_from_traceback("", "no traceback /custom_nodes/a"), None);
    }

    // ── Pure: reading a failed run ────────────────────────────────────────

    #[test]
    fn the_cause_is_read_from_the_end_past_the_frames_and_the_noise() {
        let stderr = "UserWarning: deprecated\n\
                      Traceback (most recent call last):\n\
                      \x20 File \"main.py\", line 12, in <module>\n\
                      \x20   import nodes\n\
                      ImportError: cannot import name 'x' from 'comfy_kitchen'\n";
        assert_eq!(
            real_error_line("", stderr).as_deref(),
            Some("ImportError: cannot import name 'x' from 'comfy_kitchen'")
        );
    }

    #[test]
    fn r1_8_a_trimmed_traceback_still_skips_its_frames() {
        // R1-8: this is the shape run_python_bounded actually stores, every
        // line already `.trim()`ed, so a frame carries no leading whitespace
        // at all. The old filter (line.starts_with(' ')) was dead against
        // text like this, so a frame line as the LAST stored line (a kill
        // mid-traceback-print, or a second exception's frame trailing the
        // real one through pipe buffering) was returned as the cause
        // verbatim instead of the actual RuntimeError above it. This is the
        // scenario the fix ticket asks to prove: same trimmed text, correct
        // cause read past the trailing frame.
        let stderr = "Traceback (most recent call last):\n\
                      File \"main.py\", line 12, in <module>\n\
                      import comfy.model_management\n\
                      File \"comfy/model_management.py\", line 88, in <module>\n\
                      torch.cuda.init()\n\
                      RuntimeError: HIP error: invalid argument\n\
                      File \"comfy/model_management.py\", line 90, in init\n";
        assert_eq!(
            real_error_line("", stderr).as_deref(),
            Some("RuntimeError: HIP error: invalid argument")
        );
    }

    #[test]
    fn a_missing_models_path_is_not_swallowed_as_a_frame() {
        // Negative control named in the fix ticket: a line that happens to
        // start with something frame-adjacent-looking must still come
        // through when it IS the real cause.
        let stderr = "Traceback (most recent call last):\n\
                      File \"main.py\", line 3, in <module>\n\
                      FileNotFoundError: File not found: models/\n";
        assert_eq!(
            real_error_line("", stderr).as_deref(),
            Some("FileNotFoundError: File not found: models/")
        );
    }

    #[test]
    fn a_trailing_deprecation_notice_is_not_the_cause() {
        // torch and transformers write warnings on nearly every start, and the
        // last stderr line is therefore usually noise.
        let stderr = "ModuleNotFoundError: No module named 'av'\n\
                      FutureWarning: `torch.cuda.amp` is deprecated\n";
        assert_eq!(
            real_error_line("", stderr).as_deref(),
            Some("ModuleNotFoundError: No module named 'av'")
        );
    }

    #[test]
    fn stdout_answers_when_stderr_said_nothing() {
        assert_eq!(
            real_error_line("Set cuda device to: 0\nERROR: could not open the database\n", "  \n"),
            Some("ERROR: could not open the database".to_string())
        );
        assert_eq!(real_error_line("", ""), None);
    }

    #[test]
    fn a_warning_that_names_an_error_is_still_the_cause() {
        // "RuntimeWarning" next to a real Error must not be filtered away.
        assert_eq!(
            real_error_line("", "RuntimeWarning: OSError: [WinError 126] the module was not found\n").as_deref(),
            Some("RuntimeWarning: OSError: [WinError 126] the module was not found")
        );
    }

    // ── Pure: the runtime report ──────────────────────────────────────────

    #[test]
    fn the_probe_protocol_is_read_back_whole() {
        let out = "RUN_VENV 1\nRUN_TORCH 2.13.0+rocm7.2\nRUN_HIP 7.2.53211\nRUN_CUDA None\n\
                   RUN_AVAILABLE 1\nRUN_ARCHS gfx1100 gfx1201\nRUN_DEVICE gfx1201:sramecc+:xnack-\n\
                   RUN_TRY allocate\nRUN_TRY compute\nRUN_MATH 2.0\nRUN_DONE\n";
        let p = parse_runtime_probe(out);
        assert_eq!(p.torch.as_deref(), Some("2.13.0+rocm7.2"));
        assert_eq!(p.hip.as_deref(), Some("7.2.53211"));
        assert!(p.available && p.finished);
        assert_eq!(p.archs, vec!["gfx1100", "gfx1201"]);
        // The feature flags are cut off on both sides before they are compared.
        assert!(matches!(runtime_verdict(&p), RuntimeVerdict::Gpu(_)));
    }

    #[test]
    fn a_missing_hip_version_never_becomes_the_word_none() {
        let p = parse_runtime_probe("RUN_HIP None\nRUN_CUDA 13.0\nRUN_DONE\n");
        assert_eq!(p.hip, None);
    }

    #[test]
    fn a_probe_that_never_finished_is_not_a_pass() {
        // The interpreter died between two lines. Nothing here says the
        // environment is broken, and nothing says it is fine either.
        let p = parse_runtime_probe("RUN_VENV 1\nRUN_TORCH 2.13.0\nRUN_AVAILABLE 1\n");
        assert!(matches!(runtime_verdict(&p), RuntimeVerdict::Fail(_)));
    }

    #[test]
    fn a_missing_kernel_really_is_answered_with_the_architecture() {
        let p = parse_runtime_probe(
            "RUN_TORCH 2.13.0+cu130\nRUN_AVAILABLE 1\nRUN_ARCHS sm_80 sm_90\nRUN_DEVICE gfx1201\n\
             RUN_FAIL device :: RuntimeError: Torch not compiled with CUDA enabled\n",
        );
        let RuntimeVerdict::Fail(msg) = runtime_verdict(&p) else { panic!() };
        assert!(msg.contains("no code for this card"), "{msg}");
        assert!(msg.contains(torch_wheels::ROCM_CHANNELS[0]) || msg.contains(torch_wheels::ROCM_WINDOWS_CHANNELS[0]), "{msg}");
    }

    #[test]
    fn no_customer_sentence_in_here_carries_a_run_of_spaces() {
        // Two sentences had 14 and 10 spaces standing in the middle of them,
        // left over from source lines that were never continued with a `\`.
        // The user reads the string, not the source, so he read the gap.
        let traegt_es = RuntimeProbe {
            archs: vec!["gfx1200".into()],
            device_arch: Some("gfx1200".into()),
            ..Default::default()
        };
        let satz = arch_sentence(&traegt_es, "gfx1200");
        assert!(!satz.contains("  "), "a run of spaces is back: {satz:?}");
        let rocm = known_bad_rocm_build(Some("2.11.0+rocm7.12.0"), "gfx1200")
            .expect("the broken build is named for this card");
        assert!(!rocm.contains("  "), "a run of spaces is back: {rocm:?}");
        // The other half of the repair: closing the gap must not swallow a
        // word, so both sentences are pinned across the seam.
        assert!(satz.contains("so a missing architecture is not the reason."), "{satz}");
        assert!(rocm.contains("for gfx1200 that is registered and empty"), "{rocm}");
        assert!(rocm.contains("7.13.0 is the first build without it."), "{rocm}");
        // And the sentence of the same function that never had the fault is
        // still clean, which is what says the test measures the fault and not
        // the function.
        let traegt_es_nicht = RuntimeProbe { archs: vec!["gfx1100".into()], ..Default::default() };
        let anderer = arch_sentence(&traegt_es_nicht, "gfx1200");
        assert!(!anderer.contains("  "), "{anderer:?}");
        assert!(anderer.contains("carries gfx1100 and not gfx1200."), "{anderer}");
    }

    #[test]
    fn the_broken_rocm_build_is_only_named_where_it_is_broken() {
        assert!(known_bad_rocm_build(Some("2.10.0+rocm7.12.0"), "gfx1201").is_some());
        assert!(known_bad_rocm_build(Some("2.10.0+rocm7.12.0"), "gfx1100").is_none());
        assert!(known_bad_rocm_build(Some("2.13.0+rocm7.2"), "gfx1201").is_none());
        assert!(known_bad_rocm_build(None, "gfx1201").is_none());
    }

    #[test]
    fn only_a_gfx_name_counts_as_an_architecture() {
        // hipinfo gives gcnArchName; everything else gives a product name, and
        // a product name in an architecture sentence would be nonsense.
        assert_eq!(gfx_target(Some("gfx1201:xnack-")), Some("gfx1201"));
        assert_eq!(gfx_target(Some("NVIDIA GeForce RTX 3050")), None);
        assert_eq!(gfx_target(None), None);
    }

    #[test]
    fn the_error_classes_are_told_apart() {
        assert!(is_missing_kernel("RuntimeError: no kernel image is available for execution"));
        assert!(is_missing_kernel("hipErrorNoBinaryForGpu"));
        assert!(!is_missing_kernel("HIP error: invalid argument hipErrorInvalidValue"));
        assert!(is_bad_launch_value("HIP error: invalid argument"));
        assert!(!is_bad_launch_value("no kernel image is available"));
    }
}
