//! Memory settings for a ComfyUI that dies in its runs (GH #368).
//!
//! The report: a 6 GB card, Windows, about every second edit ends with
//! ComfyUI gone and no traceback. ComfyUI's "model compiler" (on by default
//! with its dynamic VRAM) records every allocation of a sampling step in a
//! graph inside comfy-aimdo, a native library. In 0.6.0, the version ComfyUI
//! 0.46.0 pins, a card that fills up inside that graph ends the process:
//! `malloc_graph_alloc` marks the graph failed, `malloc_graph_free` then no
//! longer claims the graph's own pointers, they reach the driver's
//! `cuMemFreeAsync`, and torch throws out of a destructor
//! (comfy-aimdo#153). A large graph also overflows the stack of a Windows
//! thread when it is taken down, and the next run dies (#125, #138). Qwen-Image
//! 2.1, LU's edit model, samples inside that graph. Without it the same full
//! card is an ordinary "out of memory" that ComfyUI reports and survives.
//!
//! So a small card starts without the compiler. Every other card starts as
//! before and goes one step down after a crash in a run. The step is
//! remembered for this ComfyUI folder and version: a newer ComfyUI may have
//! the bug fixed and gets a fresh try.

use std::path::{Path, PathBuf};

use super::comfy_exit::ComfyExitKind;

/// Below this the models of a run never fit whole, so the compiler's CUDA
/// graphs (they need every weight of a block on the card) rarely apply, and
/// running full inside the graph is the normal case.
const SMALL_CARD_MIB: u64 = 14 * 1024;

/// What each step adds to the ones before it.
const STEPS: [&[&str]; 2] = [
    &["--disable-comfy-compiler"],
    // The older loader that plans by estimate. Slower, and the native memory
    // library is out of the way. Pinned memory is system memory Windows cannot
    // page out, up to 40 % of it.
    &["--disable-dynamic-vram", "--disable-pinned-memory"],
];

/// The flags of a step that this ComfyUI knows. An unknown one would end it in
/// argparse before it prints a line. `cli` is the text of its `cli_args.py`.
fn flags(step: usize, cli: &str) -> Vec<&'static str> {
    STEPS[..step.min(STEPS.len())]
        .iter()
        .flat_map(|s| s.iter().copied())
        .filter(|f| cli.contains(&format!("\"{f}\"")))
        .collect()
}

/// How the ComfyUI that runs now was started. Kept in the app state so that
/// its end can move the next start one step down.
#[derive(Debug, Clone, Default)]
pub struct CarefulStart {
    config: PathBuf,
    folder: PathBuf,
    version: String,
    cli: String,
    step: usize,
}

const MEMORY_KEY: &str = "comfyui_careful_memory";

fn remembered(config: &Path, folder: &Path, version: &str) -> usize {
    let entry = std::fs::read_to_string(config)
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|j| j.get(MEMORY_KEY).cloned());
    let Some(e) = entry else { return 0 };
    let same = e["comfyui"].as_str().map(Path::new) == Some(folder) && e["version"].as_str() == Some(version);
    if same { e["step"].as_u64().unwrap_or(0) as usize } else { 0 }
}

impl CarefulStart {
    /// `card_mib` is the memory of the card ComfyUI computes on, None when it
    /// cannot be read.
    pub fn plan(config: PathBuf, folder: &Path, card_mib: Option<u64>) -> Self {
        let version = super::comfy_attention::read_comfyui_version(folder).map(|v| v.to_string()).unwrap_or_default();
        let cli = std::fs::read_to_string(folder.join("comfy").join("cli_args.py")).unwrap_or_default();
        let small = usize::from(card_mib.is_some_and(|m| m < SMALL_CARD_MIB));
        let step = remembered(&config, folder, &version).clamp(small, STEPS.len());
        Self { config, folder: folder.to_path_buf(), version, cli, step }
    }

