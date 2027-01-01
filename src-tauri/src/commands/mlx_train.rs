//! Character training on the Mac: a Z-Image Turbo LoRA from the photos of
//! the Train tab, made by `mflux-train` of the second image engine.
//!
//! On Windows and Linux the character trainer is musubi-tuner on CUDA
//! (`commands::trainer`). A Mac has no CUDA. The image engine it already has,
//! mflux 0.22.0, carries a trainer of its own, and a character trained with
//! it is a file the Mac's Create reads like any other LoRA: it lands in the
//! Mac's LoRA folder (`mlx_loras`) under the name the Windows trainer gives
//! its characters, `char_<trigger>_zimage.safetensors`, so the Use shelf and
//! the character chip find it.
//!
//! Read from the engine at 0.22.0 (`models/common/training/runner.py`,
//! `trainer.py`, `state/training_spec.py`,
//! `models/z_image/training_adapter/z_image_training_adapter.py`,
//! `models/z_image/README.md`), 15.10.2026:
//!   - The trainer runs on Z-Image Turbo and then always loads Ostris'
//!     training adapter, which undoes the distillation while the LoRA learns
//!     and is switched off again for the result. The runner names it as a
//!     hub file; this module fetches it once at one revision into the packs
//!     folder and hands the runner the local file.
//!   - It trains on the packs Create already runs (`model_path`), quantized
//!     ones included: the LoRA wraps `nn.QuantizedLinear` like `nn.Linear`.
//!     So a Mac that makes Z-Image pictures needs no 19 GB base download.
//!   - The result is saved with `diffusion_model.<layer>.lora_A/B` keys,
//!     which the Z-Image mapping of the same engine reads for a picture.
//!   - Steps are `epochs x photos`; a step is one photo at one noise level.
//!   - `gradient_checkpointing` keeps "weights plus two blocks" in memory
//!     instead of "weights plus every block", about 30 % slower.
//!
//! One run at a time, as a process of its own that the app starts, reads and
//! can end, like a track of the music lane (`commands::music`): it holds a
//! whole model and is refused beside an image, a track or a video.

use super::mflux::{self, Pack};
use crate::commands::trainer::TrainBase;
use crate::commands::{bad_request, internal, CmdResult};
use crate::os_error;
use crate::state::AppState;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::Mutex;
use std::time::{Duration, Instant};

// ── The pins ──────────────────────────────────────────────────────────

/// The training adapter the engine loads for Z-Image Turbo
/// (`TrainingRunner.ZIMAGE_TURBO_TRAINING_ADAPTER`), Apache 2.0. The commit
/// and the size are what the hub listed on 15.10.2026; the file's sha256 is
/// `20a541d3...2265f6`, as its LFS pointer says.
pub(crate) const ADAPTER_REPO: &str = "ostris/zimage_turbo_training_adapter";
pub(crate) const ADAPTER_REVISION: &str = "654cd1bf8b3589d9442cb1c5e35221879e1af4f3";
pub(crate) const ADAPTER_FILE: &str = "zimage_turbo_training_adapter_v2.safetensors";
pub(crate) const ADAPTER_BYTES: u64 = 340_194_488;

/// The packs a character is trained on, in the order they are taken. The
/// 4-bit pack first: its run was measured (see `MIN_RAM_GB`), and a LoRA of
/// it works on the 8-bit pack as well, as both are the same model.
const BASES: [&Pack; 2] = [&mflux::ZIMAGE_TURBO_4BIT, &mflux::ZIMAGE_TURBO_8BIT];

/// The smallest Mac a run is started on. Measured on a 48 GB M5 Pro with
/// the 4-bit pack, ten photos at 768 pixels and the memory savers below
/// (15.10.2026): free memory went from 72 % to 57 % at the peak, about 7 GB
/// for the run, at 6.9 s a step. The pack alone asks 16 GB of a Mac to make
/// a picture; a training holds more of it longer, so 24.
pub(crate) const MIN_RAM_GB: u32 = 24;

/// The longest side of a photo as it is trained, like the Windows recipe.
const RESOLUTION: u32 = 768;
/// The most the engine's pool of freed buffers may hold, in GB.
const CACHE_LIMIT_GB: f64 = 2.0;
/// The rank of every layer of the LoRA, and its learning rate.
const RANK: u32 = 16;
/// 4e-4 for a character, measured on 29.11.2026 (M5 Pro, Z-Image Turbo
/// 4-bit, six photos of one woman): at 1e-4 the finished character came out
/// only at strength 1.4 and more, so the app's 0.8 drew a stranger. At 4e-4
/// and 0.8 face and clothes held on a park bench and in a library from 200
/// steps on, and nothing burnt up to 1200; a beach at night in a red dress
/// followed the prompt at every step count.
const LEARNING_RATE: f64 = 4e-4;
/// A style keeps the rate it had: it learns over many subjects and is not
/// measured at the character's rate.
const STYLE_LEARNING_RATE: f64 = 1e-4;

/// The config of `kind`: a style trains at its own rate.
fn for_kind(mut conf: Value, kind: crate::commands::trainer::TrainKind) -> Value {
    if kind == crate::commands::trainer::TrainKind::Style {
        conf["optimizer"]["learning_rate"] = Value::from(STYLE_LEARNING_RATE);
    }
    conf
}
/// The layers of every one of the 30 blocks that learn: attention and the
/// feed forward part, as in the engine's example.
const LAYERS: [&str; 7] = [
    "attention.to_q",
    "attention.to_k",
    "attention.to_v",
    "attention.to_out.0",
    "feed_forward.w1",
    "feed_forward.w2",
    "feed_forward.w3",
];
const BLOCKS: u32 = 30;

/// A base a run fetches itself, once, into a folder of its own beside the
/// packs: the repository at one commit, the engine's file patterns, and the
/// big files with their size, which say whether it is there whole.
pub(crate) struct FetchedBase {
    pub repo: &'static str,
    pub revision: &'static str,
    pub dir: &'static str,
    patterns: &'static [&'static str],
    files: &'static [(&'static str, u64)],
    /// What the runner and the progress call it.
    family: &'static str,
    pub label: &'static str,
}

impl FetchedBase {
    pub(crate) fn bytes(&self) -> u64 {
        self.files.iter().map(|(_, b)| b).sum()
    }

    fn dir_in(&self, root: &Path) -> PathBuf {
        root.join(self.dir)
    }

    fn ready(&self, root: &Path) -> bool {
        let dir = self.dir_in(root);
        self.files.iter().all(|(f, bytes)| std::fs::metadata(dir.join(f)).is_ok_and(|m| m.len() == *bytes))
    }
}

/// 3.1.4: FLUX.2 Klein on the Mac. The engine trains the undistilled base
/// (`models/flux2/README.md` at 0.22.0: "Training also supports
/// `flux2-klein-base-4b`"), and the LoRA runs on the distilled Klein 4B pack
/// Create already makes pictures with: both are the same model with the
/// same layer names (checked on the two files' headers, 20.11.2026).
/// The weights come from Black Forest Labs' own repository at one commit,
/// licence Apache 2.0, the engine's own file patterns
/// (`flux2_weight_definition.py` `get_download_patterns`). Sizes as the hub
/// lists them on 20.11.2026. The sha256 of all four files was checked
/// against the hub's LFS sums after the first real run (20.11.2026), the
/// transformer's is `e1096746...a473bb6`.
pub(crate) const FLUX2_BASE: FetchedBase = FetchedBase {
    repo: "black-forest-labs/FLUX.2-klein-base-4B",
    revision: "a3b4f4849157f664bdbc776fd7453c2783562f4d",
    dir: "flux2-klein-base-4b-train",
    patterns: &[
        "vae/*.safetensors",
        "vae/*.json",
        "transformer/*.safetensors",
        "transformer/*.json",
        "text_encoder/*.safetensors",
        "text_encoder/*.json",
        "tokenizer/**",
        "added_tokens.json",
        "chat_template.jinja",
    ],
    files: &[
        ("transformer/diffusion_pytorch_model.safetensors", 7_751_109_744),
        ("text_encoder/model-00001-of-00002.safetensors", 4_967_215_360),
        ("text_encoder/model-00002-of-00002.safetensors", 3_077_766_632),
        ("vae/diffusion_pytorch_model.safetensors", 168_120_878),
    ],
    family: "flux2",
    label: "FLUX.2 Klein base 4B",
};

/// 3.1.4: Krea 2 on the Mac (the Zentrale, 27.11.2026). The engine trains
/// Krea 2 (`krea2_training_adapter.py` at 0.22.0, a QLoRA over the
/// quantized base), and Krea's own advice is to train on Raw and use the
/// result with Turbo, the same architecture with the same layer names. Raw
/// comes as the engine's own 4-bit pack (mflux-community, licence "Krea 2
/// Community License", the base `krea/Krea-2-Raw`), not from Krea's
/// repository, which is gated behind a hub account; the Turbo pack Create
/// makes Krea 2 pictures with is the 4-bit one of the same publisher, so a
/// character is trained and used at the same precision (A66). The pack keeps
/// its transformer as mflux shards at the root, which the loader reads first
/// (`weight_loader.py` `_load_component`, save subdir ""). Sizes and sha256
/// as the hub lists them on 27.11.2026, e.g. `0.safetensors` `8c847951...7097827`.
pub(crate) const KREA2_BASE: FetchedBase = FetchedBase {
    repo: "mflux-community/krea-2-raw-mflux-q4",
    revision: "8da334d1ad6d1499a8cfa529665995f41f734c1f",
    dir: "krea-2-raw-4bit-train",
    patterns: &[
        "*.safetensors",
        "model.safetensors.index.json",
        "manifest.json",
        "text_encoder/*",
        "tokenizer/*",
        "vae/*",
    ],
    files: &[
        ("0.safetensors", 2_142_209_980),
        ("1.safetensors", 2_141_976_377),
        ("2.safetensors", 2_141_976_425),
        ("3.safetensors", 787_372_772),
        ("text_encoder/0.safetensors", 2_141_144_740),
        ("text_encoder/1.safetensors", 2_120_876_181),
        ("text_encoder/2.safetensors", 2_118_243_253),
        ("text_encoder/3.safetensors", 1_664_715_675),
        ("tokenizer/tokenizer.json", 11_422_650),
        ("vae/0.safetensors", 507_149_529),
    ],
    family: "krea2",
    label: "Krea 2 Raw 4-bit",
};

/// FLUX.2 Klein 4B: five double and twenty single blocks (the base file's
/// own header). The layers are the ones of the engine's example.
const FLUX2_DOUBLE_BLOCKS: u32 = 5;
const FLUX2_SINGLE_BLOCKS: u32 = 20;
const FLUX2_DOUBLE_LAYERS: [&str; 12] = [
    "attn.to_q",
    "attn.to_k",
    "attn.to_v",
    "attn.to_out",
    "attn.add_q_proj",
    "attn.add_k_proj",
    "attn.add_v_proj",
    "attn.to_add_out",
    "ff.linear_in",
    "ff.linear_out",
    "ff_context.linear_in",
    "ff_context.linear_out",
];
const FLUX2_SINGLE_LAYERS: [&str; 2] = ["attn.to_qkv_mlp_proj", "attn.to_out"];

/// Krea 2: 28 single-stream blocks (`Krea2WeightDefinition`, `num_layers`),
/// each with an attention and a gated MLP, by the module names of the
/// engine's own LoRA mapping (`krea2_lora_mapping.py`).
const KREA2_BLOCKS: u32 = 28;
const KREA2_LAYERS: [&str; 8] = [
    "attn.wq",
    "attn.wk",
    "attn.wv",
    "attn.gate",
    "attn.wo",
    "mlp.gate",
    "mlp.up",
    "mlp.down",
];

/// The smallest Mac Krea 2 trains on. Measured on a 48 GB M5 Pro
/// (29.11.2026, six photos, Quick, 402 steps in 1 h 55 min, 17 s a step):
/// free memory never went below 42 % of 48 GB. The Zentrale set 48 GB: the
/// one Mac a training ran on. Using the character is held to the Krea 2
/// Turbo pack's own 32 GB (a picture with it peaked at 16.8 GB, `mlx.rs`).
pub(crate) const KREA2_MIN_RAM_GB: u32 = 48;

/// The bases a Mac trains: Z-Image (the Turbo pack), FLUX.2 Klein and
/// Krea 2 (the bases they fetch once; Krea 2 from 48 GB of memory). The
/// others are refused with their reason. `total_bytes` is the Mac's memory,
/// zero when it could not be read (then the size is not held against it).
fn mac_refusal(base: TrainBase, total_bytes: u64) -> Option<String> {
    match base {
        TrainBase::ZImage | TrainBase::Flux2Klein => None,
        TrainBase::Krea2 => {
            let have = (total_bytes as f64 / 1_073_741_824.0).round() as u32;
            (total_bytes > 0 && have < KREA2_MIN_RAM_GB)
                .then(|| format!("Krea 2 trains on a Mac with {KREA2_MIN_RAM_GB} GB of memory or more. This Mac has {have} GB."))
        }
        TrainBase::Qwen21 => Some("Qwen-Image 2.1 cannot be trained on a Mac: the Mac's image engine (mflux 0.22) has no trainer for it.".into()),
        TrainBase::Ideogram4 => Some("Ideogram 4 cannot be trained on a Mac: the Mac's image engine has no trainer for it.".into()),
    }
}

/// The base a run fetches itself, or None for Z-Image, which trains on the
/// Turbo pack Create runs.
fn fetched_base(base: TrainBase) -> Option<&'static FetchedBase> {
    match base {
        TrainBase::Flux2Klein => Some(&FLUX2_BASE),
        TrainBase::Krea2 => Some(&KREA2_BASE),
        _ => None,
    }
}

/// What Create offers (`TRAIN_PRESETS`), and what a run is held inside of,
/// as on Windows (`start_character_training`).
const DEFAULT_STEPS: u32 = 1200;
const MIN_STEPS: u32 = 100;
const MAX_STEPS: u32 = 4000;
pub(crate) const MIN_PHOTOS: usize = 4;
const MAX_PHOTOS: usize = 100;
const MAX_PHOTO_BYTES: usize = 40 * 1024 * 1024;

