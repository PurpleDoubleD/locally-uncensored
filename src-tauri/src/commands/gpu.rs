// Bug BB v2.5.0 — Discord 2026-05-26. has AMD RX 6800XT 16GB +
// Intel Arc Pro B60 24GB and wants to pin the Arc Pro for inference. LU
// previously had no GPU picker — Ollama and ComfyUI just used whatever the
// driver picked first, which on multi-vendor / multi-GPU systems is often
// not what the user wants. This module adds:
//   1. `detect_gpus` — a one-shot probe that lists every NVIDIA / AMD / Intel
//      GPU the system can see (via nvidia-smi / rocm-smi / system_profiler /
//      lspci, best-effort).
//   2. `set_gpu_selection` — persists the user's pick into AppState. The
//      next `start_ollama` / `start_comfyui` reads from that state and sets
//      CUDA_VISIBLE_DEVICES / HIP_VISIBLE_DEVICES / ONEAPI_DEVICE_SELECTOR
//      accordingly.
//
// Adversarial note: GPU detection on Windows without WMI is necessarily
// imprecise — we lean on the vendor CLIs (nvidia-smi, rocm-smi) and treat
// anything else as "unknown vendor, manual override required." This keeps
// the binary small and avoids the WMI dependency creep.

use crate::state::AppState;
use serde::Serialize;
use std::collections::HashMap;
use std::process::Command;
use tauri::State;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Serialize, Clone)]
pub struct DetectedGpu {
    /// Zero-based device index inside the vendor's view (this is what we
    /// pass via CUDA_VISIBLE_DEVICES / HIP_VISIBLE_DEVICES — vendor-scoped,
    /// NOT a global index across vendors).
    pub index: u32,
    pub vendor: String, // "nvidia" | "amd" | "intel" | "apple" | "unknown"
    pub name: String,
    /// Total memory in MiB if we can read it. None when the probe couldn't
    /// extract it (e.g. lspci output has no memory field).
    pub memory_mib: Option<u64>,
    /// Probe source that produced this entry. Useful for the UI tooltip
    /// ("from nvidia-smi" / "from rocm-smi" / "from lspci").
    pub source: String,
    /// Set when the card was found but its compute stack was not, so the
    /// settings can say that instead of showing a card as if it were ready.
    /// A user (forum help-image-gen) had a correctly configured RX 9070 XT
    /// the picker did not list at all, and spent days breaking his install
    /// trying to fix what looked like a driver problem.
    pub note: Option<String>,
    /// How the note should read to a user: "warn" for something LU could not
    /// verify and the user may have to act on, "info" for a healthy state we
    /// are only naming. A correctly installed ROCm painted in the warning
    /// colour is a support ticket waiting to happen.
    pub note_severity: Option<String>,
    /// The card's compute architecture as the vendor's own tool names it
    /// ("gfx1201"), when a tool named it. Nothing derives this from the model
    /// name: the mapping from marketing name to gfx target is AMD's to publish
    /// and ours to read, never to guess.
    pub arch: Option<String>,
    /// NVIDIA's own `GPU-<uuid>` identifier (from `nvidia-smi -L` / the
    /// `--query-gpu=uuid` field), when a second, best-effort probe could read
    /// it. `None` on every non-NVIDIA card, on a driver too old to report it,
    /// and on a card whose MIG mode is enabled (its physical-GPU UUID does
    /// not select a MIG instance the way `CUDA_VISIBLE_DEVICES` needs, see
    /// `parse_nvidia_uuid_csv`). Consumers that want a stable device selector
    /// use this over `index` when it is `Some` (GPU-UUID Nachzug, review
    /// 2026-09-18 Runde 2 "UUID statt Index"): `index` is only meaningful
    /// together with `CUDA_DEVICE_ORDER=PCI_BUS_ID`, and only for as long as
    /// nothing reorders or hotplugs a card between detection and launch,
    /// whereas the UUID names one physical card independent of enumeration
    /// order.
    pub uuid: Option<String>,
    /// The one memory pool of an Apple Silicon Mac in MiB: processor and
    /// graphics unit share it, so this is the whole installed memory and the
    /// basis for "which model fits this Mac". `None` on every PC card.
    ///
    /// A field of its own and not `memory_mib`, on purpose: `memory_mib` is
    /// read as graphics memory by `engine_vram_reading` (which documents
    /// `None` on Apple as the answer it relies on) and by `getMaxVramGb` in
    /// the frontend. Filling it on a Mac would make the engine plan its layer
    /// split against the whole pool as if it were a free card.
    pub shared_memory_mib: Option<u64>,
}

fn run_cmd(program: &str, args: &[&str]) -> Option<String> {
    // K14: nvidia-smi / rocm-smi / lspci, every program this reaches, are all
    // foreign vendor CLIs, never something LU bundles, the same category
    // `foreign_system_command` was written for K11's git bug.
    let mut cmd = crate::process_util::foreign_system_command(program);
    cmd.args(args);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    // Bounded — nvidia-smi on a wedged driver, wmic on a busy WMI service and
    // lspci on a slow bus scan all block indefinitely, and Command::output()
    // would wait for all of it while the hardware picker shows a spinner.
    crate::commands::shell::output_bounded(cmd, std::time::Duration::from_secs(5))
}

/// (free, total) MiB of the biggest NVIDIA card right now, for the tray
/// menu's memory line. `None` without nvidia-smi.
pub(crate) fn nvidia_memory_mib() -> Option<(u64, u64)> {
    run_cmd("nvidia-smi", &["--query-gpu=memory.free,memory.total", "--format=csv,noheader,nounits"])
        .as_deref()
        .and_then(parse_nvidia_memory)
}

/// `index, name, driver_version, compute_cap` of every NVIDIA card, for the
/// CUDA pack's driver check (engine_cuda.rs). `None` without nvidia-smi.
pub(crate) fn nvidia_cuda_query() -> Option<String> {
    run_cmd("nvidia-smi", &["--query-gpu=index,name,driver_version,compute_cap", "--format=csv,noheader,nounits"])
}

/// nvidia-smi's cards alone, for a caller that needs only those (the chat
/// role's engine device, gpu_roles.rs).
pub(crate) fn detect_nvidia_cards() -> Vec<DetectedGpu> {
    detect_nvidia()
}

fn detect_nvidia() -> Vec<DetectedGpu> {
    // `nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader,nounits`
    // is portable across Linux and Windows. Output line: "0, NVIDIA GeForce RTX 4070, 12282"
    let raw = match run_cmd(
        "nvidia-smi",
        &["--query-gpu=index,name,memory.total", "--format=csv,noheader,nounits"],
    ) {
        Some(s) => s,
        None => return vec![],
    };
    let mut gpus: Vec<DetectedGpu> = raw
        .lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
            if parts.len() < 3 { return None }
            let index: u32 = parts[0].parse().ok()?;
            let name = parts[1].to_string();
            let memory_mib: Option<u64> = parts[2].parse().ok();
            Some(DetectedGpu {
                index,
                vendor: "nvidia".into(),
                name,
                memory_mib,
                source: "nvidia-smi".into(),
                note: None,
                note_severity: None,
                arch: None,
                uuid: None,
                shared_memory_mib: None,
            })
        })
        .collect();

    // Second, separate best-effort probe for GPU-UUID Nachzug (review
    // 2026-09-18 Runde 2, "UUID statt Index"). Kept apart from the query
    // above on purpose: if a driver too old to know `uuid` or
    // `mig.mode.current` rejects the whole `--query-gpu` list (some very old
    // nvidia-smi builds fail the entire call on one unrecognised field
    // rather than returning "N/A" for it), the base detection above --
    // index, name, memory, the fields the picker has relied on since v2.5.0
    // -- must keep working exactly as before. A failed or partial second
    // probe just leaves `uuid: None` on every card, which is the documented,
    // already-handled fallback to `index`.
    if !gpus.is_empty() {
        if let Some(uuid_raw) = run_cmd(
            "nvidia-smi",
            &["--query-gpu=index,uuid,mig.mode.current", "--format=csv,noheader,nounits"],
        ) {
            let by_index = parse_nvidia_uuid_csv(&uuid_raw);
            for g in gpus.iter_mut() {
                if let Some(info) = by_index.get(&g.index) {
                    // MIG mode enabled: a physical GPU's `GPU-<uuid>` does not
                    // select a specific MIG instance the way a MIG-mode
                    // `CUDA_VISIBLE_DEVICES` needs (that wants `MIG-<uuid>`,
                    // a different id this probe does not attempt to build).
                    // Leaving `uuid: None` here falls back to `index` for
                    // exactly this card, same as an old driver would.
                    if !info.mig_enabled {
                        g.uuid = Some(info.uuid.clone());
                    }
                }
            }
        }
    }
    gpus
}

/// One `nvidia-smi --query-gpu=index,uuid,mig.mode.current` line's UUID and
/// MIG state.
#[derive(Debug)]
struct NvidiaUuidInfo {
    uuid: String,
    mig_enabled: bool,
}

/// Pure parse of the UUID-enrichment probe, kept separate from `detect_nvidia`
/// so a fabricated `nvidia-smi` line (this file's usual style for GPU
/// probes, see `parse_nvidia_vram_csv` / `parse_rocm_smi_csv`) can drive it
/// directly without a real card or a real driver.
///
/// Tolerant of both the modern three-column form and an older driver's
/// two-column one (no `mig.mode.current` support at all, so `mig_enabled`
/// then defaults to `false`), and treats `N/A` / an empty uuid field the
/// same as a missing one: skip that index rather than storing a value that
/// is not a real `GPU-<uuid>`.
fn parse_nvidia_uuid_csv(raw: &str) -> HashMap<u32, NvidiaUuidInfo> {
    let mut out = HashMap::new();
    for line in raw.lines() {
        let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
        if parts.len() < 2 { continue }
        let Ok(index) = parts[0].parse::<u32>() else { continue };
        let uuid = parts[1];
        if uuid.is_empty() || uuid.eq_ignore_ascii_case("n/a") || !uuid.starts_with("GPU-") {
            continue;
        }
        let mig_enabled = parts
            .get(2)
            .map(|s| s.eq_ignore_ascii_case("enabled"))
            .unwrap_or(false);
        out.insert(index, NvidiaUuidInfo { uuid: uuid.to_string(), mig_enabled });
    }
    out
}

/// Build a `CUDA_VISIBLE_DEVICES` value for a set of vendor-scoped NVIDIA
/// indices, preferring the `GPU-<uuid>` form over bare indices for the WHOLE
/// list at once when every chosen card has a known, non-MIG UUID (GPU-UUID
/// Nachzug, review 2026-09-18 Runde 2 "UUID statt Index").
///
/// NVIDIA's own CUDA Programming Guide, section "CUDA Environment
/// Variables" (docs.nvidia.com/cuda/cuda-programming-guide/05-appendices/
/// environment-variables.html, checked 2026-09-18), states `CUDA_VISIBLE_
/// DEVICES` accepts a comma-separated list of device ordinals OR "GPU UUID
/// strings", and that these "should follow the same format as given by
/// `nvidia-smi -L`, such as `GPU-8932f937-d72c-4106-c12f-20bd9faed9f6`"
/// (even abbreviated prefixes are accepted, as long as they stay unique on
/// the box). The guide does not carve out a Windows/Linux difference: this
/// is a CUDA runtime setting the driver parses identically everywhere, so
/// torch/CUDA under native Windows, WSL, or Linux all accept the same
/// `GPU-xxxxxxxx-...` string. The UUID form identifies one physical card
/// independent of enumeration order, exactly the property an index only
/// has together with `CUDA_DEVICE_ORDER=PCI_BUS_ID`, and even then only for
/// as long as nothing reorders or hotplugs a card between detection and
/// launch.
///
/// The same page documents MIG instances as a DIFFERENT id shape,
/// `MIG-<GPU-UUID>/<GPU instance ID>/<compute instance ID>`, not the plain
/// `GPU-<uuid>` this function builds, confirming why `parse_nvidia_
/// uuid_csv` deliberately excludes MIG-enabled cards from `uuid` rather
/// than sending a physical-GPU UUID a MIG-mode setup would not accept as a
/// single-instance selector.
///
/// BLOCKER fix (review-w2rust.md B1): a MIXED list, some entries UUIDs and
/// some bare indices, is nowhere documented as accepted, and the two forms
/// name different enumerations the moment they are mixed: `CUDA_DEVICE_
/// ORDER=PCI_BUS_ID` only fixes up the meaning of a nearby bare index, not
/// one sitting next to a UUID token. So this is all-or-nothing across the
/// WHOLE list: only when every requested index resolves to a known,
/// non-MIG uuid does the function emit UUIDs at all; if even one is
/// missing, the entire list falls back to plain indices (the pre-UUID
/// behaviour), never a mix of the two. `CUDA_DEVICE_ORDER=PCI_BUS_ID`
/// stays set unconditionally by every caller as the fallback net for
/// exactly that all-indices case.
fn cuda_visible_devices_value(indices: &[u32], nvidia: &[DetectedGpu]) -> String {
    let uuids: Option<Vec<&str>> = indices
        .iter()
        .map(|i| nvidia.iter().find(|g| g.index == *i).and_then(|g| g.uuid.as_deref()))
        .collect();
    match uuids {
        Some(uuids) => uuids.join(","),
        None => indices.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(","),
    }
}

fn detect_amd() -> Vec<DetectedGpu> {
    // rocm-smi exists on Linux + (rarely) Windows with ROCm-on-Windows. Output
    // varies wildly between versions; we try the simplest invocation and
    // parse loosely. Format with `--showid --showproductname`:
    //   GPU[0] : Product Name: AMD Radeon RX 6800 XT
    //   GPU[0] : Memory: 16368 MiB
    match run_cmd("rocm-smi", &["--showid", "--showproductname", "--showmeminfo", "vram", "--csv"]) {
        Some(raw) => parse_rocm_smi_csv(&raw),
        None => vec![],
    }
}

/// Der reine Teil des AMD-Wegs, vom Aufruf getrennt aus demselben Grund wie
/// beim lspci-Weg: ein Auswerter, den nur die Zielmaschine je zu sehen bekommt,
/// ist ein Auswerter, den nur die Zielmaschine je beweist. So bekommt ihn ein
/// Test mit dem Ausdruck einer echten Karte zu fressen.
fn parse_rocm_smi_csv(raw: &str) -> Vec<DetectedGpu> {
    // Try CSV parse first (newer rocm-smi). Header line then card lines.
    let mut gpus: Vec<DetectedGpu> = Vec::new();
    let mut lines = raw.lines().filter(|l| !l.trim().is_empty());
    if let Some(header) = lines.next() {
        let cols: Vec<String> = header.split(',').map(|s| s.trim().to_lowercase()).collect();
        let card_col = cols.iter().position(|c| c == "device" || c == "card");
        // Die Namensspalte heisst je nach Fassung und Flags anders. Reihenfolge
        // ist Absicht: "Product Name" der aelteren Fassungen zuerst, dann
        // "Device Name" aus --showid, dann "Card Series" aus
        // --showproductname. Auf der MI325X sagen die beiden letzten dasselbe,
        // das ist gemessen; welche auf einer Consumer-Radeon schoener klingt,
        // ist es nicht.
        let name_col = ["product", "device name", "card series", "name"]
            .iter()
            .find_map(|wanted| cols.iter().position(|c| c.contains(wanted)));
        // "VRAM Total Memory (B)" ja, "VRAM Total Used Memory (B)" nein. Beide
        // enthalten "vram" und "total", und wer nur danach sucht, meldet auf
        // einer Fassung, die die belegte Spalte zuerst druckt, ein paar hundert
        // MiB als Kartengroesse.
        let mem_col = cols
            .iter()
            .position(|c| c.contains("vram") && c.contains("total") && !c.contains("used"));
        // rocm-smi druckt das gfx-Ziel selbst, in einer eigenen Spalte. Es
        // wegzuwerfen und der Karte danach zu sagen, man kenne ihre
        // Architektur nicht, war unter Linux der Normalfall: dort ist rocm-smi
        // die einzige Quelle dafuer, hipinfo laeuft nur unter Windows.
        let arch_col = cols.iter().position(|c| c.contains("gfx") && c.contains("version"));
        // Keine der beiden tragenden Spalten gefunden, also ist das kein CSV.
        // Aeltere rocm-smi kennen --csv nicht und drucken Bloecke; dann wurde
        // die erste Zeile als Kopf verbraucht und jede weitere als Karte
        // gemeldet, namenlos und ohne Groesse. Lieber nichts melden: dann
        // greift der lspci-Rueckfall und die Karte kommt darueber herein.
        if card_col.is_none() && mem_col.is_none() { return gpus }
        for line in lines {
            let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
            let index: u32 = card_col
                .and_then(|i| parts.get(i))
                .and_then(|s| s.trim_start_matches("card").parse::<u32>().ok())
                .unwrap_or(gpus.len() as u32);
            let name = name_col
                .and_then(|i| parts.get(i))
                .map(|s| s.to_string())
                .unwrap_or_else(|| "AMD GPU".into());
            // Memory comes as bytes; convert to MiB
            let memory_mib = mem_col
                .and_then(|i| parts.get(i))
                .and_then(|s| s.parse::<u64>().ok())
                .map(|bytes| bytes / 1024 / 1024);
            let arch = arch_col
                .and_then(|i| parts.get(i))
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            gpus.push(DetectedGpu {
                index,
                vendor: "amd".into(),
                name,
                memory_mib,
                source: "rocm-smi".into(),
                note: None,
                note_severity: None,
                arch,
                uuid: None,
                shared_memory_mib: None,
            });
        }
    }
    gpus
}

/// Why a card shows up without its vendor tool. Only AMD gets one today: the
/// NVIDIA fallback path is unreachable (nvidia-smi ships with the driver) and
/// Intel never had a CLI probe to begin with.
fn note_for(vendor: &str) -> Option<String> {
    if vendor == "amd" {
        Some(
            "Found without ROCm tools, so LU cannot confirm the compute backend. Ollama and ComfyUI can still use the card if their ROCm or ZLUDA build is installed."
                .to_string(),
        )
    } else {
        None
    }
}

/// `if cfg!` and not `#[cfg]`, for the same reason the parser below gives for
/// itself: with a `#[cfg(target_os = "linux")]` here plus a stub for everyone
/// else, `detect_other_via_lspci_from` and `lspci_device_name` have no caller
/// at all in a macOS or Windows build — so they compile, they are tested, and
/// rustc still reports them as dead code. Gating at run time on a constant
/// keeps the chain intact everywhere (the early return folds away) and lets
/// `-D warnings` stay on without an `allow` per parser.
fn detect_other_via_lspci(have_rocm: bool, have_nvidia: bool) -> Vec<DetectedGpu> {
    if !cfg!(target_os = "linux") {
        return vec![];
    }
    // Best-effort fallback for Intel iGPUs / Intel Arc / Apple-Silicon-in-VM
    // when neither nvidia-smi nor rocm-smi cover them. `lspci -nn | grep VGA`
    // gives "00:02.0 VGA compatible controller [0300]: Intel Corporation
    // AlderLake-S GT1 [Intel UHD Graphics 770] [8086:4680]". We parse the
    // vendor ID ([8086:...] = Intel, [10de:...] = NVIDIA fallback,
    // [1002:...] = AMD).
    let sysfs = read_sysfs_drm_cards();
    match run_cmd("lspci", &["-nn"]) {
        Some(raw) => detect_other_via_lspci_from(&raw, have_rocm, &sysfs),
        // C74: kein lspci (Distrobox, Toolbox, Container, Minimalsystem ohne
        // pciutils). Bis 3.1.0 blieb die Liste dann leer, und der
        // ComfyUI-Installer nahm still die Prozessor-Wheels. Der Kernel
        // listet die Karten trotzdem unter /sys/class/drm.
        None => detect_via_sysfs_from(&sysfs, have_rocm, have_nvidia, &read_pci_ids()),
    }
}

/// The parser, split from the command so it can be run against real captured
/// `lspci -nn` output instead of whatever the build machine happens to have.
/// Deliberately NOT gated on Linux: a parser that only compiles on the target
/// is a parser only the target ever proves, and the CI runners are not Linux.
///
/// Dazu kommen die schon eingelesenen sysfs-Eintraege. Eine AMD-Karte holt
/// ihre Speichergroesse daraus, denn lspci selbst nennt keine. Eine leere
/// Liste ist der Normalfall auf jeder Maschine ohne amdgpu und aendert nichts.
/// Ist diese `lspci -nn` Zeile ein Geraet, das rechnen kann?
///
/// Die drei Grafikklassen und dazu die Rechenbeschleuniger. Die vierte kam
/// dazu, nachdem eine MI325X am 03.09.2026 in tor1 gemessen wurde: eine
/// Instinct hat keinen Bildausgang und meldet deshalb Klasse 1200,
/// "Processing accelerators", nicht 0300. Der alte Filter kannte nur die
/// Grafikklassen, also war die Karte fuer LU schlicht nicht vorhanden, und
/// zwar auf jeder Maschine ohne rocm-smi, weil erst danach der Rueckfall
/// greift. Kein Testrechner hier hat so eine Karte, deswegen fiel es nie auf.
///
/// Geprueft wird gegen die Zahl in eckigen Klammern UND gegen den Klartext.
/// Die Zahl ist die eigentliche Auskunft, der Klartext kommt aus der lokalen
/// pci.ids und fehlt, sobald die Datei alt ist.
fn is_graphics_or_compute_class(lower: &str) -> bool {
    lower.contains("[0300]")      // VGA compatible controller
        || lower.contains("[0302]")   // 3D controller
        || lower.contains("[0380]")   // Display controller
        || lower.contains("[1200]")   // Processing accelerators
        || lower.contains("vga")
        || lower.contains("3d controller")
        || lower.contains("display controller")
        || lower.contains("processing accelerator")
}

fn detect_other_via_lspci_from(
    raw: &str,
    have_rocm: bool,
    sysfs: &[SysfsDrmCard],
) -> Vec<DetectedGpu> {
    let mut gpus: Vec<DetectedGpu> = Vec::new();
    // Per-vendor counters: HIP_VISIBLE_DEVICES and ONEAPI_DEVICE_SELECTOR are
    // both vendor-scoped, so a machine with an Intel iGPU and an AMD card must
    // not hand the AMD card the iGPU's number. The old code counted Intel only
    // and would have given every AMD card index 0.
    let mut next: std::collections::HashMap<&str, u32> = std::collections::HashMap::new();
    for line in raw.lines() {
        let lower = line.to_lowercase();
        if !is_graphics_or_compute_class(&lower) { continue }
        let vendor = if lower.contains("[8086:") { "intel" }
                     else if lower.contains("[10de:") { "nvidia" }
                     else if lower.contains("[1002:") { "amd" }
                     else { "unknown" };
        // nvidia-smi ships with the driver, so its entry is always the better
        // one. rocm-smi does NOT: it comes with the ROCm dev packages, which a
        // customer running a ROCm Ollama or a ZLUDA ComfyUI has no reason to
        // install. Skipping AMD unconditionally is why a user's RX 9070 XT
        // was invisible in the picker while his system reported it correctly.
        if vendor == "nvidia" { continue }
        if vendor == "amd" && have_rocm { continue }
        // Nur AMD hat ueberhaupt eine Kerneldatei mit der Groesse darin:
        // mem_info_vram_total gehoert amdgpu, i915 und xe legen nichts
        // Vergleichbares an. Eine Intel-Zeile behaelt deshalb genau das, was
        // sie vorher hatte, naemlich keine Zahl.
        //
        // Die Quelle nennt die Datei, aus der die Zahl kommt, nicht das
        // Werkzeug, das den Namen fand. Dieselbe Regel wie auf dem
        // Windows-Weg, wo eine Karte aus wmic mit der Groesse aus der
        // Registry als "registry" gefuehrt wird.
        let (memory_mib, source) = match vendor {
            "amd" => match sysfs_vram_mib_for(lspci_slot(line), sysfs) {
                Some(mib) => (Some(mib), "sysfs"),
                None => (None, "lspci"),
            },
            _ => (None, "lspci"),
        };
        let index = next.entry(vendor).or_insert(0);
        gpus.push(DetectedGpu {
            index: *index,
            vendor: vendor.into(),
            name: lspci_device_name(line),
            memory_mib,
            source: source.into(),
            note: note_for(vendor),
            note_severity: note_for(vendor).map(|_| "warn".to_string()),
            arch: None,
            uuid: None,
            shared_memory_mib: None,
        });
        *index += 1;
    }
    gpus
}