    pub fn flags(&self) -> Vec<&'static str> {
        flags(self.step, &self.cli)
    }

    /// The last step also leaves out what LU itself adds for speed.
    pub fn plain(&self) -> bool {
        self.step >= STEPS.len()
    }

    /// Go down after an end like `kind`, and remember it. False when there is
    /// nothing left to change, or when the end does not speak of memory.
    pub fn step_down(&mut self, kind: ComfyExitKind) -> bool {
        let from = match kind {
            ComfyExitKind::Ended => return false,
            ComfyExitKind::Crash | ComfyExitKind::GraphicsMemory => self.step + 1,
            // Too little system memory: the compiler is not what holds it.
            ComfyExitKind::SystemMemory | ComfyExitKind::Killed => STEPS.len(),
        };
        // A ComfyUI too old for the flags of a step goes on to the next one.
        let now = self.flags();
        let Some(step) = (from.max(self.step + 1)..=STEPS.len()).find(|s| flags(*s, &self.cli) != now) else {
            return false;
        };
        self.step = step;
        crate::config_file::update_or_log(&self.config, |json| {
            json[MEMORY_KEY] = serde_json::json!({
                "comfyui": self.folder.to_string_lossy(),
                "version": self.version,
                "step": step,
            });
        });
        true
    }
}

/// Did ComfyUI end inside a run? Only then the run's memory is the suspect,
/// not a broken install that dies while it starts.
pub fn ended_in_a_run(tail: &[String]) -> bool {
    let last = |needle: &str| tail.iter().rposition(|l| l.contains(needle));
    match (last("got prompt"), last("Prompt executed in")) {
        (Some(got), Some(done)) => got > done,
        (got, _) => got.is_some(),
    }
}