/// A run is ended after this long of silence, and for no other reason: a
/// step prints a line, the loading of the model takes a minute. Until 4.0.0
/// it was also ended after twelve hours, steps or not, and a Standard run of
/// Krea 2 on an M1 (over 36 s a step) never came to its end.
const STALL_AFTER: Duration = Duration::from_secs(10 * 60);

/// How often a run keeps its state on disk, in seconds, so that a stopped or
/// interrupted one goes on from there. By the clock and not by steps: a step
/// takes 7 seconds on one Mac and a minute on another. Not more often: a
/// state of Krea 2 is 640 MB, written twice by the engine, and a run is long.
const SAVE_EVERY_SECS: u64 = 15 * 60;

// ── Where it lives ────────────────────────────────────────────────────

fn venv_python() -> PathBuf {
    mflux::venv_dir().join("bin").join("python")
}

/// Beside the files of the other LoRAs the engine runs with (`lora_dir`).
fn adapter_dir(root: &Path) -> PathBuf {
    root.join("_loras").join(ADAPTER_REPO.replace('/', "--"))
}

fn adapter_ready(root: &Path) -> bool {
    std::fs::metadata(adapter_dir(root).join(ADAPTER_FILE)).is_ok_and(|m| m.len() == ADAPTER_BYTES)
}

/// The photos of a set, until the next set of the same name replaces them.
fn sets_root(root: &Path) -> PathBuf {
    mflux::scratch(root).join("train-sets")
}

/// The folders of the runs: config, job, photos and the kept state. A
/// folder goes when its character is made; that of a run that ended before
/// stays as long as it can be continued. Beside the packs and not in the
/// app's cache, which the system empties: there are hours of work in it.
fn runs_root(root: &Path) -> PathBuf {
    root.join("_train-runs")
}

/// Where the folders of the runs were until 4.0.0. None could be continued.
#[cfg(any(target_os = "macos", test))]
fn old_runs_root(root: &Path) -> PathBuf {
    mflux::scratch(root).join("train-runs")
}

fn run_pid_file(root: &Path) -> PathBuf {
    runs_root(root).join("run.pid")
}

/// The pack a run trains on: the first of `BASES` that is on disk whole.
fn base_pack(root: &Path) -> Option<&'static Pack> {
    BASES.into_iter().find(|p| mflux::pack_complete(&root.join(p.dir)))
}

/// The file a run writes: a character's, as the Windows trainer names it
/// (`parseLocalCharacterLora` in `src/api/trainer.ts`), or since 3.0.9 (P8)
/// a style's (`TrainKind::output_name`).
fn trained_file(kind: crate::commands::trainer::TrainKind, name: &str, base: TrainBase) -> String {
    format!("{}.safetensors", kind.output_name(name, base))
}

fn memory_refusal(total_bytes: u64) -> Option<String> {
    if total_bytes == 0 {
        return None;
    }
    let have = (total_bytes as f64 / 1_073_741_824.0).round() as u32;
    (have < MIN_RAM_GB).then(|| {
        format!(
            "Training a character needs a Mac with {MIN_RAM_GB} GB of memory, and this one has {have} GB. It was not started, because the run would fill the memory until the Mac stops answering."
        )
    })
}

/// PROVISIONAL: the free memory a Mac run starts with, in GB, per base.
/// - Krea 2, measured 29.11.2026 (M5 Pro, 48 GB): free memory went from
///   86 % before the run to 42 % at the lowest, 21.1 GB. The 2-minute
///   readings may have missed the peak, so 24.
/// - Z-Image, measured 15.10.2026 (see `MIN_RAM_GB`): about 7 GB, so 9.
/// - FLUX.2 Klein, NOT measured: transformer, encoder and the rest of its
///   base at 8 bits come to about half of the 16 GB of files, so 8.
fn free_memory_need_gb(base: TrainBase) -> u64 {
    match base {
        TrainBase::Krea2 => 24,
        TrainBase::Flux2Klein => 8,
        // The others are refused before this is asked.
        TrainBase::ZImage | TrainBase::Qwen21 | TrainBase::Ideogram4 => 9,
    }
}

/// Why a run does not start for lack of free memory, or None.
fn free_memory_refusal(base: TrainBase, free: Option<u64>, total: u64) -> Option<String> {
    crate::commands::trainer::ram_shortfall(&format!("Training {}", base.label()), "Mac", free_memory_need_gb(base) * 1024, free, total)
}

/// Why something that loads a model cannot start now, or None. Images,
/// tracks and videos ask this before they load theirs.
pub(crate) fn refusal() -> Option<&'static str> {
    busy().then_some("A character is being trained on this Mac. Wait for it to finish or stop it, then try again.")
}

// ── Status ────────────────────────────────────────────────────────────

#[derive(Deserialize, Default)]
struct StatusArgs {
    #[serde(default, rename = "trainBase")]
    train_base: Option<String>,
}

pub fn train_status(_state: &AppState, args: &Value) -> CmdResult {
    let a: StatusArgs = serde_json::from_value(args.clone()).unwrap_or_default();
    let train_base = TrainBase::from_arg(a.train_base.as_deref());
    let root = mflux::models_root();
    let base = base_pack(&root);
    Ok(json!({
        "engineReady": mflux::engine_ready(),
        "base": base.map(|p| p.dir),
        "adapterReady": adapter_ready(&root),
        "adapterBytes": ADAPTER_BYTES,
        "minRamGB": MIN_RAM_GB,
        "memoryRefusal": memory_refusal(crate::commands::system::total_memory_bytes()),
        "running": busy(),
        "trainBase": train_base.suffix(),
        "trainBaseRefusal": mac_refusal(train_base, crate::commands::system::total_memory_bytes()),
        "krea2MinRamGB": KREA2_MIN_RAM_GB,
        // The seconds a step of this base took in the last run on this Mac,
        // null before one was measured.
        "secondsPerStep": paces(&root).get(train_base.suffix()).copied(),
        "unfinished": unfinished(&root, running_job().as_deref()),
        // The base the picked model fetches on its first run: whether it is
        // here, how much it is and what it is called. None for Z-Image.
        "fetchedBase": fetched_base(train_base).map(|b| json!({
            "label": b.label,
            "ready": b.ready(&root),
            "bytes": b.bytes(),
        })),
    }))
}

// ── The photos ────────────────────────────────────────────────────────

/// What a photo is, read from its first bytes.
fn photo_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

fn set_dir(root: &Path, set: &str) -> Result<PathBuf, String> {
    let set = crate::commands::trainer::sanitize_component(set);
    if set.is_empty() {
        return Err("A training set needs a name.".to_string());
    }
    Ok(sets_root(root).join(set))
}

/// Write one photo and its caption into a set. The name is the hash of the
/// photo, so the same photo twice is one photo, and two photos whose names
/// differ only in characters a file name cannot hold stay two.
fn stage_in(dir: &Path, bytes: &[u8], caption: &str) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    if bytes.is_empty() {
        return Err("The photo is empty.".to_string());
    }
    if bytes.len() > MAX_PHOTO_BYTES {
        return Err("The photo is larger than 40 MB.".to_string());
    }
    let ext = photo_ext(bytes).ok_or("The photo is not a PNG, JPG or WebP file.")?;
    if count_photos(dir) >= MAX_PHOTOS {
        return Err(format!("A character trains on at most {MAX_PHOTOS} photos."));
    }
    let stem: String = Sha256::digest(bytes).iter().take(12).map(|b| format!("{b:02x}")).collect();
    std::fs::create_dir_all(dir).map_err(|e| format!("Could not create the folder for the photos: {}", os_error::english(&e)))?;
    std::fs::write(dir.join(format!("{stem}.{ext}")), bytes).map_err(|e| format!("Could not write the photo: {}", os_error::english(&e)))?;
    // The engine pairs every photo with the text file of the same name, and
    // a photo without one is not trained on.
    std::fs::write(dir.join(format!("{stem}.txt")), caption.trim()).map_err(|e| format!("Could not write the caption: {}", os_error::english(&e)))?;
    Ok(format!("{stem}.{ext}"))
}

fn count_photos(dir: &Path) -> usize {
    std::fs::read_dir(dir)
        .map(|it| {
            it.flatten()
                .filter(|e| {
                    let p = e.path();
                    let photo = p.extension().and_then(|x| x.to_str()).is_some_and(|x| ["png", "jpg", "webp"].contains(&x));
                    photo && p.with_extension("txt").is_file()
                })
                .count()
        })
        .unwrap_or(0)
}

#[derive(Deserialize)]
struct StageArgs {
    set: String,
    /// The photo as base64, without a `data:` prefix.
    data: String,
    caption: String,
}

pub fn train_stage(_state: &AppState, args: &Value) -> CmdResult {
    let a: StageArgs = serde_json::from_value(args.clone()).map_err(|e| bad_request(e.to_string()))?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(a.data.as_bytes()).map_err(|_| bad_request("The photo could not be read."))?;
    let dir = set_dir(&mflux::models_root(), &a.set).map_err(bad_request)?;
    let staged = stage_in(&dir, &bytes, &a.caption).map_err(bad_request)?;
    Ok(json!({ "staged": staged }))
}

#[derive(Deserialize)]
struct SetArgs {
    set: String,
}

pub fn train_clear(_state: &AppState, args: &Value) -> CmdResult {
    let a: SetArgs = serde_json::from_value(args.clone()).map_err(|e| bad_request(e.to_string()))?;
    let dir = set_dir(&mflux::models_root(), &a.set).map_err(bad_request)?;
    // The set a run is reading from is not emptied under it.
    if busy() {
        return Err(bad_request("A character is being trained on this Mac. Wait for it to finish or stop it."));
    }
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| internal(format!("Could not clear the photos: {}", os_error::english(&e))))?;
    }
    Ok(json!({ "ok": true }))
}

// ── A run that can go on ──────────────────────────────────────────────

/// What a run is, written beside it, so that it can be continued after a
/// stop, a crash or a restart.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct RunNote {
    job: String,
    trigger: String,
    /// "character" or "style".
    kind: String,
    train_base: String,
    /// The folder of the model it trains on.
    model: String,
    photos: usize,
    steps: u32,
}

/// A run that ended before its character was made, as the panel shows it.
#[derive(Clone, Debug, Serialize, PartialEq)]
struct Unfinished {
    #[serde(flatten)]
    run: RunNote,
    /// The step its kept state is at.
    step: u32,
    bytes: u64,
}

fn note_file(work: &Path) -> PathBuf {
    work.join("run.json")
}

/// Where the runner puts a finished state (`keep_the_state`). The engine
/// finds the photos from here as well when the folder was moved.
fn kept_dir(work: &Path) -> PathBuf {
    work.join("checkpoints").join("kept")
}

/// The newest state of a run and its step: `0000640_checkpoint.zip`.
fn kept_state(work: &Path) -> Option<(u32, PathBuf)> {
    std::fs::read_dir(kept_dir(work))
        .ok()?
        .flatten()
        .filter_map(|e| {
            let step = e.file_name().to_str()?.strip_suffix("_checkpoint.zip")?.parse().ok()?;
            Some((step, e.path()))
        })
        .max_by_key(|(step, _)| *step)
}

fn run_folders(root: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(runs_root(root)).map(|it| it.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect()).unwrap_or_default()
}

/// The runs that can go on, the last one first. `running` is not one of them.
fn unfinished(root: &Path, running: Option<&str>) -> Vec<Unfinished> {
    let mut found: Vec<(std::time::SystemTime, Unfinished)> = run_folders(root)
        .into_iter()
        .filter_map(|work| {
            let run: RunNote = serde_json::from_slice(&std::fs::read(note_file(&work)).ok()?).ok()?;
            let (step, state) = kept_state(&work)?;
            let meta = std::fs::metadata(&state).ok()?;
            let its_own = work.file_name().and_then(|n| n.to_str()) == Some(run.job.as_str());
            (its_own && running != Some(run.job.as_str())).then(|| (meta.modified().unwrap_or(std::time::UNIX_EPOCH), Unfinished { run, step, bytes: meta.len() }))
        })
        .collect();
    found.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
    found.into_iter().map(|(_, u)| u).collect()
}

/// The folders of runs that kept no state: nothing can go on from them.
#[cfg(any(target_os = "macos", test))]
fn sweep_runs(root: &Path, running: Option<&str>) {
    for work in run_folders(root) {
        let under_way = running.is_some() && work.file_name().and_then(|n| n.to_str()) == running;
        if !under_way && kept_state(&work).is_none() {
            let _ = std::fs::remove_dir_all(&work);
        }
    }
    let _ = std::fs::remove_dir_all(old_runs_root(root));
}

/// The photos of the set as the run reads them, in a folder of its own: the
/// set of that name is emptied by the next training of the same name.
fn copy_photos(set: &Path, data: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(data)?;
    for entry in std::fs::read_dir(set)?.flatten().filter(|e| e.path().is_file()) {
        std::fs::copy(entry.path(), data.join(entry.file_name()))?;
    }
    Ok(())
}

// ── How long a step takes ─────────────────────────────────────────────

/// Fewer steps than this say nothing about the next run.
const PACE_STEPS: u32 = 5;

fn pace_file(root: &Path) -> PathBuf {
    runs_root(root).join("pace.json")
}