/// The human name out of one `lspci -nn` line.
///
/// ```text
/// 03:00.0 VGA compatible controller [0300]: Advanced Micro Devices, Inc. \
///   [AMD/ATI] Navi 48 [Radeon RX 9070 XT] [1002:7550] (rev c0)
/// ```
///
/// Splitting on ':' and taking the last field (what this did while the branch
/// was Intel-only) yields "7550] (rev c0)". Harmless when nobody reached the
/// branch, useless the moment AMD cards flow through it, so the model name is
/// parsed properly: drop everything up to the class-code colon, then drop the
/// trailing `[vendor:device]` and revision.
fn lspci_device_name(line: &str) -> String {
    let after_class = line
        .find("]: ")
        .map(|i| &line[i + 3..])
        .unwrap_or(line);
    let mut name = after_class;
    if let Some(i) = name.rfind(" (rev ") {
        name = &name[..i];
    }
    // The id bracket is the LAST one and always `[hhhh:hhhh]`; a marketing
    // bracket like "[Radeon RX 9070 XT]" has no colon and must survive.
    let trimmed = name.trim();
    if trimmed.ends_with(']') {
        if let Some(open) = trimmed.rfind('[') {
            if trimmed[open..].contains(':') {
                name = &trimmed[..open];
            }
        }
    }
    let out = name.trim().trim_end_matches(',').trim().to_string();
    if out.is_empty() { "GPU".to_string() } else { out }
}

// ----------------------------------------------------------------------
// Linux ohne ROCm: die Groesse steht im Kernel, nicht im ROCm-Paket
//
// Arch-Linux-Kunde, September 2026: "app still does not recognize my VRAM in
// troubleshoot probe", und mehrere Meldungen mit genau diesem Wortlaut. Ohne
// rocm-smi faellt die AMD-Erkennung auf lspci zurueck, und lspci nennt nur den
// Namen. Die Karte stand damit in der Liste, aber ohne Zahl, und alles was
// gegen die Zahl rechnet entschied so, als haette die Maschine gar keinen
// Grafikspeicher.
//
// Der amdgpu-Treiber legt die Zahl selbst offen, ohne jedes ROCm-Paket:
//   /sys/class/drm/card<N>/device/mem_info_vram_total   Byte, dezimal als Text
//   /sys/class/drm/card<N>/device/vendor                0x1002 bei AMD
// "device" ist dabei ein Verweis auf den PCI-Pfad, dessen letzter Bestandteil
// die PCI-Adresse traegt (0000:03:00.0). Dieselbe Adresse steht vorne in jeder
// lspci-Zeile (03:00.0), und genau darueber laeuft die Zuordnung. Nicht ueber
// die Reihenfolge: zwei AMD-Karten in einer Maschine duerfen nicht tauschen,
// sonst zeigt HIP_VISIBLE_DEVICES am Ende auf die andere.
//
// Lesen und Auswerten sind getrennt, wie bei lspci, wmic und der Registry
// auch. Die Maschine, die den Fehler zeigt, ist nicht die Maschine, auf der
// die Tests laufen: hier steckt keine AMD-Karte.
//
// Wo das hier aufhoert: gelesen wird nur fuer Karten, die lspci schon
// gefunden hat. Fehlt lspci selbst, weil pciutils nicht installiert ist,
// uebernimmt seit 3.1.0 (C74) `detect_via_sysfs_from` weiter unten die ganze
// Liste aus denselben Eintraegen.

/// Die PCI-Herstellernummer von AMD, wie sie in /sys/.../vendor steht. lspci
/// druckt dieselbe Zahl als [1002:....].
const PCI_VENDOR_AMD: u16 = 0x1002;

/// Hoechstens so viele Bytes werden aus einer sysfs-Datei gelesen.
///
/// Die Dateien hier tragen eine einzige kurze Zeile. Ein Pfad, der wider
/// Erwarten auf etwas Grosses zeigt, soll den Hardware-Dialog nicht mit einem
/// Dateiinhalt vollaufen lassen.
const SYSFS_READ_LIMIT: u64 = 256;

/// Untergrenze fuer die Zahl aus dem Kernel.
///
/// Eine integrierte AMD-Grafik meldet in mem_info_vram_total den fest
/// abgezweigten Anteil, ab Werk oft 512 MiB, und nicht das GTT-Budget, aus dem
/// sie wirklich rechnet. Diese Zahl als Grafikspeicher zu melden waere
/// schlechter als gar keine: der Fit-Check wuerde Modelle ablehnen, die die
/// APU sehr wohl laedt. Unterhalb der Grenze bleibt die Groesse deshalb
/// ungesetzt, also genau der Zustand, den dieselbe Karte auch heute schon hat.
/// Wer im BIOS bewusst mehr abzweigt, bekommt seine Zahl gemeldet, denn dann
/// ist der Speicher wirklich fuer die Grafik reserviert.
const SYSFS_MIN_TRUSTED_MIB: u64 = 1024;

/// Obergrenze, aus demselben Grund von der anderen Seite. Die groessten
/// Beschleuniger liegen heute im dreistelligen GB-Bereich; ein Vielfaches
/// davon ist kein Speicher mehr, sondern ein missratener Registerwert, und ein
/// zu grosses Versprechen laesst den Fit-Check eine Ladung zusagen, die nie
/// passt.
const SYSFS_MAX_TRUSTED_MIB: u64 = 1024 * 1024;

/// Ein Verzeichnis /sys/class/drm/card<N>/device, schon eingelesen.
///
/// Die Felder sind Text, genau wie er in den Dateien steht. Was daraus eine
/// Zahl wird, entscheiden die reinen Funktionen darunter, damit echte
/// Beispieldaten einer Kundenmaschine im Test stehen koennen statt einer
/// Nachbildung des Dateisystems.
#[derive(Debug, Clone, PartialEq)]
struct SysfsDrmCard {
    /// Letzter Bestandteil des device-Verweises, also die PCI-Adresse.
    pci_address: String,
    /// Inhalt von "vendor", oder None wenn die Datei fehlt oder zu ist.
    vendor_id: Option<String>,
    /// Inhalt von "device", also die PCI-Geraetenummer ("0x73bf"). Nur der
    /// sysfs-Rueckfall ohne lspci (C74) braucht sie, um der Karte einen Namen
    /// zu geben.
    device_id: Option<String>,
    /// Inhalt von "mem_info_vram_total", ungeprueft.
    vram_total: Option<String>,
}

/// Der Slot vorne in einer lspci-Zeile, also "03:00.0".
fn lspci_slot(line: &str) -> &str {
    line.split_whitespace().next().unwrap_or("")
}

/// "03:00.0" und "0000:03:00.0" auf eine Schreibweise gebracht.
///
/// lspci druckt die PCI-Domain nur, wenn sie nicht null ist; sysfs schreibt sie
/// immer aus. Beide Schreibweisen muessen gleich sein, sonst greift die
/// Zuordnung auf jeder normalen Maschine mit einer einzigen Domain ins Leere.
/// Was nicht wie eine Adresse aussieht, gibt None, damit nichts zusammenfaellt,
/// das nur aehnlich aussieht.
fn normalised_pci_address(raw: &str) -> Option<String> {
    let text = raw.trim().to_ascii_lowercase();
    let (domain, rest) = match text.matches(':').count() {
        2 => text.split_once(':')?,
        1 => ("0000", text.as_str()),
        _ => return None,
    };
    let (bus, device_function) = rest.split_once(':')?;
    let (device, function) = device_function.split_once('.')?;
    // from_str_radix schluckt ein fuehrendes Pluszeichen, deshalb steht die
    // Zeichenpruefung davor.
    let hex = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit());
    if !(hex(domain) && hex(bus) && hex(device) && hex(function)) {
        return None;
    }
    let domain = u32::from_str_radix(domain, 16).ok()?;
    let bus = u32::from_str_radix(bus, 16).ok()?;
    let device = u32::from_str_radix(device, 16).ok()?;
    let function = u32::from_str_radix(function, 16).ok()?;
    // Die Breiten stehen in der PCI-Spezifikation: 16 Bit Domain, 8 Bit Bus,
    // 5 Bit Geraet, 3 Bit Funktion.
    if domain > 0xffff || bus > 0xff || device > 0x1f || function > 0x7 {
        return None;
    }
    Some(format!("{domain:04x}:{bus:02x}:{device:02x}.{function}"))
}

/// "0x1002" als Zahl. Alles andere gibt None.
fn parse_sysfs_hex_id(raw: &str) -> Option<u16> {
    let text = raw.trim().to_ascii_lowercase();
    let digits = text.strip_prefix("0x")?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u16::from_str_radix(digits, 16).ok()
}

/// mem_info_vram_total in MiB, oder None wenn die Zahl nicht zu gebrauchen ist.
///
/// Die Datei traegt eine Dezimalzahl in Byte. Alles andere, was dort stehen
/// kann, ist keine Groesse: eine leere Datei, eine Fehlerzeile eines Treibers,
/// eine Zahl mit Einheit dahinter. Statt zu raten bleibt die Groesse dann
/// unbekannt, denn der Fit-Check rechnet gegen diesen Wert.
fn parse_sysfs_vram_mib(raw: &str) -> Option<u64> {
    let text = raw.trim();
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mib = text.parse::<u64>().ok()? / 1024 / 1024;
    if !(SYSFS_MIN_TRUSTED_MIB..=SYSFS_MAX_TRUSTED_MIB).contains(&mib) {
        return None;
    }
    Some(mib)
}

/// Die Speichergroesse zu einer PCI-Adresse, wenn sysfs sie hergibt.
fn sysfs_vram_mib_for(pci_address: &str, cards: &[SysfsDrmCard]) -> Option<u64> {
    let wanted = normalised_pci_address(pci_address)?;
    let card = cards
        .iter()
        .find(|c| normalised_pci_address(&c.pci_address).as_deref() == Some(wanted.as_str()))?;
    // Sagt die Karte im sysfs etwas anderes als lspci, wird geschwiegen. Eine
    // unlesbare vendor-Datei ist dagegen kein Widerspruch, sondern eine
    // Auskunft weniger, und die Adresse allein ist eindeutig.
    let disagrees = card
        .vendor_id
        .as_deref()
        .is_some_and(|id| parse_sysfs_hex_id(id) != Some(PCI_VENDOR_AMD));
    if disagrees {
        return None;
    }
    parse_sysfs_vram_mib(card.vram_total.as_deref()?)
}

/// Nur "card0", "card1" und so weiter. "card0-DP-1" ist ein Anschluss und
/// "renderD128" der Renderknoten; beide tragen keine eigene Karte.
fn is_drm_card_dir(name: &str) -> bool {
    name.strip_prefix("card")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

/// Eine einzeilige sysfs-Datei, oder None.
///
/// Kein unwrap und kein Panic: auf jeder Maschine ohne amdgpu fehlt hier
/// alles, und das ist der Normalfall, nicht die Ausnahme. Gelesen wird
/// gedeckelt, genommen wird die erste Zeile, und was kein UTF-8 ist faellt
/// still durch.
fn read_sysfs_value(path: &std::path::Path) -> Option<String> {
    use std::io::Read;
    let file = std::fs::File::open(path).ok()?;
    let mut text = String::new();
    file.take(SYSFS_READ_LIMIT).read_to_string(&mut text).ok()?;
    let first = text.lines().next()?.trim().to_string();
    if first.is_empty() {
        None
    } else {
        Some(first)
    }
}

/// Die PCI-Adresse aus dem device-Verweis.
///
/// card0/device zeigt auf den PCI-Pfad, meist relativ ("../../0000:03:00.0").
/// Der letzte Bestandteil ist die Adresse. read_link zuerst, weil es den
/// Verweis nicht aufloesen muss; canonicalize als Rueckfall, falls dort kein
/// Verweis liegt, sondern ein echtes Verzeichnis.
fn sysfs_pci_address(device_dir: &std::path::Path) -> Option<String> {
    let target = std::fs::read_link(device_dir)
        .or_else(|_| std::fs::canonicalize(device_dir))
        .ok()?;
    let last = target.file_name()?.to_string_lossy().into_owned();
    // Was sich nicht als Adresse lesen laesst, ist keine.
    normalised_pci_address(&last).map(|_| last)
}

/// Alle Karten unter einem Wurzelverzeichnis, eingelesen und sonst nichts.
///
/// Nimmt die Wurzel als Parameter statt sie fest zu verdrahten, damit ein Test
/// einen echten kleinen Baum anlegen und diesen Weg auch ohne AMD-Karte
/// abgehen kann. Ein Verzeichnis, das es nicht gibt, gibt eine leere Liste:
/// das ist jede Nicht-Linux-Maschine und jeder Rechner ohne DRM-Treiber.
fn read_sysfs_drm_cards_at(root: &std::path::Path) -> Vec<SysfsDrmCard> {
    let mut cards: Vec<SysfsDrmCard> = Vec::new();
    let Ok(entries) = std::fs::read_dir(root) else {
        return cards;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_drm_card_dir(&name) {
            continue;
        }
        let device = entry.path().join("device");
        let Some(pci_address) = sysfs_pci_address(&device) else {
            continue;
        };
        cards.push(SysfsDrmCard {
            pci_address,
            vendor_id: read_sysfs_value(&device.join("vendor")),
            device_id: read_sysfs_value(&device.join("device")),
            vram_total: read_sysfs_value(&device.join("mem_info_vram_total")),
        });
    }
    cards
}

/// Der Ort, an dem der Kernel die Karten auflistet.
///
/// Ungegatet, aus demselben Grund, den `detect_other_via_lspci` fuer sich
/// nennt: der einzige Aufruf steht hinter dessen Laufzeit-Weiche, und ein
/// `#[cfg]` hier haette die ganze sysfs-Kette auf macOS und Windows ohne
/// Aufrufer zurueckgelassen. Ausserhalb von Linux gibt es das Verzeichnis
/// nicht, und dann kommt eine leere Liste zurueck.
fn read_sysfs_drm_cards() -> Vec<SysfsDrmCard> {
    read_sysfs_drm_cards_at(std::path::Path::new("/sys/class/drm"))
}

// ----------------------------------------------------------------------
// C74 (3.1.0): Linux ganz ohne lspci
//
// c1rrus, help-chat 10.11.2026: Bazzite, RX 6900 XT, LU in einer Distrobox.
// Dort fehlen pciutils und rocm-smi, die Liste der Karten blieb leer, und der
// ComfyUI-Installer hat ohne ein Wort die Prozessor-Wheels genommen. Der
// Kernel kennt die Karte trotzdem: /sys/class/drm/card<N>/device traegt
// Hersteller- und Geraetenummer, bei amdgpu auch die Speichergroesse.
//
// Den Namen liefert sysfs nicht. Liegt die Namensliste pci.ids (Paket hwdata,
// oft auch ohne pciutils vorhanden) auf der Platte, kommt er von dort, in
// derselben Form, die lspci druckt, sodass `amd_gfx_target` ihn genauso liest.
// Sonst steht die Nummer im Namen und die Notiz sagt, was fehlt.

/// Die PCI-Herstellernummern, die der Rueckfall kennt.
const PCI_VENDOR_NVIDIA: u16 = 0x10de;
const PCI_VENDOR_INTEL: u16 = 0x8086;

/// Hoechstens so viel wird aus pci.ids gelesen. Die Datei hat heute rund
/// 1,4 MB; das Vierfache ist Luft, ein Vielfaches davon ist keine Namensliste.
const PCI_IDS_READ_LIMIT: u64 = 8 * 1024 * 1024;

/// Wo die Distributionen pci.ids ablegen (hwdata bzw. pciutils).
const PCI_IDS_PATHS: &[&str] = &[
    "/usr/share/hwdata/pci.ids",
    "/usr/share/misc/pci.ids",
    "/usr/share/pci.ids",
];

/// pci.ids als Text, oder leer, wenn keine der Dateien lesbar ist.
pub(crate) fn read_pci_ids() -> String {
    use std::io::Read;
    for path in PCI_IDS_PATHS {
        let Ok(file) = std::fs::File::open(path) else { continue };
        let mut bytes = Vec::new();
        if file.take(PCI_IDS_READ_LIMIT).read_to_end(&mut bytes).is_ok() {
            // pci.ids ist UTF-8, alte Fassungen hatten Latin-1-Reste. Lossy
            // statt ganz verwerfen: ein kaputtes Zeichen in einem fremden
            // Herstellernamen darf den Namen dieser Karte nicht kosten.
            return String::from_utf8_lossy(&bytes).into_owned();
        }
    }
    String::new()
}

/// (Herstellername, Geraetename) aus pci.ids, oder None.
///
/// Das Format: eine Herstellerzeile "1002  Advanced Micro Devices, ..." am
/// Zeilenanfang, darunter Geraete mit einem Tab ("\t73bf  Navi 21 [...]") und
/// Untergeraete mit zwei Tabs, die hier nicht gebraucht werden. Kommentare
/// beginnen mit '#', und nach den Herstellern folgen Klassenlisten ("C 03 ..."),
/// an denen die Suche endet.
pub(crate) fn pci_ids_names(pci_ids: &str, vendor: u16, device: u16) -> Option<(String, String)> {
    let vendor_hex = format!("{vendor:04x}");
    let device_hex = format!("{device:04x}");
    let mut vendor_name: Option<String> = None;
    for line in pci_ids.lines() {
        if line.starts_with('#') || line.trim().is_empty() {
            continue;
        }
        if !line.starts_with('\t') {
            if vendor_name.is_some() {
                // Naechster Hersteller: das Geraet steht nicht in der Liste.
                return None;
            }
            if line.starts_with("C ") {
                return None;
            }
            let (id, name) = line.split_once(char::is_whitespace)?;
            if id.eq_ignore_ascii_case(&vendor_hex) {
                vendor_name = Some(name.trim().to_string());
            }
            continue;
        }
        let Some(vname) = vendor_name.as_ref() else { continue };
        if line.starts_with("\t\t") {
            continue;
        }
        let body = &line[1..];
        let Some((id, name)) = body.split_once(char::is_whitespace) else { continue };
        if id.eq_ignore_ascii_case(&device_hex) {
            let name = name.trim();
            if name.is_empty() {
                return None;
            }
            return Some((vname.clone(), name.to_string()));
        }
    }
    None
}

/// Der Name einer Karte, die nur sysfs kennt.
fn sysfs_card_name(vendor: &str, vendor_id: u16, device_id: Option<u16>, pci_ids: &str) -> (String, bool) {
    if let Some(dev) = device_id {
        if let Some((vname, dname)) = pci_ids_names(pci_ids, vendor_id, dev) {
            return (format!("{vname} {dname}"), true);
        }
    }
    let label = match vendor {
        "amd" => "AMD Radeon GPU",
        "nvidia" => "NVIDIA GPU",
        _ => "Intel GPU",
    };
    let name = match device_id {
        Some(dev) => format!("{label} (PCI {vendor_id:04x}:{dev:04x})"),
        None => label.to_string(),
    };
    (name, false)
}

/// Was der Nutzer zu einer Karte lesen soll, die nur sysfs gefunden hat.
fn sysfs_card_note(vendor: &str, named: bool) -> String {
    let mut parts: Vec<String> = Vec::new();
    match vendor {
        "amd" => parts.push(note_for("amd").unwrap_or_default()),
        "nvidia" => parts.push(
            "Found without nvidia-smi, so LU cannot confirm the NVIDIA driver here. Inside a \
             container (Distrobox, Toolbox) the driver has to be passed through for ComfyUI \
             and Ollama to use the card."
                .to_string(),
        ),
        _ => {}
    }
    parts.push(if named {
        "Listed from the kernel (/sys/class/drm) because lspci is not installed.".to_string()
    } else {
        "Listed from the kernel (/sys/class/drm) because lspci is not installed. Install \
         pciutils to see the card's full name."
            .to_string()
    });
    parts.retain(|p| !p.is_empty());
    parts.join(" ")
}

/// Die Karten aus sysfs, wenn lspci fehlt. Rein, damit ein Test einen
/// gefaelschten Baum (oder schon eingelesene Eintraege) hineingeben kann.
///
/// Dieselben Regeln wie auf dem lspci-Weg: NVIDIA nur, wenn nvidia-smi nichts
/// gesagt hat, AMD nur, wenn rocm-smi nichts gesagt hat, Zaehler je Hersteller.
/// Die Reihenfolge ist die der PCI-Adressen, nicht die von read_dir, damit
/// HIP_VISIBLE_DEVICES und CUDA_VISIBLE_DEVICES (mit PCI_BUS_ID) auf dieselbe
/// Karte zeigen wie die Liste.
fn detect_via_sysfs_from(
    cards: &[SysfsDrmCard],
    have_rocm: bool,
    have_nvidia: bool,
    pci_ids: &str,
) -> Vec<DetectedGpu> {
    let mut sorted: Vec<(String, &SysfsDrmCard)> = cards
        .iter()
        .filter_map(|c| normalised_pci_address(&c.pci_address).map(|a| (a, c)))
        .collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    // Eine Karte mit zwei DRM-Knoten (selten, aber moeglich) einmal.
    sorted.dedup_by(|a, b| a.0 == b.0);

    let mut gpus: Vec<DetectedGpu> = Vec::new();
    let mut next: HashMap<&str, u32> = HashMap::new();
    for (_, card) in sorted {
        let Some(vendor_id) = card.vendor_id.as_deref().and_then(parse_sysfs_hex_id) else {
            continue;
        };
        let vendor = match vendor_id {
            PCI_VENDOR_AMD => "amd",
            PCI_VENDOR_NVIDIA => "nvidia",
            PCI_VENDOR_INTEL => "intel",
            // virtio-gpu, QXL, Aspeed-BMC und Co. rechnen nicht.
            _ => continue,
        };
        if vendor == "nvidia" && have_nvidia {
            continue;
        }
        if vendor == "amd" && have_rocm {
            continue;
        }
        let device_id = card.device_id.as_deref().and_then(parse_sysfs_hex_id);
        let (name, named) = sysfs_card_name(vendor, vendor_id, device_id, pci_ids);
        let memory_mib = match vendor {
            "amd" => card.vram_total.as_deref().and_then(parse_sysfs_vram_mib),
            _ => None,
        };
        let note = sysfs_card_note(vendor, named);
        let index = next.entry(vendor).or_insert(0);
        gpus.push(DetectedGpu {
            index: *index,
            vendor: vendor.into(),
            name,
            memory_mib,
            source: "sysfs".into(),
            note: Some(note),
            note_severity: Some("warn".to_string()),
            arch: None,
            uuid: None,
            shared_memory_mib: None,
        });
        *index += 1;
    }
    gpus
}

/// Der Satz fuer eine leere Kartenliste, wenn sie wahrscheinlich nur leer ist,
/// weil das Werkzeug fehlt. Nur Linux, nur ohne lspci, nur wenn auch sysfs
/// nichts lieferte. Rein, damit jeder Fall ohne Linux-Maschine pruefbar ist.
fn pciutils_hint_for(os: &str, gpus_found: usize, lspci_available: bool) -> Option<String> {
    if os != "linux" || gpus_found > 0 || lspci_available {
        return None;
    }
    Some(
        "No graphics card found, and the lspci tool is missing on this system, so LU may simply \
         not see your card. Install pciutils (Fedora/Bazzite: sudo dnf install pciutils, \
         Debian/Ubuntu: sudo apt install pciutils, Arch: sudo pacman -S pciutils). Inside a \
         container (Distrobox, Toolbox) install it there, and make sure the GPU is passed \
         through. Without a detected card ComfyUI gets the slow processor build of PyTorch."
            .to_string(),
    )
}

/// Ist lspci aufrufbar? Eigener, kurzer Aufruf statt einer Schlussfolgerung
/// aus der leeren Liste: leer ist auch eine Maschine ohne Karte.
fn lspci_available() -> bool {
    cfg!(target_os = "linux") && run_cmd("lspci", &["--version"]).is_some()
}

/// Der Hinweis fuer diese Maschine, oder None.
pub(crate) fn pciutils_hint_here(gpus_found: usize) -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    pciutils_hint_for(std::env::consts::OS, gpus_found, lspci_available())
}