/// The memory of the card ComfyUI will compute on: the picked one, otherwise
/// the smallest, since torch's order is not nvidia-smi's.
/// `cards` are index and memory as nvidia-smi names them.
pub fn card_mib(cards: &[(u32, Option<u64>)], pick: Option<&super::gpu::GpuSelection>) -> Option<u64> {
    let picked = pick.filter(|p| p.vendor == "nvidia").and_then(|p| p.indices.first());
    match picked {
        Some(i) => cards.iter().find(|c| c.0 == *i).and_then(|c| c.1),
        None => cards.iter().filter_map(|c| c.1).min(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The argument lines of ComfyUI 0.46.0, comfy/cli_args.py.
    const CLI: &str = r#"
parser.add_argument("--disable-dynamic-vram", action="store_true")
parser.add_argument("--disable-comfy-compiler", action="store_true")
parser.add_argument("--disable-pinned-memory", action="store_true")
"#;

    fn install(name: &str, cli: &str, version: &str) -> (PathBuf, PathBuf, crate::os_paths::TestDir) {
        let dir = crate::os_paths::test_dir(name);
        let comfy = dir.join("ComfyUI");
        std::fs::create_dir_all(comfy.join("comfy")).unwrap();
        std::fs::write(comfy.join("comfy/cli_args.py"), cli).unwrap();
        std::fs::write(comfy.join("comfyui_version.py"), format!("__version__ = \"{version}\"\n")).unwrap();
        (dir.join("config.json"), comfy, dir)
    }

    #[test]
    fn a_6_gb_card_starts_without_the_model_compiler_and_a_large_one_as_before() {
        let (config, comfy, _dir) = install("careful-small", CLI, "0.46.0");
        let flags = |mib| CarefulStart::plan(config.clone(), &comfy, mib).flags();
        assert_eq!(flags(Some(6144)), ["--disable-comfy-compiler"]);
        assert_eq!(flags(Some(12282)), ["--disable-comfy-compiler"]);
        assert!(flags(Some(16380)).is_empty());
        assert!(flags(None).is_empty());
        assert!(!config.exists(), "planning a start writes nothing");
    }

    #[test]
    fn every_crash_goes_one_step_down_and_the_next_start_remembers_it() {
        let (config, comfy, _dir) = install("careful-steps", CLI, "0.46.0");
        let mut start = CarefulStart::plan(config.clone(), &comfy, Some(24564));
        assert!(start.step_down(ComfyExitKind::Crash));
        let mut start = CarefulStart::plan(config.clone(), &comfy, Some(24564));
        assert_eq!(start.flags(), ["--disable-comfy-compiler"]);
        assert!(!start.plain());
        assert!(start.step_down(ComfyExitKind::GraphicsMemory));
        let mut start = CarefulStart::plan(config.clone(), &comfy, Some(24564));
        assert_eq!(start.flags(), ["--disable-comfy-compiler", "--disable-dynamic-vram", "--disable-pinned-memory"]);
        assert!(start.plain());
        assert!(!start.step_down(ComfyExitKind::Crash), "nothing left to change");
    }

    #[test]
    fn full_system_memory_goes_straight_to_the_last_step_and_a_plain_end_nowhere() {
        let (config, comfy, _dir) = install("careful-ram", CLI, "0.46.0");
        let mut start = CarefulStart::plan(config.clone(), &comfy, None);
        assert!(!start.step_down(ComfyExitKind::Ended));
        assert!(!config.exists());
        assert!(start.step_down(ComfyExitKind::SystemMemory));
        assert!(start.flags().contains(&"--disable-pinned-memory"));
    }

    #[test]
    fn another_version_or_folder_starts_afresh_and_other_settings_stay() {
        let (config, comfy, _dir) = install("careful-version", CLI, "0.46.0");
        std::fs::write(&config, r#"{"comfyui_port": 8189}"#).unwrap();
        CarefulStart::plan(config.clone(), &comfy, None).step_down(ComfyExitKind::Crash);
        assert!(std::fs::read_to_string(&config).unwrap().contains("8189"));
        std::fs::write(comfy.join("comfyui_version.py"), "__version__ = \"0.51.0\"\n").unwrap();
        assert!(CarefulStart::plan(config.clone(), &comfy, None).flags().is_empty());
        let (_, other, _dir) = install("careful-other", CLI, "0.46.0");
        assert!(CarefulStart::plan(config, &other, None).flags().is_empty());
    }

    #[test]
    fn a_comfyui_that_does_not_know_a_flag_never_gets_it() {
        let old = r#"parser.add_argument("--disable-pinned-memory", action="store_true")"#;
        let (config, comfy, _dir) = install("careful-old", old, "0.30.0");
        let mut start = CarefulStart::plan(config.clone(), &comfy, Some(6144));
        assert!(start.flags().is_empty());
        assert!(start.step_down(ComfyExitKind::Crash));
        assert_eq!(start.flags(), ["--disable-pinned-memory"]);
        std::fs::remove_file(comfy.join("comfy/cli_args.py")).unwrap();
        let mut none = CarefulStart::plan(config, &comfy, Some(6144));
        assert!(none.flags().is_empty() && !none.step_down(ComfyExitKind::Crash));
    }

    #[test]
    fn only_an_end_inside_a_run_counts() {
        let tail = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(ended_in_a_run(&tail(&["[INFO] got prompt", "Requested to load QwenImage21"])));
        assert!(ended_in_a_run(&tail(&["got prompt", "Prompt executed in 9.10 seconds", "got prompt"])));
        assert!(!ended_in_a_run(&tail(&["got prompt", "Prompt executed in 9.10 seconds"])));
        assert!(!ended_in_a_run(&tail(&["ImportError: DLL load failed"])));
    }

    #[test]
    fn the_picked_card_decides_and_without_a_pick_the_smallest() {
        let cards = [(0, Some(24564)), (1, Some(6144))];
        let pick = |vendor: &str, indices: Vec<u32>| super::super::gpu::GpuSelection { vendor: vendor.into(), indices };
        assert_eq!(card_mib(&cards, None), Some(6144));
        assert_eq!(card_mib(&cards, Some(&pick("auto", vec![]))), Some(6144));
        assert_eq!(card_mib(&cards, Some(&pick("nvidia", vec![0]))), Some(24564));
        assert_eq!(card_mib(&[], None), None);
    }
}