/// The seconds of a step per base, from the last run of each on this Mac.
fn paces(root: &Path) -> std::collections::BTreeMap<String, f64> {
    std::fs::read(pace_file(root)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn keep_pace(root: &Path, base: TrainBase, seconds: f64) {
    let mut all = paces(root);
    all.insert(base.suffix().to_string(), (seconds * 10.0).round() / 10.0);
    let _ = std::fs::create_dir_all(runs_root(root));
    let _ = std::fs::write(pace_file(root), json!(all).to_string());
}

// ── The run ───────────────────────────────────────────────────────────

/// The epochs that make at least `steps` steps over `photos` photos.
fn epochs_for(steps: u32, photos: usize) -> u32 {
    let photos = photos.max(1) as u32;
    steps.div_ceil(photos).max(1)
}

/// The FLUX.2 Klein config: the base model's own schedule (50 steps, the
/// engine's default for a base model), every noise level drawn, the same
/// memory savers as Z-Image, and the base held at 8 bits while it learns
/// (the engine's tip for a 32-36 GB Mac).
fn flux2_config_json(model_path: &Path, data: &Path, out: &Path, epochs: u32) -> Value {
    let mut targets: Vec<Value> = FLUX2_DOUBLE_LAYERS
        .iter()
        .map(|layer| json!({ "module_path": format!("transformer_blocks.{{block}}.{layer}"), "blocks": { "start": 0, "end": FLUX2_DOUBLE_BLOCKS }, "rank": RANK }))
        .collect();
    targets.extend(FLUX2_SINGLE_LAYERS.iter().map(|layer| {
        json!({ "module_path": format!("single_transformer_blocks.{{block}}.{layer}"), "blocks": { "start": 0, "end": FLUX2_SINGLE_BLOCKS }, "rank": RANK })
    }));
    json!({
        "model": "flux2-klein-base-4b",
        "model_path": model_path,
        "data": data,
        "seed": 42,
        "steps": 50,
        "guidance": 1.0,
        "quantize": 8,
        "max_resolution": RESOLUTION,
        "gradient_checkpointing": true,
        "low_ram": true,
        "cache_limit_gb": CACHE_LIMIT_GB,
        "training_loop": { "num_epochs": epochs, "batch_size": 1, "timestep_low": 0, "timestep_high": 50, "timestep_type": "sigmoid" },
        "optimizer": { "name": "AdamW", "learning_rate": LEARNING_RATE },
        "checkpoint": { "save_frequency": 1_000_000, "output_path": out },
        "lora_layers": { "targets": targets },
    })
}

/// The Krea 2 config: trained on Raw at the engine's schedule for a base
/// model (50 steps, every noise level drawn) with the quantized pack as it
/// is (`quantize` null: the pack says its own 4 bits), on attention and MLP
/// of all 28 blocks. The engine keeps gradient checkpointing on for Krea 2
/// whatever the config says.
fn krea2_config_json(model_path: &Path, data: &Path, out: &Path, epochs: u32) -> Value {
    let targets: Vec<Value> = KREA2_LAYERS
        .iter()
        .map(|layer| json!({ "module_path": format!("blocks.{{block}}.{layer}"), "blocks": { "start": 0, "end": KREA2_BLOCKS }, "rank": RANK }))
        .collect();
    json!({
        "model": "krea-2-raw",
        "model_path": model_path,
        "data": data,
        "seed": 42,
        "steps": 50,
        "guidance": 1.0,
        "quantize": null,
        "max_resolution": RESOLUTION,
        "gradient_checkpointing": true,
        "low_ram": true,
        "cache_limit_gb": CACHE_LIMIT_GB,
        "training_loop": { "num_epochs": epochs, "batch_size": 1, "timestep_low": 0, "timestep_high": 50, "timestep_type": "sigmoid" },
        "optimizer": { "name": "AdamW", "learning_rate": LEARNING_RATE },
        "checkpoint": { "save_frequency": 1_000_000, "output_path": out },
        "lora_layers": { "targets": targets },
    })
}

/// The training config the engine reads (`TrainingSpec.from_conf`).
fn config_json(model_path: &Path, data: &Path, out: &Path, epochs: u32) -> Value {
    let targets: Vec<Value> = LAYERS
        .iter()
        .map(|layer| json!({ "module_path": format!("layers.{{block}}.{layer}"), "blocks": { "start": 0, "end": BLOCKS }, "rank": RANK }))
        .collect();
    json!({
        "model": "z-image-turbo",
        "model_path": model_path,
        "data": data,
        "seed": 42,
        // The schedule of the Turbo model: nine steps without guidance. A
        // training step draws one of its noise levels, the middle ones most
        // often, which is where a face or a figure is decided.
        "steps": 9,
        "guidance": 0.0,
        "quantize": null,
        "max_resolution": RESOLUTION,
        // The three memory savers of the engine. Without the last two a run
        // at 768 pixels went from 68 % free memory to 34 % within its first
        // step on a 48 GB Mac and was ended (15.10.2026); MLX keeps every
        // freed buffer for reuse unless it is told not to. `low_ram` keeps
        // the encoded photos on disk (in the set's folder) and clears that
        // pool after every step.
        "gradient_checkpointing": true,
        "low_ram": true,
        "cache_limit_gb": CACHE_LIMIT_GB,
        "training_loop": { "num_epochs": epochs, "batch_size": 1, "timestep_low": 0, "timestep_high": 9, "timestep_type": "sigmoid" },
        "optimizer": { "name": "AdamW", "learning_rate": LEARNING_RATE },
        // By steps never: the runner keeps the state by the clock
        // (`keep_the_state`).
        "checkpoint": { "save_frequency": 1_000_000, "output_path": out },
        "lora_layers": { "targets": targets },
    })
}

/// The job the runner reads.
fn job_json(root: &Path, config: &Path, work: &Path, output: &Path, photos: usize) -> Value {
    json!({
        "family": "zimage",
        "adapter_dir": adapter_dir(root),
        "adapter_file": ADAPTER_FILE,
        "adapter_repo": ADAPTER_REPO,
        "adapter_revision": ADAPTER_REVISION,
        "images": photos,
        "config": config,
        "work": work,
        "output": output,
    })
}

/// The job of a run on a fetched base (FLUX.2 Klein, Krea 2): the base is
/// fetched into its folder at one commit on the first run, like the Z-Image
/// adapter.
fn fetched_job_json(base: &FetchedBase, root: &Path, config: &Path, work: &Path, output: &Path, photos: usize) -> Value {
    json!({
        "family": base.family,
        "label": base.label,
        "base_repo": base.repo,
        "base_revision": base.revision,
        "base_dir": base.dir_in(root),
        "base_patterns": base.patterns,
        "base_ready": base.ready(root),
        "base_bytes": base.bytes(),
        "images": photos,
        "config": config,
        "work": work,
        "output": output,
    })
}

/// The job of a Qwen-Image 2.1 run: the pack Create runs, and LU's own
/// adapter for it (`QWEN21_ADAPTER`). Not used while `mac_refusal` refuses
/// the model.
#[cfg_attr(not(test), allow(dead_code))]
fn qwen21_job_json(config: &Path, work: &Path, output: &Path, photos: usize) -> Value {
    json!({
        "family": "qwen21",
        "label": "Qwen-Image 2.1",
        "adapter_code": QWEN21_ADAPTER,
        "images": photos,
        "config": config,
        "work": work,
        "output": output,
    })
}

/// What every job carries so that the run keeps its state, and the state it
/// goes on from.
fn with_state(mut job: Value, work: &Path, from: Option<&Path>) -> Value {
    job["kept"] = json!(kept_dir(work));
    job["save_every"] = json!(SAVE_EVERY_SECS);
    job["resume"] = json!(from);
    job
}

/// The runner: fetch the adapter when it is not there, hand the engine its
/// local path, train, and write the LoRA where the app wants it. Its lines
/// that start with `LU-TRAIN ` are for the app; the rest is the engine's.
const RUNNER: &str = r#"
import json, shutil, sys
from pathlib import Path

def say(**kw):
    print("LU-TRAIN " + json.dumps(kw), flush=True)

def keep_the_state(job):
    # The engine can save a run and go on from it: the LoRA, the optimizer,
    # the order of the photos and the random numbers. It saves every so many
    # steps into the file it is read from, so an end in the middle leaves a
    # broken one. Here it saves by the clock, and a state counts only when it
    # is whole on the disk. The one before goes then.
    import fcntl, os, time, types, zipfile
    from mflux.models.common.training.state import training_state as engine
    kept = Path(job["kept"])
    saved_at = [time.monotonic()]
    # The numbers of a LoRA do not get smaller: packing them only takes time.
    engine.zipfile = types.SimpleNamespace(ZipFile=zipfile.ZipFile, ZIP_DEFLATED=zipfile.ZIP_STORED)
    write = engine.TrainingState.save
    def save(self, adapter, spec):
        step = self.iterator.num_iterations
        made = Path(spec.checkpoint.output_path) / "checkpoints" / f"{step:07d}_checkpoint.zip"
        try:
            write(self, adapter, spec)
            with open(made, "rb+") as f:
                fcntl.fcntl(f, fcntl.F_FULLFSYNC)
            kept.mkdir(parents=True, exist_ok=True)
            os.replace(made, kept / made.name)
            # A continued run copies its settings out of the state it came
            # from every time it saves; from now on that is this one.
            if spec.checkpoint_path:
                spec.checkpoint_path = str(kept / made.name)
            for old in kept.glob("*_checkpoint.zip"):
                if old.name != made.name:
                    old.unlink()
            say(phase="kept", step=step)
        except Exception as e:
            # A full disk costs the chance to go on, not the run.
            made.unlink(missing_ok=True)
            print(f"The state at step {step} was not saved: {type(e).__name__}: {e}", flush=True)
        saved_at[0] = time.monotonic()
    engine.TrainingState.save = save
    engine.TrainingState.should_save = lambda self, spec: time.monotonic() - saved_at[0] >= job["save_every"]

def keep_it_trainable():
    # At 0.22.0 the engine reads the LoRA of a saved Krea 2 run back the way
    # it reads one for a picture: melted into the model. Nothing is left to
    # train then ("[grad] Must specify at least one argument"). Its Z-Image
    # and FLUX.2 adapters ask for the LoRA to stay one, so Krea 2 does here.
    from mflux.models.common.lora.mapping.lora_loader import LoRALoader
    apply = LoRALoader.load_and_apply_lora
    def apart(*a, **kw):
        if kw.get("role") == "train":
            kw["bake_lora"] = False
        return apply(*a, **kw)
    LoRALoader.load_and_apply_lora = staticmethod(apart)

job = json.loads(Path(sys.argv[sys.argv.index("--lu-train-job") + 1]).read_text())
family = job.get("family", "zimage")
fetched = family in ("flux2", "krea2")
try:
    if fetched:
        if not job["base_ready"]:
            import threading, os
            say(phase="base", done=0, total=job["base_bytes"], label=job["label"])
            # The hub's bar counts files, not bytes: for minutes it says
            # nothing while 16 GB come in, and the app ends a run that is
            # silent for ten minutes. The bytes on disk go out every 15 s.
            arrived = threading.Event()
            def on_disk():
                while not arrived.wait(15):
                    n = 0
                    for d, _, files in os.walk(job["base_dir"]):
                        for f in files:
                            try:
                                n += os.path.getsize(os.path.join(d, f))
                            except OSError:
                                pass
                    say(phase="base", done=n, total=job["base_bytes"], label=job["label"])
            threading.Thread(target=on_disk, daemon=True).start()
            from huggingface_hub import snapshot_download
            try:
                snapshot_download(repo_id=job["base_repo"], revision=job["base_revision"], allow_patterns=job["base_patterns"], local_dir=job["base_dir"])
            finally:
                arrived.set()
    else:
        adapter = Path(job["adapter_dir"]) / job["adapter_file"]
        if not adapter.is_file():
            say(phase="adapter")
            from huggingface_hub import hf_hub_download
            hf_hub_download(repo_id=job["adapter_repo"], filename=job["adapter_file"], revision=job["adapter_revision"], local_dir=job["adapter_dir"])
    say(phase="load", family=family, label=job.get("label"))
    from mflux.models.common.training.runner import TrainingRunner
    if family == "flux2":
        from mflux.models.flux2.training_adapter.flux2_training_adapter import Flux2TrainingAdapter as Adapter
    elif family == "krea2":
        from mflux.models.krea2.training_adapter.krea2_training_adapter import Krea2TrainingAdapter as Adapter
    elif family == "qwen21":
        import mflux.models.common.training.runner as runner_module
        own = {}
        exec(job["adapter_code"], own)
        own["hand_to_runner"](runner_module)
        Adapter = own["Qwen21TrainingAdapter"]
    else:
        from mflux.models.z_image.training_adapter.z_image_training_adapter import ZImageTrainingAdapter as Adapter
        TrainingRunner.ZIMAGE_TURBO_TRAINING_ADAPTER = str(adapter)
    total = int(job["images"])
    encode = Adapter.encode_data
    def encode_said(self, *, data_id, **kw):
        say(phase="encode", done=data_id, total=total)
        return encode(self, data_id=data_id, **kw)
    Adapter.encode_data = encode_said
    keep_the_state(job)
    resume = job["resume"]
    if resume:
        keep_it_trainable()
    trained, spec = TrainingRunner.train(config_path=None if resume else job["config"], resume_path=resume)
    say(phase="save")
    part = Path(job["work"]) / "lora.safetensors"
    trained.save_lora_adapter(path=part, training_spec=spec)
    shutil.move(str(part), job["output"])
    say(phase="done")
except Exception as e:
    say(phase="error", error=f"{type(e).__name__}: {e}")
    raise
"#;

/// 3.1.4, prepared and not switched on (the Zentrale, 27.11.2026): the
/// engine has no trainer for Qwen-Image 2.1 (mflux 0.22 to 0.24), so LU
/// brings its own adapter over the engine's Qwen-Image 2.1 model, built like
/// the engine's Krea 2 adapter: plain flow matching, the base frozen and
/// quantized as the pack is, a LoRA on attention and MLP of every block.
/// The character is trained on the pack Create makes the pictures with (8 or
/// 4 bits, A66). What is read from the engine at 0.22.0:
///   - `QwenImage21Edit` loads a pack and makes an image from text when it
///     is given no reference image (`variants/edit/qwen_image_21_edit.py`);
///   - a step: `transformer(latents, embeds, timestep, layout, None)`, the
///     timestep the sigma, the output the velocity `noise - clean`, which is
///     what the trainer's loss expects (the Euler update of the same file);
///   - the layout comes from the prompt's image slots and the latent grid
///     (`QwenImage21Layout.create`), the grid's token count a multiple of 4;
///   - LoRA keys `transformer.transformer_blocks.{n}.<layer>.lora_A/B.weight`,
///     which the engine's Qwen-Image 2.1 mapping reads for a picture
///     (`weights/qwen21_lora_mapping.py`).
///
/// The engine's runner knows no such adapter; the run hands it this one in
/// the place of Krea 2's, for this process only. Gradient checkpointing has
/// no switch in this transformer; whether a run fits a 48 GB Mac is the
/// first thing the short trial measures, before Qwen 2.1 is switched on.
const QWEN21_ADAPTER: &str = r#"
import mlx.core as mx
import numpy as np
from PIL import Image
from mflux.models.common.config.config import Config
from mflux.models.common.config.model_config import ModelConfig
from mflux.models.common.lora.mapping.lora_loader import LoRALoader
from mflux.models.common.training.utils import TrainingUtil
from mflux.models.qwen21.latent_creator.qwen_image21_latent_creator import QwenImage21LatentCreator
from mflux.models.qwen21.model.qwen21_transformer.qwen21_layout import QwenImage21Layout
from mflux.models.qwen21.variants.edit.qwen_image_21_edit import QwenImage21Edit
from mflux.models.qwen21.weights.qwen21_lora_mapping import Qwen21LoRAMapping
from mflux.utils.exif_orientation import open_oriented
from mflux.utils.version_util import VersionUtil


def snap32(n):
    return max(32, (int(n) // 32) * 32)


class Qwen21TrainingAdapter:
    def __init__(self, *, model_config, quantize, model_path=None):
        self._model_config = ModelConfig.qwen_image_21()
        self._qwen = QwenImage21Edit(quantize=quantize, model_path=model_path, model_config=self._model_config)

    def model(self):
        return self._qwen

    def transformer(self):
        return self._qwen.transformer

    def create_config(self, training_spec, *, width, height):
        return Config(
            model_config=self._model_config,
            num_inference_steps=training_spec.steps,
            width=snap32(width),
            height=snap32(height),
            guidance=1.0,
            scheduler="linear",
        )

    def freeze_base(self):
        self._qwen.vae.freeze()
        self._qwen.transformer.freeze()
        if getattr(self._qwen, "text_encoder", None) is not None:
            self._qwen.text_encoder.freeze()

    def set_gradient_checkpointing(self, enabled):
        pass

    def encode_data(self, *, data_id, image_path, prompt, width, height, input_image_path=None):
        width, height = snap32(width), snap32(height)
        image = open_oriented(image_path).convert("RGB").resize((width, height), Image.Resampling.LANCZOS)
        pixels = mx.array(np.asarray(image).astype(np.float32) / 127.5 - 1).transpose(2, 0, 1)[None]
        clean = QwenImage21LatentCreator.pack_latents(self._qwen.vae.encode(pixels)).astype(mx.float32)
        embeds, slots = self._qwen._encode_prompt(prompt, [])
        grid = mx.array([height // 16, width // 16], dtype=mx.int32)
        mx.eval(clean, embeds, slots)
        return clean, {"embeds": embeds, "slots": mx.array(slots), "grid": grid}

    def predict_noise(self, *, t, latents_t, sigmas, cond, config):
        h, w = (int(v) for v in np.asarray(cond["grid"]).reshape(-1)[:2])
        layout = QwenImage21Layout.create(cond["slots"], [(1, h, w)], self._qwen.transformer.axes)
        embeds = cond["embeds"]
        timestep = sigmas[t].reshape(1).astype(embeds.dtype)
        velocity = self._qwen.transformer(latents_t.astype(embeds.dtype), embeds, timestep, layout, None)
        return velocity.astype(latents_t.dtype)

    def generate_preview_image(self, *, seed, prompt, width, height, steps, image_paths=None):
        return self._qwen.generate_image(seed=seed, prompt=prompt, num_inference_steps=max(2, steps), width=snap32(width), height=snap32(height))

    def save_lora_adapter(self, *, path, training_spec):
        weights = {}
        for target in training_spec.lora_layers.targets:
            paths = [target.module_path.format(block=b) for b in target.blocks.get_blocks()] if target.blocks is not None else [target.module_path]
            for module_path in paths:
                lora = TrainingUtil.get_train_lora(self._qwen.transformer, module_path)
                weights[f"transformer.{module_path}.lora_A.weight"] = mx.transpose(lora.lora_A)
                weights[f"transformer.{module_path}.lora_B.weight"] = mx.transpose(lora.lora_B)
        mx.save_safetensors(str(path), weights, metadata={"mflux_version": VersionUtil.get_mflux_version(), "model": training_spec.model})

    def load_lora_adapter(self, *, path):
        LoRALoader.load_and_apply_lora(lora_mapping=Qwen21LoRAMapping.get_mapping(), transformer=self._qwen.transformer, lora_paths=[str(path)], lora_scales=[1.0], role="train")

    def load_training_adapter(self, *, path, scale=1.0):
        raise RuntimeError("Qwen-Image 2.1 has no training adapter.")


def hand_to_runner(runner_module):
    # The runner picks its adapter by the model's name; for this process the
    # name of Krea 2 stands for Qwen-Image 2.1, and the adapter is this one.
    qwen = ModelConfig.qwen_image_21()

    class Names(ModelConfig):
        @staticmethod
        def krea2():
            return qwen

        @staticmethod
        def krea2_raw():
            return qwen

    runner_module.ModelConfig = Names
    runner_module.Krea2TrainingAdapter = Qwen21TrainingAdapter
"#;

/// Qwen-Image 2.1: 32 blocks in the 8-bit and the 4-bit pack (their
/// `transformer/config.json` at the pinned commits, `num_layers`, read
/// 27.11.2026), the layers of the engine's own LoRA mapping.
const QWEN21_BLOCKS: u32 = 32;
const QWEN21_LAYERS: [&str; 7] = ["attn.to_q", "attn.to_k", "attn.to_v", "attn.to_out.0", "img_mlp.proj", "img_mlp.gate_layer", "img_mlp.out"];

/// The Qwen-Image 2.1 config, for the pack Create runs (`model_path`), held
/// at its own bits. Not used while `mac_refusal` refuses the model.
#[cfg_attr(not(test), allow(dead_code))]
fn qwen21_config_json(model_path: &Path, data: &Path, out: &Path, epochs: u32) -> Value {
    let targets: Vec<Value> = QWEN21_LAYERS
        .iter()
        .map(|layer| json!({ "module_path": format!("transformer_blocks.{{block}}.{layer}"), "blocks": { "start": 0, "end": QWEN21_BLOCKS }, "rank": RANK }))
        .collect();
    json!({
        "model": "qwen-image-2.1",
        "model_path": model_path,
        "data": data,
        "seed": 42,
        "steps": 25,
        "guidance": 1.0,
        "quantize": null,
        "max_resolution": RESOLUTION,
        "gradient_checkpointing": true,
        "low_ram": true,
        "cache_limit_gb": CACHE_LIMIT_GB,
        "training_loop": { "num_epochs": epochs, "batch_size": 1, "timestep_low": 0, "timestep_high": 25, "timestep_type": "sigmoid" },
        "optimizer": { "name": "AdamW", "learning_rate": LEARNING_RATE },
        "checkpoint": { "save_frequency": 1_000_000, "output_path": out },
        "lora_layers": { "targets": targets },
    })
}

/// Fetch the weights of `base` into its folder, with the run's bar: the
/// same `LU-TRAIN` notes the trainer writes while it downloads, so the panel
/// shows the bytes, the speed and the time left as before, and "Resuming"
/// with what is there already. A stop of the run stops the fetch; what
/// arrived stays.
fn fetch_base(runs: &'static Runs, base: &'static FetchedBase, root: &Path) -> Result<(), String> {
    let slot = crate::install_state::InstallSlot::default();
    slot.start();
    let total = base.bytes();
    let done = std::sync::Arc::new(AtomicBool::new(false));
    let say = move |slot: &crate::install_state::InstallSlot| {
        let shown = slot.snapshot();
        let line = json!({ "phase": "base", "done": shown.download_progress, "total": total, "label": base.label, "resumed": shown.resumed_bytes });
        runs.note(&format!("LU-TRAIN {line}"));
    };
    let mirror = {
        let (slot, done) = (slot.clone(), done.clone());
        std::thread::spawn(move || {
            while !done.load(SeqCst) {
                if runs.stopped.load(SeqCst) {
                    slot.cancel();
                }
                say(&slot);
                std::thread::sleep(Duration::from_secs(1));
            }
        })
    };
    let patterns: Vec<String> = base.patterns.iter().map(|p| p.to_string()).collect();
    let dir = base.dir_in(root);
    let fetched = std::fs::create_dir_all(&dir).map_err(|e| os_error::english(&e)).and_then(|()| {
        crate::commands::hub_prefetch::prefetch_patterns(
            &slot,
            base.repo,
            Some(base.revision),
            Some(&patterns),
            crate::commands::hub_prefetch::Place::LocalDir(&dir),
            crate::commands::hub_prefetch::Meter::Own,
        )
    });
    done.store(true, SeqCst);
    let _ = mirror.join();
    say(&slot);
    if runs.stopped.load(SeqCst) {
        return Err(STOPPED.to_string());
    }
    fetched
}

const JOB_FLAG: &str = "--lu-train-job";

fn run_command(root: &Path, work: &Path, job_file: &Path) -> Command {
    let mut cmd = crate::python::python_command(venv_python());
    // `-u`: through a pipe Python holds its lines back in blocks.
    cmd.arg("-u").arg("-c").arg(RUNNER).arg(JOB_FLAG).arg(job_file.as_os_str());
    cmd.current_dir(work)
        .env("HF_HOME", mflux::hf_home(root))
        .env("HF_XET_CACHE", mflux::hf_home(root).join("xet"))
        .env("TOKENIZERS_PARALLELISM", "false")
        .env("PYTHONUNBUFFERED", "1")
        .stdin(Stdio::null());
    cmd
}

/// What a poll is told about the run: the last one, or the one under way.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
struct View {
    job: Option<String>,
    /// idle, running, complete, error or cancelled.
    status: &'static str,
    phase: String,
    percent: u32,
    step: u32,
    steps: u32,
    trigger: Option<String>,
    error: Option<String>,
    output: Option<String>,
    /// The bytes of the base download so far and in all, while it runs.
    /// The panel makes the speed and the time left of them (D23).
    #[serde(rename = "bytesDone")]
    bytes_done: u64,
    #[serde(rename = "bytesTotal")]
    bytes_total: u64,
    /// What the base being fetched or loaded is called, for the panel.
    #[serde(rename = "baseLabel")]
    base_label: Option<String>,
    /// The seconds of a step, measured since this run's first one. The time
    /// the Mac slept is not in it.
    #[serde(rename = "secondsPerStep")]
    seconds_per_step: Option<f64>,
    /// The step this run could go on from.
    #[serde(rename = "keptStep")]
    kept_step: u32,
    logs: Vec<String>,
}

struct Runs {
    pid: Mutex<Option<u32>>,
    held: Mutex<Option<Option<String>>>,
    stopped: AtomicBool,
    view: Mutex<View>,
    heard: Mutex<Option<Instant>>,
    /// Whether the steps of the engine's bar are the training's: the
    /// download of the adapter draws a bar of the same kind before.
    training: AtomicBool,
    /// The step the bar of this run began at, and when.
    first: Mutex<Option<(u32, Instant)>>,
}

impl Runs {
    const fn new() -> Self {
        Self {
            pid: Mutex::new(None),
            held: Mutex::new(None),
            stopped: AtomicBool::new(false),
            view: Mutex::new(View {
                job: None,
                status: "idle",
                phase: String::new(),
                percent: 0,
                step: 0,
                steps: 0,
                trigger: None,
                error: None,
                output: None,
                bytes_done: 0,
                bytes_total: 0,
                base_label: None,
                seconds_per_step: None,
                kept_step: 0,
                logs: Vec::new(),
            }),
            heard: Mutex::new(None),
            training: AtomicBool::new(false),
            first: Mutex::new(None),
        }
    }

    fn first(&self) -> std::sync::MutexGuard<'_, Option<(u32, Instant)>> {
        self.first.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// What this run says about the next one: the seconds of a step.
    fn pace(&self) -> Option<f64> {
        let (from, _) = (*self.first())?;
        let view = self.view();
        view.seconds_per_step.filter(|_| view.step.saturating_sub(from) >= PACE_STEPS)
    }

    fn pid(&self) -> std::sync::MutexGuard<'_, Option<u32>> {
        self.pid.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn held(&self) -> std::sync::MutexGuard<'_, Option<Option<String>>> {
        self.held.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn view(&self) -> std::sync::MutexGuard<'_, View> {
        self.view.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn heard_now(&self) {
        *self.heard.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
    }

    fn silent_for(&self) -> Duration {
        self.heard.lock().unwrap_or_else(|e| e.into_inner()).map(|t| t.elapsed()).unwrap_or_default()
    }

    fn claim(&self, run: Option<String>, job: &str, trigger: &str) -> Option<Claim<'_>> {
        let mut held = self.held();
        if held.is_some() {
            return None;
        }
        self.stopped.store(false, SeqCst);
        self.training.store(false, SeqCst);
        *self.first() = None;
        *held = Some(run);
        *self.view() = View {
            job: Some(job.to_string()),
            status: "running",
            phase: "Freeing memory".to_string(),
            trigger: Some(trigger.to_string()),
            ..View::default()
        };
        self.heard_now();
        Some(Claim(self))
    }

    fn busy(&self) -> bool {
        let held = self.held().is_some();
        held || self.pid().is_some()
    }

    fn stop(&self) -> bool {
        let pid = {
            let pid = self.pid();
            if pid.is_none() && self.held().is_none() {
                return false;
            }
            self.stopped.store(true, SeqCst);
            *pid
        };
        if let Some(pid) = pid {
            crate::process_util::kill_pid_tree(pid);
        }
        true
    }

    fn stop_run(&self, run: Option<&str>) -> bool {
        if let Some(name) = run {
            if self.held().as_ref().and_then(|r| r.as_deref()) != Some(name) {
                return false;
            }
        }
        self.stop()
    }

    fn note(&self, line: &str) {
        self.heard_now();
        let mut view = self.view();
        if let Some(said) = line.strip_prefix("LU-TRAIN ").and_then(|j| serde_json::from_str::<Value>(j).ok()) {
            match said["phase"].as_str().unwrap_or("") {
                "adapter" => {
                    view.phase = ADAPTER_PHASE.to_string();
                    view.percent = view.percent.max(1);
                }
                "base" => {
                    let (done, total) = (said["done"].as_u64().unwrap_or(0), said["total"].as_u64().unwrap_or(0));
                    let label = said["label"].as_str().map(str::to_string).or_else(|| view.base_label.clone()).unwrap_or_else(|| "the base model".to_string());
                    let resumed = said["resumed"].as_u64().unwrap_or(0);
                    view.phase = if resumed > 0 {
                        format!("Resuming {label} (one time), {} already here", crate::commands::mlx_snapshot::human_bytes(resumed))
                    } else {
                        format!("Downloading {label} (one time)")
                    };
                    view.base_label = Some(label);
                    view.bytes_done = done.min(total);
                    view.bytes_total = total;
                    // The download is the first few percent of the bar.
                    let share = (done.min(total) * 3).checked_div(total).unwrap_or(0) as u32;
                    view.percent = view.percent.max(1 + share);
                }
                "load" => {
                    view.phase = match said["label"].as_str() {
                        Some(label) => format!("Loading {label}"),
                        None => "Loading Z-Image Turbo".to_string(),
                    };
                    view.bytes_done = 0;
                    view.bytes_total = 0;
                    view.percent = view.percent.max(4);
                }
                "encode" => {
                    let (done, total) = (said["done"].as_u64().unwrap_or(0), said["total"].as_u64().unwrap_or(0));
                    view.phase = format!("Reading the photos ({}/{total})", (done + 1).min(total.max(1)));
                    if let Some(share) = (done * 5).checked_div(total) {
                        view.percent = view.percent.max(5 + share as u32);
                    }
                    self.training.store(true, SeqCst);
                }
                "kept" => view.kept_step = said["step"].as_u64().unwrap_or(0) as u32,
                "save" => {
                    view.phase = "Saving the character".to_string();
                    view.percent = view.percent.max(99);
                }
                "error" => view.error = said["error"].as_str().map(str::to_string),
                "done" => view.percent = 100,
                _ => {}
            }
            return;
        }
        if self.training.load(SeqCst) {
            if let Some((done, total)) = bar_progress(line) {
                let (from, at) = *self.first().get_or_insert((done, Instant::now()));
                if done > from && done != view.step {
                    view.seconds_per_step = Some(at.elapsed().as_secs_f64() / f64::from(done - from));
                }
                view.phase = "Training".to_string();
                view.step = done.min(total);
                view.steps = total;
                view.percent = view.percent.max(10 + view.step * 88 / total);
                return;
            }
        }
        view.logs.push(line.to_string());
        let over = view.logs.len().saturating_sub(40);
        view.logs.drain(..over);
    }

    fn conclude(&self, verdict: &Result<(), String>) {
        let mut view = self.view();
        match verdict {
            Ok(()) => {
                view.status = "complete";
                view.percent = 100;
                view.error = None;
            }
            Err(why) if why == STOPPED => {
                view.status = "cancelled";
                view.error = Some("cancelled".to_string());
            }
            Err(why) => {
                view.status = "error";
                view.error = Some(why.clone());
            }
        }
    }
}

struct Claim<'a>(&'a Runs);

impl Drop for Claim<'_> {
    fn drop(&mut self) {
        *self.0.held() = None;
    }
}

/// `done/total` of a tqdm bar: ` 25%|##5       | 15/60 [01:02<03:06,  4.1s/it]`.
fn bar_progress(line: &str) -> Option<(u32, u32)> {
    let counts = line.rsplit_once('|')?.1.trim_start();
    let (done, rest) = counts.split_once('/')?;
    let total = rest.split(|c: char| !c.is_ascii_digit()).next()?;
    Some((done.trim().parse().ok()?, total.parse().ok().filter(|t| *t > 0)?))
}

static RUNS: Runs = Runs::new();

/// Whether a character is being trained right now.
pub(crate) fn busy() -> bool {
    RUNS.busy()
}

/// The job of the run under way.
fn running_job() -> Option<String> {
    let view = RUNS.view();
    (view.status == "running").then(|| view.job.clone()).flatten()
}

/// End the run. The quit path calls this: the child holds a whole model.
pub(crate) fn stop() -> bool {
    RUNS.stop()
}

const STOPPED: &str = "The training was stopped.";
const HUNG: &str = "The trainer said nothing for ten minutes and was ended.";

fn start(runs: &Runs, mut cmd: Command, pid_file: &Path) -> Result<std::process::Child, String> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut slot = runs.pid();
    if slot.is_some() {
        return Err("A training is already running on this Mac. Wait for it to finish.".to_string());
    }
    if runs.stopped.swap(false, SeqCst) {
        return Err(STOPPED.to_string());
    }
    let child = cmd.spawn().map_err(|e| format!("Could not start the trainer: {}", os_error::english(&e)))?;
    if let Some(dir) = pid_file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(pid_file, child.id().to_string());
    *slot = Some(child.id());
    runs.heard_now();
    Ok(child)
}

fn finish(runs: &Runs, mut child: std::process::Child, out: &Path, pid_file: &Path, stall: Duration) -> Result<(), String> {
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    let status = std::thread::scope(|scope| {
        scope.spawn(|| crate::commands::music::read_lines(stdout, |line| runs.note(line)));
        scope.spawn(|| crate::commands::music::read_lines(stderr, |line| runs.note(line)));
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(Some(status)),
                Ok(None) => {}
                Err(e) => break Err(e),
            }
            if runs.silent_for() > stall {
                let _ = crate::process_util::kill_tree(&mut child);
                let _ = child.wait();
                break Ok(None);
            }
            std::thread::sleep(Duration::from_millis(200));
        };
        *runs.pid() = None;
        let _ = std::fs::remove_file(pid_file);
        status
    });
    let stopped = runs.stopped.swap(false, SeqCst);
    let said = runs.view().error.clone();
    let status = status.map_err(|e| format!("wait failed: {}", os_error::english(&e)))?;
    outcome(status.as_ref(), out.is_file(), said.as_deref(), stopped)
}