/// C74: der Satz unter "Detected GPUs", wenn die Liste leer ist, weil unter
/// Linux lspci fehlt. None ueberall sonst. Eigener Befehl, damit
/// `detect_gpus` seine Form behaelt, auf die sich ein Dutzend Aufrufer stuetzt.
#[tauri::command(async)]
pub fn gpu_probe_hint() -> Option<String> {
    let found = detect_gpus().map(|g| g.len()).unwrap_or(0);
    pciutils_hint_here(found)
}

#[cfg(target_os = "macos")]
fn detect_macos() -> Vec<DetectedGpu> {
    // macOS uses Metal/MPS via the unified GPU. We surface a single entry so
    // the picker isn't empty, but selection has no effect (CUDA/HIP/ONEAPI
    // env-vars don't apply on Apple Silicon).
    let name = run_cmd("sysctl", &["-n", "machdep.cpu.brand_string"])
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| "Apple GPU".into());
    vec![apple_entry(name, crate::commands::system::total_memory_bytes())]
}

/// The single entry a Mac reports, from its chip name and installed memory.
///
/// Split from `detect_macos` so the shape is tested on every platform: the
/// onboarding reads `shared_memory_mib` to recommend a model, and a Mac that
/// reported nothing there got the smallest default no matter how much memory
/// it had. A reading of zero means "not measured" and stays `None`.
#[cfg(any(target_os = "macos", test))]
fn apple_entry(name: String, total_memory_bytes: u64) -> DetectedGpu {
    let mib = total_memory_bytes / MIB;
    DetectedGpu {
        index: 0,
        vendor: "apple".into(),
        name,
        memory_mib: None,
        source: "system".into(),
        note: None,
        note_severity: None,
        arch: None,
        uuid: None,
        shared_memory_mib: (mib > 0).then_some(mib),
    }
}

#[cfg(not(target_os = "macos"))]
fn detect_macos() -> Vec<DetectedGpu> { vec![] }

/// Vendor from an adapter's human name. Shared by both Windows probes so the
/// registry branch and the wmic branch can never disagree about a card.
fn vendor_from_adapter_name(name: &str) -> &'static str {
    let lname = name.to_lowercase();
    if lname.contains("intel") { "intel" }
    else if lname.contains("amd") || lname.contains("radeon") { "amd" }
    else if lname.contains("nvidia") || lname.contains("geforce") || lname.contains("rtx") || lname.contains("gtx") { "nvidia" }
    else { "unknown" }
}

/// The Windows adapter list straight out of the display-driver registry branch.
///
/// This is the probe that replaced wmic. `DriverDesc` carries the card's name
/// under the same numbered subkey `HardwareInformation.qwMemorySize` carries
/// its true size, so one branch answers both questions the picker asks, and
/// `reg.exe` is not going anywhere. Pure over the two parsed queries for the
/// same reason the wmic parser is: the CI runners are not Windows.
///
/// The order is not the registry's. This is the second registry hole from the
/// AMD deep-dive of 2026-08-31: a card that was pulled out of the machine keeps
/// its numbered subkey and its `DriverDesc`, and the registry has no flag that
/// says present or not present. Firefox and System Informer both leave the
/// registry for this and ask SetupAPI with `DIGCF_PRESENT` or CfgMgr32 instead.
///
/// What is done about it here, and it is a ranking and not a detector: an entry
/// whose subkey also carries a readable `HardwareInformation.qwMemorySize` has
/// positive evidence that a miniport driver measured real hardware there, so it
/// sorts ahead of an entry that has none. Index 0 of a vendor then goes to the
/// card we have evidence for rather than to whichever subkey was numbered first
/// by installation order, and that index is what the picker shows first and
/// what `HIP_VISIBLE_DEVICES` names.
///
/// Where this stops, written down rather than glossed over:
///
/// - Nothing is dropped. An AMD or Intel iGPU legitimately has no
///   `qwMemorySize` (the value is undocumented and often absent on integrated
///   parts), so a filter would delete real cards. It only loses its head start.
/// - It does not identify a leftover. A card that ran on this machine and was
///   then removed keeps the value it once wrote, so it carries the same
///   evidence a present card does. The ranking helps where a leftover never
///   ran here; it does nothing for the case the deep-dive named as the worst
///   one.
/// - Closing that case for real means SetupAPI or CfgMgr32, which is a new
///   Windows dependency and a different change than this one.
fn detect_other_via_registry_from(
    names: &[(String, String)],
    sizes: &[(String, String)],
    have_rocm: bool,
) -> Vec<DetectedGpu> {
    // (has presence evidence, vendor, name, VRAM), before the ranking.
    let mut rows: Vec<(bool, &'static str, String, Option<u64>)> = Vec::new();
    for (key, raw_name) in names {
        let name = raw_name.trim().to_string();
        if name.is_empty() { continue }
        let vendor = vendor_from_adapter_name(&name);
        // See the lspci path: nvidia-smi ships with the driver so its entry is
        // always richer, and rocm-smi does NOT ship with the AMD driver, so an
        // AMD card must survive its absence.
        if vendor == "nvidia" { continue }
        if vendor == "amd" && have_rocm { continue }
        let memory_mib = sizes
            .iter()
            .find(|(k, _)| k == key)
            .and_then(|(_, v)| parse_reg_hex(v))
            .filter(|b| *b > 0)
            .map(|b| b / 1024 / 1024);
        rows.push((memory_mib.is_some(), vendor, name, memory_mib));
    }
    // Stable, so entries that carry the same amount of evidence keep the
    // registry's own order among themselves.
    rows.sort_by_key(|(has_evidence, ..)| !has_evidence);

    let mut gpus = Vec::new();
    // Per-vendor counters, exactly as on the other two paths: HIP_VISIBLE_DEVICES
    // and ONEAPI_DEVICE_SELECTOR are vendor-scoped.
    let mut next: std::collections::HashMap<&str, u32> = std::collections::HashMap::new();
    for (_, vendor, name, memory_mib) in rows {
        let index = next.entry(vendor).or_insert(0);
        gpus.push(DetectedGpu {
            index: *index,
            vendor: vendor.into(),
            name,
            memory_mib,
            source: "registry".into(),
            note: note_for(vendor),
            note_severity: note_for(vendor).map(|_| "warn".to_string()),
            arch: None,
            uuid: None,
            shared_memory_mib: None,
        });
        *index += 1;
    }
    gpus
}

/// Which of the two Windows probes decides, given what each one produced.
///
/// The registry answers first and wmic is only reached when the registry said
/// nothing AT ALL. Splitting the choice out as a pure function is what lets a
/// test drive the case that matters (`wmic_raw: None`, which is every Windows
/// 11 from 23H2 on) without a Windows box.
fn windows_fallback_from(
    registry_names: &[(String, String)],
    registry_sizes: &[(String, String)],
    wmic_raw: Option<&str>,
    have_rocm: bool,
) -> Vec<DetectedGpu> {
    if !registry_names.is_empty() {
        return detect_other_via_registry_from(registry_names, registry_sizes, have_rocm);
    }
    match wmic_raw {
        Some(raw) => detect_other_via_wmic_from(raw, have_rocm, &[]),
        None => vec![],
    }
}

/// `if cfg!` and not `#[cfg]`, same reason as `detect_other_via_lspci`: this is
/// the only caller of `parse_reg_query`, `parse_reg_hex`, `adapter_subkey`,
/// `windows_fallback_from`, `detect_other_via_registry_from` and
/// `detect_other_via_wmic_from`, all of which are deliberately compiled and
/// tested on every platform. Gating the caller with `#[cfg]` orphaned the lot
/// of them in a macOS build.
fn detect_other_on_windows(have_rocm: bool) -> Vec<DetectedGpu> {
    if !cfg!(target_os = "windows") {
        return vec![];
    }
    // Microsoft disabled wmic.exe by default in Windows 11 23H2 and 24H2 and
    // removed it outright in the August 2026 servicing update, where it is no
    // longer even a Feature on Demand. It used to be this module's only way to
    // see a card without a vendor CLI, which meant an AMD card on any current
    // Windows was invisible: no entry in the picker, and `plan_pytorch_install`
    // deciding as if the machine had no GPU at all.
    //
    // The display-driver registry branch is the replacement, and it was already
    // half in use here for VRAM sizes. wmic stays behind it for the older
    // Windows where it still exists and for the case where `reg query` itself
    // comes back empty.
    let names = run_cmd("reg", &["query", DISPLAY_CLASS_KEY, "/s", "/v", "DriverDesc"])
        .map(|s| parse_reg_query(&s, "DriverDesc"))
        .unwrap_or_default();
    let sizes = run_cmd(
        "reg",
        &["query", DISPLAY_CLASS_KEY, "/s", "/v", "HardwareInformation.qwMemorySize"],
    )
    .map(|s| parse_reg_query(&s, "HardwareInformation.qwMemorySize"))
    .unwrap_or_default();
    if !names.is_empty() {
        return windows_fallback_from(&names, &sizes, None, have_rocm);
    }
    // Only now is wmic worth its five second ceiling.
    let wmic = run_cmd(
        "wmic",
        &["path", "Win32_VideoController", "get", "Name,AdapterRAM", "/format:csv"],
    );
    windows_fallback_from(&names, &sizes, wmic.as_deref(), have_rocm)
}

/// The parser, split out the same way the lspci one is: wmic only exists on
/// Windows and the CI runners are not Windows, so the part that can be wrong
/// quietly gets to be tested everywhere.
fn detect_other_via_wmic_from(
    raw: &str,
    have_rocm: bool,
    registry_vram: &[(String, u64)],
) -> Vec<DetectedGpu> {
    let mut gpus = Vec::new();
    // Per-vendor counters, exactly as on the lspci path. HIP_VISIBLE_DEVICES
    // and ONEAPI_DEVICE_SELECTOR are vendor-scoped, so a box with an Intel
    // iGPU listed first and an AMD card second must not hand the AMD card the
    // number 1: it is the only HIP device there is, and HIP device 1 does not
    // exist. That is a user's machine (Win11 plus ZLUDA, no rocm-smi), which is
    // the whole reason this branch lists AMD at all.
    let mut next: std::collections::HashMap<&str, u32> = std::collections::HashMap::new();
    // wmic `/format:csv` emits a LEADING blank line before the header row
    // ("Node,AdapterRAM,Name"). A bare `.skip(1)` would skip that blank line and
    // then parse the header itself as a device → a phantom GPU literally named
    // "Name". Filter empty lines FIRST (same as detect_amd), THEN skip the
    // header, and defensively drop the header label if the format ever shifts.
    for line in raw.lines().filter(|l| !l.trim().is_empty()).skip(1) {
        let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
        // Format: Node, AdapterRAM, Name
        if parts.len() < 3 { continue }
        let ram_bytes: Option<u64> = parts[1].parse().ok();
        let name = parts[2].to_string();
        if name.is_empty() || name.eq_ignore_ascii_case("name") { continue }
        let vendor = vendor_from_adapter_name(&name);
        // See the lspci path: rocm-smi is not part of the AMD driver, so an
        // AMD card must survive its absence. ROCm on Windows is rare and ZLUDA
        // users have no rocm-smi at all (Win11 + ZLUDA).
        if vendor == "nvidia" { continue }
        if vendor == "amd" && have_rocm { continue }
        let from_registry = registry_vram
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(&name))
            .map(|(_, mib)| *mib);
        let (memory_mib, source) = match from_registry {
            Some(mib) => (Some(mib), "registry"),
            // No registry match. A capped AdapterRAM is worse than no number at
            // all, because the app sizes models against it, so only pass a
            // value through when it is safely inside what uint32 can hold.
            None => match ram_bytes {
                Some(b) if b < 4 * 1024 * 1024 * 1024 - 64 * 1024 * 1024 => (Some(b / 1024 / 1024), "wmic"),
                _ => (None, "wmic"),
            },
        };
        let index = next.entry(vendor).or_insert(0);
        gpus.push(DetectedGpu {
            index: *index,
            vendor: vendor.into(),
            name,
            memory_mib,
            source: source.into(),
            note: note_for(vendor),
            note_severity: note_for(vendor).map(|_| "warn".to_string()),
            arch: None,
            uuid: None,
            shared_memory_mib: None,
        });
        *index += 1;
    }
    gpus
}

/// Class GUID of the display-adapter registry branch, lowercase, as
/// `adapter_subkey` matches it. Microsoft lists it as the "Display Adapters"
/// setup class, and the software key of every display adapter is created under
/// it.
const DISPLAY_CLASS_GUID: &str = "{4d36e968-e325-11ce-bfc1-08002be10318}";

/// The same branch as a full key path for `reg query`. Every installed GPU
/// driver gets a numbered subkey (0000, 0001, …) under it.
#[allow(dead_code)]
const DISPLAY_CLASS_KEY: &str =
    r"HKLM\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";

/// The numbered adapter subkey out of one `reg query` key line, or `None` when
/// the line is not an adapter at all.
///
/// This is the first of the two registry holes the AMD deep-dive of 2026-08-31
/// found. MEASURED on the Windows box: `reg query <CLASS> /s` returns 27 keys
/// and exactly one of them is an adapter. The branch also carries
/// `<CLASS>\Configuration` with a whole subtree under it
/// (`Control\Video\$VideoId\Video`, `Device`, `Driver`,
/// `Services\$Service\Video`, `Variables\…`) and `<CLASS>\Properties`, which is
/// closed even to administrators (`reg query /s` skips it silently and still
/// exits 0, so there is no error to handle and none that should be raised).
///
/// The rule that holds: exactly one path segment after the class GUID, and
/// that segment is four digits. Anything deeper or differently named is part
/// of the branch's own bookkeeping, not a card. `/v DriverDesc` already keeps
/// most of it out, because `reg query` then prints only keys that carry the
/// value, but "most" is not a rule, and a `Configuration\…\Video` that carried
/// a `DriverDesc` would have been counted as a GPU.
fn adapter_subkey(key_line: &str) -> Option<&str> {
    let at = key_line.to_ascii_lowercase().find(DISPLAY_CLASS_GUID)?;
    // to_ascii_lowercase never changes byte lengths, so the index is valid in
    // the original line too.
    let sub = key_line[at + DISPLAY_CLASS_GUID.len()..].strip_prefix('\\')?;
    // Four digits and nothing else. A deeper path fails this on the backslash
    // it still carries, so one check covers both halves of the rule.
    if sub.len() == 4 && sub.bytes().all(|b| b.is_ascii_digit()) {
        Some(sub)
    } else {
        None
    }
}

/// Pull `<subkey> → <value>` pairs out of `reg query … /s /v <name>` output.
///
/// The layout is a key line at column 0 followed by indented value lines:
///
/// ```text
/// HKEY_LOCAL_MACHINE\SYSTEM\…\Class\{4d36e968-…}\0000
///     DriverDesc    REG_SZ    Intel(R) Arc(TM) Pro B60 Graphics
/// ```
///
/// Keeping this a pure function over the text means the join below is testable
/// on any platform, which matters because the machine that reproduces the bug
/// is not the machine the tests run on. Value data may contain spaces, so only
/// the name and type columns are split off.
fn parse_reg_query(raw: &str, value_name: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut current: Option<String> = None;
    for line in raw.lines() {
        let trimmed = line.trim_end();
        if trimmed.is_empty() {
            continue;
        }
        if !trimmed.starts_with(char::is_whitespace) {
            // Key line. Remember the numbered subkey ("0000"), which is what
            // the two queries have in common. Everything that is not an adapter
            // key clears it, which is also what happens to
            // "End of search: N match(es) found." and its localized twins.
            current = adapter_subkey(trimmed).map(|s| s.to_string());
            continue;
        }
        let Some(key) = current.as_ref() else { continue };
        let mut parts = trimmed.split_whitespace();
        let Some(name) = parts.next() else { continue };
        if !name.eq_ignore_ascii_case(value_name) {
            continue;
        }
        let Some(_reg_type) = parts.next() else { continue };
        // Rejoin: the value itself can hold spaces ("Intel(R) Arc(TM) Pro B60").
        let rest = parts.collect::<Vec<_>>().join(" ");
        if rest.is_empty() {
            continue;
        }
        out.push((key.clone(), rest));
    }
    out
}

/// Parse a REG_QWORD / REG_DWORD payload ("0x600000000") into bytes.
fn parse_reg_hex(value: &str) -> Option<u64> {
    let v = value.trim();
    let hex = v.strip_prefix("0x").or_else(|| v.strip_prefix("0X"))?;
    u64::from_str_radix(hex, 16).ok()
}

// The name → VRAM join that used to live here is gone: the registry branch is
// no longer a side probe that patches wmic's broken uint32 AdapterRAM, it IS
// the adapter list, so `detect_other_via_registry_from` reads both values off
// the same subkey directly. WMI's `AdapterRAM` cannot express more than 4 GiB
// (a user's 24 GB Arc Pro B60 came out of it as 2 GB), which is why the
// qword is still the number we believe.

// ── ROCm on Windows: the HIP SDK, not rocm-smi ────────────────────────
//
// GitHub #123 (2026-09-01, Windows 11, RX 9070 XT, HIP SDK 7.1.1):
// the SDK was installed correctly, `hipinfo.exe` reported gfx1201, and LU still
// told him "Found without ROCm tools". `detect_amd()` above is the only thing
// that ever set that verdict and it runs one command, `rocm-smi`, which the
// Windows HIP SDK does not ship at all. On Windows the SDK installs
// `hipinfo.exe` under its own tree and exports HIP_PATH, so that is what has to
// be asked. Linux keeps rocm-smi, macOS has neither and is untouched.
//
// Nothing here writes down a version. a user's own suspicion was a renamed DLL
// (`amdhip64.dll` became `amdhip64_7.dll` in 7.1.1), which is exactly what a
// hardcoded name does to a detector a year later, so the install root comes out
// of the environment or out of a directory listing, and the version is read off
// whatever directory was found.

/// One device as `hipinfo` reports it.
#[derive(Debug, Clone, PartialEq)]
struct HipDevice {
    index: u32,
    name: String,
    /// `gcnArchName`, e.g. "gfx1201". This is the value a ROCm PyTorch build
    /// has to carry kernels for, which is what A12 (RDNA4 image generation
    /// dying on hipErrorInvalidValue) turns on.
    arch: Option<String>,
    /// `totalGlobalMem`. Read, but barely trusted: see HIPINFO_MIN_TRUSTED_MIB.
    total_global_mem_mib: Option<u64>,
}

/// What the HIP SDK probe found, as one bundle.
#[derive(Debug, Clone, PartialEq)]
struct RocmFacts {
    /// Version as the install directory names it ("7.1"), or None when the root
    /// carried no version-shaped segment. Read, never assumed.
    version: Option<String>,
    devices: Vec<HipDevice>,
}

/// The floor under `hipinfo`'s own VRAM number.
///
/// ROCm issue #5105: hipinfo on Windows printed `totalGlobalMem: 0.16 GB` for a
/// 16 GB RX 6950 XT under HIP SDK 6.2. The field is therefore not a source the
/// fit check may rest on. It is used only where nothing else answered at all,
/// and only above a floor no discrete card HIP will run on falls below. Below
/// it the size stays unknown, because unknown is honest and 0.16 GB is not.
const HIPINFO_MIN_TRUSTED_MIB: u64 = 1024;

/// Parse `hipinfo` output.
///
/// The tool prints one block per device. Every row is a label padded to 34
/// columns and then the value, and `device#` is the one row printed WITHOUT a
/// colon (`cout << setw(34) << "device#" << deviceId`), which is what separates
/// the blocks:
///
/// ```text
/// --------------------------------------------------------------------------
/// device#                           0
/// Name:                             AMD Radeon RX 9070 XT
/// totalGlobalMem:                   15.98 GB
/// gcnArchName:                      gfx1201
/// peers:
/// non-peers:                        device#0
///
/// memInfo.total:                    15.98 GB
/// ```
///
/// Only four rows are read and every other one is ignored by name, so a future
/// SDK adding, dropping or reordering fields cannot break this. Pure over the
/// text for the reason every other parser in this file is: the machine that
/// reproduces the bug is not the machine the tests run on.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn parse_hipinfo(raw: &str) -> Vec<HipDevice> {
    let mut out: Vec<HipDevice> = Vec::new();
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('-') {
            continue;
        }
        // The block header. `non-peers: device#0` also contains "device#" but
        // not at the start of the line, so the prefix test is enough.
        if let Some(rest) = t.strip_prefix("device#") {
            if let Ok(index) = rest.trim().parse::<u32>() {
                out.push(HipDevice { index, name: String::new(), arch: None, total_global_mem_mib: None });
                continue;
            }
        }
        let Some((key, value)) = t.split_once(':') else { continue };
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        // A value row before the first `device#` belongs to nothing.
        let Some(dev) = out.last_mut() else { continue };
        match key.trim().to_ascii_lowercase().as_str() {
            "name" => dev.name = value.to_string(),
            // ROCm appends its feature flags to this field with no space in
            // between: "gfx942:sramecc+:xnack-". `torch.cuda.get_arch_list()`
            // prints the bare target, and the whole point of reading this value
            // is that a user can hold the two side by side, so the suffix has
            // to go. Split on the colon, not on whitespace: there is none.
            "gcnarchname" => {
                dev.arch = value
                    .split_whitespace()
                    .next()
                    .and_then(|s| s.split(':').next())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
            }
            "totalglobalmem" => dev.total_global_mem_mib = parse_hip_size_mib(value),
            _ => {}
        }
    }
    // A block that named neither the card nor its architecture carries nothing
    // worth reporting.
    out.retain(|d| !d.name.is_empty() || d.arch.is_some());
    out
}

/// "15.98 GB" and friends into MiB. A bare number is bytes, which is what
/// older builds print.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn parse_hip_size_mib(value: &str) -> Option<u64> {
    let mut it = value.split_whitespace();
    let num: f64 = it.next()?.parse().ok()?;
    if !num.is_finite() || num <= 0.0 {
        return None;
    }
    let unit = it.next().map(|u| u.to_ascii_uppercase());
    let mib = match unit.as_deref() {
        Some(u) if u.starts_with("GB") || u.starts_with("GIB") => num * 1024.0,
        Some(u) if u.starts_with("MB") || u.starts_with("MIB") => num,
        Some(u) if u.starts_with("KB") || u.starts_with("KIB") => num / 1024.0,
        Some(u) if u.starts_with('B') => num / 1024.0 / 1024.0,
        None => num / 1024.0 / 1024.0,
        // An unit nobody here knows is not a number to guess at.
        Some(_) => return None,
    };
    if mib < 1.0 {
        return None;
    }
    Some(mib.round() as u64)
}

/// HIP install roots the environment already names.
///
/// The Windows SDK exports HIP_PATH, and a side-by-side install adds versioned
/// twins (HIP_PATH_57 and the like), so any variable whose name starts with
/// HIP_PATH counts. ROCM_PATH is the Linux spelling and costs nothing to accept.
/// Order is kept, duplicates are dropped, and no version appears in this file.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn hip_roots_from_env(vars: &[(String, String)]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (k, v) in vars {
        let ku = k.to_ascii_uppercase();
        if !(ku.starts_with("HIP_PATH") || ku == "ROCM_PATH" || ku.starts_with("ROCM_PATH_")) {
            continue;
        }
        // A path pasted into the environment by hand keeps its quotes, and
        // `C:\Program Files\...` with a quote on the front is a directory that
        // does not exist.
        let root = v.trim().trim_matches('"').trim().trim_end_matches(['\\', '/']).to_string();
        if root.is_empty() {
            continue;
        }
        if !out.iter().any(|r| r.eq_ignore_ascii_case(&root)) {
            out.push(root);
        }
    }
    out
}

