//! Which AMD card ComfyUI computes on when nobody picked one (A129, GH #307).
//!
//! A Ryzen 7000/9000 desktop CPU carries a Radeon iGPU (Raphael, gfx1036).
//! Next to an RX 7900 XT, HIP lists both, and nothing told ComfyUI which one
//! to use: on Windows ComfyUI's own `main.py` then forces device 0. When HIP
//! numbers the iGPU first, every kernel call dies with "CUDA error: invalid
//! kernel file", because the torch LU installed carries gfx1100 and no wheel
//! carries gfx1036 at all.
//!
//! The fix asks the torch inside ComfyUI's own environment which devices it
//! sees, with their gfx target, and starts ComfyUI with `--cuda-device N` on
//! the dedicated card whose kernels that torch carries. ComfyUI sets both
//! `CUDA_VISIBLE_DEVICES` and `HIP_VISIBLE_DEVICES` from that flag itself, so
//! the iGPU is not even visible to it. HIP's own numbering is used on purpose:
//! the registry order LU lists cards in is not HIP's order.
//!
//! Left alone, exactly as before:
//! - a card the user picked (global pick, "Card per task", the split),
//! - a `--cuda-device`/`--default-device` from the user's start script,
//! - a `HIP_VISIBLE_DEVICES`/`CUDA_VISIBLE_DEVICES` LU itself was started with,
//! - any machine with an NVIDIA card or with fewer than two AMD adapters,
//! - macOS.

use std::collections::HashMap;
use std::io::Read;
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::state::AppState;

/// What the probe prints, one device per line. Exits 0 in every case: the
/// answer is in the lines, and a torch without HIP prints no device at all.
pub(crate) const DEVICE_PROBE_SRC: &str = r#"import sys
def say(line):
    sys.stdout.write(line + "\n")
    sys.stdout.flush()
try:
    import torch
    if not getattr(torch.version, "hip", None):
        raise SystemExit(0)
    count = torch.cuda.device_count()
    say("ARCHS " + " ".join(torch.cuda.get_arch_list()))
except BaseException:
    raise SystemExit(0)
for i in range(count):
    try:
        p = torch.cuda.get_device_properties(i)
        arch = (getattr(p, "gcnArchName", "") or "-").split(":")[0] or "-"
        integrated = 1 if getattr(p, "is_integrated", 0) else 0
        say("DEV %d %s %d %d %s" % (i, arch, integrated, int(p.total_memory) // 1048576, p.name))
    except BaseException:
        pass
say("END")
"#;

const PROBE_TIMEOUT: Duration = Duration::from_secs(90);

/// One HIP device as the torch in ComfyUI's environment sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HipDevice {
    /// HIP's own number, which is what `--cuda-device` names.
    pub index: u32,
    /// The bare gfx target ("gfx1100"), without ROCm's feature flags.
    pub arch: String,
    pub integrated: bool,
    pub memory_mib: u64,
    pub name: String,
}

/// The probe's answer: the targets the installed torch carries and the
/// devices it sees. Nothing when the probe did not reach its end.
pub(crate) fn parse_device_probe(stdout: &str) -> Option<(Vec<String>, Vec<HipDevice>)> {
    let mut archs = Vec::new();
    let mut devices = Vec::new();
    let mut ended = false;
    for line in stdout.lines().map(str::trim) {
        if let Some(v) = line.strip_prefix("ARCHS ") {
            archs = v.split_whitespace().map(|a| a.split(':').next().unwrap_or(a).to_string()).collect();
        } else if let Some(v) = line.strip_prefix("DEV ") {
            let mut parts = v.splitn(5, ' ');
            let (Some(i), Some(arch), Some(integ), Some(mem)) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
                continue;
            };
            let (Ok(index), Ok(memory_mib)) = (i.parse(), mem.parse()) else { continue };
            devices.push(HipDevice {
                index,
                arch: arch.to_string(),
                integrated: integ == "1",
                memory_mib,
                name: parts.next().unwrap_or("").trim().to_string(),
            });
        } else if line == "END" {
            ended = true;
        }
    }
    ended.then_some((archs, devices))
}

/// The device ComfyUI should compute on, or nothing to leave the start as it
/// was. Only a device whose kernels the torch carries can win. Among those a
/// dedicated card beats a processor graphics, then more memory wins, then
/// HIP's lower number. With one device there is nothing to choose.
pub(crate) fn pick_device(archs: &[String], devices: &[HipDevice]) -> Option<u32> {
    if devices.len() < 2 {
        return None;
    }
    devices
        .iter()
        .filter(|d| archs.contains(&d.arch))
        .max_by_key(|d| {
            let integrated = d.integrated || crate::commands::torch_wheels::amd_is_integrated(&d.name);
            (!integrated, d.memory_mib, std::cmp::Reverse(d.index))
        })
        .map(|d| d.index)
}