/// How a run ended, as `Ok` or the sentence for the user. `status` is `None`
/// when the app ended the process because it hung.
fn outcome(status: Option<&std::process::ExitStatus>, wrote_lora: bool, said: Option<&str>, stopped: bool) -> Result<(), String> {
    if stopped {
        return Err(STOPPED.to_string());
    }
    let Some(status) = status else {
        return Err(HUNG.to_string());
    };
    if status.success() && wrote_lora {
        return Ok(());
    }
    if let Some(why) = said.filter(|w| !w.is_empty()) {
        return Err(format!("The trainer stopped: {why}"));
    }
    if status.success() {
        return Err("The trainer finished without writing the character.".to_string());
    }
    if let Some(code) = status.code() {
        return Err(format!("The trainer stopped with exit code {code}. Its last lines are in the log."));
    }
    Err("The trainer was ended by macOS. This usually means the run did not fit into memory. Close other apps and try again.".to_string())
}

/// The end of a run on disk and in the view. Its folder goes with the
/// character made, and when nothing was kept; otherwise it stays, and the
/// reason of the end says from where the run goes on.
fn settle(runs: &Runs, root: &Path, base: TrainBase, work: &Path, out: &Path, verdict: Result<(), String>) {
    if let Some(seconds) = runs.pace() {
        keep_pace(root, base, seconds);
    }
    let verdict = match verdict {
        Ok(()) => {
            runs.view().output = Some(out.to_string_lossy().to_string());
            let _ = std::fs::remove_dir_all(work);
            Ok(())
        }
        Err(why) => {
            tracing::error!("[train] {why}");
            let state = kept_state(work);
            if state.is_none() {
                let _ = std::fs::remove_dir_all(work);
            }
            Err(match (state, why == STOPPED) {
                (_, true) => why,
                (Some((step, _)), _) => format!("{why} It is saved up to step {step}. Press Continue to go on from there."),
                (None, _) if why == HUNG => format!("{why} Start the training again."),
                (None, _) => why,
            })
        }
    };
    runs.conclude(&verdict);
}