/// The version-numbered directory names under an install tree, newest first.
///
/// `C:\Program Files\AMD\ROCm\` holds one directory per installed SDK ("6.4",
/// "7.1"). Which ones exist is the installer's business, so they are listed and
/// sorted, never named. Anything that is not version-shaped sorts last instead
/// of being dropped, because a directory this code does not recognise is still a
/// better guess than nothing.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn rocm_dirs_newest_first(entries: &[String]) -> Vec<String> {
    let mut v: Vec<&String> = entries.iter().collect();
    v.sort_by(|a, b| match (version_key(a), version_key(b)) {
        (Some(x), Some(y)) => y.cmp(&x),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.cmp(b),
    });
    v.into_iter().cloned().collect()
}

/// "7.1.1" into [7, 1, 1], or None when the name is not a version at all.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn version_key(name: &str) -> Option<Vec<u64>> {
    let n = name.trim();
    if n.is_empty() {
        return None;
    }
    let parts: Vec<&str> = n.split('.').collect();
    let mut key = Vec::with_capacity(parts.len());
    for p in parts {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        key.push(p.parse::<u64>().ok()?);
    }
    Some(key)
}

/// The SDK version an install root spells out in its last path segment, when it
/// spells one out. `C:\Program Files\AMD\ROCm\7.1` gives "7.1"; a root the user
/// put somewhere of their own gives None, and the note then simply says less.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn hip_version_from_root(root: &str) -> Option<String> {
    let seg = root.trim_end_matches(['\\', '/']).rsplit(['\\', '/']).next()?;
    version_key(seg).map(|_| seg.to_string())
}

/// The note an AMD card carries once the HIP SDK has answered.
///
/// Both halves are read, never assumed: the version comes off the install
/// directory and the architecture out of `hipinfo`.
///
/// One sentence, and it ships as "info" rather than "warn". This line sits in
/// the settings list where the old "Found without ROCm tools" warning sat, and
/// a correct install painted amber with a python command in it reads like
/// something is wrong. What a user has to DO with the architecture belongs in
/// the message he sees when a render actually fails, which is
/// `comfyErrorHint`'s hipErrorInvalidValue branch, and it is there.
fn rocm_note(version: Option<&str>, arch: Option<&str>) -> Option<String> {
    let head = match version {
        Some(v) => format!("ROCm {v} is installed"),
        None => "A ROCm HIP SDK is installed".to_string(),
    };
    match arch {
        Some(a) => Some(format!("{head} and reports this card as {a}.")),
        None => Some(format!("{head} and can see this card.")),
    }
}

/// Fold what `hipinfo` said into the card list.
///
/// Two jobs, and deliberately not a third: the AMD cards another probe already
/// found keep their VRAM number and only gain the architecture and a note that
/// is true, and a card no other probe saw is appended so the picker is not
/// empty. What this never does is overwrite a VRAM number, because the registry
/// qword is measured by the miniport driver and hipinfo's is the field ROCm
/// issue #5105 caught printing 0.16 GB for a 16 GB card.
///
/// Matching runs in two passes, and the second one is deliberately timid.
///
/// Pass one pairs cards by name, which on Windows is the normal case because
/// both probes read the same adapter string. Pass two is positional and only
/// fires when exactly one AMD card and exactly one HIP device are left over,
/// so there is nothing to get wrong.
///
/// The timidity is the fix for a real machine, not a style choice. A Ryzen with
/// an integrated "AMD Radeon(TM) Graphics" plus a discrete card lists two AMD
/// entries, HIP enumerates only the discrete one, and a first-unused fallback
/// handed the iGPU the discrete card's gfx target. The picker would then show
/// the wrong card as the ROCm one, the real card would keep saying "Found
/// without ROCm tools", and `getAmdGpuArch` would put the iGPU's architecture
/// into the render-failure message, which is the one place the number has to be
/// right. Leaving a card unannotated says less; it does not say something false.
fn apply_rocm_facts(gpus: &mut Vec<DetectedGpu>, facts: Option<&RocmFacts>) {
    let Some(facts) = facts else { return };
    if facts.devices.is_empty() {
        return;
    }
    let version = facts.version.as_deref();
    let mut used = vec![false; facts.devices.len()];

    // Pass one: names.
    let mut unmatched: Vec<usize> = Vec::new();
    for (slot, gpu) in gpus.iter_mut().enumerate().filter(|(_, g)| g.vendor == "amd") {
        let by_name = facts
            .devices
            .iter()
            .enumerate()
            .position(|(i, d)| !used[i] && !d.name.is_empty() && names_agree(&gpu.name, &d.name));
        match by_name {
            Some(i) => {
                used[i] = true;
                gpu.arch = facts.devices[i].arch.clone();
                gpu.note = rocm_note(version, gpu.arch.as_deref());
                gpu.note_severity = Some("info".to_string());
            }
            None => unmatched.push(slot),
        }
    }

    // Pass two: position, but only where there is exactly one candidate on each
    // side. Two of either is a guess, and a guess here is worse than silence.
    let spare: Vec<usize> = used.iter().enumerate().filter(|(_, u)| !**u).map(|(i, _)| i).collect();
    if unmatched.len() == 1 && spare.len() == 1 {
        let (slot, i) = (unmatched[0], spare[0]);
        used[i] = true;
        gpus[slot].arch = facts.devices[i].arch.clone();
        gpus[slot].note = rocm_note(version, gpus[slot].arch.as_deref());
        gpus[slot].note_severity = Some("info".to_string());
    }

    // Anything hipinfo saw and nobody else did. On a box where the display
    // registry is unreadable this is the only entry the picker gets, so it is
    // added rather than dropped.
    for (i, dev) in facts.devices.iter().enumerate() {
        if used[i] {
            continue;
        }
        let arch = dev.arch.clone();
        gpus.push(DetectedGpu {
            // HIP's own number, straight off the `device#` header, because that
            // is exactly what HIP_VISIBLE_DEVICES names. A counter of our own
            // would be a second numbering to keep in step with HIP's, and this
            // entry exists precisely because HIP is the only probe that saw the
            // card.
            index: dev.index,
            vendor: "amd".into(),
            name: if dev.name.is_empty() { "AMD GPU".to_string() } else { dev.name.clone() },
            // Only above the floor, and only because nothing else answered.
            memory_mib: dev.total_global_mem_mib.filter(|m| *m >= HIPINFO_MIN_TRUSTED_MIB),
            source: "hipinfo".into(),
            note: rocm_note(version, arch.as_deref()),
            note_severity: Some("info".to_string()),
            arch,
            uuid: None,
            shared_memory_mib: None,
        });
    }
}

/// Whether two adapter strings are the same card.
///
/// Equality after normalising, NOT containment. The registry writes
/// "AMD Radeon RX 9070 XT" and hipinfo writes the same string, sometimes with a
/// "(TM)" in it, so case, punctuation and spacing all have to go. Containment
/// looked like the tolerant choice and was the dangerous one: "AMD Radeon RX
/// 7900 XT" is contained in "AMD Radeon RX 7900 XTX", and a box holding both
/// would have paired them.
pub(crate) fn names_agree(a: &str, b: &str) -> bool {
    normalised_adapter_name(a) == normalised_adapter_name(b)
}

/// Lowercase, letters and digits only, with the trademark markers taken out
/// first. Their letters would otherwise survive the filter and "(TM)" would
/// turn into "tm" in the middle of the name. "AMD Radeon(TM) RX 9070 XT" and
/// "AMD Radeon RX 9070 XT" both come out as "amdradeonrx9070xt".
fn normalised_adapter_name(name: &str) -> String {
    let mut lower = name.to_ascii_lowercase();
    for marker in ["(tm)", "(r)", "(c)", "\u{2122}", "\u{00ae}"] {
        lower = lower.replace(marker, " ");
    }
    lower.chars().filter(|c| c.is_ascii_alphanumeric()).collect()
}

/// `hipinfo` under one install root, if it is there. Both spellings are probed
/// because the sample is named hipInfo upstream and ships lowercase in the SDK,
/// and a case-insensitive filesystem is not something to rely on.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn hipinfo_under(root: &str) -> Option<std::path::PathBuf> {
    let base = std::path::Path::new(root);
    for rel in ["bin/hipinfo.exe", "bin/hipInfo.exe", "hipinfo.exe", "bin/hipinfo", "bin/hipInfo"] {
        let p = base.join(rel);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// Ask the Windows HIP SDK. `None` when there is no SDK, which is the answer
/// the old code gave every Windows user whether or not one was installed.
#[cfg(target_os = "windows")]
fn detect_rocm_facts() -> Option<RocmFacts> {
    // vars_os, never vars. `std::env::vars` PANICS on a variable that is not
    // valid Unicode, and a Windows environment is UTF-16 that can carry an
    // unpaired surrogate. detect_gpus is a plain command, so that panic would
    // land in the settings page and the model manager with nothing to catch it.
    // A name we cannot read is a name we skip, which is what lossy gives us.
    let vars: Vec<(String, String)> = std::env::vars_os()
        .map(|(k, v)| (k.to_string_lossy().into_owned(), v.to_string_lossy().into_owned()))
        .collect();
    let mut roots = hip_roots_from_env(&vars);
    // Then the default tree, listed rather than named. `HIP_PATH` is set by the
    // installer, but a repair or an in-place upgrade has been seen to leave it
    // behind, and the directory is the ground truth either way.
    for base_var in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        let Some(base) = std::env::var_os(base_var) else { continue };
        let dir = std::path::Path::new(&base).join("AMD").join("ROCm");
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let names: Vec<String> = entries
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .filter_map(|e| e.file_name().into_string().ok())
            .collect();
        for name in rocm_dirs_newest_first(&names) {
            let root = dir.join(&name).to_string_lossy().into_owned();
            if !roots.iter().any(|r| r.eq_ignore_ascii_case(&root)) {
                roots.push(root);
            }
        }
    }
    for root in roots {
        let Some(exe) = hipinfo_under(&root) else { continue };
        let Some(raw) = run_cmd(&exe.to_string_lossy(), &[]) else { continue };
        let devices = parse_hipinfo(&raw);
        if devices.is_empty() {
            continue;
        }
        return Some(RocmFacts { version: hip_version_from_root(&root), devices });
    }
    None
}

/// Linux answers through rocm-smi and macOS has no ROCm at all, so neither one
/// pays for this probe.
#[cfg(not(target_os = "windows"))]
fn detect_rocm_facts() -> Option<RocmFacts> {
    None
}

/// Off the main thread. Every branch below shells out, each call is bounded at
/// five seconds, and Windows can hold several HIP install roots to walk before
/// one of them answers. A synchronous command runs on the main thread and would
/// freeze the window for the whole of it.
#[tauri::command(async)]
pub fn detect_gpus() -> Result<Vec<DetectedGpu>, String> {
    let mut gpus = Vec::new();
    gpus.extend(detect_nvidia());
    let have_nvidia = !gpus.is_empty();
    let amd = detect_amd();
    // The fallbacks list AMD cards only when rocm-smi produced nothing, so a
    // machine WITH ROCm keeps the richer entry (it carries VRAM) and a machine
    // without it still sees its card instead of an empty picker.
    let have_rocm = !amd.is_empty();
    gpus.extend(amd);
    gpus.extend(detect_other_via_lspci(have_rocm, have_nvidia));
    gpus.extend(detect_other_on_windows(have_rocm));
    gpus.extend(detect_macos());
    // The HIP SDK answers LAST and never suppresses a probe, which is the whole
    // difference to `have_rocm` above. rocm-smi is a full replacement for the
    // fallbacks (it carries VRAM); hipinfo is not (ROCm #5105), so it enriches
    // the entries the registry already measured instead of replacing them, and
    // only appends a card nobody else saw.
    apply_rocm_facts(&mut gpus, detect_rocm_facts().as_ref());
    Ok(gpus)
}

/// One MiB, because every vendor tool on this planet reports in MiB and every
/// caller downstream wants bytes.
const MIB: u64 = 1024 * 1024;

/// What the engine start is allowed to assume about graphics memory.
#[derive(Debug, Clone, PartialEq)]
pub struct VramReading {
    /// Bytes. FREE memory where a probe could measure it, the card's total
    /// where it could not. The difference matters to the reader of the log
    /// line, which is why it is carried rather than flattened away.
    pub bytes: u64,
    /// True when `bytes` is free memory rather than the card's total.
    pub free: bool,
    /// The probe that produced the number, for the log line.
    pub source: &'static str,
    /// The card's whole memory in bytes, when the probe that measured free
    /// memory said it too. With it, what other programs hold can be worked
    /// out (`vram_room::held_by_others`).
    pub total: Option<u64>,
    /// How many graphics devices the reading covers. One for a single card;
    /// more when a start may offload to every device of a multi-GPU system.
    /// `vram_plan::Budget` keeps the driver's reserve per device, not once
    /// for all of them.
    pub devices: u32,
}

/// `nvidia-smi --query-gpu=memory.free,memory.total --format=csv,noheader,nounits`
/// writes one line per card: `7423, 8188`. Returns (free, total) in MiB of the
/// card with the largest total, or `None` when no line parses.
///
/// Largest, not first, and not the sum: it mirrors what the rest of the app
/// already reports as "your VRAM" (`getMaxVramGb` in src/lib/hardware.ts).
/// A start that may use every card does not plan against this reading: it
/// sums the engine's own device list (`gpu_roles::summed_engine_reading`,
/// GH #297). This stays the cautious single-card reading for the tray and for
/// a start whose device list could not be read.
pub(crate) fn parse_nvidia_memory(raw: &str) -> Option<(u64, u64)> {
    raw.lines()
        .filter_map(|line| {
            let mut parts = line.split(',').map(|s| s.trim());
            let free: u64 = parts.next()?.parse().ok()?;
            let total: u64 = parts.next()?.parse().ok()?;
            // A card that reports zero total has not been measured, it has
            // been guessed at by a driver that is not answering properly.
            (total > 0 && free <= total).then_some((free, total))
        })
        .max_by_key(|(_, total)| *total)
}

/// How much graphics memory the engine start may plan with, or `None` when
/// nothing on this machine measured a card.
///
/// `None` is a real answer and the callers must keep their old behaviour on
/// it. Two kinds of machine land there on purpose:
///
///   * Apple. `detect_macos` reports no size because there is no separate
///     card to size: the weights sit in the same memory either way, and the
///     Metal backend does its own accounting.
///   * Anything whose vendor tools are missing or wedged.
///
/// Cost: `nvidia-smi` answers in milliseconds and fails instantly when it is
/// not installed, so the common case is cheap. The fallback is the app's full
/// `detect_gpus` sweep, which is bounded at five seconds per probe; it runs
/// only on machines without NVIDIA, and only once per engine start.
pub fn engine_vram_reading() -> Option<VramReading> {
    if let Some(free) = measured_free_reading() {
        return Some(free);
    }
    let biggest = detect_gpus().ok()?.into_iter().filter_map(|g| g.memory_mib).max()?;
    Some(VramReading { bytes: biggest * MIB, free: false, source: "detect_gpus", total: Some(biggest * MIB), devices: 1 })
}

/// The half of `engine_vram_reading` that measures FREE memory, and nothing
/// when no probe can: `nvidia-smi`, which answers in milliseconds and fails
/// at once where it is not installed. For a caller that reads often
/// (`vram_room::make_room` waits on it) and has no use for a card's total,
/// which costs the full `detect_gpus` sweep and does not move.
pub fn measured_free_reading() -> Option<VramReading> {
    // Free, not total: a desktop compositor, a browser and whatever the Create
    // tab just rendered are all holding pages this engine cannot have. Total
    // would plan with memory that is not there. The total half of the reading
    // is only there so `parse_nvidia_memory` can throw out a card whose driver
    // answers nonsense, and so what other programs hold can be worked out.
    let (free, total) = run_cmd(
        "nvidia-smi",
        &["--query-gpu=memory.free,memory.total", "--format=csv,noheader,nounits"],
    )
    .as_deref()
    .and_then(parse_nvidia_memory)?;
    Some(VramReading { bytes: free * MIB, free: true, source: "nvidia-smi", total: Some(total * MIB), devices: 1 })
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct GpuSelection {
    /// Vendor whose env-var family to set ("nvidia" | "amd" | "intel" | "auto").
    /// "auto" leaves env-vars unset and lets the runtime pick its default.
    pub vendor: String,
    /// Zero-based, vendor-scoped indices of the GPUs to expose. Empty list
    /// means "all available" (env-var unset).
    pub indices: Vec<u32>,
}

#[tauri::command]
pub fn set_gpu_selection(state: State<'_, AppState>, selection: GpuSelection) -> Result<(), String> {
    {
        let mut sel = state.gpu_selection.lock().map_err(|e| e.to_string())?;
        *sel = selection.clone();
    }
    // 3.1.0: kept across a restart, so the boot starts of ComfyUI and Ollama
    // have it before the frontend is up (gpu_roles.rs, "The picks across a
    // restart").
    crate::commands::gpu_roles::persist_pick(crate::commands::gpu_roles::CONFIG_KEY_SELECTION, &selection);
    Ok(())
}

#[tauri::command]
pub fn get_gpu_selection(state: State<'_, AppState>) -> Result<GpuSelection, String> {
    let sel = state.gpu_selection.lock().map_err(|e| e.to_string())?;
    Ok(sel.clone())
}

/// Apply the persisted GPU selection to a Command's env, ahead of `.spawn()`.
/// No-op when vendor is "auto" or indices are empty — the runtime falls back
/// to driver-decided device order, which is the previous (pre-v2.5.0)
/// behaviour.
pub fn apply_gpu_env(cmd: &mut Command, selection: &GpuSelection) {
    if selection.indices.is_empty() { return }
    let csv: String = selection.indices.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",");
    match selection.vendor.as_str() {
        // Trainer Nachbesserung Runde 2 (bau/review-trainer.md): the same
        // ordering gap as trainer.rs::pin_trainer_gpu. Without
        // CUDA_DEVICE_ORDER=PCI_BUS_ID, CUDA's own FASTEST_FIRST default can
        // read this index against a different physical card than
        // nvidia-smi's PCI-order list promised for Ollama and ComfyUI.
        //
        // GPU-UUID Nachzug (review 2026-09-18 Runde 2 "UUID statt Index"):
        // re-detecting here and preferring `cuda_visible_devices_value`'s
        // UUID form over the bare index closes the same ordering class of
        // bug PCI_BUS_ID only mitigates, for Ollama/ComfyUI too, not just
        // the trainer. `CUDA_DEVICE_ORDER` stays set unconditionally as the
        // fallback net for whichever index this could not resolve to a UUID
        // (no NVIDIA card detected here at all -- e.g. AMD/Intel-only box,
        // an old driver, or a MIG-enabled card falls back to its index).
        //
        // BLOCKER fix (review-w2rust.md B2): this used to call `detect_gpus()`,
        // the FULL cross-vendor sweep (nvidia-smi twice, rocm-smi, lspci, on
        // Windows a registry walk plus wmic, plus hipinfo), every single
        // Ollama/ComfyUI/engine start on a box with an NVIDIA card pinned,
        // each probe individually bounded at 5s. `detect_nvidia()` alone is
        // the only probe this branch can ever use (the filter right below
        // discarded every other vendor anyway), so calling it directly skips
        // four probes this branch never needed engaging in the first place.
        "nvidia" => {
            let nvidia: Vec<DetectedGpu> = detect_nvidia();
            let value = cuda_visible_devices_value(&selection.indices, &nvidia);
            cmd.env("CUDA_DEVICE_ORDER", "PCI_BUS_ID");
            cmd.env("CUDA_VISIBLE_DEVICES", &value);
        }
        "amd" => {
            // HIP_VISIBLE_DEVICES is the official ROCm name; ROCR_VISIBLE_DEVICES
            // is the lower-level Runtime equivalent that some older builds
            // honour. Setting both is harmless.
            cmd.env("HIP_VISIBLE_DEVICES", &csv);
            cmd.env("ROCR_VISIBLE_DEVICES", &csv);
        }
        "intel" => {
            // SYCL / oneAPI selector. Format: "level_zero:0,1" or "opencl:0".
            // We default to level_zero which is what Intel's IPEX-LLM uses.
            let sycl: String = selection.indices.iter().map(|i| format!("level_zero:{}", i)).collect::<Vec<_>>().join(",");
            cmd.env("ONEAPI_DEVICE_SELECTOR", &sycl);
        }
        _ => {} // auto / unknown — leave env untouched
    }
}