/// Should LU choose a card at all? Pure, so every case is a unit test.
pub(crate) fn wants_a_choice(
    os: &str,
    picked_by_user: bool,
    user_args: &[String],
    env_pins: bool,
    has_nvidia: bool,
    amd_adapters: usize,
) -> bool {
    matches!(os, "windows" | "linux")
        && !picked_by_user
        && !user_args.iter().any(|a| a == "--cuda-device" || a == "--default-device")
        && !env_pins
        && !has_nvidia
        && amd_adapters >= 2
}

fn run_probe(python: &str) -> Option<String> {
    let mut cmd = crate::python::python_command(python);
    cmd.arg("-I")
        .arg("-c")
        .arg(DEVICE_PROBE_SRC)
        .env_remove("HIP_VISIBLE_DEVICES")
        .env_remove("CUDA_VISIBLE_DEVICES")
        .env_remove("ROCR_VISIBLE_DEVICES")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::process_util::no_window());
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = String::new();
        let _ = (&mut stdout).take(64 * 1024).read_to_string(&mut buf);
        buf
    });
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return reader.join().ok(),
            Ok(None) if started.elapsed() < PROBE_TIMEOUT => std::thread::sleep(Duration::from_millis(100)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// One answer per ComfyUI interpreter for the life of the app: the probe
/// imports torch, which takes seconds, and the cards do not change while LU
/// runs.
fn cache() -> &'static Mutex<HashMap<String, Option<u32>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Option<u32>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The value for `--cuda-device` when LU has to choose the card, or nothing.
/// Holds no lock of the app state across the probe.
pub fn comfy_device(state: &AppState, python: &str, user_args: &[String]) -> Option<String> {
    let os = if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        return None;
    };
    let picked_by_user = crate::commands::gpu_roles::effective_selection(state, crate::commands::gpu_roles::GpuRole::Comfy)
        .is_some_and(|s| !s.indices.is_empty());
    let env_pins = ["HIP_VISIBLE_DEVICES", "CUDA_VISIBLE_DEVICES", "ROCR_VISIBLE_DEVICES"]
        .iter()
        .any(|k| std::env::var_os(k).is_some());
    // Cheap gates first: the hardware probe only runs when nothing else
    // already decided.
    if !wants_a_choice(os, picked_by_user, user_args, env_pins, false, 2) {
        return None;
    }
    if let Some(hit) = cache().lock().ok().and_then(|c| c.get(python).cloned()) {
        return hit.map(|i| i.to_string());
    }
    let gpus = crate::commands::gpu::detect_gpus().unwrap_or_default();
    let has_nvidia = gpus.iter().any(|g| g.vendor == "nvidia");
    let amd = gpus.iter().filter(|g| g.vendor == "amd").count();
    let pick = if wants_a_choice(os, picked_by_user, user_args, env_pins, has_nvidia, amd) {
        let answer = run_probe(python).and_then(|out| parse_device_probe(&out));
        let pick = answer.as_ref().and_then(|(archs, devs)| pick_device(archs, devs));
        match (&answer, pick) {
            (Some((archs, devs)), Some(i)) => {
                let d = devs.iter().find(|d| d.index == i);
                tracing::info!(device = i, arch = d.map(|d| d.arch.as_str()).unwrap_or(""), carried = %archs.join(" "), "comfyui amd card chosen");
            }
            (Some((archs, devs)), None) => {
                tracing::warn!(devices = devs.len(), carried = %archs.join(" "), "comfyui amd card: none to choose");
            }
            (None, _) => tracing::warn!("comfyui amd card: device probe gave no answer"),
        }
        pick
    } else {
        None
    };
    if let Ok(mut c) = cache().lock() {
        c.insert(python.to_string(), pick);
    }
    pick.map(|i| i.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dev(index: u32, arch: &str, integrated: bool, memory_mib: u64, name: &str) -> HipDevice {
        HipDevice { index, arch: arch.into(), integrated, memory_mib, name: name.into() }
    }

    fn carried(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_7800x3d_with_a_7900_xt_computes_on_the_card_even_when_hip_lists_the_igpu_first() {
        // GH #307. The order a Windows HIP gives is not fixed, so both orders.
        let archs = carried(&["gfx1100"]);
        let igpu_first = [
            dev(0, "gfx1036", true, 2048, "AMD Radeon(TM) Graphics"),
            dev(1, "gfx1100", false, 20464, "AMD Radeon RX 7900 XT"),
        ];
        assert_eq!(pick_device(&archs, &igpu_first), Some(1));
        let card_first = [
            dev(0, "gfx1100", false, 20464, "AMD Radeon RX 7900 XT"),
            dev(1, "gfx1036", true, 2048, "AMD Radeon(TM) Graphics"),
        ];
        assert_eq!(pick_device(&archs, &card_first), Some(0));
    }

    #[test]
    fn a_7950x_with_a_7900_xtx_computes_on_the_card() {
        let archs = carried(&["gfx1100"]);
        let devs = [
            dev(0, "gfx1036", false, 512, "AMD Radeon(TM) Graphics"),
            dev(1, "gfx1100", false, 24560, "AMD Radeon RX 7900 XTX"),
        ];
        // torch did not flag the iGPU as integrated: its name and its missing
        // kernels still keep it out.
        assert_eq!(pick_device(&archs, &devs), Some(1));
    }

    #[test]
    fn an_igpu_alone_is_left_exactly_as_before() {
        let archs = carried(&["gfx1100"]);
        assert_eq!(pick_device(&archs, &[dev(0, "gfx1036", true, 2048, "AMD Radeon(TM) Graphics")]), None);
        assert_eq!(pick_device(&archs, &[]), None);
    }

    #[test]
    fn a_named_apu_the_wheel_carries_still_loses_to_the_card() {
        // 8700G (780M, gfx1103) and an RX 7900 XT, with a torch that carries
        // both targets: the card wins although the APU would run.
        let archs = carried(&["gfx1100", "gfx1103"]);
        let devs = [
            dev(0, "gfx1103", false, 16384, "AMD Radeon(TM) 780M Graphics"),
            dev(1, "gfx1100", false, 20464, "AMD Radeon RX 7900 XT"),
        ];
        assert_eq!(pick_device(&archs, &devs), Some(1));
    }

    #[test]
    fn no_device_the_torch_carries_means_no_choice() {
        let archs = carried(&["gfx1201"]);
        let devs = [
            dev(0, "gfx1036", true, 2048, "AMD Radeon(TM) Graphics"),
            dev(1, "gfx1100", false, 20464, "AMD Radeon RX 7900 XT"),
        ];
        assert_eq!(pick_device(&archs, &devs), None);
    }

    #[test]
    fn two_equal_cards_keep_hips_first() {
        let archs = carried(&["gfx1100"]);
        let devs = [
            dev(0, "gfx1100", false, 24560, "AMD Radeon RX 7900 XTX"),
            dev(1, "gfx1100", false, 24560, "AMD Radeon RX 7900 XTX"),
        ];
        assert_eq!(pick_device(&archs, &devs), Some(0));
    }

    #[test]
    fn the_probe_output_is_read_back_whole_and_a_cut_one_is_no_answer() {
        let out = "ARCHS gfx1100 gfx1201:xnack-\nDEV 0 gfx1036 1 2048 AMD Radeon(TM) Graphics\n\
                   DEV 1 gfx1100 0 20464 AMD Radeon RX 7900 XT\nEND\n";
        let (archs, devs) = parse_device_probe(out).expect("complete");
        assert_eq!(archs, vec!["gfx1100", "gfx1201"]);
        assert_eq!(devs[0], dev(0, "gfx1036", true, 2048, "AMD Radeon(TM) Graphics"));
        assert_eq!(devs[1], dev(1, "gfx1100", false, 20464, "AMD Radeon RX 7900 XT"));
        assert_eq!(parse_device_probe("ARCHS gfx1100\nDEV 0 gfx1100 0 20464 RX\n"), None);
        assert_eq!(parse_device_probe(""), None);
    }

    #[test]
    fn lu_only_chooses_where_nobody_else_did() {
        let none: Vec<String> = vec![];
        assert!(wants_a_choice("windows", false, &none, false, false, 2));
        assert!(wants_a_choice("linux", false, &none, false, false, 2));
        assert!(!wants_a_choice("macos", false, &none, false, false, 2));
        assert!(!wants_a_choice("windows", true, &none, false, false, 2), "the user's pick");
        assert!(!wants_a_choice("windows", false, &["--cuda-device".into(), "0".into()], false, false, 2), "start script");
        assert!(!wants_a_choice("windows", false, &["--default-device".into(), "1".into()], false, false, 2), "start script");
        assert!(!wants_a_choice("windows", false, &none, true, false, 2), "LU's own environment");
        assert!(!wants_a_choice("windows", false, &none, false, true, 2), "NVIDIA renders");
        assert!(!wants_a_choice("windows", false, &none, false, false, 1), "one adapter");
    }

    #[test]
    fn the_probe_never_inherits_a_device_pin_and_runs_isolated() {
        let src = include_str!("amd_compute_card.rs");
        let body = &src[src.find("fn run_probe(").unwrap()..src.find("fn cache(").unwrap()];
        for var in ["HIP_VISIBLE_DEVICES", "CUDA_VISIBLE_DEVICES", "ROCR_VISIBLE_DEVICES"] {
            assert!(body.contains(&format!(".env_remove(\"{var}\")")), "{var}");
        }
        assert!(body.contains(".arg(\"-I\")"));
        assert!(body.contains("PROBE_TIMEOUT"));
    }

    #[test]
    fn both_comfyui_starts_pass_the_chosen_card() {
        let src = include_str!("process.rs");
        for name in ["fn start_comfyui_blocking", "pub fn auto_start_comfyui"] {
            let body = &src[src.find(name).unwrap()..];
            let body = &body[..body.find("cmd.spawn()").unwrap()];
            assert!(body.contains("amd_compute_card::comfy_device(state,"), "{name}");
            assert!(body.contains("\"--cuda-device\""), "{name}");
        }
    }
}