#[derive(Deserialize)]
struct StartArgs {
    /// The job of an unfinished run to go on with. It knows its own photos,
    /// name, steps and base; the fields below are for a new one.
    #[serde(default)]
    resume: Option<String>,
    #[serde(default)]
    set: String,
    #[serde(default)]
    trigger: String,
    #[serde(default)]
    steps: Option<u32>,
    #[serde(default)]
    run: Option<String>,
    /// "style" for a style / concept LoRA; missing is a character.
    #[serde(default)]
    kind: Option<String>,
    /// The base model (`lib/train-bases.ts`); missing is Z-Image.
    #[serde(default, rename = "trainBase")]
    train_base: Option<String>,
}

pub async fn train_start(state: &AppState, args: &Value) -> CmdResult {
    super::ensure_image_engine_supported()?;
    let a: StartArgs = serde_json::from_value(args.clone()).map_err(|e| bad_request(e.to_string()))?;
    let root = mflux::models_root();
    let earlier = match &a.resume {
        Some(job) => {
            let found = unfinished(&root, running_job().as_deref()).into_iter().find(|u| u.run.job == *job);
            Some(found.ok_or_else(|| bad_request("The saved training is no longer there. Start a new one."))?.run)
        }
        None => None,
    };
    let trigger = crate::commands::trainer::sanitize_component(earlier.as_ref().map_or(&a.trigger, |r| &r.trigger));
    if trigger.is_empty() {
        return Err(bad_request("Pick a trigger word first, e.g. davechar. It becomes the token that summons your character."));
    }
    let train_base = TrainBase::from_arg(earlier.as_ref().map(|r| r.train_base.as_str()).or(a.train_base.as_deref()));
    if let Some(why) = mac_refusal(train_base, crate::commands::system::total_memory_bytes()) {
        return Err(bad_request(why));
    }
    let fetched = fetched_base(train_base);
    if !mflux::engine_ready() {
        return Err(bad_request("The MLX image engine is not set up. Install Z-Image Turbo in the Model Manager first."));
    }
    // Z-Image trains on the Turbo pack Create runs; FLUX.2 Klein and Krea 2
    // on their base, which the run fetches itself when it is not there.
    let base_dir = if let Some(b) = fetched {
        b.dir_in(&root)
    } else if let Some(run) = &earlier {
        // It goes on with the pack it began on.
        match BASES.into_iter().find(|p| p.dir == run.model && mflux::pack_complete(&root.join(p.dir))) {
            Some(p) => root.join(p.dir),
            None => return Err(bad_request(format!("This training runs on {}, which is not installed any more. Install it in the Model Manager, then continue.", run.model))),
        }
    } else {
        match base_pack(&root) {
            Some(p) => root.join(p.dir),
            None => return Err(bad_request("Training on a Mac needs Z-Image Turbo. Install it in the Model Manager first.")),
        }
    };
    let base_name = base_dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    if let Some(refusal) = memory_refusal(crate::commands::system::total_memory_bytes()) {
        return Err(bad_request(refusal));
    }
    let (set, photos) = match &earlier {
        Some(run) => (None, run.photos),
        None => {
            let set = set_dir(&root, &a.set).map_err(bad_request)?;
            let photos = count_photos(&set);
            (Some(set), photos)
        }
    };
    if photos < MIN_PHOTOS {
        return Err(bad_request(format!("Add at least {MIN_PHOTOS} photos first.")));
    }
    // One model in the memory at a time. What is being made holds its model
    // until it is through, and is not ended for a training.
    if super::image_engine_busy() {
        return Err(bad_request("An image is being generated on this Mac. Wait for it to finish, then train."));
    }
    if crate::commands::music::busy() {
        return Err(bad_request("A track is being made on this Mac. Wait for it to finish, then train."));
    }
    if let Some(why) = crate::commands::mesh3d::refusal() {
        return Err(bad_request(why));
    }
    if state.video_process().lock().map(|p| p.is_some()).unwrap_or(true) {
        return Err(bad_request("A video is being generated on this Mac. Wait for it to finish, then train."));
    }
    let job = earlier.as_ref().map_or_else(|| uuid::Uuid::new_v4().simple().to_string(), |r| r.job.clone());
    let claim = RUNS
        .claim(a.run.clone(), &job, &trigger)
        .ok_or_else(|| bad_request("A training is already running on this Mac. Wait for it to finish."))?;
    // What the sidecar holds goes first, as before an image of the engine.
    let _ = super::mlx_unload(state, &Value::Null).await;
    // Only now, so what LU itself held is not counted against the run. macOS
    // gives the memory of an ended process back within a few seconds.
    let total = crate::commands::system::total_memory_bytes();
    let mut short = free_memory_refusal(train_base, crate::commands::system::available_memory_bytes(), total);
    for _ in 0..5 {
        if short.is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
        short = free_memory_refusal(train_base, crate::commands::system::available_memory_bytes(), total);
    }
    if let Some(why) = short {
        RUNS.conclude(&Err(why.clone()));
        return Err(bad_request(why));
    }

    let epochs = match &earlier {
        Some(run) => epochs_for(run.steps, photos),
        None => epochs_for(a.steps.unwrap_or(DEFAULT_STEPS).clamp(MIN_STEPS, MAX_STEPS), photos),
    };
    let work = runs_root(&root).join(&job);
    let loras = crate::commands::mlx_loras::loras_root();
    let kind = match &earlier {
        Some(run) => crate::commands::trainer::TrainKind::from_arg(Some(&run.kind)),
        None => crate::commands::trainer::TrainKind::from_arg(a.kind.as_deref()),
    };
    let output = loras.join(trained_file(kind, &trigger, train_base));
    let config = work.join("config.json");
    let job_file = work.join("job.json");
    let data = work.join("data");
    let note = RunNote {
        job: job.clone(),
        trigger: trigger.clone(),
        kind: if kind == crate::commands::trainer::TrainKind::Style { "style" } else { "character" }.to_string(),
        train_base: train_base.suffix().to_string(),
        model: base_name.clone(),
        photos,
        steps: epochs * photos as u32,
    };
    let from = kept_state(&work).map(|(_, state)| state);
    let written = std::fs::create_dir_all(&work)
        .and_then(|_| std::fs::create_dir_all(&loras))
        .and_then(|_| set.as_deref().map_or(Ok(()), |set| copy_photos(set, &data)))
        .and_then(|_| std::fs::write(note_file(&work), json!(note).to_string()))
        .and_then(|_| {
            let checkpoints = work.join("checkpoints");
            let conf = for_kind(match train_base {
                TrainBase::Flux2Klein => flux2_config_json(&base_dir, &data, &checkpoints, epochs),
                TrainBase::Krea2 => krea2_config_json(&base_dir, &data, &checkpoints, epochs),
                _ => config_json(&base_dir, &data, &checkpoints, epochs),
            }, kind);
            std::fs::write(&config, conf.to_string())
        })
        .and_then(|_| {
            let job = match fetched {
                Some(b) => fetched_job_json(b, &root, &config, &work, &output, photos),
                None => job_json(&root, &config, &work, &output, photos),
            };
            std::fs::write(&job_file, with_state(job, &work, from.as_deref()).to_string())
        });
    if let Err(e) = written {
        let why = format!("Could not prepare the training: {}", os_error::english(&e));
        settle(&RUNS, &root, train_base, &work, &output, Err(why.clone()));
        return Err(internal(why));
    }
    tracing::info!("[train] {} on {}: {photos} photos, {epochs} epochs", trigger, base_name);
    let pid_file = run_pid_file(&root);
    // A base that is not here yet comes through LU's own resumable fetcher
    // first (hub_prefetch), on the run's thread: a cut line, a stop or a
    // restart continue the files where they were. The trainer then finds
    // them in place and fetches only the small files.
    if let Some(base) = fetched.filter(|b| !b.ready(&root)) {
        let out = output.clone();
        let (thread_root, thread_work) = (root.clone(), work.clone());
        std::thread::spawn(move || {
            let verdict = fetch_base(&RUNS, base, &thread_root).and_then(|()| {
                let child = start(&RUNS, run_command(&thread_root, &thread_work, &job_file), &pid_file)?;
                finish(&RUNS, child, &out, &pid_file, STALL_AFTER)
            });
            settle(&RUNS, &thread_root, train_base, &thread_work, &out, verdict);
            drop(claim);
        });
        return Ok(json!({
            "ok": true,
            "jobId": job,
            "pid": null,
            "base": base_name,
            "photos": photos,
            "epochs": epochs,
            "steps": epochs * photos as u32,
            "output": output,
        }));
    }
    let child = match start(&RUNS, run_command(&root, &work, &job_file), &pid_file) {
        Ok(child) => child,
        Err(why) => {
            settle(&RUNS, &root, train_base, &work, &output, Err(why.clone()));
            return Err(internal(why));
        }
    };
    let pid = child.id();
    let out = output.clone();
    std::thread::spawn(move || {
        let verdict = finish(&RUNS, child, &out, &pid_file, STALL_AFTER);
        settle(&RUNS, &root, train_base, &work, &out, verdict);
        drop(claim);
    });
    Ok(json!({
        "ok": true,
        "jobId": job,
        "pid": pid,
        "base": base_name,
        "photos": photos,
        "epochs": epochs,
        "steps": epochs * photos as u32,
        "output": output,
    }))
}