impl Default for GpuSelection {
    fn default() -> Self {
        GpuSelection { vendor: "auto".into(), indices: vec![] }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Fund 3: a Mac reported no memory at all, so the onboarding could not
    /// tell a 64 GB machine from an 8 GB one.
    #[test]
    fn a_mac_reports_its_shared_memory_and_no_card_memory() {
        let mac = apple_entry("Apple M2 Pro".into(), 32 * 1024 * 1024 * 1024);
        assert_eq!(mac.shared_memory_mib, Some(32 * 1024));
        assert_eq!(mac.vendor, "apple");
        // The engine start reads `memory_mib` as a card it may fill.
        assert_eq!(mac.memory_mib, None);
        let json = serde_json::to_value(&mac).expect("serializes");
        assert_eq!(json["shared_memory_mib"], 32 * 1024);
        assert!(json["memory_mib"].is_null());
    }

    #[test]
    fn an_unmeasured_mac_reports_no_shared_memory() {
        assert_eq!(apple_entry("Apple GPU".into(), 0).shared_memory_mib, None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn this_mac_is_detected_with_its_memory() {
        let found = detect_macos();
        assert_eq!(found.len(), 1);
        assert!(found[0].shared_memory_mib.is_some_and(|m| m >= 4096), "{found:?}");
        assert!(engine_vram_reading().is_none(), "the engine must still see no card on a Mac");
    }

    #[test]
    fn the_engine_reads_free_memory_off_the_biggest_card() {
        // Two cards, the second one larger and busier. The plan has to be
        // made against what is free on the card it would actually use.
        let raw = "7423, 8188\n2100, 24564\n";
        assert_eq!(parse_nvidia_memory(raw), Some((2100, 24564)));
        assert_eq!(parse_nvidia_memory("7423, 8188"), Some((7423, 8188)));
    }

    #[test]
    fn a_driver_that_answers_nonsense_measures_nothing() {
        // Every one of these used to be a number the engine would have
        // planned with. A zero total is a driver that is not answering, and
        // free above total is not a reading either.
        for raw in ["", "N/A, N/A", "0, 0", "8188", "9000, 8188", "[Not Supported]"] {
            assert_eq!(parse_nvidia_memory(raw), None, "{raw:?}");
        }
        // One unreadable line does not throw away the readable one next to it.
        assert_eq!(parse_nvidia_memory("N/A, N/A\n7423, 8188"), Some((7423, 8188)));
    }

    /// Real `reg query … /s /v DriverDesc` shape from a two-GPU box: an Arc Pro
    /// alongside a Radeon (a user's machine, Discord 2026-07-28).
    const DRIVER_DESC_OUT: &str = r"
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0000
    DriverDesc    REG_SZ    Intel(R) Arc(TM) Pro B60 Graphics

HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0001
    DriverDesc    REG_SZ    AMD Radeon RX 6800 XT

End of search: 2 match(es) found.
";

    /// 0x600000000 = 24 GiB, 0x400000000 = 16 GiB.
    const QW_MEMORY_OUT: &str = r"
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0000
    HardwareInformation.qwMemorySize    REG_QWORD    0x600000000

HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0001
    HardwareInformation.qwMemorySize    REG_QWORD    0x400000000

End of search: 2 match(es) found.
";

    #[test]
    fn parse_reg_query_pairs_each_subkey_with_its_value() {
        let got = parse_reg_query(DRIVER_DESC_OUT, "DriverDesc");
        assert_eq!(
            got,
            vec![
                ("0000".to_string(), "Intel(R) Arc(TM) Pro B60 Graphics".to_string()),
                ("0001".to_string(), "AMD Radeon RX 6800 XT".to_string()),
            ]
        );
    }

    #[test]
    fn parse_reg_query_ignores_the_trailing_summary_line() {
        // "End of search: …" sits at column 0 but is not a key, so it must not
        // become one and swallow the next value.
        let got = parse_reg_query(DRIVER_DESC_OUT, "DriverDesc");
        assert!(got.iter().all(|(k, _)| k == "0000" || k == "0001"));
    }

    #[test]
    fn parse_reg_query_skips_other_value_names() {
        assert!(parse_reg_query(DRIVER_DESC_OUT, "HardwareInformation.qwMemorySize").is_empty());
    }

    // ── Runde 20: the two registry holes from the AMD deep-dive ───────────

    /// The branch as it really looks. MEASURED on the Windows box on
    /// 2026-08-31: `reg query <CLASS> /s` returns 27 keys and exactly one of
    /// them is an adapter; the rest is `<CLASS>\Configuration` with its subtree
    /// and `<CLASS>\Properties`. The `DriverDesc` values sitting inside the
    /// Configuration subtree here are the constructed worst case, not a
    /// measured one: `/v DriverDesc` keeps that subtree out only as long as
    /// nothing in it carries that value, which is likely but not a rule.
    const NOISY_DRIVER_DESC_OUT: &str = r"
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0000
    DriverDesc    REG_SZ    AMD Radeon RX 7900 XTX

HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\Configuration\AMD_RADEON_RX_7900_XTX\00\00\Control\Video\{9f7f7c19-1111-2222-3333-444444444444}\Video
    DriverDesc    REG_SZ    Configuration subtree, not an adapter

HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\Configuration\AMD_RADEON_RX_7900_XTX\00\00\Services\amdkmdap\Video
    DriverDesc    REG_SZ    Services subtree, not an adapter either

End of search: 3 match(es) found.
";

    #[test]
    fn only_a_four_digit_subkey_under_the_class_guid_counts_as_an_adapter() {
        let got = parse_reg_query(NOISY_DRIVER_DESC_OUT, "DriverDesc");
        assert_eq!(got, vec![("0000".to_string(), "AMD Radeon RX 7900 XTX".to_string())]);

        // NEGATIVE CONTROL, backwards: the rule this replaced was "leaf name of
        // any line starting with HKEY_". Run it over the same text and the box
        // grows two cards it does not have.
        let old_rule: Vec<String> = NOISY_DRIVER_DESC_OUT
            .lines()
            .filter(|l| l.starts_with("HKEY_"))
            .filter_map(|l| l.rsplit('\\').next().map(|s| s.to_string()))
            .collect();
        assert_eq!(old_rule.len(), 3, "the old rule took every key line: {old_rule:?}");
        assert!(old_rule.contains(&"Video".to_string()), "{old_rule:?}");
    }

    #[test]
    fn the_subkey_rule_takes_the_numbered_keys_and_nothing_around_them() {
        let base = r"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";
        assert_eq!(adapter_subkey(&format!(r"{base}\0000")), Some("0000"));
        assert_eq!(adapter_subkey(&format!(r"{base}\0013")), Some("0013"));
        // Case: reg.exe is not required to echo the GUID in lowercase.
        let shouting = format!(r"{}\0001", base.to_ascii_uppercase());
        assert_eq!(adapter_subkey(&shouting), Some("0001"));
        // Everything the branch carries besides adapters.
        assert_eq!(adapter_subkey(&format!(r"{base}\Configuration")), None);
        assert_eq!(adapter_subkey(&format!(r"{base}\Properties")), None);
        assert_eq!(adapter_subkey(&format!(r"{base}\Configuration\X\00\00\Video")), None);
        assert_eq!(adapter_subkey(&format!(r"{base}\0000\Session\vbios")), None);
        assert_eq!(adapter_subkey(&format!(r"{base}\000")), None);
        assert_eq!(adapter_subkey(&format!(r"{base}\00001")), None);
        assert_eq!(adapter_subkey(&format!(r"{base}\00a0")), None);
        assert_eq!(adapter_subkey(base), None);
        // A different device class entirely, in case a query is ever widened.
        assert_eq!(
            adapter_subkey(r"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e972-e325-11ce-bfc1-08002be10318}\0000"),
            None,
        );
        assert_eq!(adapter_subkey("End of search: 3 match(es) found."), None);
    }

    #[test]
    fn an_entry_with_no_sign_of_present_hardware_sorts_behind_one_that_has_it() {
        // 0000 is the leftover of a card that is no longer in the box: the
        // subkey and its DriverDesc survive removal, and the size query has
        // nothing for it. 0001 is the card that is actually installed. 0002 is
        // the Microsoft basic display driver, which the deep-dive measured out
        // of C:\Windows\INF\display.inf.
        let names = vec![
            ("0000".to_string(), "AMD Radeon RX 6800 XT".to_string()),
            ("0001".to_string(), "AMD Radeon RX 9070 XT".to_string()),
            ("0002".to_string(), "Microsoft Basic Display Adapter".to_string()),
        ];
        let sizes = vec![("0001".to_string(), "0x400000000".to_string())];
        let found = detect_other_via_registry_from(&names, &sizes, false);

        // The card with evidence leads its vendor, so index 0 and the first row
        // in the picker are the one we can show a measurement for.
        assert_eq!(found[0].name, "AMD Radeon RX 9070 XT");
        assert_eq!((found[0].index, found[0].memory_mib), (0, Some(16384)));
        assert_eq!(found[1].name, "AMD Radeon RX 6800 XT");
        assert_eq!((found[1].index, found[1].memory_mib), (1, None));

        // NEGATIVE CONTROL, backwards: registry order alone put the leftover
        // first, which is what HIP_VISIBLE_DEVICES=0 would then have named.
        assert_ne!(found[0].name, names[0].1, "still ranking by subkey number");

        // The ranking demotes, it never deletes: an integrated card has no
        // qwMemorySize either and has to stay in the list.
        assert_eq!(found.len(), 3, "{found:?}");
        // And the basic display driver stays "unknown" instead of being talked
        // into a vendor, because without a vendor driver ROCm cannot run anyway.
        assert_eq!(found[2].vendor, "unknown");
        assert_eq!(found[2].index, 0, "vendors are counted separately");
    }

    #[test]
    fn parse_reg_hex_reads_qword_payloads() {
        assert_eq!(parse_reg_hex("0x600000000"), Some(25_769_803_776));
        assert_eq!(parse_reg_hex("  0x400000000 "), Some(17_179_869_184));
        assert_eq!(parse_reg_hex("24 GB"), None);
    }

    /// The bug: WMI's uint32 AdapterRAM reported 2 GB for a 24 GB Arc Pro B60.
    /// The registry qword has the real number, and the registry probe reads it
    /// off the same subkey the name came from.
    #[test]
    fn the_registry_reports_the_true_size_of_a_card_larger_than_uint32() {
        let names = parse_reg_query(DRIVER_DESC_OUT, "DriverDesc");
        let sizes = parse_reg_query(QW_MEMORY_OUT, "HardwareInformation.qwMemorySize");
        let found = detect_other_via_registry_from(&names, &sizes, false);
        let sized: Vec<(String, Option<u64>)> =
            found.iter().map(|g| (g.name.clone(), g.memory_mib)).collect();
        assert_eq!(
            sized,
            vec![
                ("Intel(R) Arc(TM) Pro B60 Graphics".to_string(), Some(24576)),
                ("AMD Radeon RX 6800 XT".to_string(), Some(16384)),
            ]
        );
        // NEGATIVE CONTROL: wmic's own number for that card. Anything that
        // rounds a 24 GB card down to 2 GB must not be what the picker shows.
        assert_ne!(sized[0].1, Some(2048));
    }

    #[test]
    fn the_registry_leaves_the_size_open_when_there_is_none_to_read() {
        let names = vec![
            ("0000".to_string(), "Intel(R) Arc(TM) Pro B60 Graphics".to_string()),
            ("0001".to_string(), "Microsoft Basic Display Adapter".to_string()),
            ("0002".to_string(), "Some Virtual Adapter".to_string()),
        ];
        let sizes = vec![
            ("0000".to_string(), "0x600000000".to_string()),
            ("0002".to_string(), "0x0".to_string()),
        ];
        let found = detect_other_via_registry_from(&names, &sizes, false);
        // A missing or zero qword means "size unknown", never a made-up number:
        // the app sizes models against this.
        assert_eq!(found[0].memory_mib, Some(24576));
        assert_eq!(found[1].memory_mib, None);
        assert_eq!(found[2].memory_mib, None);
    }

    #[test]
    fn apply_gpu_env_sets_cuda_for_nvidia() {
        let sel = GpuSelection { vendor: "nvidia".into(), indices: vec![1, 2] };
        let mut cmd = Command::new("echo");
        apply_gpu_env(&mut cmd, &sel);
        // We can inspect envs via get_envs (Rust 1.69+).
        let has_cuda = cmd.get_envs().any(|(k, v)| k == "CUDA_VISIBLE_DEVICES" && v.map(|s| s == "1,2").unwrap_or(false));
        assert!(has_cuda, "CUDA_VISIBLE_DEVICES should be set to 1,2");
        // Trainer Nachbesserung Runde 2: without this, CUDA's own
        // FASTEST_FIRST default can disagree with nvidia-smi's PCI-order
        // index, and Ollama/ComfyUI would pin the wrong physical card.
        let has_order = cmd.get_envs().any(|(k, v)| k == "CUDA_DEVICE_ORDER" && v.map(|s| s == "PCI_BUS_ID").unwrap_or(false));
        assert!(has_order, "CUDA_DEVICE_ORDER should be set to PCI_BUS_ID");
    }

    /// BLOCKER fix B2 (review-w2rust.md): `apply_gpu_env`'s nvidia arm can now
    /// shell out to nvidia-smi, so every one of its four call sites
    /// (process.rs::start_ollama/set_ollama_gpu... , engine.rs) must clone
    /// the selection out of `state.gpu_selection` and drop that mutex BEFORE
    /// calling it, never hold the guard across the call -- holding it would
    /// freeze `set_gpu_selection`/`get_gpu_selection` (same mutex, the
    /// Hardware tab) for however long the subprocess I/O takes. Read as
    /// source, the same structural-guard style `os_error::drift_guard`
    /// already uses in this crate, because the property under test is "what
    /// shape is the call site", not a return value.
    #[test]
    fn gpu_selection_lock_is_never_held_across_apply_gpu_env() {
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        // 3.0.8 (A2): the spawn sites ask gpu_roles.rs for the selection of
        // their service, and the clone-then-drop read moved in there with it.
        for rel in ["src/commands/process.rs", "src/commands/engine.rs"] {
            let path = manifest.join(rel);
            let src = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {rel}: {e}"));
            assert!(
                !src.contains("if let Ok(sel) = state.gpu_selection.lock() {"),
                "{rel} still has the old lock-wraps-apply_gpu_env shape (the MutexGuard \
                 was alive for the whole call, including any nvidia-smi I/O inside it)"
            );
            // 3.1.0: process.rs reads it through gpu_roles::apply_role_env,
            // which calls effective_selection (checked below).
            assert!(
                src.contains("gpu_roles::effective_selection(state,") || src.contains("gpu_roles::apply_role_env(state,"),
                "{rel} has no call site that reads the selection through gpu_roles::effective_selection"
            );
        }
        let roles = std::fs::read_to_string(manifest.join("src/commands/gpu_roles.rs")).expect("read gpu_roles.rs");
        let body = roles.split("pub fn effective_selection(").nth(1).expect("effective_selection in gpu_roles.rs");
        let body = &body[..body.find("\n}\n").expect("end of effective_selection")];
        assert!(body.contains("state.gpu_selection.lock().ok().map(|s| s.clone())"), "the selection is not cloned out of its lock");
        assert!(body.contains("state.gpu_roles.lock().ok().map(|r| r.clone())"), "the roles are not cloned out of their lock");
        assert!(!body.contains("apply_gpu_env"), "effective_selection must not forward while it holds a lock");
        let helper = roles.split("pub fn apply_role_env(").nth(1).expect("apply_role_env in gpu_roles.rs");
        let helper = &helper[..helper.find("\n}\n").expect("end of apply_role_env")];
        assert!(helper.contains("effective_selection(state, role)") && !helper.contains(".lock()"), "apply_role_env must read through effective_selection and hold no lock");
    }

    #[test]
    fn apply_gpu_env_sets_hip_and_rocr_for_amd() {
        let sel = GpuSelection { vendor: "amd".into(), indices: vec![0] };
        let mut cmd = Command::new("echo");
        apply_gpu_env(&mut cmd, &sel);
        let hip = cmd.get_envs().any(|(k, v)| k == "HIP_VISIBLE_DEVICES" && v.map(|s| s == "0").unwrap_or(false));
        let rocr = cmd.get_envs().any(|(k, v)| k == "ROCR_VISIBLE_DEVICES" && v.map(|s| s == "0").unwrap_or(false));
        assert!(hip, "HIP_VISIBLE_DEVICES should be set");
        assert!(rocr, "ROCR_VISIBLE_DEVICES should be set");
    }

    // ── GPU-UUID Nachzug: parse_nvidia_uuid_csv, mocked nvidia-smi output ────

    #[test]
    fn uuid_csv_parses_a_normal_two_card_line() {
        let raw = "0, GPU-aaaaaaaa-0000-0000-0000-000000000000, Disabled\n\
                    1, GPU-bbbbbbbb-0000-0000-0000-000000000000, Disabled\n";
        let by_index = parse_nvidia_uuid_csv(raw);
        assert_eq!(by_index.get(&0).map(|i| i.uuid.as_str()), Some("GPU-aaaaaaaa-0000-0000-0000-000000000000"));
        assert_eq!(by_index.get(&1).map(|i| i.uuid.as_str()), Some("GPU-bbbbbbbb-0000-0000-0000-000000000000"));
        assert!(!by_index[&0].mig_enabled);
    }

    #[test]
    fn uuid_csv_tolerates_an_old_driver_with_no_mig_column() {
        // Pre-MIG nvidia-smi builds never had a `mig.mode.current` field.
        let raw = "0, GPU-cccccccc-0000-0000-0000-000000000000\n";
        let by_index = parse_nvidia_uuid_csv(raw);
        assert_eq!(by_index.get(&0).map(|i| i.uuid.as_str()), Some("GPU-cccccccc-0000-0000-0000-000000000000"));
        assert!(!by_index[&0].mig_enabled, "missing column must default to false, not panic");
    }

    #[test]
    fn uuid_csv_marks_a_mig_enabled_card() {
        let raw = "0, GPU-dddddddd-0000-0000-0000-000000000000, Enabled\n";
        let by_index = parse_nvidia_uuid_csv(raw);
        assert!(by_index[&0].mig_enabled);
    }

    #[test]
    fn uuid_csv_skips_an_unsupported_or_blank_uuid() {
        let raw = "0, N/A, Disabled\n1, , Disabled\n2, [Unknown Error], Disabled\n";
        let by_index = parse_nvidia_uuid_csv(raw);
        assert!(by_index.is_empty(), "N/A / blank / non-GPU- uuid must never be stored: {by_index:?}");
    }

    // ── GPU-UUID Nachzug: cuda_visible_devices_value ─────────────────────────

    fn nvidia_card(index: u32, uuid: Option<&str>) -> DetectedGpu {
        DetectedGpu {
            index,
            vendor: "nvidia".into(),
            name: format!("card {index}"),
            memory_mib: Some(8192),
            source: "nvidia-smi".into(),
            note: None,
            note_severity: None,
            arch: None,
            uuid: uuid.map(|u| u.to_string()),
            shared_memory_mib: None,
        }
    }

    #[test]
    fn cuda_value_prefers_uuid_over_index_when_known() {
        let nvidia = vec![
            nvidia_card(0, Some("GPU-aaaa")),
            nvidia_card(1, Some("GPU-bbbb")),
        ];
        assert_eq!(cuda_visible_devices_value(&[0, 1], &nvidia), "GPU-aaaa,GPU-bbbb");
    }

    /// The two-card, swapped-order case the review named explicitly:
    /// nvidia-smi's list order (here, the slice `nvidia` is built in) must
    /// not matter -- only the `index` field decides which card an entry in
    /// `indices` names, so a selection or a detection sweep that returns
    /// its cards in a different order than they were requested still maps
    /// each index to ITS OWN uuid, never its neighbour's.
    #[test]
    fn cuda_value_maps_by_index_not_by_list_position_when_order_is_swapped() {
        // Detection lists card 1 BEFORE card 0 -- e.g. FASTEST_FIRST changed
        // nvidia-smi's own enumeration on this box, or the two GPUs were
        // hot-plugged in the other order.
        let nvidia = vec![
            nvidia_card(1, Some("GPU-bbbb")),
            nvidia_card(0, Some("GPU-aaaa")),
        ];
        // The selection still asks for [0, 1] in THAT order.
        assert_eq!(
            cuda_visible_devices_value(&[0, 1], &nvidia),
            "GPU-aaaa,GPU-bbbb",
            "index 0 must resolve to card 0's own uuid regardless of list position"
        );
    }

    /// BLOCKER fix B1 (review-w2rust.md): a MIXED list ("GPU-aaaa,1") is
    /// nowhere documented as accepted and can defeat the MIG safeguard, so
    /// one card missing its uuid must fall the WHOLE list back to plain
    /// indices, not just that one card's entry. This replaces the earlier
    /// version of this test, which asserted the mixed output as correct.
    #[test]
    fn cuda_value_falls_back_the_whole_list_to_indices_when_any_uuid_is_unknown() {
        // Card 1 has no uuid (old driver, or excluded as MIG-enabled) --
        // card 0 does NOT get to keep its uuid either.
        let nvidia = vec![nvidia_card(0, Some("GPU-aaaa")), nvidia_card(1, None)];
        assert_eq!(cuda_visible_devices_value(&[0, 1], &nvidia), "0,1");
    }

    /// Negative control for B1: even with three requested cards where only
    /// the middle one lacks a uuid, no partial-uuid list is ever produced.
    #[test]
    fn cuda_value_never_mixes_uuids_and_indices_in_one_list() {
        let nvidia = vec![
            nvidia_card(0, Some("GPU-aaaa")),
            nvidia_card(1, None),
            nvidia_card(2, Some("GPU-cccc")),
        ];
        let value = cuda_visible_devices_value(&[0, 1, 2], &nvidia);
        assert_eq!(value, "0,1,2", "one missing uuid must drop the OTHERS too, not just its own entry");
        let has_uuid_token = value.split(',').any(|tok| tok.starts_with("GPU-"));
        let has_bare_index = value.split(',').any(|tok| tok.parse::<u32>().is_ok());
        assert!(
            !(has_uuid_token && has_bare_index),
            "a CUDA_VISIBLE_DEVICES value must never mix uuid and index tokens: {value:?}"
        );
    }

    #[test]
    fn cuda_value_falls_back_to_index_when_the_card_is_not_detected_at_all() {
        // Empty nvidia list: no nvidia-smi, or a non-NVIDIA box. Must behave
        // exactly like the pre-UUID code, a bare index CSV.
        assert_eq!(cuda_visible_devices_value(&[0, 2], &[]), "0,2");
    }

    #[test]
    fn apply_gpu_env_sets_oneapi_for_intel() {
        let sel = GpuSelection { vendor: "intel".into(), indices: vec![0, 1] };
        let mut cmd = Command::new("echo");
        apply_gpu_env(&mut cmd, &sel);
        let sycl = cmd.get_envs().any(|(k, v)| k == "ONEAPI_DEVICE_SELECTOR" && v.map(|s| s == "level_zero:0,level_zero:1").unwrap_or(false));
        assert!(sycl, "ONEAPI_DEVICE_SELECTOR should be set to level_zero:0,level_zero:1");
    }


    // ── AMD Instinct auf echter Hardware (MI325X,
    // 2026-09-03) ────────────────────────────────────────────────────────
    //
    // Alles hier ist abgeschrieben, nicht ausgedacht: `lspci -nn`, die
    // Kopfzeile von rocm-smi und die Zahl aus mem_info_vram_total stammen von
    // einer laufenden Karte. Eine Rechenkarte meldet sich der PCI-Klasse nach
    // NICHT als Grafik, und rocm-smi nennt seine Spalten anders als die
    // Fassung, gegen die dieser Auswerter geschrieben wurde. Beides faellt auf
    // keiner Baumaschine auf, weil auf keiner eine AMD-Karte steckt.

    /// Die Karte, so wie `lspci -nn` sie druckt. Klasse 1200, nicht 0300.
    const LSPCI_INSTINCT: &str = "83:00.0 Processing accelerators [1200]: Advanced Micro Devices, Inc. [AMD/ATI] Device [1002:74b9]";

    /// Was `rocm-smi --showid --showproductname --showmeminfo vram --csv` auf
    /// ROCm 7.2 wirklich nach stdout schreibt. Die Warnung ueber den
    /// Stromsparzustand geht nach stderr und kommt hier gar nicht erst an.
    const ROCM_SMI_INSTINCT: &str = "\
device,Device Name,Device ID,Device Rev,Subsystem ID,GUID,VRAM Total Memory (B),VRAM Total Used Memory (B),Card Series,Card Model,Card Vendor,Card SKU,Node ID,GFX Version
card0,AMD Instinct Mi325X VF,0x74b9,0x00,0x74a5,43855,274542362624,299687936,AMD Instinct Mi325X VF,0x74b9,Advanced Micro Devices Inc. [AMD/ATI],M3250101,1,gfx942
";

    #[test]
    fn a_compute_card_is_a_gpu_even_though_pci_calls_it_something_else() {
        // NEGATIVE CONTROL: die alte Regel. Sie sucht drei Woerter, und keins
        // davon steht in der Zeile, also war die Karte fuer LU nicht da.
        let lower = LSPCI_INSTINCT.to_lowercase();
        assert!(!lower.contains("vga"));
        assert!(!lower.contains("3d controller"));
        assert!(!lower.contains("display controller"));

        let sysfs = vec![SysfsDrmCard {
            pci_address: "0000:83:00.0".into(),
            vendor_id: Some("0x1002".into()),
            device_id: None,
            vram_total: Some("274542362624".into()),
        }];
        let gpus = detect_other_via_lspci_from(LSPCI_INSTINCT, false, &sysfs);
        assert_eq!(gpus.len(), 1, "die Rechenkarte muss durchkommen: {gpus:?}");
        assert_eq!(gpus[0].vendor, "amd");
        assert_eq!(gpus[0].memory_mib, Some(261824), "255 GiB aus dem sysfs");
        assert_eq!(gpus[0].source, "sysfs");
    }

    #[test]
    fn rocm_smi_names_the_card_and_its_gfx_target() {
        // NEGATIVE CONTROL: die alte Namensregel sucht eine Spalte mit
        // "product" darin. In dieser Kopfzeile steht keine, also hiess die
        // Karte im Auswahlfeld "AMD GPU" statt bei ihrem Namen.
        let header = ROCM_SMI_INSTINCT.lines().next().unwrap();
        assert!(
            !header.to_lowercase().split(',').any(|c| c.contains("product")),
            "sonst greift die alte Regel doch und der Test beweist nichts"
        );

        let gpus = parse_rocm_smi_csv(ROCM_SMI_INSTINCT);
        assert_eq!(gpus.len(), 1, "eine Karte, nicht eine je Zeile: {gpus:?}");
        assert_eq!(gpus[0].index, 0);
        assert_eq!(gpus[0].name, "AMD Instinct Mi325X VF");
        assert_eq!(gpus[0].memory_mib, Some(261824));
        assert_eq!(gpus[0].source, "rocm-smi");
        // rocm-smi druckt das gfx-Ziel selbst. Es zu ignorieren und danach zu
        // sagen, man kenne es nicht, ist genau der Satz, den ein Nutzer las.
        assert_eq!(gpus[0].arch.as_deref(), Some("gfx942"));
    }

    #[test]
    fn the_used_column_is_never_mistaken_for_the_total() {
        // Dieselben Spalten, umgedreht. "VRAM Total Used Memory" enthaelt
        // ebenfalls "vram" und "total", und wer die erste Spalte nimmt, die
        // beides enthaelt, meldet auf dieser Fassung 285 MiB statt 255 GiB.
        let umgedreht = "\
device,VRAM Total Used Memory (B),VRAM Total Memory (B),Card Series,GFX Version
card0,299687936,274542362624,AMD Instinct Mi325X VF,gfx942
";
        let gpus = parse_rocm_smi_csv(umgedreht);
        assert_eq!(gpus.len(), 1);
        assert_eq!(gpus[0].memory_mib, Some(261824), "belegt ist nicht gesamt");
    }

    #[test]
    fn an_output_without_a_header_invents_no_cards() {
        // Aeltere rocm-smi kennen --csv nicht und drucken Bloecke. Die erste
        // Zeile wurde dann als Kopfzeile verbraucht und jede weitere als
        // Karte, also stand im Auswahlfeld eine Reihe namenloser "AMD GPU"
        // ohne Groesse. Lieber gar nichts melden, dann greift der
        // lspci-Rueckfall und die echte Karte kommt darueber herein.
        let block = "\
GPU[0] : Product Name: AMD Radeon RX 6800 XT
GPU[0] : Memory: 16368 MiB
";
        assert!(parse_rocm_smi_csv(block).is_empty(), "kein CSV, keine Karten");
        assert!(parse_rocm_smi_csv("").is_empty());
    }

    // ── AMD without ROCm tools (a user forum help-image-gen, a user Win11 +
    // ZLUDA, a user asking before buying a 9060 XT) ────────────────
    //
    // a user's RX 9070 XT was reported correctly by his system and did not
    // appear in LU's picker at all, so he spent days rebuilding his install
    // chasing a driver problem that was not there. rocm-smi is not part of the
    // AMD driver; it ships with the ROCm dev packages, which nobody running a
    // prebuilt ROCm Ollama or a ZLUDA ComfyUI has a reason to install.

    /// a user's card, in the exact shape `lspci -nn` prints it.
    const LSPCI_AMD: &str = "03:00.0 VGA compatible controller [0300]: Advanced Micro Devices, Inc. [AMD/ATI] Navi 48 [Radeon RX 9070 XT] [1002:7550] (rev c0)";
    const LSPCI_INTEL: &str = "00:02.0 VGA compatible controller [0300]: Intel Corporation AlderLake-S GT1 [Intel UHD Graphics 770] [8086:4680]";
    const LSPCI_NVIDIA: &str = "01:00.0 VGA compatible controller [0300]: NVIDIA Corporation GA104 [GeForce RTX 3060] [10de:2487] (rev a1)";

    #[test]
    fn the_card_gets_its_marketing_name_not_the_pci_id() {
        use super::lspci_device_name;
        // NEGATIVE CONTROL: the old expression, which was fine while only
        // Intel reached this branch and is nonsense for anything else.
        let old_rule = LSPCI_AMD.split(':').next_back().unwrap();
        assert_eq!(old_rule.trim(), "7550] (rev c0)");

        assert_eq!(
            lspci_device_name(LSPCI_AMD),
            "Advanced Micro Devices, Inc. [AMD/ATI] Navi 48 [Radeon RX 9070 XT]"
        );
        assert_eq!(
            lspci_device_name(LSPCI_INTEL),
            "Intel Corporation AlderLake-S GT1 [Intel UHD Graphics 770]"
        );
        assert_eq!(
            lspci_device_name(LSPCI_NVIDIA),
            "NVIDIA Corporation GA104 [GeForce RTX 3060]"
        );
    }

    #[test]
    fn a_line_in_an_unexpected_shape_never_yields_an_empty_name() {
        use super::lspci_device_name;
        assert_eq!(lspci_device_name("garbage"), "garbage");
        assert_eq!(lspci_device_name("00:02.0 VGA compatible controller [0300]: [1002:7550]"), "GPU");
    }

    #[test]
    fn an_amd_card_found_without_rocm_says_so_and_an_nvidia_one_has_nothing_to_say() {
        use super::note_for;
        let note = note_for("amd").expect("amd needs a note");
        assert!(note.contains("ROCm"));
        // It must not read as "your card does not work": ROCm Ollama and ZLUDA
        // ComfyUI both drive the card fine without rocm-smi anywhere.
        assert!(note.contains("can still use the card"));
        assert!(note_for("nvidia").is_none());
        assert!(note_for("intel").is_none());
    }

    #[test]
    fn lspci_lists_the_amd_card_when_rocm_smi_answered_nothing() {
        use super::detect_other_via_lspci_from;
        let raw = format!("{LSPCI_NVIDIA}\n{LSPCI_AMD}\n{LSPCI_INTEL}\n");

        // No rocm-smi: the AMD card MUST show up, or the picker is empty and
        // the customer concludes LU cannot see his hardware.
        let found = detect_other_via_lspci_from(&raw, false, &[]);
        let amd: Vec<_> = found.iter().filter(|g| g.vendor == "amd").collect();
        assert_eq!(amd.len(), 1);
        assert!(amd[0].name.contains("9070 XT"));
        assert!(amd[0].note.is_some());
        // Vendor-scoped indices: the AMD card is HIP device 0 even though the
        // Intel iGPU came first in the list.
        assert_eq!(amd[0].index, 0);
        assert_eq!(found.iter().find(|g| g.vendor == "intel").unwrap().index, 0);

        // rocm-smi answered: its entry carries VRAM, so this one would be a
        // worse duplicate.
        let deduped = detect_other_via_lspci_from(&raw, true, &[]);
        assert!(!deduped.iter().any(|g| g.vendor == "amd"));

        // nvidia-smi ships with the driver, so NVIDIA is never taken from here.
        assert!(!found.iter().any(|g| g.vendor == "nvidia"));
    }

    /// The Windows fallback must count per vendor for the same reason lspci
    /// does. HIP_VISIBLE_DEVICES is vendor-scoped, so on a box that lists an
    /// Intel iGPU first and an AMD card second, a shared counter hands the AMD
    /// card the number 1 while it is the only HIP device there is. That is
    /// a user's machine (Win11 plus ZLUDA, no rocm-smi), which is the entire
    /// reason this branch reports AMD at all.
    #[test]
    fn wmic_counts_per_vendor_not_across_them() {
        use super::detect_other_via_wmic_from;
        let raw = "\r\nNode,AdapterRAM,Name\r\nBOX,1073741824,Intel(R) UHD Graphics 770\r\nBOX,4293918720,AMD Radeon RX 7900 XTX\r\n";
        let found = detect_other_via_wmic_from(raw, false, &[]);
        assert_eq!(found.len(), 2, "both cards listed");
        let amd = found.iter().find(|g| g.vendor == "amd").expect("amd present");
        let intel = found.iter().find(|g| g.vendor == "intel").expect("intel present");
        assert_eq!(amd.index, 0, "the only AMD card is HIP device 0");
        assert_eq!(intel.index, 0, "the only Intel card is device 0 in its own view");
    }

    #[test]
    fn wmic_still_numbers_two_cards_of_one_vendor_in_order() {
        use super::detect_other_via_wmic_from;
        let raw = "\r\nNode,AdapterRAM,Name\r\nBOX,1073741824,AMD Radeon RX 7900 XTX\r\nBOX,1073741824,AMD Radeon RX 6800\r\n";
        let found = detect_other_via_wmic_from(raw, false, &[]);
        assert_eq!(found[0].index, 0);
        assert_eq!(found[1].index, 1);
    }

    #[test]
    fn wmic_skips_nvidia_and_honours_rocm() {
        use super::detect_other_via_wmic_from;
        let raw = "\r\nNode,AdapterRAM,Name\r\nBOX,1073741824,NVIDIA GeForce RTX 3060\r\nBOX,1073741824,AMD Radeon RX 7900 XTX\r\n";
        assert_eq!(detect_other_via_wmic_from(raw, true, &[]).len(), 0, "rocm-smi already reported it");
        let without = detect_other_via_wmic_from(raw, false, &[]);
        assert_eq!(without.len(), 1);
        assert_eq!(without[0].vendor, "amd");
        assert_eq!(without[0].index, 0);
    }

    #[test]
    fn wmic_header_and_blank_lines_are_not_devices() {
        use super::detect_other_via_wmic_from;
        let raw = "\r\nNode,AdapterRAM,Name\r\n\r\nBOX,1073741824,Intel(R) Arc A770\r\n";
        let found = detect_other_via_wmic_from(raw, false, &[]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "Intel(R) Arc A770");
    }

    // ── Windows 11 23H2 and newer: wmic is gone ───────────────────────────
    //
    // Microsoft disabled wmic.exe by default in 23H2/24H2 and removed it in the
    // August 2026 servicing update, where it is not even a Feature on Demand
    // any more. It was this module's only Windows probe that did not need a
    // vendor CLI, and rocm-smi is not part of the AMD driver, so on a current
    // Windows an AMD card fell out of detection entirely: no entry in the
    // picker, and every decision downstream taken as if the box had no GPU.

    /// `reg query … /v DriverDesc` on a user's kind of box: one AMD card, no
    /// vendor CLI anywhere.
    const DRIVER_DESC_AMD_ONLY: &str = r"
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0000
    DriverDesc    REG_SZ    AMD Radeon RX 7900 XTX

End of search: 1 match(es) found.
";

    #[test]
    fn an_amd_card_is_still_found_on_a_windows_that_has_no_wmic() {
        let names = parse_reg_query(DRIVER_DESC_AMD_ONLY, "DriverDesc");
        let found = windows_fallback_from(&names, &[], None, false);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].vendor, "amd");
        assert_eq!(found[0].name, "AMD Radeon RX 7900 XTX");
        assert_eq!(found[0].index, 0, "the only AMD card is HIP device 0");
        assert_eq!(found[0].source, "registry");
        assert!(found[0].note.is_some(), "found without ROCm tools, say so");

        // NEGATIVE CONTROL: the same machine as the code saw it before this
        // change, where wmic was the only probe. Nothing at all comes back,
        // which is the whole bug.
        assert!(windows_fallback_from(&[], &[], None, false).is_empty());
    }

    #[test]
    fn wmic_still_answers_on_the_older_windows_that_still_has_it() {
        // The registry stays first, but nothing may regress for a box where
        // `reg query` comes back empty and wmic is alive.
        let raw = "\r\nNode,AdapterRAM,Name\r\nBOX,1073741824,AMD Radeon RX 7900 XTX\r\n";
        let found = windows_fallback_from(&[], &[], Some(raw), false);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].vendor, "amd");
        assert_eq!(found[0].source, "wmic");
    }

    #[test]
    fn the_registry_wins_over_wmic_when_both_answer() {
        // Same card from both probes must not become two cards, and the entry
        // that carries a real VRAM number is the one to keep.
        let names = parse_reg_query(DRIVER_DESC_AMD_ONLY, "DriverDesc");
        let sizes = vec![("0000".to_string(), "0x600000000".to_string())];
        let wmic = "\r\nNode,AdapterRAM,Name\r\nBOX,1073741824,AMD Radeon RX 7900 XTX\r\n";
        let found = windows_fallback_from(&names, &sizes, Some(wmic), false);
        assert_eq!(found.len(), 1, "one card, not one per probe: {found:?}");
        assert_eq!(found[0].source, "registry");
        assert_eq!(found[0].memory_mib, Some(24576));
    }

    /// The test gap this round was asked to close.
    ///
    /// `force_gpu_warning` already has a test forbidding the "Reinstall the
    /// ComfyUI environment" advice for a Windows AMD box, because no rebuild
    /// can produce a wheel that does not exist. That test mocks `has_amd` to
    /// true and so stayed green while the product answered the opposite: on a
    /// wmic-less Windows the detection handed it `false`, and the message fell
    /// into the generic branch that gives exactly the forbidden advice.
    ///
    /// This one runs the real detection first and feeds its verdict in, so the
    /// two halves can no longer disagree.
    #[test]
    fn windows_amd_never_gets_reinstall_advice_when_the_detection_is_the_real_one() {
        use crate::commands::process::{force_gpu_warning, ComfyGpuMode};
        let names = parse_reg_query(DRIVER_DESC_AMD_ONLY, "DriverDesc");
        let has_amd = windows_fallback_from(&names, &[], None, false)
            .iter()
            .any(|g| g.vendor == "amd");
        assert!(has_amd, "the detection has to see the card for any of this to work");
        let warn = force_gpu_warning(ComfyGpuMode::ForceGpu, Some(false), has_amd, "windows")
            .expect("a forced GPU on a torch without one is worth a word");
        assert!(
            !warn.contains("Reinstall the ComfyUI environment"),
            "advice no rebuild can deliver: {warn}",
        );

        // NEGATIVE CONTROL: the wmic-only detection, which is what every
        // Windows 11 from 23H2 on had. It reports no AMD card, and the product
        // then gives the user precisely the advice the older test forbids.
        let blind = windows_fallback_from(&[], &[], None, false)
            .iter()
            .any(|g| g.vendor == "amd");
        assert!(!blind, "wmic is gone, so this probe is blind");
        let wrong = force_gpu_warning(ComfyGpuMode::ForceGpu, Some(false), blind, "windows")
            .expect("still a warning, just the wrong one");
        assert!(
            wrong.contains("Reinstall the ComfyUI environment"),
            "if this ever stops holding the negative control has rotted: {wrong}",
        );
    }


    // ── 3.0.8: kinghebes, simulated end to end ──────────────────────────
    //
    // Windows 11, Ryzen 9 9900X3D (its Raphael iGPU reports itself as "AMD
    // Radeon(TM) Graphics") and an RX 9070 XT, ComfyUI on the processor with
    // Auto and with Force GPU. We own neither, so the registry answer such a
    // machine gives is written out here and run through the real detection,
    // the real plan and the real pip arguments.
    const DRIVER_DESC_KINGHEBES: &str = r"
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0000
    DriverDesc    REG_SZ    AMD Radeon(TM) Graphics

HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0001
    DriverDesc    REG_SZ    AMD Radeon RX 9070 XT

End of search: 2 match(es) found.
";

    #[test]
    fn kinghebes_machine_gets_amds_rocm_build_for_the_9070_xt_and_only_for_it() {
        use crate::commands::install::pytorch_pip_args;
        use crate::commands::torch_wheels::{
            amd_rocm_served, comfy_wheel_plan_for, resolve_plan_with, WheelPlan, ROCM_WINDOWS_CHANNELS,
        };
        let names = parse_reg_query(DRIVER_DESC_KINGHEBES, "DriverDesc");
        let found = windows_fallback_from(&names, &[], None, false);
        let amd: Vec<&str> = found.iter().filter(|g| g.vendor == "amd").map(|g| g.name.as_str()).collect();
        assert_eq!(amd, vec!["AMD Radeon(TM) Graphics", "AMD Radeon RX 9070 XT"], "{found:?}");

        let plan = comfy_wheel_plan_for(false, None, true, &amd, &[], "windows");
        let WheelPlan::IndexOrCpu { candidates, .. } = &plan else {
            panic!("an RX 9070 XT on Windows must reach AMD's index, got {plan:?}");
        };
        assert_eq!(*candidates, ROCM_WINDOWS_CHANNELS);
        let (index, packages, note) = resolve_plan_with(&plan, |_| true);
        assert_eq!(index, Some("https://stable.repo.amd.com/rocm/whl-next/"));
        // gfx1201 for the 9070 XT, and nothing for the iGPU nobody can place:
        // no device-all, no guess.
        assert_eq!(
            packages,
            vec![
                "torch[device-gfx1201]>=2.13,<2.14".to_string(),
                "torchvision[device-gfx1201]>=0.28,<0.29".to_string(),
                "torchaudio>=2.11,<2.12".to_string(),
            ],
        );
        assert!(note.contains("gfx1201"), "{note}");
        let refs: Vec<&str> = packages.iter().map(String::as_str).collect();
        let args = pytorch_pip_args(index, &refs);
        let at = args.iter().position(|a| a == "--index-url").expect("an index");
        assert_eq!(args[at + 1], "https://stable.repo.amd.com/rocm/whl-next/");
        assert!(!args.iter().any(|a| a.contains("device-all")), "{args:?}");

        // The warnings know LU serves this card, so they point at Repair.
        assert!(amd_rocm_served(&amd, "windows"));
        let warn = crate::commands::process::force_gpu_warning_for(
            crate::commands::process::ComfyGpuMode::ForceGpu,
            Some(false),
            true,
            amd_rocm_served(&amd, "windows"),
            "windows",
        )
        .expect("Force GPU on a processor torch is worth a word");
        assert!(warn.contains("Repair environment"), "{warn}");
        assert!(!warn.contains("ZLUDA"), "the wrong door for a card LU serves: {warn}");

        // NEGATIVE CONTROL: AMD's index down, so the processor build and the
        // sentence that says so, never a dead channel.
        let (dead, dead_packages, dead_note) = resolve_plan_with(&plan, |_| false);
        assert_eq!(dead, None);
        assert_eq!(dead_packages, vec!["torch", "torchvision", "torchaudio"]);
        assert!(dead_note.contains("did not answer"), "{dead_note}");

        // NEGATIVE CONTROL: the iGPU alone is not enough for the ROCm build.
        let igpu_only = comfy_wheel_plan_for(false, None, true, &["AMD Radeon(TM) Graphics"], &[], "windows");
        assert!(matches!(igpu_only, WheelPlan::Cpu { .. }), "{igpu_only:?}");
        assert!(!amd_rocm_served(&["AMD Radeon(TM) Graphics"], "windows"));
    }

    // ── A5: the Windows HIP SDK, GitHub #123 (RX 9070 XT, 7.1.1) ──
    //
    // A user had a correct HIP SDK 7.1.1 install and LU said "Found without
    // ROCm tools" anyway, because the only ROCm probe in this file ran
    // `rocm-smi`, which the Windows SDK does not ship. The output below is the
    // shape hipinfo really prints: labels padded to 34 columns, `device#`
    // without a colon, and a trailing memInfo block. The 0.16 GB in the second
    // device is not a typo, it is ROCm issue #5105 verbatim (hipinfo on Windows
    // reporting 0.16 GB for a 16 GB RX 6950 XT under HIP SDK 6.2), kept here so
    // the "do not trust this field" rule has something to be proven against.
    const HIPINFO_ONE_CARD: &str = "\
--------------------------------------------------------------------------------
device#                           0
Name:                             AMD Radeon RX 9070 XT
pciBusID:                         3
pciDeviceID:                      0
multiProcessorCount:              32
clockRate:                        2970 Mhz
memoryBusWidth:                   256
totalGlobalMem:                   15.98 GB
totalConstMem:                    2147483647
sharedMemPerBlock:                64.00 KB
warpSize:                         32
major:                            12
minor:                            0
isIntegrated:                     0
arch.hasGlobalInt32Atomics:       1
gcnArchName:                      gfx1201
peers:
non-peers:                        device#0