/// What the panel reads while the adapter is fetched.
const ADAPTER_PHASE: &str = "Downloading the training adapter (340 MB, one time)";

/// The bytes of the adapter that are here: its folder, the hub's unfinished
/// file in it included. Until 28.11.2026 this download was a sentence and
/// nothing else for its four minutes at 1.5 MB/s, while the base download a
/// line below had bytes, a speed and the time left (the panel makes the last
/// two of `bytesDone` and `bytesTotal`).
fn adapter_bytes_here(view: &mut View, root: &Path) {
    if view.status == "running" && view.phase == ADAPTER_PHASE {
        view.bytes_done = crate::install_state::dir_size(&adapter_dir(root)).min(ADAPTER_BYTES);
        view.bytes_total = ADAPTER_BYTES;
    }
}

pub fn train_progress(_state: &AppState, _args: &Value) -> CmdResult {
    let mut view = RUNS.view().clone();
    adapter_bytes_here(&mut view, &mflux::models_root());
    let mut answer = serde_json::to_value(&view).unwrap_or(Value::Null);
    answer["running"] = json!(busy());
    Ok(answer)
}

#[derive(Deserialize, Default)]
struct CancelArgs {
    #[serde(default)]
    run: Option<String>,
}

pub fn train_cancel(_state: &AppState, args: &Value) -> CmdResult {
    let a: CancelArgs = serde_json::from_value(args.clone()).unwrap_or_default();
    Ok(json!({ "ok": true, "stopped": RUNS.stop_run(a.run.as_deref()) }))
}

#[derive(Deserialize)]
struct DiscardArgs {
    job: String,
}

/// Delete an unfinished run for good: its copies of the photos and its kept state.
pub fn train_discard(_state: &AppState, args: &Value) -> CmdResult {
    let a: DiscardArgs = serde_json::from_value(args.clone()).map_err(|e| bad_request(e.to_string()))?;
    discard_at(&mflux::models_root(), &a.job, running_job().as_deref()).map_err(bad_request)?;
    Ok(json!({ "ok": true }))
}

/// Only a folder that `unfinished` lists, so no name leads anywhere else.
fn discard_at(root: &Path, job: &str, running: Option<&str>) -> Result<(), String> {
    if !unfinished(root, running).iter().any(|u| u.run.job == job) {
        return Ok(());
    }
    std::fs::remove_dir_all(runs_root(root).join(job)).map_err(|e| format!("Could not delete the saved training: {}", os_error::english(&e)))
}

// ── A run that outlived the app ───────────────────────────────────────
//
// After a crash or a Force Quit nothing ends a running training: macOS has
// no parent death signal. The next start ends it, by the rule of the other
// engines: the pid that was noted, still a run of this app's run folder, and
// with launchd as its parent.

#[cfg(any(target_os = "macos", test))]
struct Leftover {
    parent: Option<u32>,
    cmd: Vec<String>,
}

#[cfg(any(target_os = "macos", test))]
fn is_orphaned_run(row: &Leftover, runs: &Path) -> bool {
    row.parent == Some(1) && row.cmd.windows(2).any(|w| w[0] == JOB_FLAG && Path::new(&w[1]).starts_with(runs))
}

/// End the training the last session left running, if there is one, and
/// return its pid. Called once at app start, off the main thread.
#[cfg(target_os = "macos")]
pub(crate) fn reap_orphaned_run() -> Option<u32> {
    let root = mflux::models_root();
    let ended = reap_in(&runs_root(&root)).or_else(|| reap_in(&old_runs_root(&root)));
    // Only now: what the ended run kept is whole, and it can be continued.
    sweep_runs(&root, running_job().as_deref());
    ended
}

#[cfg(target_os = "macos")]
fn reap_in(runs: &Path) -> Option<u32> {
    let pid_file = runs.join("run.pid");
    let pid: u32 = std::fs::read_to_string(&pid_file).ok()?.trim().parse().ok()?;
    let table = crate::process_util::process_table_with_cmdlines();
    let Some(process) = table.process(sysinfo::Pid::from_u32(pid)) else {
        let _ = std::fs::remove_file(&pid_file);
        return None;
    };
    let row = Leftover { parent: process.parent().map(|p| p.as_u32()), cmd: crate::process_util::cmdline_of(process) };
    if !is_orphaned_run(&row, runs) {
        if row.parent == Some(1) {
            let _ = std::fs::remove_file(&pid_file);
        }
        return None;
    }
    crate::process_util::kill_pid_tree(pid);
    let _ = std::fs::remove_file(&pid_file);
    Some(pid)
}

/// For `real_run_mac`: whatever the last run said, for the record.
#[cfg(all(test, target_os = "macos"))]
pub(crate) fn real_run_view() -> Value {
    serde_json::to_value(RUNS.view().clone()).unwrap_or(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    const GIB: u64 = 1024 * 1024 * 1024;
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nrest of a picture";

    fn production() -> &'static str {
        let src = include_str!("mlx_train.rs");
        &src[..src.find("#[cfg(test)]\nmod tests").unwrap()]
    }

    #[test]
    fn the_photo_limits_are_the_ones_create_says() {
        // `MIN_TRAIN_IMAGES` and `maxTrainImages('local')` of
        // src/lib/train-image-cap.ts: the board says "Drop 4 to 100 photos".
        let cap = include_str!("../../../src/lib/train-image-cap.ts");
        assert!(cap.contains(&format!("export const MIN_TRAIN_IMAGES = {MIN_PHOTOS}")));
        assert!(cap.contains(&format!("backend === 'cloud' ? 30 : {MAX_PHOTOS}")));
    }

    #[test]
    fn a_character_is_the_file_the_use_shelf_reads() {
        // `parseLocalCharacterLora` in src/api/trainer.ts.
        assert_eq!(trained_file(crate::commands::trainer::TrainKind::Character, "luxfox", TrainBase::ZImage), "char_luxfox_zimage.safetensors");
    }

    #[test]
    fn a_style_is_a_file_of_its_own_beside_the_characters() {
        use crate::commands::trainer::TrainKind;
        // `parseLocalStyleLora` in src/api/trainer.ts; the shelf skips it.
        assert_eq!(trained_file(TrainKind::Style, "inkwash", TrainBase::ZImage), "style_inkwash_zimage.safetensors");
        let start = &production()[production().find("pub async fn train_start").unwrap()..];
        assert!(start.contains("TrainKind::from_arg(a.kind.as_deref())"));
        assert!(start.contains("loras.join(trained_file(kind, &trigger, train_base))"));
    }

    #[test]
    fn a_mac_trains_z_image_flux2_klein_and_krea2_and_says_why_not_the_others() {
        const GIB: u64 = 1 << 30;
        for b in [TrainBase::ZImage, TrainBase::Flux2Klein, TrainBase::Krea2] {
            assert!(mac_refusal(b, 48 * GIB).is_none(), "{b:?}");
            assert!(mac_refusal(b, 0).is_none(), "{b:?}: an unread size is not held against the Mac");
        }
        assert!(fetched_base(TrainBase::ZImage).is_none(), "Z-Image trains on the Turbo pack");
        // 29.11.2026: Krea 2 passed a real run on a 48 GB Mac; below that it says why.
        for small in [16, 24, 32, 36] {
            let why = mac_refusal(TrainBase::Krea2, small * GIB).expect("refused below 48 GB");
            assert_eq!(why, format!("Krea 2 trains on a Mac with 48 GB of memory or more. This Mac has {small} GB."));
        }
        assert!(mac_refusal(TrainBase::Krea2, 64 * GIB).is_none());
        assert!(mac_refusal(TrainBase::ZImage, 16 * GIB).is_none(), "Z-Image stays for every Mac");
        assert!(fetched_base(TrainBase::Krea2).is_some());
        for b in [TrainBase::Qwen21, TrainBase::Ideogram4] {
            assert!(mac_refusal(b, 128 * GIB).is_some_and(|w| w.contains("cannot be trained on a Mac")), "{b:?}");
        }
        assert_eq!(trained_file(crate::commands::trainer::TrainKind::Character, "luxfox", TrainBase::Flux2Klein), "char_luxfox_flux2klein.safetensors");
        let start = &production()[production().find("pub async fn train_start").unwrap()..];
        assert!(start.contains("if let Some(why) = mac_refusal(train_base, crate::commands::system::total_memory_bytes())"), "the run refuses before it loads anything");
    }

    #[test]
    fn a_mac_with_too_little_free_memory_says_how_much_is_missing_for_every_base() {
        const GIB: u64 = 1 << 30;
        for (base, need) in [(TrainBase::ZImage, 9), (TrainBase::Flux2Klein, 8), (TrainBase::Krea2, 24)] {
            assert!(free_memory_refusal(base, Some(need * GIB), 48 * GIB).is_none(), "{base:?}: exactly enough starts");
            assert!(free_memory_refusal(base, None, 48 * GIB).is_none(), "{base:?}: an unread number is not held against the Mac");
            let why = free_memory_refusal(base, Some((need - 2) * GIB), 48 * GIB).expect("refused");
            assert_eq!(
                why,
                format!("Training {} needs about {need} GB of free memory (RAM). This Mac has {}.0 GB free, 2.0 GB too little. The training was not started. Close other programs and try again.", base.label(), need - 2)
            );
        }
        // The run that was measured started with 86 % of 48 GB free and still starts.
        assert!(free_memory_refusal(TrainBase::Krea2, Some(41 * GIB), 48 * GIB).is_none());
        let now = crate::commands::system::available_memory_bytes().expect("readable here");
        assert!(now <= crate::commands::system::total_memory_bytes());

        let start = &production()[production().find("pub async fn train_start").unwrap()..];
        let unload = start.find("super::mlx_unload(").expect("unload");
        let check = start.find("free_memory_refusal(").expect("check");
        assert!(unload < check, "LU lets go of its own model before it measures");
        assert!(check < start.find("create_dir_all(&work)").expect("work"), "a refused run leaves no folder behind");
        assert!(check < start.find("fetch_base(").expect("fetch"), "nothing is downloaded for a run that cannot start");
    }

    #[test]
    fn the_flux2_run_trains_the_base_at_8_bits_on_every_block_of_klein_4b() {
        let conf = flux2_config_json(Path::new("/m/base"), Path::new("/d"), Path::new("/o"), 20);
        assert_eq!(conf["model"], "flux2-klein-base-4b");
        assert_eq!(conf["quantize"], 8);
        assert_eq!(conf["steps"], 50);
        assert_eq!(conf["training_loop"]["timestep_high"], 50);
        assert_eq!(conf["gradient_checkpointing"], true);
        let targets = conf["lora_layers"]["targets"].as_array().unwrap();
        assert_eq!(targets.len(), FLUX2_DOUBLE_LAYERS.len() + FLUX2_SINGLE_LAYERS.len());
        assert!(targets.iter().any(|t| t["module_path"] == "transformer_blocks.{block}.attn.to_q" && t["blocks"]["end"] == 5));
        assert!(targets.iter().any(|t| t["module_path"] == "single_transformer_blocks.{block}.attn.to_qkv_mlp_proj" && t["blocks"]["end"] == 20));
        // The base comes from Black Forest Labs at one commit, and the job
        // knows how much it is so the panel can count it.
        assert_eq!(FLUX2_BASE.repo, "black-forest-labs/FLUX.2-klein-base-4B");
        assert_eq!(FLUX2_BASE.revision.len(), 40);
        assert_eq!(FLUX2_BASE.bytes(), 7_751_109_744 + 4_967_215_360 + 3_077_766_632 + 168_120_878);
        let job = fetched_job_json(&FLUX2_BASE, Path::new("/r"), Path::new("/c"), Path::new("/w"), Path::new("/o.safetensors"), 5);
        assert_eq!(job["family"], "flux2");
        assert_eq!(job["base_revision"], FLUX2_BASE.revision);
        assert_eq!(job["base_bytes"], FLUX2_BASE.bytes());
        // Compared as a path: the test also runs on Windows, where the join is a backslash.
        assert_eq!(Path::new(job["base_dir"].as_str().unwrap()), Path::new("/r").join("flux2-klein-base-4b-train"));
    }

    #[test]
    fn the_krea2_run_trains_raw_at_4_bits_on_every_block_and_turbo_uses_it() {
        let conf = krea2_config_json(Path::new("/m/raw"), Path::new("/d"), Path::new("/o"), 20);
        assert_eq!(conf["model"], "krea-2-raw");
        assert_eq!(conf["quantize"], Value::Null, "the pack says its own 4 bits");
        assert_eq!(conf["steps"], 50);
        assert_eq!(conf["training_loop"]["timestep_high"], 50);
        let targets = conf["lora_layers"]["targets"].as_array().unwrap();
        assert_eq!(targets.len(), KREA2_LAYERS.len());
        assert!(targets.iter().all(|t| t["blocks"]["end"] == 28 && t["rank"] == RANK));
        assert!(targets.iter().any(|t| t["module_path"] == "blocks.{block}.attn.wq"));
        assert!(targets.iter().any(|t| t["module_path"] == "blocks.{block}.mlp.down"));
        // Raw from the engine's publisher at one commit, 4-bit like the
        // Turbo pack Create uses it with (A66).
        assert_eq!(KREA2_BASE.repo, "mflux-community/krea-2-raw-mflux-q4");
        assert_eq!(KREA2_BASE.revision.len(), 40);
        assert_eq!(KREA2_BASE.bytes(), 15_777_087_582);
        assert_eq!(mflux::KREA2_TURBO_4BIT.dir, "krea-2-turbo-4bit");
        let job = fetched_job_json(&KREA2_BASE, Path::new("/r"), Path::new("/c"), Path::new("/w"), Path::new("/o.safetensors"), 5);
        assert_eq!(job["family"], "krea2");
        assert_eq!(job["label"], "Krea 2 Raw 4-bit");
        assert!(RUNNER.contains("Krea2TrainingAdapter as Adapter"));
        let start = &production()[production().find("pub async fn train_start").unwrap()..];
        assert!(start.contains("TrainBase::Krea2 => krea2_config_json("));
    }

    #[test]
    fn the_qwen21_adapter_is_ready_behind_the_refusal() {
        // Refused until the licence is cleared and a short trial has run.
        assert!(mac_refusal(TrainBase::Qwen21, 128 << 30).is_some());
        let conf = qwen21_config_json(Path::new("/m/qwen-image-2.1-8bit"), Path::new("/d"), Path::new("/o"), 20);
        assert_eq!(conf["model"], "qwen-image-2.1");
        assert_eq!(conf["quantize"], Value::Null, "the pack Create runs, at its own bits (A66)");
        let targets = conf["lora_layers"]["targets"].as_array().unwrap();
        assert_eq!(targets.len(), 7);
        assert!(targets.iter().all(|t| t["blocks"]["end"] == 32));
        assert!(targets.iter().any(|t| t["module_path"] == "transformer_blocks.{block}.attn.to_out.0"));
        let job = qwen21_job_json(Path::new("/c"), Path::new("/w"), Path::new("/o.safetensors"), 5);
        assert_eq!(job["family"], "qwen21");
        let code = job["adapter_code"].as_str().unwrap();
        // The pieces of the engine it stands on, by the names of 0.22.0.
        for piece in ["QwenImage21Edit(quantize=quantize", "QwenImage21Layout.create(", "self._qwen._encode_prompt(prompt, [])", "Qwen21LoRAMapping.get_mapping()", "transformer.{module_path}.lora_A.weight", "runner_module.Krea2TrainingAdapter = Qwen21TrainingAdapter"] {
            assert!(code.contains(piece), "{piece}");
        }
        assert!(RUNNER.contains("exec(job[\"adapter_code\"], own)"));
        // Nothing starts it yet.
        let start = &production()[production().find("pub async fn train_start").unwrap()..];
        assert!(!start.contains("qwen21_job_json"));
    }

    #[test]
    fn a_base_on_disk_whole_is_ready_and_a_part_is_not() {
        let root = std::env::temp_dir().join(format!("lu-fetched-{}", std::process::id()));
        let dir = KREA2_BASE.dir_in(&root);
        assert!(!KREA2_BASE.ready(&root));
        for (f, bytes) in KREA2_BASE.files {
            let p = dir.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::File::create(&p).unwrap().set_len(*bytes).unwrap();
        }
        assert!(KREA2_BASE.ready(&root));
        std::fs::File::create(dir.join("3.safetensors")).unwrap().set_len(1).unwrap();
        assert!(!KREA2_BASE.ready(&root), "a file cut short is not whole");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_long_base_download_is_not_mistaken_for_a_hung_run() {
        // The hub's bar counts 16 files and is silent while 16 GB come in:
        // the first real run on a Mac was ended by the ten-minute stall check.
        assert!(RUNNER.contains("say(phase=\"base\", done=n, total=job[\"base_bytes\"], label=job[\"label\"])"));
        assert!(RUNNER.contains("arrived.wait(15)"));
        let runs = Runs::new();
        runs.note(r#"LU-TRAIN {"phase":"base","done":4294967296,"total":17179869184,"label":"Krea 2 Raw 4-bit"}"#);
        let view = runs.view().clone();
        assert_eq!(view.phase, "Downloading Krea 2 Raw 4-bit (one time)");
        // The panel counts bytes of bytes and makes the speed of them.
        assert_eq!((view.bytes_done, view.bytes_total), (4_294_967_296, 17_179_869_184));
        runs.note(r#"LU-TRAIN {"phase":"load","family":"krea2","label":"Krea 2 Raw 4-bit"}"#);
        let view = runs.view().clone();
        assert_eq!(view.phase, "Loading Krea 2 Raw 4-bit");
        assert_eq!(view.bytes_total, 0, "the download is over");
    }

    #[test]
    fn the_steps_of_create_are_whole_epochs_over_the_photos() {
        assert_eq!(epochs_for(1200, 10), 120);
        assert_eq!(epochs_for(400, 30), 14, "14 x 30 = 420, the first count at or past 400");
        assert_eq!(epochs_for(100, 100), 1);
        assert_eq!(epochs_for(100, 0), 100, "no photos is refused before; the count still never divides by zero");
    }

    #[test]
    fn the_config_trains_the_turbo_pack_it_is_given_with_the_memory_savers_on() {
        let c = config_json(Path::new("/m/z-image-turbo-4bit"), Path::new("/s/train-sets/luxfox"), Path::new("/r/j/checkpoints"), 40);
        assert_eq!(c["model"], "z-image-turbo");
        assert_eq!(c["model_path"], "/m/z-image-turbo-4bit");
        assert_eq!(c["data"], "/s/train-sets/luxfox");
        assert_eq!(c["quantize"], Value::Null, "the pack is quantized already");
        assert_eq!(c["max_resolution"], RESOLUTION);
        assert_eq!(c["gradient_checkpointing"], true);
        assert_eq!(c["low_ram"], true);
        assert_eq!(c["cache_limit_gb"], CACHE_LIMIT_GB);
        assert_eq!(c["training_loop"]["num_epochs"], 40);
        assert_eq!(c["training_loop"]["timestep_high"], c["steps"]);
        assert!(c.get("monitoring").is_none(), "no preview pictures: each would load and run the model again");
        let targets = c["lora_layers"]["targets"].as_array().unwrap();
        assert_eq!(targets.len(), LAYERS.len());
        assert_eq!(targets[0]["module_path"], "layers.{block}.attention.to_q");
        assert!(targets.iter().all(|t| t["blocks"]["end"] == BLOCKS && t["rank"] == RANK));
    }

    #[test]
    fn a_character_trains_at_the_rate_that_hits_at_the_apps_strength_and_a_style_keeps_its_own() {
        // At 1e-4 the character only showed at strength 1.4 and more (29.11.2026).
        assert_eq!(LEARNING_RATE, 4e-4);
        let (m, d, o) = (Path::new("/m"), Path::new("/s"), Path::new("/o"));
        for c in [config_json(m, d, o, 1), flux2_config_json(m, d, o, 1), krea2_config_json(m, d, o, 1), qwen21_config_json(m, d, o, 1)] {
            assert_eq!(c["optimizer"]["learning_rate"], 4e-4);
            let character = for_kind(c.clone(), crate::commands::trainer::TrainKind::Character);
            assert_eq!(character["optimizer"]["learning_rate"], 4e-4);
            let style = for_kind(c, crate::commands::trainer::TrainKind::Style);
            assert_eq!(style["optimizer"]["learning_rate"], 1e-4, "a style is not measured at the character's rate");
        }
    }

    #[test]
    fn the_job_hands_the_runner_the_pinned_adapter_and_where_the_character_goes() {
        let j = job_json(Path::new("/m"), Path::new("/r/j/config.json"), Path::new("/r/j"), Path::new("/l/char_a_zimage.safetensors"), 7);
        // Compared as paths: on Windows `join` puts a backslash.
        assert_eq!(Path::new(j["adapter_dir"].as_str().unwrap()), Path::new("/m/_loras/ostris--zimage_turbo_training_adapter"));
        assert_eq!(j["adapter_file"], ADAPTER_FILE);
        assert_eq!(j["adapter_revision"], ADAPTER_REVISION);
        assert_eq!(j["images"], 7);
        assert_eq!(j["output"], "/l/char_a_zimage.safetensors");
        // The runner reads every key the job has.
        for key in ["adapter_dir", "adapter_file", "adapter_repo", "adapter_revision", "images", "config", "work", "output"] {
            assert!(RUNNER.contains(&format!("job[\"{key}\"]")), "{key}");
        }
    }

    #[test]
    fn a_photo_is_staged_once_with_its_caption_and_garbage_is_turned_away() {
        let dir = tempfile::tempdir().unwrap();
        let set = dir.path().join("luxfox");
        let name = stage_in(&set, PNG, " luxfox, a photo of luxfox ").unwrap();
        assert!(name.ends_with(".png"));
        assert_eq!(std::fs::read(set.join(&name)).unwrap(), PNG);
        assert_eq!(std::fs::read_to_string(set.join(&name).with_extension("txt")).unwrap(), "luxfox, a photo of luxfox");
        assert_eq!(stage_in(&set, PNG, "x").unwrap(), name, "the same photo is the same file");
        assert_eq!(count_photos(&set), 1);
        stage_in(&set, &[0xFF, 0xD8, 0xFF, 0xE0, 1], "x").unwrap();
        assert_eq!(count_photos(&set), 2);
        assert!(stage_in(&set, b"", "x").unwrap_err().contains("empty"));
        assert!(stage_in(&set, b"#!/bin/sh", "x").unwrap_err().contains("PNG, JPG or WebP"));
        assert!(stage_in(&set, &vec![0u8; MAX_PHOTO_BYTES + 1], "x").unwrap_err().contains("40 MB"));
        // A photo without its caption is not one the engine trains on.
        std::fs::remove_file(set.join(&name).with_extension("txt")).unwrap();
        assert_eq!(count_photos(&set), 1);
    }

    #[test]
    fn a_set_name_cannot_leave_the_sets_folder() {
        let root = Path::new("/m");
        assert_eq!(set_dir(root, "../../evil").unwrap(), sets_root(root).join("evil"));
        assert!(set_dir(root, "///").is_err());
    }

    #[test]
    fn a_mac_below_the_floor_is_refused_and_one_that_cannot_be_read_is_not() {
        assert!(memory_refusal(16 * GIB).unwrap().contains(&format!("{MIN_RAM_GB} GB")));
        assert_eq!(memory_refusal(MIN_RAM_GB as u64 * GIB), None);
        assert_eq!(memory_refusal(48 * GIB), None);
        assert_eq!(memory_refusal(0), None);
    }

    #[test]
    fn the_adapter_download_counts_its_bytes() {
        let root = std::env::temp_dir().join(format!("lu-adapter-bytes-{}", std::process::id()));
        let part = adapter_dir(&root).join(".cache").join("huggingface").join("download");
        std::fs::create_dir_all(&part).unwrap();
        std::fs::write(part.join("x.incomplete"), vec![0u8; 4096]).unwrap();
        let runs = Runs::new();
        let _claim = runs.claim(Some("r".into()), "job", "luxfox").unwrap();
        runs.note("LU-TRAIN {\"phase\": \"adapter\"}");
        let mut view = runs.view().clone();
        adapter_bytes_here(&mut view, &root);
        assert_eq!((view.bytes_done, view.bytes_total), (4096, ADAPTER_BYTES));
        // Any other phase keeps its own numbers.
        runs.note("LU-TRAIN {\"phase\": \"load\"}");
        let mut view = runs.view().clone();
        adapter_bytes_here(&mut view, &root);
        assert_eq!(view.bytes_total, 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_progress_follows_the_phases_and_only_the_training_bar_counts_as_steps() {
        let runs = Runs::new();
        let _claim = runs.claim(Some("r".into()), "job", "luxfox").unwrap();
        runs.note("LU-TRAIN {\"phase\": \"adapter\"}");
        assert!(runs.view().phase.contains("340 MB"));
        // The bar of the adapter download is not the training.
        runs.note(" 50%|#####     | 170/340 [00:10<00:10, 17MB/s]");
        assert_eq!(runs.view().steps, 0);
        runs.note("LU-TRAIN {\"phase\": \"load\"}");
        runs.note("LU-TRAIN {\"phase\": \"encode\", \"done\": 3, \"total\": 10}");
        assert_eq!(runs.view().phase, "Reading the photos (4/10)");
        runs.note("  5%|▌         | 1/20 [00:09<03:02,  9.59s/it]");
        let v = runs.view().clone();
        assert_eq!((v.phase.as_str(), v.step, v.steps), ("Training", 1, 20));
        runs.note(" 45%|████▌     | 9/20 [00:58<01:07,  6.12s/it]");
        assert_eq!(runs.view().step, 9);
        assert!(runs.view().percent >= 10 && runs.view().percent < 99);
        runs.note("LU-TRAIN {\"phase\": \"error\", \"error\": \"ValueError: no\"}");
        assert_eq!(runs.view().error.as_deref(), Some("ValueError: no"));
        assert_eq!(runs.view().trigger.as_deref(), Some("luxfox"));
    }

    #[test]
    fn one_run_at_a_time_and_a_cancel_reaches_only_its_own() {
        let runs = Runs::new();
        let claim = runs.claim(Some("a".into()), "j1", "x").unwrap();
        assert!(runs.busy());
        assert!(runs.claim(None, "j2", "y").is_none());
        assert!(!runs.stop_run(Some("b")));
        assert!(runs.stop_run(Some("a")));
        drop(claim);
        assert!(!runs.busy());
        assert!(!runs.stop(), "nothing to stop");
    }

    #[cfg(unix)]
    #[test]
    fn how_a_run_ended_is_said_in_a_sentence() {
        use std::os::unix::process::ExitStatusExt;
        let ok = std::process::ExitStatus::from_raw(0);
        let failed = std::process::ExitStatus::from_raw(1 << 8);
        let killed = std::process::ExitStatus::from_raw(9);
        assert_eq!(outcome(Some(&ok), true, None, false), Ok(()));
        assert_eq!(outcome(Some(&ok), true, None, true).unwrap_err(), STOPPED);
        assert!(outcome(Some(&ok), false, None, false).unwrap_err().contains("without writing"));
        assert!(outcome(Some(&failed), false, Some("ValueError: x"), false).unwrap_err().contains("ValueError: x"));
        assert!(outcome(Some(&failed), false, None, false).unwrap_err().contains("exit code 1"));
        assert!(outcome(Some(&killed), false, None, false).unwrap_err().contains("ended by macOS"));
        assert_eq!(outcome(None, false, None, false).unwrap_err(), HUNG);
    }

    #[test]
    fn a_progress_bar_is_read_as_done_of_total() {
        assert_eq!(bar_progress("  5%|▌         | 1/20 [00:09<03:02,  9.59s/it]"), Some((1, 20)));
        assert_eq!(bar_progress("  0%|          | 0/20 [00:00<?, ?it/s]"), Some((0, 20)));
        assert_eq!(bar_progress("Loading weights"), None);
    }

    #[test]
    fn only_a_leftover_run_of_this_folder_under_launchd_is_ended() {
        let runs = Path::new("/c/mflux/train-runs");
        let cmd = |job: &str| vec!["python".to_string(), "-u".into(), "-c".into(), "...".into(), JOB_FLAG.into(), job.into()];
        assert!(is_orphaned_run(&Leftover { parent: Some(1), cmd: cmd("/c/mflux/train-runs/j/job.json") }, runs));
        assert!(!is_orphaned_run(&Leftover { parent: Some(400), cmd: cmd("/c/mflux/train-runs/j/job.json") }, runs));
        assert!(!is_orphaned_run(&Leftover { parent: Some(1), cmd: cmd("/elsewhere/job.json") }, runs));
    }

    #[test]
    fn the_run_is_one_process_of_the_engine_with_its_caches_in_the_app() {
        let cmd = run_command(Path::new("/c/mflux"), Path::new("/c/mflux/train-runs/j"), Path::new("/c/mflux/train-runs/j/job.json"));
        let args: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().to_string()).collect();
        assert_eq!(args[0], "-u");
        assert_eq!(&args[args.len() - 2..], [JOB_FLAG, "/c/mflux/train-runs/j/job.json"]);
        assert!(Path::new(cmd.get_program()).ends_with("venv-mflux/bin/python"));
        let hf = cmd.get_envs().find(|(k, _)| *k == "HF_HOME").and_then(|(_, v)| v).unwrap();
        assert!(!hf.to_string_lossy().contains(".cache/huggingface"));
    }

    #[test]
    fn nothing_that_loads_a_model_starts_beside_a_training() {
        let src = |file: &str, from: &str| -> String {
            let text = match file {
                "mlx" => include_str!("mlx.rs"),
                "music" => include_str!("music.rs"),
                "video" => include_str!("video.rs"),
                _ => include_str!("mlx_enhancer.rs"),
            };
            let at = text.find(from).unwrap_or_else(|| panic!("{from} in {file}"));
            text[at..at + 4000.min(text.len() - at)].to_string()
        };
        assert!(src("mlx", "pub async fn mlx_generate(").contains("train::refusal()"));
        assert!(src("mlx", "pub async fn mlx_upscale(").contains("train::refusal()"));
        assert!(src("enhancer", "pub(super) async fn enhance(").contains("train::refusal()"));
        assert!(src("music", "pub async fn music_generate(").contains("train::refusal()"));
        assert!(src("video", "pub fn video_generate(").contains("train::refusal()"));
        // And the training starts beside none of them.
        let start = &production()[production().find("pub async fn train_start").unwrap()..];
        let claim = start.find("RUNS\n        .claim(").unwrap();
        for before in ["image_engine_busy()", "music::busy()", "video_process()", "memory_refusal("] {
            assert!(start.find(before).unwrap() < claim, "{before}");
        }
        assert!(claim < start.find("mlx_unload(").unwrap());
    }

    /// A stand-in for the trainer: a shell that says what the engine says.
    #[cfg(unix)]
    fn said_by_a_shell(script: &str, runs: &Runs, dir: &Path, stall: Duration) -> Result<(), String> {
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(script).current_dir(dir);
        let pid_file = dir.join("run.pid");
        let child = start(runs, cmd, &pid_file).unwrap();
        finish(runs, child, &dir.join("out.safetensors"), &pid_file, stall)
    }

    /// Twelve steps, each well inside the silence that ends a run, and all of
    /// them together far past it. Until 4.0.0 a clock over the whole run ended
    /// one like it, twelve hours in, however well it went (Discord,
    /// 31.12.2026: Krea 2 on an M1, Standard).
    #[cfg(unix)]
    #[test]
    fn a_run_that_goes_on_is_never_ended_however_long_it_takes() {
        let dir = tempfile::tempdir().unwrap();
        let runs = Runs::new();
        let _claim = runs.claim(None, "j", "luxfox").unwrap();
        let began = Instant::now();
        let steps = r#"echo 'LU-TRAIN {"phase":"encode","done":0,"total":4}'; echo ' 0%| | 0/12 [00:00<?, ?it/s]'
            i=1; while [ $i -le 12 ]; do sleep 0.25; echo " 8%|# | $i/12 [00:01<00:10, 1.0s/it]"; i=$((i+1)); done; : > out.safetensors"#;
        assert_eq!(said_by_a_shell(steps, &runs, dir.path(), Duration::from_millis(1500)), Ok(()));
        assert!(began.elapsed() > Duration::from_millis(3000), "the run was longer than the silence that ends one");
        let view = runs.view().clone();
        assert_eq!((view.step, view.steps), (12, 12));
        let pace = runs.pace().expect("measured");
        assert!((0.2..1.0).contains(&pace), "{pace}");
        // And no clock over the whole run is left to end it.
        let all = production();
        let finish = &all[all.find("\nfn finish(").unwrap()..all.find("\nfn outcome(").unwrap()];
        assert!(!finish.contains("Instant::now()"));
    }

    #[cfg(unix)]
    #[test]
    fn a_run_that_says_nothing_is_still_ended() {
        let dir = tempfile::tempdir().unwrap();
        let runs = Runs::new();
        let _claim = runs.claim(None, "j", "luxfox").unwrap();
        let began = Instant::now();
        assert_eq!(said_by_a_shell("echo started; sleep 30", &runs, dir.path(), Duration::from_millis(600)).unwrap_err(), HUNG);
        assert!(began.elapsed() < Duration::from_secs(10));
        assert!(runs.pid().is_none(), "its process is gone");
    }

    fn note_of(job: &str) -> RunNote {
        RunNote { job: job.into(), trigger: "luxfox".into(), kind: "character".into(), train_base: "krea2".into(), model: "krea-2-raw-4bit-train".into(), photos: 16, steps: 1200 }
    }

    /// A run folder as `train_start` and the runner leave it.
    fn run_on_disk(root: &Path, job: &str, states: &[u32]) -> PathBuf {
        let work = runs_root(root).join(job);
        std::fs::create_dir_all(kept_dir(&work)).unwrap();
        std::fs::write(note_file(&work), json!(note_of(job)).to_string()).unwrap();
        for step in states {
            std::fs::write(kept_dir(&work).join(format!("{step:07}_checkpoint.zip")), b"state").unwrap();
        }
        work
    }

    #[test]
    fn a_run_that_ended_early_keeps_its_state_and_says_from_where_it_goes_on() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let out = root.join("char_luxfox_krea2.safetensors");
        let runs = Runs::new();
        let work = run_on_disk(root, "a", &[600, 640]);

        settle(&runs, root, TrainBase::Krea2, &work, &out, Err("The trainer was ended by macOS.".into()));
        assert_eq!(runs.view().status, "error");
        assert_eq!(runs.view().error.as_deref(), Some("The trainer was ended by macOS. It is saved up to step 640. Press Continue to go on from there."));
        let left = unfinished(root, None);
        assert_eq!(left.len(), 1);
        assert_eq!((left[0].step, &left[0].run), (640, &note_of("a")));
        assert!(unfinished(root, Some("a")).is_empty(), "the run under way is not an unfinished one");
        let shown = serde_json::to_value(&left[0]).unwrap();
        assert_eq!((&shown["job"], &shown["trainBase"], &shown["steps"], &shown["step"]), (&json!("a"), &json!("krea2"), &json!(1200), &json!(640)));

        // A stop is no error, and can be continued too.
        settle(&runs, root, TrainBase::Krea2, &work, &out, Err(STOPPED.into()));
        assert_eq!(runs.view().status, "cancelled");
        assert_eq!(unfinished(root, None).len(), 1);

        // The character made: nothing is left behind.
        settle(&runs, root, TrainBase::Krea2, &work, &out, Ok(()));
        assert_eq!(runs.view().status, "complete");
        assert!(!work.exists());
    }

    #[test]
    fn a_run_that_kept_nothing_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let work = run_on_disk(dir.path(), "a", &[]);
        let runs = Runs::new();
        settle(&runs, dir.path(), TrainBase::ZImage, &work, &dir.path().join("o"), Err(HUNG.into()));
        assert!(!work.exists());
        assert_eq!(runs.view().error.as_deref(), Some("The trainer said nothing for ten minutes and was ended. Start the training again."));
    }

    #[test]
    fn the_start_of_the_app_clears_what_cannot_go_on_and_keeps_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let (kept, empty, live) = (run_on_disk(root, "kept", &[40]), run_on_disk(root, "empty", &[]), run_on_disk(root, "live", &[]));
        std::fs::create_dir_all(old_runs_root(root).join("x")).unwrap();
        sweep_runs(root, Some("live"));
        assert!(kept.exists() && live.exists());
        assert!(!empty.exists() && !old_runs_root(root).exists());
    }

    #[test]
    fn only_a_saved_training_can_be_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let work = run_on_disk(root, "a", &[40]);
        let other = root.join("photos");
        std::fs::create_dir_all(&other).unwrap();
        for job in ["../photos", "", ".", "b"] {
            discard_at(root, job, None).unwrap();
        }
        discard_at(root, "a", Some("a")).unwrap();
        assert!(other.exists() && work.exists());
        discard_at(root, "a", None).unwrap();
        assert!(!work.exists());
    }

    #[test]
    fn a_run_reads_photos_of_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let (set, data) = (dir.path().join("set"), dir.path().join("run").join("data"));
        stage_in(&set, PNG, "luxfox").unwrap();
        std::fs::create_dir_all(set.join(".mflux_cache")).unwrap();
        copy_photos(&set, &data).unwrap();
        std::fs::remove_dir_all(&set).unwrap();
        assert_eq!(count_photos(&data), 1);
        assert!(!data.join(".mflux_cache").exists());
        let start = &production()[production().find("pub async fn train_start").unwrap()..];
        assert!(start.contains("krea2_config_json(&base_dir, &data, &checkpoints, epochs)") && start.contains("let data = work.join(\"data\");"));
    }

    #[test]
    fn the_seconds_of_a_step_are_kept_per_base_and_not_from_a_few_steps() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert!(paces(root).is_empty(), "nothing is promised before a run was measured");
        keep_pace(root, TrainBase::Krea2, 38.26);
        keep_pace(root, TrainBase::ZImage, 7.0);
        assert_eq!(paces(root).get("krea2"), Some(&38.3));
        assert_eq!(paces(root).get("zimage"), Some(&7.0));
        assert!(unfinished(root, None).is_empty(), "the file of the paces is no run");

        let runs = Runs::new();
        let _claim = runs.claim(None, "j", "x").unwrap();
        runs.note(r#"LU-TRAIN {"phase":"encode","done":0,"total":4}"#);
        // A continued run begins at its step, and only its own steps count.
        runs.note(" 50%|#####     | 600/1200 [00:00<?, ?it/s]");
        assert_eq!(runs.view().seconds_per_step, None);
        std::thread::sleep(Duration::from_millis(40));
        runs.note(" 50%|#####     | 602/1200 [00:00<?, ?it/s]");
        assert!(runs.view().seconds_per_step.is_some_and(|s| (0.01..2.0).contains(&s)));
        assert_eq!(runs.pace(), None, "two steps say nothing about the next run");
        runs.note(" 50%|#####     | 605/1200 [00:00<?, ?it/s]");
        assert!(runs.pace().is_some());
    }

    #[test]
    fn a_run_keeps_its_state_by_the_clock_and_goes_on_from_it() {
        let work = Path::new("/r/j");
        let fresh = with_state(json!({}), work, None);
        assert_eq!(fresh["resume"], Value::Null);
        assert_eq!(fresh["save_every"], SAVE_EVERY_SECS);
        // Well under an hour: what an interruption costs at most.
        const { assert!(SAVE_EVERY_SECS <= 15 * 60) };
        let state = kept_dir(work).join("0000640_checkpoint.zip");
        let again = with_state(json!({}), work, Some(&state));
        assert_eq!(Path::new(again["resume"].as_str().unwrap()), state);
        for key in ["kept", "save_every", "resume"] {
            assert!(RUNNER.contains(&format!("job[\"{key}\"]")), "{key}");
        }
        let runs = Runs::new();
        runs.note(r#"LU-TRAIN {"phase": "kept", "step": 640}"#);
        assert_eq!(runs.view().kept_step, 640);
    }

    #[test]
    fn quitting_and_starting_the_app_end_a_training() {
        assert!(include_str!("../state.rs").contains("crate::commands::mlx::train::stop();"));
        assert!(include_str!("../lib.rs").contains("commands::mlx::train::reap_orphaned_run()"));
    }
}