memInfo.total:                    15.98 GB
memInfo.free:                     15.44 GB (97%)
";

    const HIPINFO_BROKEN_SIZE: &str = "\
--------------------------------------------------------------------------------
device#                           0
Name:                             AMD Radeon RX 6950 XT
totalGlobalMem:                   0.16 GB
gcnArchName:                      gfx1030
peers:
non-peers:                        device#0
";

    #[test]
    fn hipinfo_yields_the_card_its_architecture_and_its_size() {
        let devs = parse_hipinfo(HIPINFO_ONE_CARD);
        assert_eq!(devs.len(), 1, "{devs:?}");
        assert_eq!(devs[0].index, 0);
        assert_eq!(devs[0].name, "AMD Radeon RX 9070 XT");
        assert_eq!(devs[0].arch.as_deref(), Some("gfx1201"));
        assert_eq!(devs[0].total_global_mem_mib, Some(16364));

        // NEGATIVE CONTROL: "device#" also appears mid-line in the `non-peers`
        // row, and a parser that looked for it anywhere would open a block
        // there. Feed it that row and nothing else: no device may come back.
        assert!(parse_hipinfo("non-peers:                        device#0\n").is_empty());
    }

    #[test]
    fn hipinfo_blocks_do_not_bleed_into_each_other() {
        let two = format!("{HIPINFO_ONE_CARD}{HIPINFO_BROKEN_SIZE}");
        let devs = parse_hipinfo(&two);
        assert_eq!(devs.len(), 2, "{devs:?}");
        assert_eq!(devs[0].arch.as_deref(), Some("gfx1201"));
        assert_eq!(devs[1].name, "AMD Radeon RX 6950 XT");
        assert_eq!(devs[1].arch.as_deref(), Some("gfx1030"));
    }

    #[test]
    fn hipinfo_that_says_nothing_yields_nothing() {
        // NEGATIVE CONTROLS: a tool that is not there, a tool that errored, and
        // a block with no fields worth reading must all come back empty rather
        // than as a phantom card.
        assert!(parse_hipinfo("").is_empty());
        assert!(parse_hipinfo("hipinfo.exe is not recognized as an internal or external command").is_empty());
        assert!(parse_hipinfo("device#                           0\npciBusID:  3\n").is_empty());
        // A value row before any device# header belongs to no device.
        assert!(parse_hipinfo("Name:  AMD Radeon RX 9070 XT\n").is_empty());
    }

    #[test]
    fn hip_sizes_are_read_in_whatever_unit_the_build_printed() {
        assert_eq!(parse_hip_size_mib("15.98 GB"), Some(16364));
        assert_eq!(parse_hip_size_mib("64.00 KB"), None, "under a MiB is not a card size");
        assert_eq!(parse_hip_size_mib("16384 MB"), Some(16384));
        // Older builds print the raw byte count with no unit at all.
        assert_eq!(parse_hip_size_mib("17163091968"), Some(16368));
        // NEGATIVE CONTROLS: nothing invented out of a shape nobody planned for.
        assert_eq!(parse_hip_size_mib("unknown"), None);
        assert_eq!(parse_hip_size_mib("0.00 GB"), None);
        assert_eq!(parse_hip_size_mib("15.98 furlongs"), None);
        assert_eq!(parse_hip_size_mib(""), None);
    }

    #[test]
    fn the_install_root_comes_out_of_the_environment_with_no_version_written_down() {
        let vars = vec![
            ("PATH".to_string(), r"C:\Windows".to_string()),
            ("HIP_PATH".to_string(), r"C:\Program Files\AMD\ROCm\7.1\".to_string()),
            ("HIP_PATH_57".to_string(), r"C:\Program Files\AMD\ROCm\5.7".to_string()),
            ("ROCM_PATH".to_string(), "/opt/rocm".to_string()),
            ("HIP_PLATFORM".to_string(), "amd".to_string()),
        ];
        let roots = hip_roots_from_env(&vars);
        assert_eq!(
            roots,
            vec![
                r"C:\Program Files\AMD\ROCm\7.1".to_string(),
                r"C:\Program Files\AMD\ROCm\5.7".to_string(),
                "/opt/rocm".to_string(),
            ],
            "trailing separator dropped, HIP_PLATFORM is not a path",
        );
        // NEGATIVE CONTROL: an environment with no HIP in it names no root, so
        // the probe stays silent instead of guessing at a default path.
        assert!(hip_roots_from_env(&[("PATH".to_string(), r"C:\Windows".to_string())]).is_empty());
        assert!(hip_roots_from_env(&[("HIP_PATH".to_string(), "   ".to_string())]).is_empty());
    }

    #[test]
    fn the_newest_installed_sdk_is_tried_first() {
        let dirs = vec!["5.7".to_string(), "7.1".to_string(), "6.4".to_string(), "7.1.1".to_string()];
        assert_eq!(rocm_dirs_newest_first(&dirs), vec!["7.1.1", "7.1", "6.4", "5.7"]);
        // A directory that is not a version is kept, just last: an unknown name
        // is still a better guess than no probe at all.
        let mixed = vec!["nightly".to_string(), "6.4".to_string()];
        assert_eq!(rocm_dirs_newest_first(&mixed), vec!["6.4", "nightly"]);
        // NEGATIVE CONTROL: a plain string sort puts 7.1.1 behind 5.7 the moment
        // a two-digit component shows up, which is how a version pin creeps in.
        let ten = vec!["7.1".to_string(), "7.10".to_string()];
        assert_eq!(rocm_dirs_newest_first(&ten), vec!["7.10", "7.1"]);
    }

    #[test]
    fn the_version_is_read_off_the_directory_never_assumed() {
        assert_eq!(hip_version_from_root(r"C:\Program Files\AMD\ROCm\7.1"), Some("7.1".into()));
        assert_eq!(hip_version_from_root(r"C:\Program Files\AMD\ROCm\7.1\"), Some("7.1".into()));
        assert_eq!(hip_version_from_root("/opt/rocm-6.4.1"), None, "not a bare version segment");
        assert_eq!(hip_version_from_root("/opt/rocm"), None);
    }

    /// The bug as a user hit it, end to end through the pure halves: a Windows
    /// box whose registry reports the card and its true 16 GB, and a HIP SDK
    /// that rocm-smi knows nothing about.
    #[test]
    fn a_windows_card_with_the_hip_sdk_stops_claiming_rocm_is_missing() {
        let names = vec![("0000".to_string(), "AMD Radeon RX 9070 XT".to_string())];
        let sizes = vec![("0000".to_string(), "0x400000000".to_string())];
        let mut gpus = windows_fallback_from(&names, &sizes, None, false);

        // NEGATIVE CONTROL: this is the message a user saw, and the state the
        // fix has to leave behind.
        assert_eq!(gpus.len(), 1);
        assert!(gpus[0].note.as_deref().unwrap().contains("Found without ROCm tools"));
        assert_eq!(gpus[0].arch, None);

        let facts = RocmFacts { version: Some("7.1".into()), devices: parse_hipinfo(HIPINFO_ONE_CARD) };
        apply_rocm_facts(&mut gpus, Some(&facts));

        assert_eq!(gpus.len(), 1, "one card, not one per probe: {gpus:?}");
        assert_eq!(gpus[0].arch.as_deref(), Some("gfx1201"));
        let note = gpus[0].note.as_deref().unwrap();
        assert!(!note.contains("Found without ROCm tools"), "{note}");
        assert!(note.contains("ROCm 7.1 is installed"), "{note}");
        assert!(note.contains("gfx1201"), "{note}");
        // A healthy install is stated, not warned about. The amber colour in
        // the settings list hangs off this.
        assert_eq!(gpus[0].note_severity.as_deref(), Some("info"));

        // The registry's measured 16 GB survives untouched. hipinfo's own
        // number is never allowed to overwrite it (ROCm #5105).
        assert_eq!(gpus[0].memory_mib, Some(16384));
        assert_eq!(gpus[0].source, "registry");
    }

    #[test]
    fn hipinfos_own_vram_number_never_overwrites_a_measured_one() {
        // Same card, and hipinfo is having the #5105 day: 0.16 GB for a 16 GB
        // board. The registry measured 16 GB, and that is what has to survive.
        let names = vec![("0000".to_string(), "AMD Radeon RX 6950 XT".to_string())];
        let sizes = vec![("0000".to_string(), "0x400000000".to_string())];
        let mut gpus = windows_fallback_from(&names, &sizes, None, false);
        let facts = RocmFacts { version: Some("6.2".into()), devices: parse_hipinfo(HIPINFO_BROKEN_SIZE) };
        apply_rocm_facts(&mut gpus, Some(&facts));
        assert_eq!(gpus.len(), 1);
        assert_eq!(gpus[0].memory_mib, Some(16384), "the miniport's qword, not hipinfo's 0.16 GB");
        assert_eq!(gpus[0].arch.as_deref(), Some("gfx1030"));

        // NEGATIVE CONTROL: with no other probe to lean on, the broken number is
        // still refused. Unknown is honest; 0.16 GB would size models against a
        // card that does not exist.
        let mut alone: Vec<DetectedGpu> = vec![];
        apply_rocm_facts(&mut alone, Some(&facts));
        assert_eq!(alone.len(), 1, "the card is still listed: {alone:?}");
        assert_eq!(alone[0].memory_mib, None, "below the trust floor, so unknown");
        assert_eq!(alone[0].source, "hipinfo");
        assert_eq!(alone[0].vendor, "amd");
    }

    #[test]
    fn a_card_only_the_hip_sdk_can_see_is_still_listed() {
        // Registry unreadable, no wmic, no rocm-smi. Before this the picker was
        // empty; now the SDK's own answer is the entry.
        let mut gpus = windows_fallback_from(&[], &[], None, false);
        assert!(gpus.is_empty(), "NEGATIVE CONTROL: nothing else answered");
        let facts = RocmFacts { version: Some("7.1".into()), devices: parse_hipinfo(HIPINFO_ONE_CARD) };
        apply_rocm_facts(&mut gpus, Some(&facts));
        assert_eq!(gpus.len(), 1);
        assert_eq!(gpus[0].vendor, "amd");
        assert_eq!(gpus[0].index, 0, "the only AMD card is HIP device 0");
        assert_eq!(gpus[0].name, "AMD Radeon RX 9070 XT");
        // 15.98 GB is above the floor, so here it IS the best number available.
        assert_eq!(gpus[0].memory_mib, Some(16364));
        assert_eq!(gpus[0].source, "hipinfo");
    }

    #[test]
    fn no_hip_sdk_changes_nothing_at_all() {
        // Linux and macOS take this path on every run, and so does every Windows
        // box without the SDK. The list must come out exactly as it went in.
        let names = parse_reg_query(DRIVER_DESC_AMD_ONLY, "DriverDesc");
        let before = windows_fallback_from(&names, &[], None, false);
        let mut after = before.clone();
        apply_rocm_facts(&mut after, None);
        assert_eq!(after.len(), before.len());
        assert_eq!(after[0].note, before[0].note);
        assert_eq!(after[0].arch, None);
        // An SDK that answered with no devices is the same as no SDK.
        let empty = RocmFacts { version: Some("7.1".into()), devices: vec![] };
        let mut after2 = before.clone();
        apply_rocm_facts(&mut after2, Some(&empty));
        assert_eq!(after2[0].note, before[0].note);
    }

    #[test]
    fn only_amd_cards_are_touched_by_the_hip_probe() {
        // An Intel iGPU next to the Radeon. HIP has nothing to say about it and
        // must not be given a note that mentions ROCm.
        let names = vec![
            ("0000".to_string(), "Intel(R) UHD Graphics 770".to_string()),
            ("0001".to_string(), "AMD Radeon RX 9070 XT".to_string()),
        ];
        let mut gpus = windows_fallback_from(&names, &[], None, false);
        let facts = RocmFacts { version: Some("7.1".into()), devices: parse_hipinfo(HIPINFO_ONE_CARD) };
        apply_rocm_facts(&mut gpus, Some(&facts));
        let intel = gpus.iter().find(|g| g.vendor == "intel").unwrap();
        let amd = gpus.iter().find(|g| g.vendor == "amd").unwrap();
        assert_eq!(intel.arch, None);
        assert!(!intel.note.clone().unwrap_or_default().contains("ROCm 7.1"));
        assert_eq!(amd.arch.as_deref(), Some("gfx1201"));
        // And the vendor-scoped index is still the AMD card's own.
        assert_eq!(amd.index, 0);
    }

    #[test]
    fn two_amd_cards_each_get_their_own_architecture() {
        let names = vec![
            ("0000".to_string(), "AMD Radeon RX 6950 XT".to_string()),
            ("0001".to_string(), "AMD Radeon RX 9070 XT".to_string()),
        ];
        let mut gpus = windows_fallback_from(&names, &[], None, false);
        // hipinfo lists them in the other order on purpose: matching is by name
        // first, so the order the two probes disagree on must not matter.
        let two = format!("{HIPINFO_ONE_CARD}{HIPINFO_BROKEN_SIZE}");
        let facts = RocmFacts { version: Some("7.1".into()), devices: parse_hipinfo(&two) };
        apply_rocm_facts(&mut gpus, Some(&facts));
        assert_eq!(gpus.len(), 2, "no card invented, none lost: {gpus:?}");
        let by_name = |n: &str| gpus.iter().find(|g| g.name == n).unwrap().arch.clone();
        assert_eq!(by_name("AMD Radeon RX 6950 XT").as_deref(), Some("gfx1030"));
        assert_eq!(by_name("AMD Radeon RX 9070 XT").as_deref(), Some("gfx1201"));
    }

    #[test]
    fn the_note_says_less_rather_than_more_when_the_sdk_said_less() {
        // No version directory to read and no architecture reported. The note
        // still has to be true, and must not fill either gap with a number.
        let note = rocm_note(None, None).unwrap();
        assert!(note.starts_with("A ROCm HIP SDK is installed"), "{note}");
        assert!(!note.contains("gfx"), "{note}");
        // NEGATIVE CONTROL: no version string may leak in from this file.
        for v in ["7.1", "6.4", "5.7"] {
            assert!(!note.contains(v), "a version was written down in the code: {note}");
        }
        let with_arch = rocm_note(None, Some("gfx1200")).unwrap();
        assert!(with_arch.contains("gfx1200"), "{with_arch}");
        assert!(!with_arch.contains("7."), "no version leaked in: {with_arch}");
    }


    // ── Review round: the cases the first pass got wrong ──────────────────

    /// gfx942 as ROCm really prints it once the feature flags are on. The
    /// suffix hangs off the target with no space, and `get_arch_list()` prints
    /// the bare target, so the two would never compare equal.
    const HIPINFO_WITH_FEATURE_FLAGS: &str = "\
device#                           0
Name:                             AMD Instinct MI300X
totalGlobalMem:                   192.00 GB
gcnArchName:                      gfx942:sramecc+:xnack-
";

    #[test]
    fn the_architecture_drops_the_feature_flags_rocm_hangs_off_it() {
        let devs = parse_hipinfo(HIPINFO_WITH_FEATURE_FLAGS);
        assert_eq!(devs.len(), 1, "{devs:?}");
        assert_eq!(devs[0].arch.as_deref(), Some("gfx942"));

        // NEGATIVE CONTROL: the raw field is what a user would be told to
        // compare against `torch.cuda.get_arch_list()`, which prints "gfx942".
        // Carrying the suffix through makes the comparison fail on a machine
        // that is fine.
        assert!(HIPINFO_WITH_FEATURE_FLAGS.contains("gfx942:sramecc+:xnack-"));
        assert_ne!(devs[0].arch.as_deref(), Some("gfx942:sramecc+:xnack-"));
        // A plain target is untouched.
        assert_eq!(parse_hipinfo(HIPINFO_ONE_CARD)[0].arch.as_deref(), Some("gfx1201"));
    }

    /// The machine the first version of this got wrong: a Ryzen APU next to a
    /// discrete card. Two AMD entries in the registry, one HIP device, and the
    /// integrated part is listed first because that is how the subkeys fell.
    #[test]
    fn an_apu_next_to_a_discrete_card_never_borrows_its_architecture() {
        let names = vec![
            ("0000".to_string(), "AMD Radeon(TM) Graphics".to_string()),
            ("0001".to_string(), "AMD Radeon RX 9070 XT".to_string()),
        ];
        let mut gpus = windows_fallback_from(&names, &[], None, false);
        let facts = RocmFacts { version: Some("7.1".into()), devices: parse_hipinfo(HIPINFO_ONE_CARD) };
        apply_rocm_facts(&mut gpus, Some(&facts));

        let igpu = gpus.iter().find(|g| g.name == "AMD Radeon(TM) Graphics").unwrap();
        let dgpu = gpus.iter().find(|g| g.name == "AMD Radeon RX 9070 XT").unwrap();
        // The card HIP actually reported gets the architecture.
        assert_eq!(dgpu.arch.as_deref(), Some("gfx1201"));
        // NEGATIVE CONTROL: the integrated part must keep saying nothing. A
        // first-unused fallback gave it gfx1201, and getAmdGpuArch reads the
        // FIRST amd entry with an arch, so the render-failure message would
        // then have named the wrong chip.
        assert_eq!(igpu.arch, None, "the iGPU borrowed an architecture it does not have");
        assert!(igpu.note.as_deref().unwrap().contains("Found without ROCm tools"));
        assert_eq!(igpu.note_severity.as_deref(), Some("warn"));
        assert_eq!(dgpu.note_severity.as_deref(), Some("info"));
        // Nothing invented and nothing dropped.
        assert_eq!(gpus.iter().filter(|g| g.vendor == "amd").count(), 2, "{gpus:?}");
    }

    #[test]
    fn the_positional_fallback_only_fires_when_there_is_nothing_to_get_wrong() {
        // One card, one device, names that do not match at all: this is what
        // the fallback is for, and it still runs.
        let names = vec![("0000".to_string(), "Radeon Graphics Adapter".to_string())];
        let mut one = windows_fallback_from(&names, &[], None, false);
        let facts = RocmFacts { version: Some("7.1".into()), devices: parse_hipinfo(HIPINFO_ONE_CARD) };
        apply_rocm_facts(&mut one, Some(&facts));
        assert_eq!(one[0].arch.as_deref(), Some("gfx1201"), "{one:?}");
        assert_eq!(one.len(), 1, "no second card appended: {one:?}");

        // Two cards and two devices, none of the names matching. Both sides are
        // ambiguous, so nobody is annotated and nobody is paired by luck.
        let two_names = vec![
            ("0000".to_string(), "Radeon Adapter A".to_string()),
            ("0001".to_string(), "Radeon Adapter B".to_string()),
        ];
        let mut two = windows_fallback_from(&two_names, &[], None, false);
        let two_devices = format!("{HIPINFO_ONE_CARD}{HIPINFO_BROKEN_SIZE}");
        let facts2 = RocmFacts { version: Some("7.1".into()), devices: parse_hipinfo(&two_devices) };
        apply_rocm_facts(&mut two, Some(&facts2));
        assert!(two[0].arch.is_none() && two[1].arch.is_none(), "guessed a pairing: {two:?}");
        // The devices nobody claimed are still listed, so no card disappears.
        assert_eq!(two.iter().filter(|g| g.vendor == "amd").count(), 4, "{two:?}");
    }

    #[test]
    fn a_card_the_hip_sdk_appended_keeps_hips_own_device_number() {
        // HIP_VISIBLE_DEVICES names HIP's numbering, and this entry exists
        // because HIP is the only probe that saw the card, so its number is the
        // only one that means anything.
        let mut gpus: Vec<DetectedGpu> = vec![];
        let second = HIPINFO_ONE_CARD.replace("device#                           0", "device#                           1");
        let facts = RocmFacts { version: None, devices: parse_hipinfo(&second) };
        apply_rocm_facts(&mut gpus, Some(&facts));
        assert_eq!(gpus.len(), 1);
        assert_eq!(gpus[0].index, 1, "HIP said device 1, so HIP_VISIBLE_DEVICES=1");
    }

    #[test]
    fn two_cards_of_the_same_family_are_not_the_same_card() {
        // NEGATIVE CONTROL for the matching rule itself: "RX 7900 XT" is a
        // substring of "RX 7900 XTX", and containment paired them.
        assert!("amd radeon rx 7900 xtx".contains("amd radeon rx 7900 xt"));
        assert!(!names_agree("AMD Radeon RX 7900 XT", "AMD Radeon RX 7900 XTX"));
        // What the rule is actually there to absorb.
        assert!(names_agree("AMD Radeon(TM) RX 9070 XT", "AMD Radeon RX 9070 XT"));
        assert!(names_agree("amd  radeon rx 9070 xt", "AMD Radeon RX 9070 XT"));
        assert!(!names_agree("AMD Radeon RX 9070 XT", "AMD Radeon(TM) Graphics"));
    }

    #[test]
    fn a_healthy_rocm_install_is_not_painted_as_a_warning() {
        let note = rocm_note(Some("7.1"), Some("gfx1201")).unwrap();
        // One sentence. The old text ran past 300 characters and carried a
        // python command, in the amber colour the "cannot confirm" warning uses.
        assert!(note.len() < 80, "{} chars: {note}", note.len());
        assert_eq!(note, "ROCm 7.1 is installed and reports this card as gfx1201.");
        // NEGATIVE CONTROL: what a user has to DO belongs in the message he
        // gets when a render fails, not in a settings line about a healthy
        // install. Neither the command nor the error name may be here.
        assert!(!note.contains("get_arch_list"), "{note}");
        assert!(!note.contains("hipErrorInvalidValue"), "{note}");
    }

    #[test]
    fn a_hip_path_that_was_pasted_in_with_quotes_still_resolves() {
        let vars = vec![("HIP_PATH".to_string(), "\"C:\\Program Files\\AMD\\ROCm\\7.1\\\"".to_string())];
        assert_eq!(hip_roots_from_env(&vars), vec!["C:\\Program Files\\AMD\\ROCm\\7.1".to_string()]);
        // NEGATIVE CONTROL: the quote used to survive, and no such directory
        // exists, so the probe walked past a correctly installed SDK.
        assert!(!hip_roots_from_env(&vars)[0].starts_with('"'));
    }

    #[test]
    fn apply_gpu_env_is_noop_when_auto() {
        let sel = GpuSelection { vendor: "auto".into(), indices: vec![1] };
        let mut cmd = Command::new("echo");
        apply_gpu_env(&mut cmd, &sel);
        // "auto" doesn't match any vendor branch — env should be empty (no GPU vars)
        let any_gpu_env = cmd.get_envs().any(|(k, _)| {
            let key = k.to_string_lossy().to_string();
            key.contains("VISIBLE_DEVICES") || key == "ONEAPI_DEVICE_SELECTOR"
        });
        assert!(!any_gpu_env, "auto vendor must not set any GPU env-var");
    }

    #[test]
    fn apply_gpu_env_is_noop_when_indices_empty() {
        let sel = GpuSelection { vendor: "nvidia".into(), indices: vec![] };
        let mut cmd = Command::new("echo");
        apply_gpu_env(&mut cmd, &sel);
        let any_gpu_env = cmd.get_envs().any(|(k, _)| {
            let key = k.to_string_lossy().to_string();
            key.contains("VISIBLE_DEVICES") || key == "ONEAPI_DEVICE_SELECTOR"
        });
        assert!(!any_gpu_env, "empty indices must not set any GPU env-var");
    }

    // ---- Linux, AMD, kein ROCm: die Zahl aus dem Kernel -------------------
    //
    // Arch-Linux-Kunde, September 2026: "app still does not recognize my VRAM
    // in troubleshoot probe", und mehrere Meldungen mit demselben Wortlaut.
    // Die Karte kam aus lspci, und lspci nennt keine Groesse. amdgpu schon,
    // ganz ohne die ROCm-Pakete, die niemand installiert hat, der ein fertiges
    // ROCm-Ollama oder ein ZLUDA-ComfyUI faehrt.

    /// Zweite AMD-Karte fuer die Faelle mit zwei Karten in einer Maschine.
    const LSPCI_AMD_SECOND: &str = "0b:00.0 VGA compatible controller [0300]: Advanced Micro Devices, Inc. [AMD/ATI] Navi 21 [Radeon RX 6800 XT] [1002:73bf] (rev c1)";

    /// Inhalt von "vendor" bei AMD, mit dem Zeilenumbruch, den sysfs anhaengt.
    const AMD_VENDOR_FILE: &str = "0x1002";
    /// mem_info_vram_total einer 16-GB-Karte, in Byte.
    const VRAM_16_GB: &str = "17163091968";
    /// dieselbe Datei bei einer 24-GB-Karte.
    const VRAM_24_GB: &str = "25753026560";

    fn sysfs_card(pci: &str, vendor: &str, vram: &str) -> SysfsDrmCard {
        SysfsDrmCard {
            pci_address: pci.to_string(),
            vendor_id: Some(vendor.to_string()),
            device_id: None,
            vram_total: Some(vram.to_string()),
        }
    }

    #[test]
    fn an_amd_card_without_rocm_gets_its_size_from_the_kernel() {
        let raw = format!("{LSPCI_INTEL}\n{LSPCI_AMD}\n");
        let cards = vec![sysfs_card("0000:03:00.0", AMD_VENDOR_FILE, VRAM_16_GB)];
        let found = detect_other_via_lspci_from(&raw, false, &cards);
        let amd = found.iter().find(|g| g.vendor == "amd").expect("amd present");
        assert_eq!(amd.memory_mib, Some(16368), "{found:?}");
        // Die Quelle nennt die Datei, aus der die Zahl kommt, nicht das
        // Werkzeug, das den Namen fand. Die Oberflaeche schreibt sie als
        // "via sysfs" hin, und das ist dann wahr.
        assert_eq!(amd.source, "sysfs");
        assert!(amd.name.contains("9070 XT"), "{found:?}");
        // Der Hinweis bleibt, wie er war: die Groesse ist bekannt, der
        // Rechenweg deshalb noch lange nicht.
        assert!(amd.note.as_deref().unwrap_or_default().contains("ROCm"));
        assert_eq!(amd.note_severity.as_deref(), Some("warn"));

        // NEGATIVE CONTROL: derselbe Rechner, wie der Kunde ihn meldet. Karte
        // in der Liste, Groesse nicht.
        let blind = detect_other_via_lspci_from(&raw, false, &[]);
        let blind_amd = blind.iter().find(|g| g.vendor == "amd").expect("amd present");
        assert_eq!(blind_amd.memory_mib, None);
        assert_eq!(blind_amd.source, "lspci");
    }

    #[test]
    fn two_amd_cards_are_matched_by_address_not_by_order() {
        let raw = format!("{LSPCI_AMD}\n{LSPCI_AMD_SECOND}\n");
        // sysfs zaehlt hier in der anderen Reihenfolge. Das ist keine
        // Konstruktion: card0 ist die Karte, die der Kernel zuerst gebunden
        // hat, und nicht die mit der kleineren Busnummer.
        let cards = vec![
            sysfs_card("0000:0b:00.0", AMD_VENDOR_FILE, VRAM_16_GB),
            sysfs_card("0000:03:00.0", AMD_VENDOR_FILE, VRAM_24_GB),
        ];
        let found = detect_other_via_lspci_from(&raw, false, &cards);
        let size_of = |n: &str| {
            found.iter().find(|g| g.name.contains(n)).expect("card present").memory_mib
        };
        assert_eq!(size_of("9070 XT"), Some(24560), "{found:?}");
        assert_eq!(size_of("6800 XT"), Some(16368), "{found:?}");
        assert!(found.iter().all(|g| g.source == "sysfs"), "{found:?}");

        // NEGATIVE CONTROL: nach der Reihenfolge zugeordnet traegt jede Karte
        // die Groesse der anderen, und der Fit-Check prueft ein Budget, das
        // der Karte gehoert, die HIP_VISIBLE_DEVICES gar nicht meint.
        assert_ne!(size_of("9070 XT"), Some(16368), "matched positionally");
    }

    #[test]
    fn a_machine_without_matching_sysfs_entries_is_left_exactly_as_it_was() {
        let raw = format!("{LSPCI_NVIDIA}\n{LSPCI_AMD}\n{LSPCI_INTEL}\n");
        let before = detect_other_via_lspci_from(&raw, false, &[]);
        // Eine Liste, in der keine der Adressen vorkommt, aendert genauso
        // wenig wie gar keine Liste. Das ist der Normalfall auf jeder
        // Maschine ohne amdgpu.
        let foreign = vec![sysfs_card("0000:07:00.0", AMD_VENDOR_FILE, VRAM_16_GB)];
        let after = detect_other_via_lspci_from(&raw, false, &foreign);
        assert_eq!(before.len(), after.len(), "{after:?}");
        for (b, a) in before.iter().zip(after.iter()) {
            assert_eq!(b.vendor, a.vendor);
            assert_eq!(b.name, a.name);
            assert_eq!(b.memory_mib, a.memory_mib);
            assert_eq!(b.source, a.source);
        }
        assert!(after.iter().all(|g| g.memory_mib.is_none()), "{after:?}");
    }

    #[test]
    fn a_file_that_carries_no_number_leaves_the_size_unknown() {
        // Fehlt die Datei, ist sie leer, oder steht Muell darin: die Groesse
        // bleibt unbekannt und die Karte trotzdem in der Liste. Nichts davon
        // ist ein Fehlerfall, den jemand zu sehen bekommt.
        let cases: Vec<Option<&str>> = vec![
            None,
            Some(""),
            Some("   "),
            Some("n/a"),
            Some("unknown"),
            Some("0x400000000"),
            Some("-1"),
            Some("17163091968 bytes"),
            Some("1.6e10"),
            Some("<error>"),
        ];
        for vram in cases {
            let cards = vec![SysfsDrmCard {
                pci_address: "0000:03:00.0".to_string(),
                vendor_id: Some(AMD_VENDOR_FILE.to_string()),
                device_id: None,
                vram_total: vram.map(|s| s.to_string()),
            }];
            let found = detect_other_via_lspci_from(LSPCI_AMD, false, &cards);
            assert_eq!(found.len(), 1, "{vram:?}");
            assert_eq!(found[0].memory_mib, None, "a size was invented from {vram:?}");
            assert_eq!(found[0].source, "lspci", "{vram:?}");
        }
        // Und die eine Zeichenkette, die wirklich eine Zahl ist.
        assert_eq!(parse_sysfs_vram_mib(VRAM_16_GB), Some(16368));
    }

    #[test]
    fn nothing_but_amd_takes_a_number_out_of_sysfs() {
        let raw = format!("{LSPCI_NVIDIA}\n{LSPCI_INTEL}\n");
        // Eintraege auf genau den Adressen der beiden anderen Karten, jeder
        // mit einer Zahl, die nach 16 GB aussieht. Intel bekommt sie nicht:
        // i915 legt mem_info_vram_total nicht an, also kann die Zahl dort
        // nicht herkommen, und eine geratene Zahl ist schlechter als keine.
        let cards = vec![
            sysfs_card("0000:00:02.0", "0x8086", VRAM_16_GB),
            sysfs_card("0000:01:00.0", "0x10de", VRAM_16_GB),
        ];
        let found = detect_other_via_lspci_from(&raw, false, &cards);
        // NVIDIA kommt aus diesem Weg weiterhin gar nicht: nvidia-smi liegt
        // beim Treiber und weiss mehr.
        assert!(!found.iter().any(|g| g.vendor == "nvidia"), "{found:?}");
        let intel = found.iter().find(|g| g.vendor == "intel").expect("intel present");
        assert_eq!(intel.memory_mib, None);
        assert_eq!(intel.source, "lspci");
    }

    #[test]
    fn rocm_smi_stays_the_better_source_when_it_is_there() {
        let raw = format!("{LSPCI_AMD}\n{LSPCI_INTEL}\n");
        let cards = vec![sysfs_card("0000:03:00.0", AMD_VENDOR_FILE, VRAM_16_GB)];
        // rocm-smi hat geantwortet, also laesst der lspci-Weg AMD aus, mit
        // sysfs genau wie ohne. Sonst stuende die Karte zweimal da.
        let with_rocm = detect_other_via_lspci_from(&raw, true, &cards);
        assert!(!with_rocm.iter().any(|g| g.vendor == "amd"), "{with_rocm:?}");
        let without_sysfs = detect_other_via_lspci_from(&raw, true, &[]);
        assert_eq!(with_rocm.len(), without_sysfs.len());
        for (a, b) in with_rocm.iter().zip(without_sysfs.iter()) {
            assert_eq!((&a.vendor, &a.name, a.memory_mib, &a.source), (&b.vendor, &b.name, b.memory_mib, &b.source));
        }
        // NEGATIVE CONTROL: ohne rocm-smi ist die Karte da, mitsamt Zahl.
        let alone = detect_other_via_lspci_from(&raw, false, &cards);
        assert_eq!(
            alone.iter().find(|g| g.vendor == "amd").expect("amd present").memory_mib,
            Some(16368),
        );
    }

    #[test]
    fn an_integrated_carve_out_is_not_sold_as_video_memory() {
        // Eine APU meldet hier den fest abgezweigten Anteil, ab Werk oft
        // 512 MiB, waehrend sie in Wahrheit aus dem GTT-Budget rechnet. Diese
        // Zahl zu melden waere schlechter als keine: der Fit-Check wuerde
        // Modelle ablehnen, die die APU sehr wohl laedt.
        assert_eq!(parse_sysfs_vram_mib("536870912"), None, "512 MiB carve-out");
        // Wer im BIOS mehr abzweigt, hat den Speicher wirklich fuer die
        // Grafik reserviert und bekommt seine Zahl.
        assert_eq!(parse_sysfs_vram_mib("8589934592"), Some(8192));
        // Ein grosser Beschleuniger bleibt unangetastet.
        assert_eq!(parse_sysfs_vram_mib("206158430208"), Some(196608));
        // Von oben dasselbe Argument: was groesser ist als jede Karte, die es
        // gibt, ist ein missratener Registerwert und kein Speicher.
        assert_eq!(parse_sysfs_vram_mib("18446744073709551615"), None);
        assert_eq!(parse_sysfs_vram_mib("0"), None);
    }

    #[test]
    fn the_address_lspci_prints_and_the_one_sysfs_writes_are_the_same_address() {
        // lspci laesst die Domain weg, solange sie null ist; sysfs schreibt
        // sie immer aus. Ohne diese Umrechnung greift die Zuordnung auf jeder
        // normalen Maschine ins Leere.
        assert_eq!(normalised_pci_address("03:00.0"), normalised_pci_address("0000:03:00.0"));
        assert_eq!(normalised_pci_address("03:00.0").as_deref(), Some("0000:03:00.0"));
        assert_eq!(normalised_pci_address("0000:0B:00.0").as_deref(), Some("0000:0b:00.0"));
        assert_eq!(lspci_slot(LSPCI_AMD), "03:00.0");
        assert_eq!(lspci_slot(""), "");

        // NEGATIVE CONTROL: eine zweite Domain ist ein anderer Bus, kein
        // Zufallstreffer.
        assert_ne!(normalised_pci_address("0001:03:00.0"), normalised_pci_address("0000:03:00.0"));
        // Was keine Adresse ist, wird auch keine.
        for junk in [
            "",
            "   ",
            "garbage",
            "03:00",
            "zz:00.0",
            "0000:03:00",
            "0000:03:00.x",
            "0:0:0:0.0",
            "0000:03:2f.0",
            "0000:03:00.9",
            "10000:03:00.0",
        ] {
            assert_eq!(normalised_pci_address(junk), None, "{junk} was read as an address");
        }
    }

    #[test]
    fn a_vendor_id_that_contradicts_lspci_is_not_believed() {
        // Dieselbe Adresse, im sysfs aber eine andere Firma. Dann stimmt
        // etwas nicht, und Schweigen ist besser als eine Zahl von der
        // falschen Karte.
        let wrong = vec![sysfs_card("0000:03:00.0", "0x10de", VRAM_16_GB)];
        assert_eq!(detect_other_via_lspci_from(LSPCI_AMD, false, &wrong)[0].memory_mib, None);
        // Muell in der vendor-Datei zaehlt genauso als Widerspruch.
        let junk = vec![sysfs_card("0000:03:00.0", "AMD", VRAM_16_GB)];
        assert_eq!(detect_other_via_lspci_from(LSPCI_AMD, false, &junk)[0].memory_mib, None);
        // Fehlt die Datei dagegen ganz, bleibt die Adresse eindeutig, und die
        // kommt aus derselben lspci-Zeile, die schon [1002:....] trug.
        let silent = vec![SysfsDrmCard {
            pci_address: "0000:03:00.0".to_string(),
            vendor_id: None,
            device_id: None,
            vram_total: Some(VRAM_16_GB.to_string()),
        }];
        assert_eq!(
            detect_other_via_lspci_from(LSPCI_AMD, false, &silent)[0].memory_mib,
            Some(16368),
        );
        assert_eq!(parse_sysfs_hex_id("0x1002"), Some(PCI_VENDOR_AMD));
        assert_eq!(parse_sysfs_hex_id(" 0X1002 "), Some(PCI_VENDOR_AMD));
        assert_eq!(parse_sysfs_hex_id("1002"), None);
        assert_eq!(parse_sysfs_hex_id("0x"), None);
        assert_eq!(parse_sysfs_hex_id(""), None);
    }

    /// Der Leseweg selbst, an einem echten kleinen Baum.
    ///
    /// Ohne diesen Test waere nur die Auswertung bewiesen und das Einlesen
    /// nirgends. Der Baum wird angelegt wie /sys/class/drm aussieht: card0 mit
    /// einem Verweis "device" auf das PCI-Verzeichnis, daneben ein Anschluss
    /// und ein Renderknoten, die keine Karten sind.
    #[cfg(unix)]
    #[test]
    fn the_reader_walks_a_real_drm_tree_and_skips_what_is_not_a_card() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().expect("tempdir");
        let drm = tmp.path().join("sys/class/drm");
        let pci = tmp.path().join("sys/devices/pci0000:00");
        let card_dir = |addr: &str| pci.join(addr);
        std::fs::create_dir_all(&drm).expect("drm dir");
        for addr in ["0000:03:00.0", "0000:0b:00.0", "not-an-address"] {
            std::fs::create_dir_all(card_dir(addr)).expect("pci dir");
        }
        // Die Karte, um die es geht. Mit dem Zeilenumbruch, den sysfs
        // wirklich anhaengt.
        std::fs::write(card_dir("0000:03:00.0").join("vendor"), "0x1002\n").expect("vendor");
        std::fs::write(
            card_dir("0000:03:00.0").join("mem_info_vram_total"),
            format!("{VRAM_16_GB}\n"),
        )
        .expect("vram");
        // Die zweite Karte hat an der Stelle der Zahl ein Verzeichnis. Lesen
        // schlaegt fehl, und genau das darf nichts umwerfen.
        std::fs::write(card_dir("0000:0b:00.0").join("vendor"), "0x1002\n").expect("vendor");
        std::fs::create_dir_all(card_dir("0000:0b:00.0").join("mem_info_vram_total"))
            .expect("vram as a directory");

        let link = |card: &str, target: &std::path::Path| {
            std::fs::create_dir_all(drm.join(card)).expect("card dir");
            symlink(target, drm.join(card).join("device")).expect("device link");
        };
        link("card0", &card_dir("0000:03:00.0"));
        link("card1", &card_dir("0000:0b:00.0"));
        // Ein Anschluss und ein Renderknoten tragen keine eigene Karte, auch
        // wenn dort ein device-Verweis liegt.
        link("card0-DP-1", &card_dir("0000:03:00.0"));
        link("renderD128", &card_dir("0000:03:00.0"));
        // Eine Karte ohne device-Verweis, und eine, deren Verweis auf etwas
        // zeigt, das keine PCI-Adresse ist.
        std::fs::create_dir_all(drm.join("card2")).expect("card2");
        link("card3", &card_dir("not-an-address"));

        let mut cards = read_sysfs_drm_cards_at(&drm);
        cards.sort_by(|a, b| a.pci_address.cmp(&b.pci_address));
        assert_eq!(cards.len(), 2, "{cards:?}");
        assert_eq!(
            cards[0],
            SysfsDrmCard {
                pci_address: "0000:03:00.0".to_string(),
                vendor_id: Some("0x1002".to_string()),
                device_id: None,
                vram_total: Some(VRAM_16_GB.to_string()),
            },
        );
        assert_eq!(cards[1].pci_address, "0000:0b:00.0");
        assert_eq!(cards[1].vram_total, None, "a directory is not a number");

        // Und durch die Auswertung, wie es im Betrieb zusammenlaeuft.
        let raw = format!("{LSPCI_AMD}\n{LSPCI_AMD_SECOND}\n");
        let found = detect_other_via_lspci_from(&raw, false, &cards);
        let card = |n: &str| found.iter().find(|g| g.name.contains(n)).expect("card present");
        assert_eq!((card("9070 XT").memory_mib, card("9070 XT").source.as_str()), (Some(16368), "sysfs"));
        assert_eq!((card("6800 XT").memory_mib, card("6800 XT").source.as_str()), (None, "lspci"));

        // NEGATIVE CONTROL: ein Verzeichnis, das es nicht gibt. Das ist jeder
        // Mac, jedes Windows und jedes Linux ohne DRM-Treiber, und es muss
        // still eine leere Liste geben statt zu scheitern.
        assert!(read_sysfs_drm_cards_at(&tmp.path().join("no/such/place")).is_empty());
        assert!(read_sysfs_value(&tmp.path().join("no/such/file")).is_none());
        assert!(sysfs_pci_address(&tmp.path().join("no/such/link")).is_none());
    }

    // ------------------------------------------------------------------
    // C74: Linux ohne lspci (c1rrus, Bazzite + Distrobox, RX 6900 XT)

    /// Ein Ausschnitt aus pci.ids in der echten Form: Kommentar, Hersteller,
    /// Geraete mit Tab, Untergeraete mit zwei Tabs, danach die Klassenliste.
    const PCI_IDS_SAMPLE: &str = "# List of PCI ID's\n\
#\n\
1002  Advanced Micro Devices, Inc. [AMD/ATI]\n\
\t73a5  Navi 21 [Radeon RX 6950 XT]\n\
\t73bf  Navi 21 [Radeon RX 6800/6800 XT / 6900 XT]\n\
\t\t1002 0e3a  Radeon RX 6900 XT\n\
\t7550  Navi 48 [Radeon RX 9070/9070 XT/9070 GRE]\n\
10de  NVIDIA Corporation\n\
\t2684  AD102 [GeForce RTX 4090]\n\
8086  Intel Corporation\n\
\t56a0  DG2 [Arc A770]\n\
C 03  Display controller\n\
\t00  VGA compatible controller\n";

    /// Legt /sys/class/drm so an, wie es auf einer Bazzite-Maschine aussieht:
    /// card<N>/device ist ein Verweis auf das PCI-Verzeichnis, darin vendor,
    /// device und bei amdgpu mem_info_vram_total.
    #[cfg(unix)]
    fn fake_drm_tree(root: &std::path::Path, cards: &[(&str, &str, &str, &str, Option<&str>)]) -> std::path::PathBuf {
        use std::os::unix::fs::symlink;
        let drm = root.join("sys/class/drm");
        let pci = root.join("sys/devices/pci0000:00");
        std::fs::create_dir_all(&drm).expect("drm dir");
        for (card, addr, vendor, device, vram) in cards {
            let dir = pci.join(addr);
            std::fs::create_dir_all(&dir).expect("pci dir");
            std::fs::write(dir.join("vendor"), format!("{vendor}\n")).expect("vendor");
            std::fs::write(dir.join("device"), format!("{device}\n")).expect("device");
            if let Some(v) = vram {
                std::fs::write(dir.join("mem_info_vram_total"), format!("{v}\n")).expect("vram");
            }
            std::fs::create_dir_all(drm.join(card)).expect("card dir");
            symlink(&dir, drm.join(card).join("device")).expect("device link");
            // Ein Anschluss zur Karte, wie er auf jeder echten Maschine danebenliegt.
            std::fs::create_dir_all(drm.join(format!("{card}-DP-1"))).expect("connector");
        }
        drm
    }

    #[cfg(unix)]
    #[test]
    fn c1rrus_rx_6900_xt_is_found_from_sysfs_when_lspci_is_missing() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let drm = fake_drm_tree(
            tmp.path(),
            &[("card1", "0000:03:00.0", "0x1002", "0x73bf", Some(VRAM_16_GB))],
        );
        let cards = read_sysfs_drm_cards_at(&drm);
        let found = detect_via_sysfs_from(&cards, false, false, PCI_IDS_SAMPLE);
        assert_eq!(found.len(), 1, "{found:?}");
        let g = &found[0];
        assert_eq!(g.vendor, "amd");
        assert_eq!(g.index, 0);
        assert_eq!(g.source, "sysfs");
        assert_eq!(g.memory_mib, Some(16368));
        assert_eq!(g.name, "Advanced Micro Devices, Inc. [AMD/ATI] Navi 21 [Radeon RX 6800/6800 XT / 6900 XT]");
        // Der Name ist in der Form, die die Wheel-Wahl liest: die Karte bekommt
        // ihr gfx-Ziel und damit die ROCm-Wheels statt der Prozessor-Wheels.
        assert_eq!(crate::commands::torch_wheels::amd_gfx_target(&g.name), Some("gfx1030"));
        let note = g.note.as_deref().unwrap_or("");
        assert!(note.contains("/sys/class/drm"), "{note}");
        assert!(!note.contains("Install pciutils"), "named card needs no pciutils advice: {note}");

        // Und ComfyUI bekommt fuer diese Karte unter Linux die ROCm-Wheels.
        let plan = crate::commands::torch_wheels::comfy_wheel_plan(false, None, true, &[g.name.as_str()], "linux");
        assert_eq!(crate::commands::torch_wheels::plan_kind(&plan), "rocm", "{plan:?}");
    }

    #[test]
    fn a_card_without_a_name_list_keeps_its_number_and_points_at_pciutils() {
        let cards = vec![SysfsDrmCard {
            pci_address: "0000:03:00.0".into(),
            vendor_id: Some("0x1002".into()),
            device_id: Some("0x73bf".into()),
            vram_total: Some(VRAM_16_GB.into()),
        }];
        let found = detect_via_sysfs_from(&cards, false, false, "");
        assert_eq!(found[0].name, "AMD Radeon GPU (PCI 1002:73bf)");
        assert_eq!(found[0].memory_mib, Some(16368));
        assert!(found[0].note.as_deref().unwrap_or("").contains("Install pciutils"));
    }

    #[cfg(unix)]
    #[test]
    fn sysfs_lists_nvidia_amd_and_intel_in_pci_order_with_per_vendor_numbers() {
        let tmp = tempfile::tempdir().expect("tempdir");
        // read_dir-Reihenfolge ist zufaellig; card-Nummern absichtlich verdreht.
        let drm = fake_drm_tree(
            tmp.path(),
            &[
                ("card0", "0000:0b:00.0", "0x1002", "0x7550", Some(VRAM_16_GB)),
                ("card1", "0000:00:02.0", "0x8086", "0x56a0", None),
                ("card2", "0000:03:00.0", "0x1002", "0x73bf", Some(VRAM_24_GB)),
                ("card3", "0000:41:00.0", "0x10de", "0x2684", None),
                // virtio-gpu einer VM: keine Rechenkarte.
                ("card4", "0000:00:01.0", "0x1af4", "0x1050", None),
            ],
        );
        let cards = read_sysfs_drm_cards_at(&drm);
        let found = detect_via_sysfs_from(&cards, false, false, PCI_IDS_SAMPLE);
        let summary: Vec<(String, u32)> = found.iter().map(|g| (g.vendor.clone(), g.index)).collect();
        assert_eq!(
            summary,
            vec![
                ("intel".to_string(), 0),
                ("amd".to_string(), 0),
                ("amd".to_string(), 1),
                ("nvidia".to_string(), 0),
            ],
        );
        assert!(found[1].name.contains("6900 XT"), "{:?}", found[1].name);
        assert!(found[2].name.contains("9070"), "{:?}", found[2].name);
        assert_eq!(found[3].name, "NVIDIA Corporation AD102 [GeForce RTX 4090]");
        assert!(found[3].note.as_deref().unwrap_or("").contains("nvidia-smi"));
        assert_eq!(found[3].memory_mib, None, "sysfs has no size for NVIDIA");
        assert!(crate::commands::torch_wheels::is_intel_arc(&found[0].name));
    }

    #[test]
    fn the_vendor_tools_still_win_over_sysfs() {
        let cards = vec![
            SysfsDrmCard { pci_address: "0000:03:00.0".into(), vendor_id: Some("0x1002".into()), device_id: Some("0x73bf".into()), vram_total: None },
            SysfsDrmCard { pci_address: "0000:41:00.0".into(), vendor_id: Some("0x10de".into()), device_id: Some("0x2684".into()), vram_total: None },
        ];
        // rocm-smi und nvidia-smi haben geantwortet: sysfs fuegt nichts doppelt hinzu.
        assert!(detect_via_sysfs_from(&cards, true, true, PCI_IDS_SAMPLE).is_empty());
        let only_amd = detect_via_sysfs_from(&cards, false, true, PCI_IDS_SAMPLE);
        assert_eq!(only_amd.len(), 1);
        assert_eq!(only_amd[0].vendor, "amd");
    }

    #[test]
    fn broken_sysfs_entries_invent_no_cards() {
        let cards = vec![
            SysfsDrmCard { pci_address: "not-an-address".into(), vendor_id: Some("0x1002".into()), device_id: None, vram_total: None },
            SysfsDrmCard { pci_address: "0000:03:00.0".into(), vendor_id: None, device_id: None, vram_total: None },
            SysfsDrmCard { pci_address: "0000:04:00.0".into(), vendor_id: Some("garbage".into()), device_id: None, vram_total: None },
        ];
        assert!(detect_via_sysfs_from(&cards, false, false, PCI_IDS_SAMPLE).is_empty());
        // Gleiche Karte zweimal (zwei DRM-Knoten): einmal gelistet.
        let twice = vec![
            SysfsDrmCard { pci_address: "0000:03:00.0".into(), vendor_id: Some("0x1002".into()), device_id: None, vram_total: None },
            SysfsDrmCard { pci_address: "03:00.0".into(), vendor_id: Some("0x1002".into()), device_id: None, vram_total: None },
        ];
        let found = detect_via_sysfs_from(&twice, false, false, "");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "AMD Radeon GPU");
    }

    #[test]
    fn pci_ids_lookup_stays_inside_its_vendor() {
        assert_eq!(
            pci_ids_names(PCI_IDS_SAMPLE, 0x10de, 0x2684),
            Some(("NVIDIA Corporation".to_string(), "AD102 [GeForce RTX 4090]".to_string())),
        );
        // 73bf ist eine AMD-Nummer und darf unter NVIDIA nicht gefunden werden.
        assert_eq!(pci_ids_names(PCI_IDS_SAMPLE, 0x10de, 0x73bf), None);
        // Untergeraete-Zeilen sind keine Geraete.
        assert_eq!(pci_ids_names(PCI_IDS_SAMPLE, 0x1002, 0x0e3a), None);
        // Klassenliste beendet die Suche.
        assert_eq!(pci_ids_names(PCI_IDS_SAMPLE, 0x0003, 0x0000), None);
        assert_eq!(pci_ids_names("", 0x1002, 0x73bf), None);
    }

    #[test]
    fn the_pciutils_hint_only_speaks_on_linux_with_nothing_found_and_no_lspci() {
        let hint = pciutils_hint_for("linux", 0, false).expect("hint");
        assert!(hint.contains("pciutils") && hint.contains("dnf") && hint.contains("Distrobox"), "{hint}");
        assert_eq!(pciutils_hint_for("linux", 1, false), None, "a card was found");
        assert_eq!(pciutils_hint_for("linux", 0, true), None, "lspci ran, the machine has no card");
        assert_eq!(pciutils_hint_for("windows", 0, false), None);
        assert_eq!(pciutils_hint_for("macos", 0, false), None);
    }

    #[test]
    fn the_processor_plan_names_the_missing_tool_and_other_plans_stay_untouched() {
        use crate::commands::torch_wheels::{with_probe_gap_hint, WheelPlan};
        let cpu = WheelPlan::Cpu { note: "No GPU detected, installing the processor build of PyTorch.".into() };
        let WheelPlan::Cpu { note } = with_probe_gap_hint(cpu, Some("Install pciutils.".into())) else { panic!() };
        assert!(note.ends_with("Install pciutils."), "{note}");
        let cpu = WheelPlan::Cpu { note: "x".into() };
        let WheelPlan::Cpu { note } = with_probe_gap_hint(cpu, None) else { panic!() };
        assert_eq!(note, "x");
    }

    /// Auf diesem Rechner (kein Linux) bleibt alles still.
    #[test]
    fn no_hint_outside_linux() {
        if !cfg!(target_os = "linux") {
            assert_eq!(pciutils_hint_here(0), None);
        }
    }
}
