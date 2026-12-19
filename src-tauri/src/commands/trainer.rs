use crate::os_error;

// 2.5.8 — local character trainer (Character Studio, local lane).
//
// Trains a character LoRA fully on the user's GPU with kohya's musubi-tuner,
// pinned to tag v0.3.4, inside its OWN venv (never the ComfyUI one — torch
// versions must be free to diverge). Z-Image is the trained architecture:
// Apache-licensed base, the only image family whose 12 GB training path is
// community-proven, and its finished LoRA drops straight into
// ComfyUI/models/loras after the documented Diffusers conversion — the
// existing local LoRA chain picks it up with no extra wiring.
//
// Command surface (mirrors the whisper/tts installer contracts):
//   install_character_trainer(installPath?)  one-time env setup, streamed
//   character_trainer_status()               env + base-model readiness probe
//   stage_training_image(setId, name, bytes) stage one photo of the set
//   start_character_training{..}             cache -> train -> convert -> loras/
//   character_training_status()              run status + logs + step counter
//   cancel_character_training()              cooperative cancel + child kill
//
// Security stance: no user-supplied URLs anywhere — repo + tag are hardcoded,
// base models resolve only from known filenames inside LU-managed dirs, and
// the training-set id / names are sanitized before any path join.

use crate::process_util::foreign_system_command;
use crate::state::AppState;
use std::fs;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use tauri::{Manager, State};
use tracing::{info, warn};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const MUSUBI_REPO: &str = "https://github.com/kohya-ss/musubi-tuner.git";
const MUSUBI_TAG: &str = "v0.3.4";

/// 3.1.4, prepared and not used (the Zentrale, 27.11.2026): the commit of
/// musubi-tuner's `dev` branch that first has Qwen-Image 2.1 whole, the
/// merge of #1165 (31.10.2026) on top of #1145 (12.10.2026); its tree is
/// `6ba98c14db4ff4775d160c99ae75b1aff38ae578`. No release has it (v0.3.6,
/// 27.09.2026, is the latest). Qwen-Image 2.1 stays refused until a run on
/// the Windows box has trained with this commit, or a release has it;
/// what that run must check is in CHAR-BASEN-BERICHT.md ("Windows-Block").
#[cfg_attr(not(test), allow(dead_code))]
const MUSUBI_QWEN21_COMMIT: &str = "37382f2018e62b67b719e740307af940fffaa0c9";

/// The same tag as a plain archive from GitHub's codeload host. The trainer
/// used to depend on a git binary for one shallow clone, and a machine without
/// git ended the setup with "git clone could not start" and a pointer to go
/// and install git. The archive needs nothing but the network; git stays as
/// the fallback for the day the archive host is unreachable and git is there.
fn musubi_archive_url() -> String {
    format!("https://codeload.github.com/kohya-ss/musubi-tuner/zip/refs/tags/{MUSUBI_TAG}")
}

/// What a fresh setup writes to the drive: PyTorch and its CUDA libraries are
/// 2.5 GB compressed and about 5 GB unpacked, pip keeps the download while it
/// unpacks, and the trainer's own dependencies add a gigabyte. Measured on the
/// box on 06.09.2026: 5.0 GB in the trainer folder plus 2.4 GB in pip's cache.
/// Asked before the first byte, because the old check was pip's "No space left
/// on device" with 2.5 GB already on the way.
const TRAINER_SETUP_NEEDS_GIB: u64 = 10;
/// A torch reinstall on top of an existing one: pip holds both copies while
/// it swaps them (see DISK_NEXT_STEP).
const TRAINER_REINSTALL_NEEDS_GIB: u64 = 7;

/// The card the documented recipe (fp8 base, block swap, gradient
/// checkpointing, 8 bit optimizer) was proven on has 12 GB. Below that the run
/// gets through both cache steps and dies with CUDA out of memory in the first
/// training step, after ten minutes of work. Asked before the first step.
const TRAINER_VRAM_FLOOR_MIB_FP8: u64 = 11 * 1024;

/// Nachbesserung Runde 2: `TRAINER_VRAM_FLOOR_MIB_FP8` assumes fp8 weight
/// storage is on, which `train_precision_for_capability` now guarantees for
/// every measured card (see its doc comment). This floor is only reached
/// for the one case where it is off: an unmeasured card (`cap: None`), the
/// fully conservative fallback. musubi has no zimage-specific number for
/// running WITHOUT `--fp8_base`; the only concrete figure in its docs is
/// `docs/hunyuan_video.md:236`, "without --fp8_base, 24 GB VRAM or more is
/// recommended" -- a different model, not measured for zimage on our own
/// box. Read honestly as an upper estimate rather than invented precision.
const TRAINER_VRAM_FLOOR_MIB_NO_FP8: u64 = 24 * 1024;

/// 3.0.8 D20, the Low VRAM recipe's floor with fp8 weights on. NOT measured
/// on a card yet (the box has 12 GB); derived from the pinned trainer's own
/// numbers, so it is an estimate and the report says so:
/// - the DiT is `z_image_bf16` at 12.3 GB in bf16, about 6.2 GB stored as fp8
///   (`--fp8_base --fp8_scaled`), and the run keeps 2 of its 30 transformer
///   blocks on the card with `--blocks_to_swap 28` (the maximum: zimage_model.py
///   `enable_block_swap` asserts `blocks_to_swap <= num_blocks - 2`,
///   `n_layers=30`; docs/zimage.md "The maximum number of blocks that can be
///   offloaded is 28");
/// - `--gradient_checkpointing_cpu_offload` moves the kept activations to
///   system memory too (parser_common.py, wired for Z-Image in
///   trainer_base.py `enable_gradient_checkpointing(args.gradient_checkpointing_cpu_offload)`);
/// - the text encoder cache step holds `qwen_3_4b` (8.0 GB in bf16) as fp8
///   via `--fp8_llm`, about 4 GB, the largest single resident in the run.
///
/// 7.5 GB lets an 8 GB card in (they report a little under 8192 MiB) and
/// keeps a 6 GB card out, where the text encoder alone would leave no room.
const TRAINER_VRAM_FLOOR_MIB_LOW_VRAM_FP8: u64 = 7 * 1024 + 512;

/// 3.0.8 D20: the two local recipes. `Standard` is the 12 GB recipe the box
/// proved; `LowVram` trades time and fine detail for memory, for cards under
/// the standard floor. Every argument it changes is one musubi-tuner v0.3.4
/// declares (see `TRAINER_VRAM_FLOOR_MIB_LOW_VRAM_FP8` for where).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TrainPreset {
    Standard,
    LowVram,
}

impl TrainPreset {
    /// The frontend sends `"low-vram"` for the Low VRAM recipe; anything else,
    /// a missing value from an older frontend included, is the standard one.
    pub(crate) fn from_arg(arg: Option<&str>) -> Self {
        match arg.map(str::trim) {
            Some("low-vram") => TrainPreset::LowVram,
            _ => TrainPreset::Standard,
        }
    }

    /// The dataset's `resolution` (dataset_config.md, `[general]`).
    pub(crate) fn resolution(self) -> u32 {
        match self {
            TrainPreset::Standard => 768,
            TrainPreset::LowVram => 512,
        }
    }

    /// `--blocks_to_swap`: 28 is Z-Image's maximum (see the floor above).
    pub(crate) fn blocks_to_swap(self) -> &'static str {
        match self {
            TrainPreset::Standard => "16",
            TrainPreset::LowVram => "28",
        }
    }

    /// `--network_dim`, the LoRA rank.
    pub(crate) fn network_dim(self) -> &'static str {
        match self {
            TrainPreset::Standard => "32",
            TrainPreset::LowVram => "16",
        }
    }

    /// `--network_alpha`, the same as the rank. musubi's default is 1, which
    /// scales the LoRA by 1/rank: at 1e-4 a 600-step style run on the 3060
    /// drew no style at strength 1.0 (3.0.9 P8 box run).
    pub(crate) fn network_alpha(self) -> &'static str {
        self.network_dim()
    }

    /// `--gradient_checkpointing_cpu_offload` (needs `--gradient_checkpointing`,
    /// which every recipe sets).
    pub(crate) fn offloads_activations(self) -> bool {
        self == TrainPreset::LowVram
    }

    /// `--batch_size` of the text encoder cache step.
    pub(crate) fn text_encoder_batch(self) -> &'static str {
        match self {
            TrainPreset::Standard => "8",
            TrainPreset::LowVram => "1",
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            TrainPreset::Standard => "Normal",
            TrainPreset::LowVram => "Low VRAM",
        }
    }
}

/// 3.0.9 P8: what a run learns. Both kinds run the same recipe on the same
/// bases; the frontend writes the captions (`lib/train-kind.ts`), so the
/// kind only decides the file name, the closing line and whether the set's
/// photos become a character's reference images.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TrainKind {
    Character,
    Style,
}

impl TrainKind {
    /// `"style"` from the frontend; anything else, a missing value from an
    /// older frontend included, is a character.
    pub(crate) fn from_arg(arg: Option<&str>) -> Self {
        match arg.map(str::trim) {
            Some("style") => TrainKind::Style,
            _ => TrainKind::Character,
        }
    }

    /// The trained file's stem. `char_<name>_<base>` is what the Use shelf
    /// reads (`parseLocalCharacterLora`); a style must not land there.
    pub(crate) fn output_name(self, name: &str, base: TrainBase) -> String {
        let suffix = base.suffix();
        match self {
            TrainKind::Character => format!("char_{name}_{suffix}"),
            TrainKind::Style => format!("style_{name}_{suffix}"),
        }
    }

    pub(crate) fn finished_line(self, file: &str, at: &Path, trigger: &str) -> String {
        match self {
            TrainKind::Character => format!(
                "Character ready: {file} is saved at {} and already in the LoRA picker on the Image tab. Put '{trigger}' in a prompt with the LoRA active.",
                at.display(),
            ),
            TrainKind::Style => format!(
                "Style ready: {file} is saved at {} and switched on in the LoRA picker on the Image tab. Set its strength there.",
                at.display(),
            ),
        }
    }
}

/// 3.1.4 (Character Studio bases, 20.11.2026): the model a run trains for.
/// Z-Image stays the default; an older frontend sends nothing and gets it.
///
/// Every recipe below is read from musubi-tuner at the pinned tag
/// (`MUSUBI_TAG`, v0.3.4): `docs/flux_2.md`, `docs/krea2.md`,
/// `docs/ideogram4.md` and the scripts they name. The files are the
/// Comfy-Org repackages, whose diffusion model is byte for byte the
/// publisher's own (same LFS sha256, checked on the hub 20.11.2026):
/// FLUX.2 Klein base 4B = black-forest-labs/FLUX.2-klein-base-4B
/// `flux-2-klein-base-4b.safetensors`, Krea 2 RAW = krea/Krea-2-Raw
/// `raw.safetensors`.
///
/// Qwen-Image 2.1 has no trainer in any musubi release: its scripts
/// (`qwen_image_21_*`) are on the development branch only (PR #1145 and
/// #1165, Oct 2026). Ideogram 4 trains with v0.3.4, but LU has no image path
/// for it yet, so a run would end in a file nothing here can use. Both are
/// refused with the reason (`refusal`) rather than forced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TrainBase {
    ZImage,
    Flux2Klein,
    Qwen21,
    Krea2,
    Ideogram4,
}

/// Every file suffix a trained LoRA can carry, for the readers of the name
/// (`character_files::trigger_of`).
pub(crate) const TRAIN_BASE_SUFFIXES: [&str; 5] = ["zimage", "flux2klein", "qwenimage21", "krea2", "ideogram4"];

impl TrainBase {
    /// The id the frontend sends (`lib/train-bases.ts`); anything else, a
    /// missing value from an older frontend included, is Z-Image.
    pub(crate) fn from_arg(arg: Option<&str>) -> Self {
        match arg.map(str::trim) {
            Some("flux2klein") => TrainBase::Flux2Klein,
            Some("qwenimage21") => TrainBase::Qwen21,
            Some("krea2") => TrainBase::Krea2,
            Some("ideogram4") => TrainBase::Ideogram4,
            _ => TrainBase::ZImage,
        }
    }

    /// The last part of the file name, `char_<name>_<suffix>`.
    pub(crate) fn suffix(self) -> &'static str {
        match self {
            TrainBase::ZImage => "zimage",
            TrainBase::Flux2Klein => "flux2klein",
            TrainBase::Qwen21 => "qwenimage21",
            TrainBase::Krea2 => "krea2",
            TrainBase::Ideogram4 => "ideogram4",
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            TrainBase::ZImage => "Z-Image",
            TrainBase::Flux2Klein => "FLUX.2 Klein 4B",
            TrainBase::Qwen21 => "Qwen-Image 2.1",
            TrainBase::Krea2 => "Krea 2",
            TrainBase::Ideogram4 => "Ideogram 4",
        }
    }

    /// Why this trainer does not train the base, or None when it does.
    pub(crate) fn refusal(self) -> Option<&'static str> {
        match self {
            TrainBase::Qwen21 => Some("Qwen-Image 2.1 cannot be trained locally: the trainer LU uses (musubi-tuner) has it only in its development branch, not in a release."),
            TrainBase::Ideogram4 => Some("Ideogram 4 cannot be trained locally: LU has no Ideogram 4 image model to use the result with."),
            _ => None,
        }
    }

    /// The musubi script family: `<prefix>_cache_latents.py`,
    /// `<prefix>_cache_text_encoder_outputs.py`, `<prefix>_train_network.py`.
    fn script_prefix(self) -> &'static str {
        match self {
            TrainBase::ZImage => "zimage",
            TrainBase::Flux2Klein => "flux_2",
            TrainBase::Qwen21 => "qwen_image_21",
            TrainBase::Krea2 => "krea2",
            TrainBase::Ideogram4 => "ideogram4",
        }
    }

    fn script(self, step: &str) -> String {
        format!("src/musubi_tuner/{}_{step}.py", self.script_prefix())
    }

    /// `--model_version` where the script needs one (docs/flux_2.md:
    /// "it is recommended to use klein base 4B or 9B" for training).
    fn model_version_args(self) -> &'static [&'static str] {
        match self {
            TrainBase::Flux2Klein => &["--model_version", "klein-base-4b"],
            _ => &[],
        }
    }

    /// The diffusion model, text encoder and VAE files, each resolved by
    /// exact name like `DIT_CANDIDATES`.
    fn dit_candidates(self) -> &'static [&'static str] {
        match self {
            TrainBase::ZImage => DIT_CANDIDATES,
            TrainBase::Flux2Klein => &["flux-2-klein-base-4b.safetensors"],
            TrainBase::Qwen21 => &["qwen_image_2.1_bf16.safetensors"],
            TrainBase::Krea2 => &["krea2_raw_bf16.safetensors"],
            TrainBase::Ideogram4 => &["ideogram4_fp8_scaled.safetensors"],
        }
    }

    fn te_candidates(self) -> &'static [&'static str] {
        match self {
            // The Qwen3 4B of Z-Image, the same file (docs/flux_2.md: "If you
            // already have the weights for Qwen3 4B used in Z-Image, you can
            // use them as is"; same sha256 in Comfy-Org/Flux-2-Klein-4B).
            TrainBase::ZImage | TrainBase::Flux2Klein => TE_CANDIDATES,
            TrainBase::Qwen21 => &["qwen3vl_8b_bf16.safetensors"],
            TrainBase::Krea2 => &["qwen3vl_4b_bf16.safetensors"],
            TrainBase::Ideogram4 => &["qwen3vl_8b_fp8_scaled.safetensors"],
        }
    }

    fn vae_candidates(self) -> &'static [&'static str] {
        match self {
            TrainBase::ZImage => VAE_CANDIDATES,
            TrainBase::Flux2Klein | TrainBase::Ideogram4 => &["flux2-vae.safetensors"],
            TrainBase::Qwen21 => &["qwen_image_2.1_vae_bf16.safetensors"],
            TrainBase::Krea2 => &["qwen_image_vae.safetensors"],
        }
    }

    /// What the panel downloads per slot: file, models subfolder, bytes
    /// (hub sizes read 20.11.2026; the frontend carries the URL and sha256).
    fn downloads(self) -> [(&'static str, &'static str, u64); 3] {
        match self {
            TrainBase::ZImage => BASE_DOWNLOADS,
            TrainBase::Flux2Klein => [
                ("flux-2-klein-base-4b.safetensors", "diffusion_models", 7_751_105_712),
                ("qwen_3_4b.safetensors", "text_encoders", 8_044_982_048),
                ("flux2-vae.safetensors", "vae", 336_211_292),
            ],
            TrainBase::Qwen21 => [
                ("qwen_image_2.1_bf16.safetensors", "diffusion_models", 14_230_280_616),
                ("qwen3vl_8b_bf16.safetensors", "text_encoders", 17_534_334_616),
                ("qwen_image_2.1_vae_bf16.safetensors", "vae", 675_509_688),
            ],
            TrainBase::Krea2 => [
                ("krea2_raw_bf16.safetensors", "diffusion_models", 26_283_332_608),
                ("qwen3vl_4b_bf16.safetensors", "text_encoders", 8_875_719_384),
                ("qwen_image_vae.safetensors", "vae", 253_806_246),
            ],
            TrainBase::Ideogram4 => [
                ("ideogram4_fp8_scaled.safetensors", "diffusion_models", 9_280_741_285),
                ("qwen3vl_8b_fp8_scaled.safetensors", "text_encoders", 10_588_637_512),
                ("flux2-vae.safetensors", "vae", 336_211_292),
            ],
        }
    }

    /// Step 1's own arguments after `--vae`.
    fn latent_cache_args(self) -> &'static [&'static str] {
        match self {
            TrainBase::Flux2Klein => &["--model_version", "klein-base-4b", "--vae_dtype", "bfloat16"],
            TrainBase::Ideogram4 => &["--vae_dtype", "bfloat16"],
            _ => &[],
        }
    }

    /// Step 2's own arguments after `--text_encoder` and `--batch_size`:
    /// the text encoder in fp8 where the script offers it. Krea 2's cache
    /// script has no fp8 switch (its `--text_encoder_dtype` defaults to
    /// bf16); Ideogram 4's encoder file is fp8 already.
    fn te_cache_args(self) -> &'static [&'static str] {
        match self {
            TrainBase::ZImage => &["--fp8_llm"],
            TrainBase::Flux2Klein => &["--model_version", "klein-base-4b", "--fp8_text_encoder"],
            TrainBase::Ideogram4 => &["--text_cache_dtype", "bf16"],
            _ => &[],
        }
    }

    /// `--blocks_to_swap` per recipe. Standard keeps about half the blocks
    /// on the card, Low VRAM the most the model allows: Z-Image 28 (30 - 2),
    /// FLUX.2 Klein 4B 13 (docs/flux_2.md table, with fp8), Krea 2 26
    /// (28 - 2, docs/krea2.md), Ideogram 4 33 (34 - 1, its own check).
    fn blocks_to_swap(self, preset: TrainPreset) -> &'static str {
        match (self, preset) {
            (TrainBase::ZImage, p) => p.blocks_to_swap(),
            (TrainBase::Flux2Klein, TrainPreset::Standard) => "6",
            (TrainBase::Flux2Klein, TrainPreset::LowVram) => "13",
            (TrainBase::Krea2, TrainPreset::Standard) => "14",
            (TrainBase::Krea2, TrainPreset::LowVram) => "26",
            (TrainBase::Ideogram4, TrainPreset::Standard) => "17",
            (TrainBase::Ideogram4, TrainPreset::LowVram) => "33",
            // 32 blocks; docs/qwen_image_21.md at the dev commit: "must be
            // less than 32 for the default model" (it said 45 here before).
            (TrainBase::Qwen21, TrainPreset::Standard) => "16",
            (TrainBase::Qwen21, TrainPreset::LowVram) => "28",
        }
    }

    /// Timestep sampling, flow shift and learning rate, as each doc's
    /// example run writes them.
    fn schedule_args(self) -> &'static [&'static str] {
        match self {
            TrainBase::ZImage => &["--timestep_sampling", "shift", "--weighting_scheme", "none", "--discrete_flow_shift", "2.0", "--learning_rate", "1e-4"],
            TrainBase::Flux2Klein => &["--timestep_sampling", "flux2_shift", "--weighting_scheme", "none", "--learning_rate", "1e-4"],
            TrainBase::Krea2 => &["--timestep_sampling", "krea2_shift", "--weighting_scheme", "none", "--learning_rate", "1e-4"],
            TrainBase::Ideogram4 => &["--timestep_sampling", "ideogram4_shift", "--weighting_scheme", "none", "--learning_rate", "1e-4"],
            TrainBase::Qwen21 => &["--timestep_sampling", "shift", "--weighting_scheme", "none", "--discrete_flow_shift", "3.0", "--learning_rate", "1e-4"],
        }
    }

    fn network_module(self) -> &'static str {
        match self {
            TrainBase::ZImage => "networks.lora_zimage",
            TrainBase::Flux2Klein => "networks.lora_flux_2",
            TrainBase::Qwen21 => "networks.lora_qwen_image_21",
            TrainBase::Krea2 => "networks.lora_krea2",
            TrainBase::Ideogram4 => "networks.lora_ideogram4",
        }
    }

    /// Whether the train step gets `--fp8_base --fp8_scaled`. Ideogram 4 is
    /// published in fp8 only and is always loaded that way (docs/ideogram4.md).
    fn quantizes_dit(self) -> bool {
        self != TrainBase::Ideogram4
    }

    /// Which of the three files the train step itself reads. Krea 2 and
    /// Ideogram 4 take the cached text and latents only.
    fn train_reads_te_and_vae(self) -> bool {
        matches!(self, TrainBase::ZImage | TrainBase::Flux2Klein)
    }

    /// Z-Image's LoRA needs musubi's Diffusers conversion before ComfyUI
    /// loads it (docs/zimage.md), and so does Qwen-Image 2.1's: ComfyUI
    /// fuses `img_mlp.gate_layer` and `img_mlp.proj` into `gate_up` and skips
    /// musubi's keys for them (docs/qwen_image_21.md at the dev commit,
    /// "Using the LoRA in ComfyUI"). FLUX.2 and Krea 2 keep the publisher's
    /// own module names, which ComfyUI maps as `lora_unet_<key>` for any
    /// model (comfy/lora.py `model_lora_keys_unet`), so their file is copied.
    fn converts_for_comfy(self) -> bool {
        matches!(self, TrainBase::ZImage | TrainBase::Qwen21)
    }

    /// The arguments of musubi's `convert_lora.py` after input and output.
    fn convert_args(self) -> &'static [&'static str] {
        match self {
            TrainBase::Qwen21 => &["--target", "other", "--diffusers_prefix", "transformer"],
            _ => &["--target", "other"],
        }
    }

    /// The card memory each recipe asks for, with fp8 weights on. Z-Image's
    /// Standard floor is the measured one; every other number is derived
    /// from the trainer's docs and the file sizes, NOT measured on a card:
    /// - FLUX.2 Klein base 4B: a 7.8 GB DiT (3.9 GB as fp8) and the same
    ///   Qwen3 4B encoder as Z-Image, so no more than Z-Image's 6B recipe.
    /// - Krea 2 RAW: a 26.3 GB DiT (13.1 GB as fp8) and a bf16 Qwen3-VL 4B
    ///   encoder of 8.9 GB in the cache step (the script has no fp8 switch).
    ///   docs/krea2.md fits *inference* on 24 GB with fp8 and block swap;
    ///   with half the blocks swapped 16 GB is the honest guess, 12 GB with
    ///   26 blocks swapped (the encoder step alone needs about 10).
    /// - Ideogram 4: a 9.3 GB fp8 DiT and a 10.6 GB fp8 Qwen3-VL 8B encoder,
    ///   the encoder step decides: 12 GB at least.
    fn vram_floor_mib(self, preset: TrainPreset) -> u64 {
        match (self, preset) {
            (TrainBase::ZImage | TrainBase::Flux2Klein, TrainPreset::Standard) => TRAINER_VRAM_FLOOR_MIB_FP8,
            (TrainBase::ZImage | TrainBase::Flux2Klein, TrainPreset::LowVram) => TRAINER_VRAM_FLOOR_MIB_LOW_VRAM_FP8,
            (TrainBase::Krea2, TrainPreset::Standard) => 15 * 1024,
            (TrainBase::Krea2, TrainPreset::LowVram) => 11 * 1024,
            (TrainBase::Ideogram4, TrainPreset::Standard) => 15 * 1024,
            (TrainBase::Ideogram4, TrainPreset::LowVram) => 11 * 1024,
            (TrainBase::Qwen21, TrainPreset::Standard) => 23 * 1024,
            (TrainBase::Qwen21, TrainPreset::LowVram) => 11 * 1024,
        }
    }
}

/// The floor `vram_verdict` checks against, coupled to the precision that
/// will actually run: a card refused for lacking fp8-recipe memory when fp8
/// storage is in fact on (or the reverse) was praezisionsblind, exactly the
/// Runde-2 review's finding. Without fp8 storage the Low VRAM recipe has no
/// evidence of its own either, so it keeps the conservative floor.
#[cfg(test)]
fn vram_floor_mib(precision: &TrainPrecision, preset: TrainPreset) -> u64 {
    vram_floor_mib_for(TrainBase::ZImage, precision, preset)
}

/// The same per base. Without fp8 storage every base keeps the conservative
/// 24 GB floor (or its own recipe's, where that is higher).
fn vram_floor_mib_for(base: TrainBase, precision: &TrainPrecision, preset: TrainPreset) -> u64 {
    if precision.fp8 {
        base.vram_floor_mib(preset)
    } else {
        TRAINER_VRAM_FLOOR_MIB_NO_FP8.max(base.vram_floor_mib(TrainPreset::Standard))
    }
}

/// Known Z-Image training-base files, resolved by exact filename from the
/// trainer root's models dir or the active ComfyUI models tree.
/// Deliberately NOT the turbo checkpoint: musubi's own docs call turbo
/// training unstable and point to ostris' De-Turbo for that lane — and the
/// circulating NSFW full finetunes are ComfyUI-saved with a
/// `model.diffusion_model.` key prefix that musubi's strict loader rejects
/// (verified against zimage_model.py, 2026-07-18).
const DIT_CANDIDATES: &[&str] = &["z_image_bf16.safetensors", "z_image_de_turbo_v1_bf16.safetensors"];
const TE_CANDIDATES: &[&str] = &["qwen_3_4b.safetensors"];
const VAE_CANDIDATES: &[&str] = &["ae.safetensors"];

/// The file the Character Studio downloads for each base slot, its models
/// subfolder and its size in bytes (HuggingFace x-linked-size of
/// Comfy-Org/z_image, 2026-10-14). The panel used to say "about 19 GB" even
/// when only one file was missing (box run: only z_image_bf16, 11.46 GB, was
/// absent), so the status now names the missing ones with their size.
const BASE_DOWNLOADS: [(&str, &str, u64); 3] = [
    ("z_image_bf16.safetensors", "diffusion_models", 12_309_866_400),
    ("qwen_3_4b.safetensors", "text_encoders", 8_044_982_048),
    ("ae.safetensors", "vae", 335_304_388),
];

/// The base downloads still missing, in the order of `BASE_DOWNLOADS`, given
/// which of the three slots (diffusion model, text encoder, VAE) resolved.
#[cfg(test)]
fn missing_bases(present: [bool; 3]) -> Vec<serde_json::Value> {
    missing_bases_for(TrainBase::ZImage, present)
}

/// The same for the files of `base`.
fn missing_bases_for(base: TrainBase, present: [bool; 3]) -> Vec<serde_json::Value> {
    base.downloads()
        .iter()
        .zip(present)
        .filter(|(_, found)| !found)
        .map(|((filename, subfolder, bytes), _)| {
            serde_json::json!({ "filename": filename, "subfolder": subfolder, "bytes": bytes })
        })
        .collect()
}

pub(crate) fn sanitize_component(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    cleaned.trim_matches('_').chars().take(48).collect()
}

/// Pick a file stem that doesn't clobber an existing photo in `dir`.
///
/// Sanitising kills the difference between real filenames — "foto (1).png" and
/// "foto [1].png" both become `foto__1_` — and the caption sidecar is keyed on
/// the stem alone. Writing blindly therefore replaced an earlier photo AND its
/// caption while the UI reported both as staged, so a set the user filled with
/// 20 pictures could silently train on 17. Re-staging the SAME bytes keeps the
/// same stem (an idempotent re-upload should not duplicate).
fn free_stem(dir: &Path, base: &str, ext: &str, bytes: &[u8]) -> String {
    let mut stem = base.to_string();
    for n in 2..=999u32 {
        let img = dir.join(format!("{stem}.{ext}"));
        let cap = dir.join(format!("{stem}.txt"));
        let same_photo = fs::read(&img).map(|b| b == bytes).unwrap_or(false);
        if same_photo || (!img.exists() && !cap.exists()) {
            return stem;
        }
        stem = format!("{base}_{n}");
    }
    stem
}

fn config_json_path() -> Option<PathBuf> {
    dirs::config_dir().map(|_| crate::os_paths::app_config_json())
}

fn read_config_value(key: &str) -> Option<String> {
    let path = config_json_path()?;
    let content = fs::read_to_string(path).ok()?;
    let json: serde_json::Value = serde_json::from_str(&content).ok()?;
    json.get(key)?.as_str().map(|s| s.to_string())
}

fn write_config_value(key: &str, value: &str) {
    let Some(path) = config_json_path() else { return };
    crate::config_file::update_or_log(&path, |json| json[key] = serde_json::json!(value));
}

/// Whether a candidate path starts with `~`. `~` is a SHELL expansion, and
/// nothing on the Rust side of the trainer ever resolves it: the value goes
/// straight into `PathBuf::from`. K5 Blocker 1 (Opus review of `4fda5a0a`):
/// the old placeholder suggested `~/LU-Trainer` on Mac and Linux, so typing
/// exactly what the field offered created a literal folder named `~` next to
/// the app's working directory, not a folder in the user's home. Refusing
/// beats silently expanding it ourselves: there is no shell context here to
/// expand `~` FOR (a different user could run the app under a service
/// account with a different home than the one the customer meant).
fn starts_with_tilde(p: &str) -> bool {
    p.starts_with('~')
}

/// The absolute example shown in the trainer's own install-path field and
/// quoted back in its own rejection messages, one per platform family so the
/// example is never impossible on the machine reading it (same reasoning as
/// `comfy_path_placeholder.ts` on the frontend, kept in sync by
/// `trainer-path-placeholder.test.ts`/`k5-trainer-path-honesty.test.tsx`).
fn example_trainer_path() -> &'static str {
    if cfg!(target_os = "windows") {
        "D:\\LU-Trainer"
    } else if cfg!(target_os = "macos") {
        "/Users/you/LU-Trainer"
    } else {
        "/home/you/LU-Trainer"
    }
}

/// Everything a customer-typed trainer folder has to clear before it is
/// written to `config.json` and an install starts against it. K5 Blocker 2
/// (Opus review of `4fda5a0a`): the old code wrote the value first and asked
/// nothing afterward, so a relative path, a path with no write access or a
/// drive with no room was persisted anyway, and stayed persisted even though
/// the install that followed could never use it. `install_comfyui` is the
/// pattern this mirrors, except the check happens before the value is
/// remembered instead of after the whole install finishes -- checking a
/// folder is fast, an install is not, and there is nothing here yet to lose
/// on a failed check.
///
/// Order matters: the drive-space question is asked with the CANDIDATE path
/// (no directory has to exist yet for a mount-point lookup), before anything
/// is created, so a rejection on space leaves no empty folder behind.
fn validate_trainer_root_candidate(p: &str) -> Result<PathBuf, String> {
    validate_trainer_root_candidate_with(p, crate::commands::download::available_space_for)
}

/// The check itself, with the free-room lookup handed in. The tests give it a
/// fixed answer: asked of the real drive, the result depended on how full the
/// machine running the tests happened to be.
fn validate_trainer_root_candidate_with(
    p: &str,
    free_room: impl Fn(&Path) -> Option<u64>,
) -> Result<PathBuf, String> {
    if starts_with_tilde(p) {
        return Err(format!(
            "\"{p}\" starts with ~, and this field never expands it: the path is used exactly as typed, so ~ would become a literal folder named ~, not your home folder. Use a full path instead, for example {}.",
            example_trainer_path()
        ));
    }
    let path = PathBuf::from(p);
    if !path.is_absolute() {
        return Err(format!(
            "\"{p}\" is not an absolute path. Use a full path starting from the drive or root, for example {}.",
            example_trainer_path()
        ));
    }
    if let Some(free) = free_room(&path) {
        if let Some(msg) = disk_room_message(&path, free, TRAINER_SETUP_NEEDS_GIB) {
            return Err(msg);
        }
    }
    fs::create_dir_all(&path).map_err(|e| format!("Could not create \"{p}\": {}", os_error::english(&e)))?;
    let probe = path.join(".lu-write-check");
    fs::write(&probe, b"ok").map_err(|e| format!("\"{p}\" is not writable: {}", os_error::english(&e)))?;
    let _ = fs::remove_file(&probe);
    Ok(path)
}

/// Whether `a` and `b` sit on the same drive resp. filesystem. `None` when
/// this cannot be determined, which the caller must treat as "do not
/// suggest" (review-teil10.md M1): a suggestion is only ever worth showing
/// when the customer's folder is PROVABLY elsewhere.
///
/// Windows: the drive letter or UNC prefix (`Component::Prefix`), compared
/// case-insensitively. Neither path needs to exist for this; a prefix is
/// part of the path text itself.
#[cfg(windows)]
fn same_drive(a: &Path, b: &Path) -> Option<bool> {
    use std::path::Component;
    fn prefix_key(p: &Path) -> Option<String> {
        match p.components().next()? {
            Component::Prefix(prefix) => Some(prefix.as_os_str().to_string_lossy().to_lowercase()),
            _ => None,
        }
    }
    Some(prefix_key(a)? == prefix_key(b)?)
}

/// Unix: the device number (`MetadataExt::dev`) of the nearest existing
/// ancestor of each path, since a freshly suggested folder does not exist
/// yet and cannot be `stat`-ed directly.
#[cfg(unix)]
fn same_drive(a: &Path, b: &Path) -> Option<bool> {
    use std::os::unix::fs::MetadataExt;
    fn nearest_existing_dev(p: &Path) -> Option<u64> {
        let mut cur = Some(p);
        while let Some(c) = cur {
            if let Ok(meta) = fs::metadata(c) {
                return Some(meta.dev());
            }
            cur = c.parent();
        }
        None
    }
    Some(nearest_existing_dev(a)? == nearest_existing_dev(b)?)
}

/// A folder to suggest, not set, in the trainer's own install-path field: K5
/// architecture point 5. A customer who already moved ComfyUI (and with it
/// the model folder `download_model` writes into, see `models_dir_in` in
/// `commands/download.rs`) off the system drive is not left to retype a
/// matching drive letter for the trainer by hand. `None` once `trainer_root`
/// is already customized (nothing left to suggest), when no ComfyUI folder
/// is known yet, or when the ComfyUI folder is not PROVABLY on a different
/// drive resp. filesystem than `default_root` (review-teil10.md M1: without
/// this check, "Your model folder is on another drive" could be shown for a
/// customer whose ComfyUI sits on the very same drive as the app data
/// folder, and the field would move a fresh install's default target for
/// every customer with a known ComfyUI folder, not only the ones with a
/// second drive). Read only as far as the PLACEHOLDER: nothing here writes
/// `config.json` or moves a single byte.
fn suggested_trainer_root(comfy_dir: Option<&Path>, default_root: &Path) -> Option<String> {
    suggested_trainer_root_with(comfy_dir, default_root, same_drive)
}

/// Same as [`suggested_trainer_root`], with the drive comparison injected so
/// the "actually on another drive" branch has a unit test that does not
/// depend on this machine happening to have a second filesystem mounted.
/// The real code path always calls this through [`suggested_trainer_root`],
/// which passes the real, platform-specific [`same_drive`].
fn suggested_trainer_root_with(
    comfy_dir: Option<&Path>,
    default_root: &Path,
    same_drive: impl Fn(&Path, &Path) -> Option<bool>,
) -> Option<String> {
    let comfy = comfy_dir?;
    let parent = comfy.parent()?;
    if same_drive(comfy, default_root)? {
        return None;
    }
    Some(parent.join("LU-Trainer").to_string_lossy().to_string())
}

/// Trainer root: persisted override (config `trainer_root`) else
/// `<app_data>/musubi`. Layout: `<root>/venv`, `<root>/musubi-tuner`,
/// `<root>/models`, `<root>/train/<set_id>/...`.
pub(crate) fn trainer_root(app: &tauri::AppHandle) -> PathBuf {
    if let Some(p) = read_config_value("trainer_root") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("musubi")
}

/// pip, Hugging Face and torch each keep a cache of their own, and left at
/// their OS defaults every one of them lands under the user's profile
/// (`%LOCALAPPDATA%` on Windows), regardless of where [`trainer_root`]
/// itself points (K5 Punkt 13, Trainer-Folgeauftrag). This is a pure
/// function of `root` alone: `<root>/cache/pip`,
/// `<root>/cache/huggingface[/xet]`, `<root>/cache/torch`, plus
/// `XDG_CACHE_HOME` at `<root>/cache` itself (the base every XDG-aware tool
/// falls back to for a cache this list has not named directly).
///
/// A version of this existed until `4b01feaf` and was deleted rather than
/// left unwired, per the house rule against dead code (it built the paths
/// but nothing ever called it). Reintroduced here WIRED IN this time, see
/// [`apply_trainer_cache_env`] for the one rule that keeps it from silently
/// orphaning an existing multi-GB cache.
pub(crate) fn trainer_cache_env(root: &Path) -> [(&'static str, PathBuf); 5] {
    let cache = root.join("cache");
    let hf = cache.join("huggingface");
    [
        ("PIP_CACHE_DIR", cache.join("pip")),
        ("HF_HOME", hf.clone()),
        ("HF_XET_CACHE", hf.join("xet")),
        ("TORCH_HOME", cache.join("torch")),
        ("XDG_CACHE_HOME", cache),
    ]
}

/// Whether the user actually moved `trainer_root` away from the built-in
/// default: a persisted, non-empty `trainer_root` config value. Mirrors
/// exactly the check [`trainer_root`] itself makes to decide whether to use
/// the override.
///
/// This is the migration guard for [`apply_trainer_cache_env`]: a customer
/// who never touched the setting must not have pip/HF/torch's caches
/// silently redirected out from under an install that predates this
/// feature. Their existing `~/.cache/huggingface` (or the platform
/// equivalent) already holds every base model and dependency this app
/// asked pip/HF for before this fix landed; redirecting it unconditionally
/// would leave that multi-GB cache empty at the new path and pay for the
/// same downloads a second time the moment the trainer runs again. Only a
/// customer who deliberately set `trainer_root` to move the trainer off a
/// small system drive gets the caches moved with it, because for that
/// customer a cache still filling up the old drive is the bug, not a
/// feature.
fn trainer_root_is_customized() -> bool {
    read_config_value("trainer_root").map(|p| !p.trim().is_empty()).unwrap_or(false)
}

/// Sets pip/HF/torch's caches on `cmd` to the SAME configured root as the
/// trainer folder itself, but ONLY when `customized` is true. Pure over
/// that argument (rather than reading `trainer_root_is_customized()`
/// itself) so the migration rule is a plain unit test instead of one that
/// has to fake a config file on disk; every real call site below passes
/// `trainer_root_is_customized()` for the actual decision.
fn apply_trainer_cache_env(cmd: &mut Command, root: &Path, customized: bool) {
    if !customized {
        return;
    }
    for (name, path) in trainer_cache_env(root) {
        cmd.env(name, path);
    }
}

/// pip's download cache for the trainer SETUP, always inside the trainer's own
/// folder: `<root>/cache/pip`, the same folder [`trainer_cache_env`] names.
///
/// Unlike the Hugging Face and torch caches, pip's cache is worth nothing once
/// the setup is through: it holds the wheels that are now installed in the
/// venv, torch alone about 2.5 GB. Left at pip's OS default it stayed behind
/// in the user's profile for good, even after LU was removed (purple test
/// 3.1.7, F3: 2.8 GB in `%LOCALAPPDATA%\pip\cache`). So the two setup pip
/// calls write here, whatever the root, and [`clear_setup_pip_cache`] empties
/// it once the setup has been proven to load. A failed setup keeps it, so the
/// next try does not fetch torch a second time.
fn setup_pip_cache(root: &Path) -> PathBuf {
    root.join("cache").join("pip")
}

/// pip's temporary folder for the setup, next to its cache: `<root>/cache/pip-tmp`.
///
/// B8 (purple, 3.1.8): a trainer setup stopped while pip unpacked torch left
/// 2.79 GB in `%TEMP%`. pip unpacks every wheel in the system temp folder and
/// cleans up only when it ends on its own; a stop kills it first. In the
/// trainer's own folder, [`SetupPipTmp`] takes it away on every way out.
fn setup_pip_tmp(root: &Path) -> PathBuf {
    root.join("cache").join("pip-tmp")
}

/// Holds [`setup_pip_tmp`] for the pip steps of one setup and removes it when
/// dropped, so a stop, an error and a good end all leave nothing behind (the
/// same rule as `pip_scratch` for ComfyUI on Linux).
struct SetupPipTmp {
    dir: PathBuf,
}

impl SetupPipTmp {
    fn enter(root: &Path) -> Self {
        let dir = setup_pip_tmp(root);
        // A leftover of a run the app did not see end goes first.
        remove_plain_dir(&dir);
        let _ = fs::create_dir_all(&dir);
        SetupPipTmp { dir }
    }
}

impl Drop for SetupPipTmp {
    fn drop(&mut self) {
        // On Windows a pip that was just killed can hold a file for a moment.
        for _ in 0..5 {
            remove_plain_dir(&self.dir);
            if !fs::symlink_metadata(&self.dir).is_ok_and(|m| m.is_dir()) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(400));
        }
    }
}

/// Removes `dir` if it is a plain folder. A link in its place is not ours and
/// is never followed.
fn remove_plain_dir(dir: &Path) {
    if fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir()) {
        let _ = fs::remove_dir_all(dir);
    }
}

/// [`apply_trainer_cache_env`] plus the setup's own pip cache (see
/// [`setup_pip_cache`]) and temp folder (see [`setup_pip_tmp`]). Only pip's
/// folders are set beyond the migration rule; the model caches keep their
/// place.
fn apply_setup_cache_env(cmd: &mut Command, root: &Path, customized: bool) {
    apply_trainer_cache_env(cmd, root, customized);
    cmd.env("PIP_CACHE_DIR", setup_pip_cache(root));
    // Python's tempfile reads TMPDIR, then TEMP, then TMP.
    let tmp = setup_pip_tmp(root);
    cmd.env("TMPDIR", &tmp).env("TEMP", &tmp).env("TMP", &tmp);
}

/// Empties the trainer's own pip cache after a setup that loads, and says so in
/// the log. Touches nothing but [`setup_pip_cache`]: never pip's global cache,
/// never the model caches, never a folder a link points to. Returns the bytes
/// freed.
fn clear_setup_pip_cache(root: &Path) -> Option<(PathBuf, u64)> {
    let dir = setup_pip_cache(root);
    let meta = fs::symlink_metadata(&dir).ok()?;
    if !meta.is_dir() {
        return None;
    }
    let bytes = crate::install_state::dir_size(&dir);
    fs::remove_dir_all(&dir).ok()?;
    Some((dir, bytes))
}

/// The log line for [`clear_setup_pip_cache`].
fn log_setup_pip_cache_cleared(root: &Path, state: &Arc<Mutex<crate::state::InstallState>>) {
    if let Some((dir, bytes)) = clear_setup_pip_cache(root) {
        push_log(
            state,
            &format!(
                "Removed the trainer's own pip download cache ({:.1} GB) at {}, the packages are installed.",
                bytes as f64 / 1_000_000_000.0,
                dir.display(),
            ),
        );
    }
}

fn venv_python(root: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    { root.join("venv").join("Scripts").join("python.exe") }
    #[cfg(not(target_os = "windows"))]
    { root.join("venv").join("bin").join("python") }
}

fn repo_dir(root: &Path) -> PathBuf {
    root.join("musubi-tuner")
}

/// A line LU itself says about the setup or a run. It also goes to the log
/// file: C31 (Discord, 03.11.2026) sent a log that ended at "character
/// trainer install start", because every later step, the Python LU picked
/// and the final error lived only in this in-memory list.
fn push_log(state: &Arc<Mutex<crate::state::InstallState>>, msg: &str) {
    info!("trainer: {msg}");
    push_child_line(state, msg);
}

/// A line a child process printed (pip, musubi, tqdm). Only the panel shows
/// these; in the log file a training run would be thousands of progress lines.
fn push_child_line(state: &Arc<Mutex<crate::state::InstallState>>, msg: &str) {
    if let Ok(mut s) = state.lock() {
        s.logs.push(msg.to_string());
        if s.logs.len() > 400 {
            let cut = s.logs.len() - 400;
            s.logs.drain(0..cut);
        }
    }
}

fn set_status(state: &Arc<Mutex<crate::state::InstallState>>, status: &str, msg: &str) {
    // The headline, the error with its "Last steps" tail included, goes to
    // the log file too (C31, see push_log).
    if status == "error" {
        warn!("trainer {status}: {msg}");
    } else {
        info!("trainer {status}: {msg}");
    }
    if let Ok(mut s) = state.lock() {
        s.status = status.to_string();
        s.phase = msg.to_string();
        s.logs.push(msg.to_string());
    }
}

/// Resolve a base-model file by exact name: `<root>/models` first, then the
/// active ComfyUI models tree (so files pulled via the Model Manager count).
///
/// GH #183: and the folders configured for ComfyUI itself, because the Model
/// Manager downloads into those now.
///
/// Discord 25.10.2026 (Comfy Desktop, "charcter isnt working"): and every
/// folder the running ComfyUI reports for `sub` (`engine`, its
/// `/internal/folder_paths` answer). `download_model` writes there first and
/// answers "exists" for a file it finds there, so the panel said all three
/// base files were missing while the Z-Image model was already in the picker,
/// and "Download base files" started nothing.
fn resolve_base_file(
    root: &Path,
    comfy_dir: Option<&Path>,
    engine: Option<&crate::commands::comfy_folders::ComfyFolders>,
    names: &[&str],
    sub: &str,
) -> Option<PathBuf> {
    let mut configured: Vec<PathBuf> = comfy_dir
        .map(|c| crate::commands::comfy_user_paths::UserComfyPaths::discover(c).dirs_for(sub))
        .unwrap_or_default();
    if let Some(e) = engine {
        configured.extend(e.dirs_for(sub));
    }
    for n in names {
        let local = root.join("models").join(n);
        if local.exists() {
            return Some(local);
        }
        if let Some(c) = comfy_dir {
            let in_comfy = c.join("models").join(sub).join(n);
            if in_comfy.exists() {
                return Some(in_comfy);
            }
        }
        if let Some(hit) = configured.iter().map(|d| d.join(n)).find(|p| p.exists()) {
            return Some(hit);
        }
    }
    None
}

/// Where a LoRA for ComfyUI goes: the folder configured for ComfyUI's
/// `loras` key when there is one (GH #183), else `<ComfyUI>/models/loras`.
pub(crate) fn comfy_loras_dir(comfy_dir: &Path) -> PathBuf {
    crate::commands::comfy_user_paths::UserComfyPaths::discover(comfy_dir)
        .write_dir("loras")
        .unwrap_or_else(|| comfy_dir.join("models").join("loras"))
}

pub(crate) fn active_comfy_dir(state: &AppState) -> Option<PathBuf> {
    let p = state.comfy_path.lock().ok()?.clone();
    p.map(PathBuf::from)
        .or_else(|| crate::commands::process::find_comfyui_path().map(PathBuf::from))
}

/// A piped python child on Windows encodes stdio with the legacy code page
/// (cp1252). The first Unicode character any tool prints then aborts the
/// whole run with "UnicodeEncodeError: 'charmap' codec can't encode" — in
/// practice the moment tqdm draws its block-glyph progress bar, which is
/// exactly when the train step finally has a step total. Force UTF-8 stdio
/// on every trainer child instead.
///
/// The same hook carries the second environment fix. GitHub #121 (a user,
/// two GPUs, 2026-08-29) and Discord (2026-09-09): the run died at
/// start with "use_libuv was requested but PyTorch was build without libuv
/// support". torch 2.4+ asks for libuv when torch.distributed sets up its
/// store, and the Windows wheels are built without it. USE_LIBUV=0 is the knob
/// torch reads in `rendezvous.py` for an `env://` store, which is the store
/// musubi's own `InitProcessGroupKwargs` opens on a machine with more than one
/// card. It is set on every platform now, not only on Windows: the value is
/// what every other platform does anyway, and a knob that only exists in the
/// Windows build is a knob no test on this machine can read.
///
/// It is NOT the whole fix. The launcher path (step 3 below) never asked
/// torch's env store anything; see `training_command`.
///
/// The third fix carried here is K3, 2026-09-18, corrected 2026-09-18 after
/// an Opus review that read the real mechanism further than this comment
/// first did. `892a7e21` dropped `accelerate launch` (see `training_command`)
/// so nothing sets `LOCAL_RANK` / `RANK` / `WORLD_SIZE` any more, and
/// `accelerate/state.py`'s `PartialState.__init__` (v1.6.0, read from the
/// real cloned source, not guessed) never calls `init_process_group` without
/// `LOCAL_RANK`, card count or not. The actual trigger is one step earlier,
/// in musubi's own `prepare_accelerator()` (`training/accelerator_setup.py`):
/// it builds `InitProcessGroupKwargs(backend="gloo" if os.name == "nt" ...)`
/// whenever `torch.cuda.device_count() > 1`, and hands it to `Accelerator()`.
/// `Accelerator.__init__` (`accelerate/accelerator.py` Z. 460-461) turns that
/// into `kwargs["backend"] = "gloo"` and passes it on to `PartialState`.
/// `_prepare_backend` (`state.py` Z. 735-804) finds no `LOCAL_RANK` and
/// returns `("gloo", DistributedType.NO)` UNCHANGED: the backend name
/// itself leaks through even though nothing distributed was ever set up.
/// Back in `PartialState.__init__` (Z. 268-292), the branch that should read
/// `if self.backend is None:` is then false, because `self.backend == "gloo"`,
/// not `None`; the `else` arm calls `torch.distributed.get_world_size()` on a
/// process group that was never initialized. That call is, word for word,
/// the melders' traceback.
///
/// `CUDA_VISIBLE_DEVICES` pinned to one card (`pin_trainer_gpu`, resolved by
/// `resolve_trainer_gpu`) keeps `device_count() > 1` from ever being true, so
/// the handler is never built and `self.backend` stays `None`. This closes
/// the door for a user (two visible cards, confirmed). It does NOT explain
/// A user: a single visible card never builds the handler in the first
/// place, `device_count() == 1` cannot reach this branch, and nobody has
/// measured `torch.cuda.device_count()` or `nvidia-smi -L` from his machine.
/// A second, unused NVIDIA card the driver still enumerates would fit
/// (Tesla P100 has no display output, so a Windows box built around one
/// commonly has a second card for the screen), but that is a plausible read
/// of the report, not a measurement; see the question drafted in
/// `lu-301/bau/trainer.md`.
///
/// C31 (Discord, 03.11.2026, Windows): `PYTHONHOME` and `PYTHONPATH` are
/// dropped on Windows, the way LU's own Python (`private_python`) already
/// does. A `PYTHONHOME` left on a removed Python, or one LU still carries
/// from before the user changed it, makes every Python LU starts die with
/// "init_fs_encoding" and exit code 1, while the same Python runs fine in a
/// new cmd window. The trainer then found "none that starts" on a machine
/// with 3.11 and 3.12. Trainer children only: ComfyUI keeps its own rules.
fn trainer_child_env(cmd: &mut Command) {
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("PYTHONUTF8", "1");
    cmd.env("USE_LIBUV", "0");
    #[cfg(target_os = "windows")]
    cmd.env_remove("PYTHONHOME").env_remove("PYTHONPATH");
}

/// Version and architecture of an interpreter as the trainer starts it, or
/// why it did not answer. Until C31 this was `python::python_version_and_arch`
/// (and `python_version` off Windows); now it is asked with `trainer_child_env`, and a failure keeps its exit code and
/// stderr: before C31 a Python that did not start was dropped without a
/// line, so "this machine has none that starts" never said which Pythons LU
/// had tried or why they failed. `arch_ok` is always true off Windows, where
/// the trainer does not check the architecture.
fn trainer_python_probe(exe: &str) -> Result<(String, bool), String> {
    let mut cmd = crate::python::python_command(exe);
    trainer_child_env(&mut cmd);
    cmd.args([
        "-c",
        "import struct,platform,sys;print('%d.%d.%d'%sys.version_info[:3]);print(struct.calcsize('P')*8);print(platform.machine())",
    ]);
    let out = cmd.output().map_err(|e| format!("it could not be started: {}", os_error::english(&e)))?;
    if !out.status.success() {
        return Err(probe_failure_detail(out.status.code(), &String::from_utf8_lossy(&out.stderr)));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let version = lines.next().unwrap_or("").trim().to_string();
    if version.is_empty() {
        return Err("it printed no version".to_string());
    }
    #[cfg(target_os = "windows")]
    let arch_ok = {
        let bits: u32 = lines.next().and_then(|l| l.trim().parse().ok()).unwrap_or(0);
        crate::python::is_trainer_arch(bits, lines.next().unwrap_or("").trim())
    };
    #[cfg(not(target_os = "windows"))]
    let arch_ok = true;
    Ok((version, arch_ok))
}

/// "exit code 1: Fatal Python error: init_fs_encoding: ..." from a probe
/// that failed. The line that names the failure, not simply the last one:
/// a Python that dies during start-up ends its stderr with
/// "Current thread ... <no Python frame>", which says nothing.
pub(crate) fn probe_failure_detail(code: Option<i32>, stderr: &str) -> String {
    let lines: Vec<&str> = stderr.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let line = lines
        .iter()
        .find(|l| l.starts_with("Fatal Python error"))
        .or_else(|| lines.iter().rev().find(|l| l.contains("Error")))
        .or_else(|| lines.last())
        .map(|l| l.chars().take(200).collect::<String>());
    let code = code.map_or("no exit code".to_string(), |c| format!("exit code {c}"));
    match line {
        Some(l) => format!("{code}: {l}"),
        None => code,
    }
}

/// One line when LU itself carries `PYTHONHOME` or `PYTHONPATH`, which
/// `trainer_child_env` drops for the trainer's Pythons: the log then says
/// what was set, and that a Python failing elsewhere may be this.
#[cfg(target_os = "windows")]
fn python_env_note() -> Option<String> {
    let set: Vec<String> = ["PYTHONHOME", "PYTHONPATH"]
        .iter()
        .filter_map(|k| std::env::var(k).ok().filter(|v| !v.trim().is_empty()).map(|v| format!("{k}={v}")))
        .collect();
    (!set.is_empty()).then(|| {
        format!("LU's environment sets {}. The trainer starts its Pythons without it.", set.join(" and "))
    })
}

/// The Pythons the trainer can be built with. musubi-tuner v0.3.4 declares
/// `requires-python >=3.10,<3.13`, and the cu121 wheel index stops at cp312
/// as well, so anything newer fails at step 3 (cu121) or step 4 (cu128, where
/// torch itself installs fine and musubi then refuses the interpreter).
///
/// Ticket 0004 (2026-09-05, after the same wall in August):
/// LU built the venv from the newest Python on the machine, 3.14.6, because
/// nothing between "which Python does LU use" and "which Python can the
/// trainer use" existed. The setup now chooses its own interpreter from this
/// range, and a venv built from the wrong one is rebuilt, not kept.
const TRAINER_PYTHON_MINORS: std::ops::RangeInclusive<u32> = 10..=12;
pub(crate) const TRAINER_PYTHON_RANGE: &str = "3.10, 3.11 or 3.12";

/// `(3, 11)` from "3.11.7", None for anything that is not a version.
pub(crate) fn python_major_minor(version: &str) -> Option<(u32, u32)> {
    let mut parts = version.trim().split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    Some((major, minor))
}

pub(crate) fn trainer_supports_python(version: &str) -> bool {
    matches!(python_major_minor(version), Some((3, minor)) if TRAINER_PYTHON_MINORS.contains(&minor))
}

/// Which interpreter builds the trainer venv, from `(path, version)` pairs
/// with LU's default first. The default wins when it fits, so a working
/// environment is never rebuilt just because a newer Python appeared; otherwise
/// the newest supported one. None when nothing on the list fits.
pub(crate) fn choose_trainer_python(candidates: &[(String, String)]) -> Option<(String, String)> {
    if let Some(first) = candidates.first() {
        if trainer_supports_python(&first.1) {
            return Some(first.clone());
        }
    }
    candidates
        .iter()
        .filter(|(_, v)| trainer_supports_python(v))
        .max_by_key(|(_, v)| python_major_minor(v))
        .cloned()
}

/// cu121 wheels carry kernels up to sm_90 (Hopper). Blackwell reports
/// compute capability 12.x, so every RTX 50 card needs the cu128 build.
/// An unreadable probe keeps the cu121 default.
///
/// One entry each: the trainer is proven on exactly these two channels and a
/// silent hop to a neighbouring one would be a change nobody measured. The
/// slice shape exists so the ROCm branch, which has three living channels,
/// can share one plan type.
const TRAINER_CU128: &[&str] = &["https://download.pytorch.org/whl/cu128"];
const TRAINER_CU121: &[&str] = &["https://download.pytorch.org/whl/cu121"];

fn torch_index_for_cap(cap_major: Option<u32>) -> &'static [&'static str] {
    match cap_major {
        Some(major) if major >= 12 => TRAINER_CU128,
        _ => TRAINER_CU121,
    }
}

/// PyTorch's ROCm channels, which is what an AMD card needs instead of a CUDA
/// build. The list is shared with the ComfyUI installer and is walked live at
/// install time, newest first, so a channel that gets retired costs a probe
/// instead of a broken install. Re-read on 2026-08-28: there is still no
/// win_amd64 ROCm wheel in any of them, which is the whole reason the Windows
/// branch below refuses instead of downloading something.
use crate::commands::torch_wheels::ROCM_CHANNELS;

/// What the two pip steps should do about torch on THIS machine.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TorchPlan {
    /// Install from the first of these wheel indexes that answers, and say
    /// this while doing it. Never empty; the last entry is the fallback that
    /// gets used even when no probe answers.
    Wheels { candidates: &'static [&'static str], note: String },
    /// No wheel exists that could drive this GPU on this OS. Nothing is
    /// downloaded and the sentence is the whole answer.
    NoWheels(String),
}

/// Pure: which torch belongs on a machine, kept apart from the probes so the
/// decision is testable on any host.
///
/// The old rule was `torch_index_for_cap(detect_nvidia_compute_cap_major())`
/// and nothing else, so it only ever asked nvidia-smi. On a user's and
/// a user's AMD boxes that probe is silent, silence was read as "no GPU", and
/// the trainer installed the same CUDA wheels a machine with no card at all
/// gets. Those wheels import fine and see no device, so the environment
/// passed every check and the run died in step 1 with a raw CUDA traceback.
///
/// NVIDIA wins on a box that has both: it is the card that can actually
/// finish a run today.
pub(crate) fn trainer_torch_plan(
    has_nvidia: bool,
    nvidia_cap_major: Option<u32>,
    has_amd: bool,
    amd_names: &[&str],
    os: &str,
) -> TorchPlan {
    if has_nvidia || nvidia_cap_major.is_some() || !has_amd {
        let candidates = torch_index_for_cap(nvidia_cap_major);
        return TorchPlan::Wheels {
            candidates,
            note: format!(
                "GPU compute capability: {}, PyTorch wheels: {}",
                nvidia_cap_major.map_or("unknown".to_string(), |c| format!("{c}.x")),
                candidates[0],
            ),
        };
    }
    if os == "linux" {
        // The same brake 3570ce53 put on the ComfyUI path, from the same
        // source: the families measured as carried by no wheel install fine
        // and die at the first kernel, so the ROCm channels are 6.2 GB spent on
        // an environment that cannot finish a step (MEASURED 2026-08-31:
        // torch-2.13.0+rocm7.2-cp312 is 6,227,849,000 bytes on its own, and
        // torchvision and torchaudio come on top; the old note said 3 GB). ComfyUI can fall back to
        // the processor there; the trainer cannot, so its honest answer is the
        // one it already gives on Windows, which is to refuse before anything
        // is downloaded. Only cards we can NAME are held back, exactly as on
        // the ComfyUI side: a card we cannot place keeps the wheels.
        if crate::commands::torch_wheels::amd_fleet_coverage(amd_names, os)
            == crate::commands::torch_wheels::AmdCoverage::NoKernels
        {
            return TorchPlan::NoWheels(amd_uncovered_linux_refusal(amd_names));
        }
        return TorchPlan::Wheels {
            candidates: ROCM_CHANNELS,
            note: concat!(
                "AMD GPU detected, installing the ROCm build of PyTorch. ",
                "Honest limit: the training step runs an 8 bit optimizer that we ",
                "have only ever proven on CUDA, so this environment may still stop there.",
            )
            .to_string(),
        };
    }
    TorchPlan::NoWheels(amd_no_trainer_wheels_note(os))
}

/// The Linux refusal for a card no wheel carries kernels for: the measured fact
/// from `torch_wheels`, then what the TRAINER does about it, then the one
/// workaround, where it exists.
///
/// The consequence differs from ComfyUI's on purpose. ComfyUI keeps the
/// processor build, because a slow render still finishes. A LoRA run on the
/// processor does not, and the optimizer it uses is a CUDA build, so offering
/// it would be the same false promise the ROCm wheels are here.
fn amd_uncovered_linux_refusal(names: &[&str]) -> String {
    let mut note = format!(
        "{} Training on the processor is not a way out either: a LoRA run would take days \
         there, and the 8 bit optimizer the trainer uses has only ever been proven on CUDA. \
         So this machine needs an NVIDIA card, or an AMD card the ROCm wheels carry kernels \
         for, to train. Everything else in LU keeps running on your card, and nothing was \
         downloaded.",
        crate::commands::torch_wheels::AMD_UNCOVERED_GFX_FACT,
    );
    if let Some(hint) =
        crate::commands::torch_wheels::amd_rdna2_override_hint(names, "the trainer")
    {
        note.push(' ');
        note.push_str(&hint);
    }
    note
}

/// The refusal on an operating system pytorch.org publishes no ROCm wheels for.
///
/// The old text (2026-08-19) named the rocm6.2, rocm6.3, rocm6.4 and rocm7.0
/// channels, which have moved on, and it said there was no Windows ROCm PyTorch
/// at all. The first half is stale, the second half is wrong: the round 12
/// research found AMD publishing win_amd64 ROCm wheels from its own indexes,
/// and LU's ComfyUI installer uses one of them since 6d5dc61e. A customer who
/// reads ComfyUI's README finds that channel in a minute, so a refusal that
/// denies it exists loses the whole answer. What is still true is the reason
/// the TRAINER does not go there.
fn amd_no_trainer_wheels_note(os: &str) -> String {
    let head = "Training a character needs a PyTorch build that can drive your AMD card, \
                and pytorch.org publishes those for Linux only (checked 2026-08-30: every \
                wheel in the rocm7.2, rocm7.1 and rocm6.4 channels is a Linux wheel).";
    let tail = "ZLUDA does not close the gap either, it stands in for the CUDA runtime and \
                not for the CUDA PyTorch build. So this machine needs an NVIDIA card or \
                Linux with ROCm to train. Everything else in LU keeps running on your AMD \
                card, and nothing was downloaded.";
    if os == "windows" {
        format!(
            "{head} AMD publishes its own Windows ROCm wheels, and LU installs those for \
             ComfyUI on the RDNA 3, 3.5 and 4 cards AMD publishes them for, but the trainer \
             does not use them: the training step runs an 8 bit optimizer that exists as a \
             CUDA build only, so the environment would install and then stop at exactly \
             that step. {tail}"
        )
    } else {
        format!("{head} {tail}")
    }
}

/// Which vendors this machine actually has, from the same probe the hardware
/// picker uses, so a card that shows up in Settings is a card the trainer
/// knows about. That probe already survives a missing rocm-smi, which is the
/// only reason an AMD card is visible here at all.
fn gpu_vendors_present() -> (bool, bool) {
    crate::commands::torch_wheels::gpu_vendors_present()
}

/// The card a training run would use, as a name for messages. None means the
/// machine really has no GPU, which is the only case where a torch that sees
/// no device is normal rather than wrong.
fn training_gpu_label() -> Option<&'static str> {
    match gpu_vendors_present() {
        (true, _) => Some("NVIDIA"),
        (false, true) => Some("AMD"),
        (false, false) => None,
    }
}

/// The single card the trainer pins itself to, and where that pick came from
/// (for the log line, see `start_character_training`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TrainerGpuChoice {
    pub(crate) index: u32,
    pub(crate) name: String,
    pub(crate) memory_mib: Option<u64>,
    pub(crate) source: &'static str,
    /// The card's `GPU-<uuid>` when `detect_gpus()` could name it (never for
    /// the "CUDA_VISIBLE_DEVICES already set" branch, whose card may not be
    /// in `nvidia` at all). GPU-UUID Nachzug, review 2026-09-18 Runde 2 "UUID
    /// statt Index": `pin_trainer_gpu` prefers this over `index` the same
    /// way `gpu.rs::cuda_visible_devices_value` does for Ollama/ComfyUI.
    pub(crate) uuid: Option<String>,
}

/// Narrow `nvidia` down to the one card every trainer child runs on. Pure on
/// purpose (no `nvidia-smi`, no env read) so the priority order is a unit
/// test, not a Windows box: [`resolve_trainer_gpu`] is the thin wrapper that
/// gathers the real inputs.
///
/// Nachbesserung after the Opus review of `0e826c22`: that commit pinned
/// every trainer child to `CUDA_VISIBLE_DEVICES=0` unconditionally, which
/// (a) is not necessarily the strong card -- CUDA without
/// `CUDA_DEVICE_ORDER=PCI_BUS_ID` sorts fastest-first, and a user's RTX
/// 3090 Ti and RTX 3050 share compute capability 8.6, so the heuristic
/// tie-breaks on something neither promised nor measured -- and (b) silently
/// overrides both LU's own Hardware-tab GPU picker (`gpu.rs::GpuSelection`,
/// already wired into Ollama and ComfyUI via `apply_gpu_env`) and a
/// `CUDA_VISIBLE_DEVICES` the user set outside LU on purpose.
///
/// Order: the Hardware tab's own pick first (narrowed to its highest-memory
/// entry if the user selected more than one card there); failing that, a
/// `CUDA_VISIBLE_DEVICES` already set on this process (same narrowing);
/// failing that, the NVIDIA card with the most memory, never a bare index.
pub(crate) fn choose_trainer_gpu(
    nvidia: &[crate::commands::gpu::DetectedGpu],
    selection: &crate::commands::gpu::GpuSelection,
    existing_cuda_visible_devices: Option<&str>,
) -> Option<TrainerGpuChoice> {
    let best_of = |indices: &[u32]| -> Option<&crate::commands::gpu::DetectedGpu> {
        nvidia.iter().filter(|g| indices.contains(&g.index)).max_by_key(|g| g.memory_mib.unwrap_or(0))
    };
    if selection.vendor == "nvidia" && !selection.indices.is_empty() {
        if let Some(g) = best_of(&selection.indices) {
            return Some(TrainerGpuChoice {
                index: g.index,
                name: g.name.clone(),
                memory_mib: g.memory_mib,
                uuid: g.uuid.clone(),
                source: "the Hardware tab's GPU selection",
            });
        }
    }
    if let Some(existing) = existing_cuda_visible_devices {
        // Tokens may be plain indices OR `GPU-<uuid>` forms -- a user who set
        // this themselves outside LU is just as entitled to the UUID form
        // this module now prefers internally (GPU-UUID Nachzug, review
        // 2026-09-18 Runde 2). Try a uuid match per token first, then a
        // numeric index, so either spelling of the user's own choice is
        // honoured the same way.
        let indices: Vec<u32> = existing
            .split(',')
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .filter_map(|tok| {
                nvidia
                    .iter()
                    .find(|g| g.uuid.as_deref() == Some(tok))
                    .map(|g| g.index)
                    .or_else(|| tok.parse::<u32>().ok())
            })
            .collect();
        if !indices.is_empty() {
            if let Some(g) = best_of(&indices) {
                return Some(TrainerGpuChoice {
                    index: g.index,
                    name: g.name.clone(),
                    memory_mib: g.memory_mib,
                    uuid: g.uuid.clone(),
                    source: "the CUDA_VISIBLE_DEVICES already set for this process",
                });
            }
            // detect_gpus could not name it (a stale index, a probe that did
            // not run) -- the user's own choice still wins over a guess.
            return Some(TrainerGpuChoice {
                index: indices[0],
                name: format!("device {}", indices[0]),
                memory_mib: None,
                uuid: None,
                source: "the CUDA_VISIBLE_DEVICES already set for this process",
            });
        }
    }
    nvidia.iter().max_by_key(|g| g.memory_mib.unwrap_or(0)).map(|g| TrainerGpuChoice {
        index: g.index,
        name: g.name.clone(),
        memory_mib: g.memory_mib,
        uuid: g.uuid.clone(),
        source: "the card with the most memory",
    })
}

/// [`choose_trainer_gpu`] with its inputs gathered for real: `detect_gpus()`
/// (the same probe the Hardware tab itself lists cards from) and this
/// process's own `CUDA_VISIBLE_DEVICES`.
pub(crate) fn resolve_trainer_gpu(selection: &crate::commands::gpu::GpuSelection) -> Option<TrainerGpuChoice> {
    let all = crate::commands::gpu::detect_gpus().unwrap_or_default();
    let nvidia: Vec<crate::commands::gpu::DetectedGpu> =
        all.into_iter().filter(|g| g.vendor == "nvidia").collect();
    let existing = std::env::var("CUDA_VISIBLE_DEVICES").ok();
    choose_trainer_gpu(&nvidia, selection, existing.as_deref())
}

/// Set on a Command right before it runs: every trainer child sees exactly
/// this one card, regardless of how many are actually plugged in.
///
/// BLOCKER fix, Runde 2: `choice.index` comes from `nvidia-smi`, which
/// numbers cards in PCI bus order. CUDA itself, without `CUDA_DEVICE_ORDER`,
/// defaults to FASTEST_FIRST, a different ordering whenever visible cards
/// differ in speed. `CUDA_VISIBLE_DEVICES` alone can therefore pin the wrong
/// physical card on a multi-GPU box, the VRAM preflight measures a
/// different card than the one that trains, and the log line names the
/// intended card while a different one runs. This also covers the branch in
/// `choose_trainer_gpu` that reads a user-set `CUDA_VISIBLE_DEVICES`: its
/// index is matched against `detect_gpus()`'s PCI-order list, so the index
/// this function writes back out needs the same ordering to mean what it
/// says.
///
/// GPU-UUID Nachzug (review 2026-09-18 Runde 2, "UUID statt Index"): prefers
/// `choice.uuid` (a `GPU-<uuid>` string `detect_gpus()` could name) over the
/// bare index whenever it is known, the same env var value NVIDIA's own
/// CUDA_VISIBLE_DEVICES documentation and `nvidia-smi -L` both describe, and
/// identical on Windows and Linux. This survives a driver renumbering cards
/// between detection and launch, the PCI-order/FASTEST_FIRST mismatch
/// `CUDA_DEVICE_ORDER` only patches over for the index form. `CUDA_DEVICE_
/// ORDER=PCI_BUS_ID` is still set unconditionally as the fallback net for
/// whenever `choice.uuid` is `None` (an old driver, a MIG-enabled card, or
/// the "stale index, probe did not run" branch of `choose_trainer_gpu`).
fn pin_trainer_gpu(cmd: &mut Command, choice: &TrainerGpuChoice) {
    let selector = choice.uuid.clone().unwrap_or_else(|| choice.index.to_string());
    cmd.env("CUDA_DEVICE_ORDER", "PCI_BUS_ID");
    cmd.env("CUDA_VISIBLE_DEVICES", selector);
}

/// Every site-packages of the trainer venv. Windows puts one at
/// `venv/Lib/site-packages`, POSIX one per python version under `venv/lib`.
fn site_packages_dirs(root: &Path) -> Vec<PathBuf> {
    let venv = root.join("venv");
    let mut dirs = vec![venv.join("Lib").join("site-packages")];
    if let Ok(entries) = fs::read_dir(venv.join("lib")) {
        dirs.extend(entries.filter_map(Result::ok).map(|e| e.path().join("site-packages")));
    }
    dirs.into_iter().filter(|d| d.is_dir()).collect()
}

/// venv + repo on disk proved nothing: an aborted torch download passed as
/// "ready" and died in the first training step. The cheapest honest signal
/// is torch's package marker inside the venv's site-packages.
fn torch_installed(root: &Path) -> bool {
    site_packages_dirs(root)
        .iter()
        .any(|d| d.join("torch").join("version.py").exists())
}

/// Lies in the trainer folder while the setup builds the venv or rewrites
/// torch, until pip has finished. A cancel, a crash or a closed app in between
/// leaves files that pass `torch_installed` and do not work, and only this
/// marker still says so after a restart.
const SETUP_UNFINISHED_MARKER: &str = ".lu-setup-unfinished";

fn setup_was_interrupted(root: &Path) -> bool {
    root.join(SETUP_UNFINISHED_MARKER).exists()
}

fn mark_setup_unfinished(root: &Path) {
    let _ = fs::write(root.join(SETUP_UNFINISHED_MARKER), "");
}

fn mark_setup_finished(root: &Path) {
    let _ = fs::remove_file(root.join(SETUP_UNFINISHED_MARKER));
}

/// pip parks what it is replacing in `~name` folders next to the package and
/// puts it back on a clean failure. A killed pip does neither, and the next
/// run trips over them.
fn remove_pip_leftovers(root: &Path) {
    for dir in site_packages_dirs(root) {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.filter_map(Result::ok) {
            if entry.file_name().to_string_lossy().starts_with('~') && entry.path().is_dir() {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
}

/// The CUDA version a torch `version.py` was built for. None for a CPU or ROCm
/// build, whose file says `cuda = None`.
pub(crate) fn torch_cuda_in_version_file(text: &str) -> Option<(u32, u32)> {
    let line = text.lines().find(|l| {
        let l = l.trim_start();
        l.starts_with("cuda =") || l.starts_with("cuda:")
    })?;
    let value = line.split('=').nth(1)?.trim().trim_matches(|c| c == '\'' || c == '"');
    let (major, minor) = value.split_once('.')?;
    Some((major.parse().ok()?, minor.parse().ok()?))
}

fn installed_torch_cuda(root: &Path) -> Option<(u32, u32)> {
    site_packages_dirs(root).iter().find_map(|d| {
        torch_cuda_in_version_file(&fs::read_to_string(d.join("torch").join("version.py")).ok()?)
    })
}

/// `.../whl/cu128` as `(12, 8)`. None for an index that is not a CUDA channel.
pub(crate) fn index_cuda(index: &str) -> Option<(u32, u32)> {
    let digits = index.trim_end_matches('/').rsplit('/').next()?.strip_prefix("cu")?;
    if digits.len() < 3 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let (major, minor) = digits.split_at(digits.len() - 1);
    Some((major.parse().ok()?, minor.parse().ok()?))
}

/// The version of an installed distribution as its `.dist-info` folder names
/// it, `torch-2.5.1+cu121.dist-info` → `2.5.1+cu121`. File names only, like
/// `torch_installed`, so the status poll can afford it.
fn installed_dist_version(root: &Path, dist: &str) -> Option<String> {
    let prefix = format!("{}-", dist.to_lowercase());
    site_packages_dirs(root).iter().find_map(|d| {
        fs::read_dir(d).ok()?.filter_map(Result::ok).find_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let version = name.to_lowercase().strip_prefix(&prefix)?.strip_suffix(".dist-info")?.to_string();
            // `torch-` must not match `torch_audio-…` or a dist whose name
            // merely starts with ours: a version starts with a digit.
            version.starts_with(|c: char| c.is_ascii_digit()).then_some(version)
        })
    })
}

/// A torch version without a local tag is PyPI's build, not one of the
/// channels LU installs from (they all tag theirs, `+cu121`, `+cu128`,
/// `+rocm6.4`). See `torch_needs_replacing`.
pub(crate) fn torch_is_off_channel(version: Option<&str>) -> bool {
    version.is_some_and(|v| !v.contains('+'))
}

/// Exact pins for the trainer package step that musubi-tuner v0.3.4 leaves
/// open. bitsandbytes is the one that broke (A138): 0.51.0 came out on
/// 11.12.2026 18:34Z, wants torch>=2.6, and the cu121 channel ends at 2.5.1,
/// so pip swapped LU's CUDA torch for PyPI's and the trainer lost the card.
/// 0.50.2 is the release every working trainer ran on since 27.08.2026 (and
/// the one the abliterate tool pins). Raise it only together with a measured
/// run on cu121 and cu128.
const TRAINER_PINS: &[&str] = &["bitsandbytes==0.50.2"];

/// The constraints file for `pip install -e .`: the torch and torchvision
/// that step 3 just put there, to the exact build, and the pins above. With
/// torch held, no package can pull another torch in again; pip has to find a
/// version of it that fits, or stop with a conflict that names it.
pub(crate) fn trainer_constraints(torch: Option<&str>, torchvision: Option<&str>) -> String {
    let mut out = String::from("# Written by LU before each install of the trainer package.\n");
    if let Some(v) = torch {
        out.push_str(&format!("torch=={v}\n"));
    }
    if let Some(v) = torchvision {
        out.push_str(&format!("torchvision=={v}\n"));
    }
    for pin in TRAINER_PINS {
        out.push_str(pin);
        out.push('\n');
    }
    out
}

const TRAINER_CONSTRAINTS_FILE: &str = ".lu-trainer-constraints.txt";

/// Whether pip has to replace the torch that is there.
///
/// This used to be "compute capability 12 or more", so every RTX 50 machine
/// downloaded and rewrote 2.5 GB on each press of Set up trainer, even with
/// the right build in place, and a cancel in that window destroyed a working
/// environment. A repair, an interrupted setup and a build older than the
/// channel this card needs are the three cases that really need it.
///
/// A fourth case since A138 (11.12.2026): a torch without a `+cu…`/`+rocm…`
/// tag did not come from any channel LU installs from. It is PyPI's build,
/// pulled in when a later package wanted a newer torch, and on Windows that
/// build is CPU only. It is replaced on every card, not only on Blackwell,
/// so the Set up button heals such a venv as well as a repair does.
pub(crate) fn torch_needs_replacing(
    repairing: bool,
    cap_major: Option<u32>,
    interrupted: bool,
    torch_present: bool,
    installed: Option<(u32, u32)>,
    wanted: Option<(u32, u32)>,
    off_channel: bool,
) -> bool {
    if repairing || interrupted || (torch_present && off_channel) {
        return true;
    }
    if !torch_present || cap_major.is_none_or(|c| c < 12) {
        return false;
    }
    match (installed, wanted) {
        (Some(have), Some(want)) => have < want,
        (None, Some(_)) => true,
        (_, None) => false,
    }
}

/// The trainer package itself, which "venv + repo + torch" never covered:
/// a user's install died after torch and before `pip install -e .`, so
/// the studio called the environment ready and every run hit
/// `No module named musubi_tuner`. Installed editable, so the marker is a
/// dist-info directory or the `__editable__` .pth pip drops next to it. File
/// names only, no python spawn, because this runs on every status poll.
fn musubi_installed(root: &Path) -> bool {
    site_packages_dirs(root).iter().any(|d| {
        d.join("musubi_tuner").is_dir()
            || fs::read_dir(d).map(|entries| {
                entries.filter_map(Result::ok).any(|e| {
                    let name = e.file_name().to_string_lossy().to_lowercase();
                    name.starts_with("musubi_tuner-") || name.contains("__editable__.musubi_tuner")
                })
            }).unwrap_or(false)
    })
}

/// Runs inside the trainer venv. Keep the printed markers in sync with
/// preflight_verdict below. The trainer package is probed with find_spec
/// rather than a real import: importing it pulls the whole training stack and
/// would turn a cheap check into seconds of work and a second CUDA context.
const TORCH_PREFLIGHT_PY: &str = "import importlib.util\nimport torch\nprint('TORCH_OK', torch.__version__)\ncuda = torch.cuda.is_available()\nprint('CUDA', '1' if cuda else '0')\nif cuda:\n    cap = torch.cuda.get_device_capability(0)\n    print('CAP', cap[0], cap[1])\n    print('NAME', torch.cuda.get_device_name(0))\n    print('ARCHS', ' '.join(torch.cuda.get_arch_list()))\n    print('VRAM_MIB', torch.cuda.get_device_properties(0).total_memory // (1024 * 1024))\n    print('FREE_MIB', torch.cuda.mem_get_info(0)[0] // (1024 * 1024))\nif importlib.util.find_spec('musubi_tuner') is not None:\n    print('MUSUBI_OK')\n";

/// What the preflight found. Five failure classes that all used to surface as
/// a raw error deep inside the run: torch not importable (half install), a
/// torch build whose kernel list stops below the GPU's compute capability
/// (cu121 on Blackwell, which imports fine and even reports CUDA as
/// available), the mirror of that for a card OLDER than the build's kernel
/// floor (Opus review of K3, 2026-09-18: nothing checked this direction
/// before), a torch that reaches no card at all on a machine that has one
/// (the CUDA wheels an AMD box used to be handed), and the trainer package
/// missing (an install that died after torch). Each one is repairable or at
/// least namable, which is why they are distinguished rather than collapsed
/// into one error string.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Preflight {
    Ok,
    TorchBroken(String),
    KernelsTooOld { cap: u32, max: u32 },
    /// `cap < min`: this build's kernel list does not reach down to the
    /// card's compute capability either -- the two named archs are the
    /// build's floor and the card's own number, not a version range.
    /// Unlike `KernelsTooOld`, no other channel `trainer_torch_plan` already
    /// picks from would fix this, so it does not ask for a torch reinstall.
    CardBelowKernelFloor { cap_major: u32, cap_minor: u32, min: u32, name: Option<String> },
    /// torch imports, runs, and reports no device at all on a machine that
    /// has a card. A CUDA build on an AMD box does exactly this. It used to
    /// pass the check as an ordinary processor only environment and then die
    /// in step 1 with whatever traceback the training script produced.
    GpuUnreachable { vendor: String },
    PackageMissing,
}

impl Preflight {
    pub(crate) fn is_ok(&self) -> bool {
        matches!(self, Preflight::Ok)
    }

    /// A torch that is there but wrong has to be pushed out of the way, which
    /// is the kernel gap and the card it cannot reach; the other two classes
    /// install into what is missing. `CardBelowKernelFloor` is deliberately
    /// absent: `trainer_torch_plan` already picks the best channel for this
    /// card's capability, so reinstalling the same wheels a second time would
    /// not change the outcome, only spend another 2.5 GB finding that out.
    pub(crate) fn needs_torch_reinstall(&self) -> bool {
        matches!(
            self,
            Preflight::TorchBroken(_)
                | Preflight::KernelsTooOld { .. }
                | Preflight::GpuUnreachable { .. }
        )
    }

    /// What the customer can actually DO once the automatic repair has failed
    /// too. `message()` is a diagnosis on purpose, and a diagnosis on its own
    /// left them with a pip log tail and nothing to press: the pre-A2 text
    /// ended with "Run the trainer install again from Character Studio" and
    /// nothing replaced it.
    ///
    /// All three classes end in the same place, pip could not get the right
    /// files into the venv, and the two things that stop it are the network
    /// and the disk. So name both, then the one button that runs the whole
    /// install again. The button is guaranteed to be on screen by then:
    /// `trainer_env_broken` forces envReady false after a failed repair.
    pub(crate) fn next_step(&self) -> &'static str {
        match self {
            Preflight::Ok => "",
            _ => "Check that you are online and that the drive has room (the environment needs about 3 GB), then press Set up trainer in Character Studio to install it again.",
        }
    }

    pub(crate) fn message(&self) -> String {
        match self {
            Preflight::Ok => String::new(),
            Preflight::TorchBroken(tail) => format!(
                "PyTorch is missing or broken in the trainer environment. ({tail})"
            ),
            Preflight::KernelsTooOld { cap, max } => format!(
                "This PyTorch build has no kernels for your GPU (compute capability {cap}.x, the build stops at {max}.x). An RTX 50 card on the old cu121 build does exactly this."
            ),
            Preflight::CardBelowKernelFloor { cap_major, cap_minor, min, name } => {
                let card = name.as_deref().unwrap_or("This GPU");
                format!(
                    "{card} has compute capability {cap_major}.{cap_minor}, and this PyTorch build's kernels start at {min}.0: there is no kernel for a card this old in it. This is a hardware floor, not a broken install; character training needs a newer card or Character Studio in Cloud mode."
                )
            }
            Preflight::GpuUnreachable { vendor } => format!(
                "The PyTorch in the trainer environment cannot see your {vendor} card, it reports no usable GPU. That is a wrong build for this machine, not a driver fault."
            ),
            Preflight::PackageMissing => {
                "The trainer package (musubi_tuner) is not installed in the trainer environment.".to_string()
            }
        }
    }
}

/// pip never deletes an installation before it replaces it. It moves the old
/// files aside and only drops them once the new ones are in place, so a torch
/// reinstall wants roughly 7 GB free even though torch itself is 4.27 GB, and
/// the last twelve log lines of a run that ran out are all `Moving to ...` with
/// the sentence that matters buried above them. Measured on the box on
/// 2026-08-15: the repair died with `[Errno 28] No space left on device` on a
/// drive that had 5.8 GB free, while our own next step said 3 GB.
const DISK_NEXT_STEP: &str = "The drive ran out of room. Free up about 7 GB (a PyTorch reinstall needs space for both copies while it swaps them), then press Set up trainer in Character Studio.";

/// The disk-full wording pip and the OS use, on either platform.
pub(crate) fn out_of_disk(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    t.contains("no space left on device")
        || t.contains("errno 28")
        || t.contains("not enough space on the disk")
        || t.contains("enough free space")
}

/// The last three lines that say something, with pip's rollback noise dropped.
pub(crate) fn useful_tail(text: &str) -> String {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| {
            !l.is_empty()
                && !l.starts_with("Moving to ")
                && !l.starts_with("Removing file or directory")
        })
        .collect();
    if lines.is_empty() {
        return "no detail in the log".to_string();
    }
    lines[lines.len().saturating_sub(3)..].join(" | ")
}

/// The dead ends that are neither the network nor the disk, and that the one
/// generic step sent people to look in the wrong place for. A2 stage one
/// (Discord and GH #121, 2026-08-27 and
/// 2026-08-29): "Setting up the trainer environment failed. Check that you are
/// online" while online, with the firewall off, confirmed by a second user.
///
/// Windows and the rest get different sentences, because the Visual C++
/// Redistributable does not exist off Windows and sending a Linux user to
/// microsoft.com is the same class of mistake as sending an online user to
/// their router. Both texts compile everywhere and the OS is a parameter, the
/// way `torch_wheels` does it, so a Mac can test the Windows wording.
const WINDOWS_REDIST_NEXT_STEP: &str = "A Microsoft Visual C++ runtime library is missing, and PyTorch cannot load without it. Install the current Visual C++ Redistributable for x64 from https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist, restart Windows, then press Set up trainer in Character Studio.";
const UNIX_LIBRARY_NEXT_STEP: &str = "A system library PyTorch loads is missing on this machine; the log line above names the file. Install it with your package manager, then press Set up trainer in Character Studio.";
const WINDOWS_NATIVE_NEXT_STEP: &str = "PyTorch is on disk but its native libraries will not load. Install the current Visual C++ Redistributable for x64 from https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist, update the graphics driver, restart Windows, then press Set up trainer in Character Studio.";
const UNIX_NATIVE_NEXT_STEP: &str = "PyTorch is on disk but its native libraries will not load. Update the graphics driver and the system libraries, restart the machine, then press Set up trainer in Character Studio.";
/// A wrong wheel, not a broken machine. The setup probes the card again, so it
/// is the same button and a completely different reason.
const WHEEL_NEXT_STEP: &str = "The PyTorch that was installed carries no support for the card in this machine, so it can only run on the processor. Press Set up trainer in Character Studio: the setup probes the card again and picks the matching wheel.";
const PERMISSION_NEXT_STEP: &str = "The installer was not allowed to write into the Python folder. Close every open Python, Jupyter or IDE debugger, and if that changes nothing, install Python for your own user instead of for all users, then press Set up trainer in Character Studio.";
const PEP668_NEXT_STEP: &str = "This Python refuses installs outside a virtual environment and the venv module is missing. Install it from your package manager (python3-venv on Debian and Ubuntu, python-virtualenv on Arch, python3-virtualenv on Fedora), then press Set up trainer in Character Studio.";

/// The message a user actually saw (Discord, 2026-09-16), built fresh at
/// the point of failure instead of a static sentence. The review found the
/// gap: `no_trainer_python_message` learned to name path and version, but
/// this is the DIFFERENT message pip's own `NoMatchingWheel` /
/// `UnsupportedPython` failure reaches, through `next_step_for_log`, and it
/// still only said "needs 3.10, 3.11 or 3.12" with nothing about what was
/// actually found. On Windows each interpreter's architecture is added too
/// (`trainer_python_probe`): a 32-bit or ARM64 Python 3.11 answers the
/// plain version check exactly like a real one and is why "rebuild the venv"
/// alone never broke a user's loop -- see `venv_action`.
fn python_version_next_step() -> String {
    let mut seen: Vec<String> = Vec::new();
    let mut found: Vec<String> = Vec::new();
    for p in crate::python::python_interpreters() {
        if !crate::python::is_real_python(&p) || seen.iter().any(|s| s.eq_ignore_ascii_case(&p)) {
            continue;
        }
        seen.push(p.clone());
        // C31: one that does not start is listed with the reason instead of
        // being left out, so "This machine has" matches what the user sees.
        match trainer_python_probe(&p) {
            Ok((v, _)) if !cfg!(target_os = "windows") => found.push(format!("Python {v} at {p}")),
            Ok((v, arch_ok)) => {
                let arch = if arch_ok { "64-bit x86" } else { "not 64-bit x86, no PyTorch wheel exists for it" };
                found.push(format!("Python {v} at {p} ({arch})"));
            }
            Err(why) => found.push(format!("Python at {p} (does not start from LU: {why})")),
        }
    }
    let have = if found.is_empty() {
        "no Python that starts".to_string()
    } else {
        found.join(", ")
    };
    format!(
        "The Python in the trainer environment is one the trainer cannot use (it needs {TRAINER_PYTHON_RANGE}). This machine has: {have}. Press Set up trainer in Character Studio: the setup looks for a matching Python on this machine on its own, sets up LU's own Python 3.12 when there is none, and rebuilds the environment with it."
    )
}

/// The way out that fits what actually failed, on the platform it failed on.
/// The old code offered exactly one, "check that you are online and that the
/// drive has room", for every failure class there is.
pub(crate) fn next_step_for_log(log: &str, fallback: &str, os: &str) -> String {
    use crate::commands::install::pip::PipFailureKind as K;
    let windows = os == "windows";
    if out_of_disk(log) {
        return DISK_NEXT_STEP.to_string();
    }
    match crate::commands::install::pip::pip_failure_kind(log) {
        K::MissingRuntimeLibrary => {
            if windows { WINDOWS_REDIST_NEXT_STEP } else { UNIX_LIBRARY_NEXT_STEP }.to_string()
        }
        K::NativeLoadFailure => {
            if windows { WINDOWS_NATIVE_NEXT_STEP } else { UNIX_NATIVE_NEXT_STEP }.to_string()
        }
        K::TorchWithoutGpuSupport => WHEEL_NEXT_STEP.to_string(),
        K::NoMatchingWheel | K::UnsupportedPython => python_version_next_step(),
        K::Permission => PERMISSION_NEXT_STEP.to_string(),
        K::ExternallyManaged => PEP668_NEXT_STEP.to_string(),
        K::DiskFull => DISK_NEXT_STEP.to_string(),
        // Network failures and everything we cannot name keep the old text.
        // Naming the network for a failure that is not one is the whole bug.
        _ => fallback.to_string(),
    }
}

/// One shape for every dead end in the trainer environment: what is wrong, what
/// to press, and a short tail that says why. In that order, because the user
/// reads the first sentence and the last one.
///
/// Before this, a repair that never finished put the raw process error into the
/// status line instead, which on a full disk meant fifteen `Moving to ...`
/// lines and no next step at all.
pub(crate) fn env_failure_message(diagnosis: &str, fallback_step: &str, log: &str) -> String {
    let step = next_step_for_log(log, fallback_step, std::env::consts::OS);
    let head = diagnosis.trim();
    let head = if head.is_empty() { String::new() } else { format!("{head} ") };
    format!("{head}{step} Last steps: {}", useful_tail(log))
}

/// The whole terminal message after a repair that did not take.
pub(crate) fn repair_failed_message(after: &Preflight, tail: &str) -> String {
    env_failure_message(
        &format!("{} The automatic repair did not fix it.", after.message()),
        after.next_step(),
        tail,
    )
}

/// An error that is already a finished sentence with its own way out. Wrapping
/// it would bury that way out under a generic one and quote it back as a log
/// tail. `no_trainer_python_message` is the first such case, and it points at
/// python.org rather than at the button every other failure here names.
fn already_explained(err: &str) -> bool {
    err.contains("LU finds it on its own")
        // The room check answers before a byte is downloaded and names the
        // drive; wrapping it would add "check that you are online" on top.
        || err.contains("before anything is downloaded")
        // The AMD refusal is the second one: it names the OS wall, says that
        // nothing was downloaded, and pointing at Set up trainer would only
        // walk the customer into the same wall again.
        || err.contains("needs an NVIDIA card or Linux with ROCm")
        // Third one, round 13: the Linux card no ROCm wheel carries kernels
        // for. Same shape, same reason to be left alone, and a different
        // sentence, so it needs its own marker.
        || err.contains("no official ROCm wheel carries kernels")
}

/// The repair stopped before it even finished. Same dead end for the customer
/// as one that finished and did not take, so it gets the same shape.
pub(crate) fn repair_aborted_message(before: &Preflight, err: &str) -> String {
    if already_explained(err) {
        return err.to_string();
    }
    env_failure_message(
        &format!("{} The automatic repair stopped before it finished.", before.message()),
        before.next_step(),
        err,
    )
}

/// The Set up button itself failing. No preflight verdict exists on that path,
/// the environment is simply not there yet.
pub(crate) fn install_failed_message(err: &str) -> String {
    if already_explained(err) {
        return err.to_string();
    }
    env_failure_message(
        "Setting up the trainer environment failed.",
        Preflight::PackageMissing.next_step(),
        err,
    )
}

/// `gpu` is the card a run would use ("NVIDIA" / "AMD"), or None when the
/// machine really has none. Without it a torch that sees no device is
/// indistinguishable from a legitimate processor only environment, which is
/// the hole a user's and a user's AMD boxes fell through.
fn preflight_verdict(exit_ok: bool, stdout: &str, stderr: &str, gpu: Option<&str>) -> Preflight {
    if !exit_ok || !stdout.contains("TORCH_OK") {
        let tail = stderr
            .lines()
            .map(str::trim).rfind(|l| !l.is_empty())
            .unwrap_or("no detail from python")
            .to_string();
        return Preflight::TorchBroken(tail);
    }
    let mut cap_major: Option<u32> = None;
    let mut cap_minor: Option<u32> = None;
    let mut arch_max: Option<u32> = None;
    let mut arch_min: Option<u32> = None;
    let mut card_name: Option<String> = None;
    for line in stdout.lines() {
        let l = line.trim();
        if let Some(rest) = l.strip_prefix("CAP ") {
            let mut parts = rest.split_whitespace();
            cap_major = parts.next().and_then(|v| v.parse().ok());
            cap_minor = parts.next().and_then(|v| v.parse().ok());
        } else if let Some(rest) = l.strip_prefix("NAME ") {
            let name = rest.trim();
            if !name.is_empty() {
                card_name = Some(name.to_string());
            }
        } else if let Some(rest) = l.strip_prefix("ARCHS ") {
            for arch in rest.split_whitespace() {
                // CUDA names only. A ROCm build lists gfx1030 and gfx90a, and
                // the old expression stripped every non digit and dropped the
                // last one, which reads gfx1030 as 103 and gfx90a as 9. Those
                // are not compute capabilities, so comparing one against them
                // is meaningless in both directions.
                let Some(num) = arch
                    .strip_prefix("sm_")
                    .or_else(|| arch.strip_prefix("compute_"))
                else {
                    continue;
                };
                let digits: String = num.chars().take_while(char::is_ascii_digit).collect();
                if digits.len() >= 2 {
                    if let Ok(n) = digits[..digits.len() - 1].parse::<u32>() {
                        arch_max = Some(arch_max.map_or(n, |p| p.max(n)));
                        arch_min = Some(arch_min.map_or(n, |p| p.min(n)));
                    }
                }
            }
        }
    }
    // Asked before the kernel question, because a torch that reaches no card
    // at all cannot have a kernel gap: there is no CAP line to compare with.
    let sees_a_device = cap_major.is_some() || stdout.contains("CUDA 1");
    if let (Some(vendor), false) = (gpu, sees_a_device) {
        return Preflight::GpuUnreachable { vendor: vendor.to_string() };
    }
    if let (Some(cap), Some(max)) = (cap_major, arch_max) {
        if cap > max {
            return Preflight::KernelsTooOld { cap, max };
        }
    }
    // The mirror check, added after the Opus review of K3 (2026-09-18): a
    // card OLDER than the build's kernel floor. Measured as unlikely to fire
    // for the concrete melder (a Tesla P100 is compute capability 6.0, and
    // both channels `trainer_torch_plan` picks from carry kernels well below
    // that), but it is the genuine lower bound the review asked for, and the
    // one direction `KernelsTooOld` never checked.
    if let (Some(cap), Some(min)) = (cap_major, arch_min) {
        if cap < min {
            return Preflight::CardBelowKernelFloor {
                cap_major: cap,
                cap_minor: cap_minor.unwrap_or(0),
                min,
                name: card_name,
            };
        }
    }
    if !stdout.contains("MUSUBI_OK") {
        return Preflight::PackageMissing;
    }
    Preflight::Ok
}

/// Run one child to completion, streaming stdout+stderr lines into the run
/// state. Registers the child pid so cancel can kill it. Returns Err on
/// non-zero exit (with the last stderr lines) or on cancel.
/// Whether a child's own lines go into the log the note under the button
/// reads. winget prints in the language of the Windows it runs on, and on
/// the box the note read "Download läuft ..." in an English app while LU
/// fetched Python 3.12 (06.09.2026). Quiet keeps the tail for the failure
/// message and lets the caller narrate in English.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Echo {
    Log,
    Quiet,
}

fn run_streamed(
    cmd: Command,
    label: &str,
    run: &Arc<Mutex<crate::state::InstallState>>,
    cancel: &Arc<std::sync::atomic::AtomicBool>,
    pid_slot: &Arc<Mutex<Option<u32>>>,
) -> Result<(), String> {
    run_child(cmd, label, run, cancel, pid_slot, Echo::Log, None)
}

/// A pip step of the setup: as `run_streamed`, with the bytes, the total and
/// the speed of its downloads in the install state while it runs. They are
/// cleared when it ends, so the step after it does not inherit a full bar.
fn run_pip_streamed(
    cmd: Command,
    label: &str,
    run: &Arc<Mutex<crate::state::InstallState>>,
    cancel: &Arc<std::sync::atomic::AtomicBool>,
    pid_slot: &Arc<Mutex<Option<u32>>>,
) -> Result<(), String> {
    let meter = Arc::new(crate::commands::install::pip::PipMeter::new());
    let out = run_child(cmd, label, run, cancel, pid_slot, Echo::Log, Some(meter));
    if let Ok(mut s) = run.lock() {
        s.download_progress = 0;
        s.download_total = 0;
        s.download_speed = 0.0;
    }
    out
}

fn run_quiet(
    cmd: Command,
    label: &str,
    run: &Arc<Mutex<crate::state::InstallState>>,
    cancel: &Arc<std::sync::atomic::AtomicBool>,
    pid_slot: &Arc<Mutex<Option<u32>>>,
) -> Result<(), String> {
    run_child(cmd, label, run, cancel, pid_slot, Echo::Quiet, None)
}

/// winget as LU runs it: silent, both agreements accepted so it never waits
/// for a keypress inside our thread, and quiet (see Echo). A per user package
/// takes `--scope user` and needs no elevation; a machine wide one (the Visual
/// C++ runtime) is left without a scope, its installer asks Windows for
/// elevation on its own.
pub(crate) fn winget_install_args(id: &str, user_scope: bool) -> Vec<String> {
    let mut args: Vec<String> = ["install", id, "--silent", "--accept-package-agreements", "--accept-source-agreements"]
        .iter()
        .map(|a| a.to_string())
        .collect();
    if user_scope {
        args.push("--scope".to_string());
        args.push("user".to_string());
    }
    args
}

fn winget_install(
    id: &str,
    user_scope: bool,
    run: &Arc<Mutex<crate::state::InstallState>>,
    cancel: &Arc<std::sync::atomic::AtomicBool>,
    pid_slot: &Arc<Mutex<Option<u32>>>,
) -> Result<(), String> {
    let mut winget = foreign_system_command("winget");
    winget.args(winget_install_args(id, user_scope));
    run_quiet(winget, &format!("winget install {id}"), run, cancel, pid_slot)
}

fn cancel_requested(cancel: &Arc<std::sync::atomic::AtomicBool>) -> bool {
    cancel.load(Ordering::SeqCst)
}

/// Sleeps `secs`, a third of a second at a time, and says whether Cancel came
/// first.
fn wait_or_cancel(cancel: &Arc<std::sync::atomic::AtomicBool>, secs: u64) -> bool {
    let until = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    while std::time::Instant::now() < until {
        if cancel_requested(cancel) {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
    }
    false
}

/// A pip run that died on the network, not on the machine. Worth another try
/// after a pause; every other class comes back identical on a retry.
pub(crate) fn is_transient_network(err: &str) -> bool {
    use crate::commands::install::pip::PipFailureKind as K;
    matches!(
        crate::commands::install::pip::pip_failure_kind(err),
        K::Network | K::Timeout | K::RateLimited
    )
}

/// The two pip steps are the ones the network can break halfway, and the old
/// answer to a connection dropped at 2 GB of 2.5 was the dead end sentence.
/// Two retries after a pause the customer can still cancel, then the sentence.
fn pip_with_retry(
    mut build: impl FnMut() -> Command,
    label: &str,
    run: &Arc<Mutex<crate::state::InstallState>>,
    cancel: &Arc<std::sync::atomic::AtomicBool>,
    pid_slot: &Arc<Mutex<Option<u32>>>,
) -> Result<(), String> {
    const RETRIES: u32 = 2;
    let mut attempt = 0;
    loop {
        match run_pip_streamed(build(), label, run, cancel, pid_slot) {
            Err(e) if e != "cancelled" && attempt < RETRIES && is_transient_network(&e) => {
                attempt += 1;
                push_log(run, &format!(
                    "The download broke off during {label}. Waiting 15 seconds and trying again ({attempt} of {RETRIES})..."
                ));
                if wait_or_cancel(cancel, 15) {
                    return Err("cancelled".to_string());
                }
            }
            other => return other,
        }
    }
}

/// Feed a child's output to `on_line` one segment at a time, where a segment
/// ends at a newline OR a carriage return. Progress bars (tqdm) redraw their
/// line with \r and never send \n until the bar is done, so `BufRead::lines`
/// delivers a whole epoch of updates as one line, long after they happened.
pub(crate) fn for_each_progress_line<R: Read>(mut stream: R, mut on_line: impl FnMut(String)) {
    let mut pending: Vec<u8> = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        let n = match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        for &b in &buf[..n] {
            if b == b'\n' || b == b'\r' {
                if !pending.is_empty() {
                    on_line(String::from_utf8_lossy(&pending).into_owned());
                    pending.clear();
                }
            } else {
                pending.push(b);
            }
        }
    }
    if !pending.is_empty() {
        on_line(String::from_utf8_lossy(&pending).into_owned());
    }
}

fn run_child(
    mut cmd: Command,
    label: &str,
    run: &Arc<Mutex<crate::state::InstallState>>,
    cancel: &Arc<std::sync::atomic::AtomicBool>,
    pid_slot: &Arc<Mutex<Option<u32>>>,
    echo: Echo,
    meter: Option<Arc<crate::commands::install::pip::PipMeter>>,
) -> Result<(), String> {
    trainer_child_env(&mut cmd);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{label} could not start: {}", os_error::english(&e)))?;
    // The trainer is the longest lived and most VRAM hungry child the app
    // spawns. `shutdown_subprocesses` kills it on a clean quit; the job object
    // covers the quits that never reach that code.
    crate::commands::process::tie_child_to_app_lifetime(child.id());
    if let Ok(mut slot) = pid_slot.lock() {
        *slot = Some(child.id());
    }

    let tail: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let mut handles = Vec::new();
    for stream in [
        child.stdout.take().map(|s| Box::new(s) as Box<dyn std::io::Read + Send>),
        child.stderr.take().map(|s| Box::new(s) as Box<dyn std::io::Read + Send>),
    ]
    .into_iter()
    .flatten()
    {
        let run = run.clone();
        let tail = tail.clone();
        let cancel = cancel.clone();
        let meter = meter.clone();
        handles.push(std::thread::spawn(move || {
            // Split on carriage returns as well as newlines: tqdm rewrites its
            // progress line in place with \r and only ends it with \n at the
            // end of an epoch, so a reader that waits for \n saw the step
            // counter jump in blocks of one epoch (measured on the box on
            // 06.09.2026: "Training 0/400" for 23 minutes, then 48 at a time).
            for_each_progress_line(stream, |line| {
                // After a cancel the tree is being killed; what the dying
                // Python still prints (a KeyboardInterrupt traceback) is not
                // this run's log. The box showed one under a status of
                // "cancelled" (06.09.2026).
                if cancel.load(Ordering::SeqCst) {
                    return;
                }
                // Der Schwanz dieses Protokolls steht in der Oberflaeche, also
                // gilt hier dieselbe Regel wie beim Installer: was das
                // Betriebssystem geschrieben hat, steht englisch da, was der
                // Trainer selbst schreibt, bleibt unangetastet.
                let line = os_error::english_child_text(&line).into_owned();
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    return;
                }
                if let Ok(mut t) = tail.lock() {
                    t.push(trimmed.to_string());
                    if t.len() > 12 {
                        t.remove(0);
                    }
                }
                if echo == Echo::Quiet {
                    return;
                }
                if let Some(m) = &meter {
                    m.line(trimmed);
                }
                // Step counter for the UI meter: musubi/tqdm emit
                // "steps: NN%|...| 123/1600 [...]" style lines.
                if let Some((cur, total)) = parse_step_counter(trimmed) {
                    if let Ok(mut s) = run.lock() {
                        s.download_progress = cur;
                        s.download_total = total;
                    }
                }
                push_child_line(&run, trimmed);
            });
        }));
    }

    let mut ticks: u32 = 0;
    let exit = loop {
        if cancel.load(Ordering::SeqCst) {
            // The whole tree, not just this child: the train step keeps two
            // persistent data loader workers and pip spawns its own children,
            // and `Child::kill` never reaches either.
            kill_trainer_tree(child.id());
            let _ = child.wait();
            // The reader threads are deliberately NOT joined here. They sit in
            // read() on a pipe that every surviving grandchild still holds
            // open, so the join blocked forever and the cancel never returned:
            // the run stayed on "running" with the card busy and no way left
            // to stop it. They end by themselves once the pipe closes.
            return Err("cancelled".to_string());
        }
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => {
                // About once a second: what this pip run has fetched.
                ticks += 1;
                if ticks.is_multiple_of(3) {
                    if let Some((progress, total, speed)) = meter.as_ref().and_then(|m| m.tick(child.id())) {
                        if let Ok(mut s) = run.lock() {
                            s.download_progress = progress;
                            s.download_total = total;
                            s.download_speed = speed;
                        }
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(300))
            }
            Err(e) => {
                return Err(format!("{label} wait failed: {}", os_error::english(&e)))
            }
        }
    };
    for h in handles {
        let _ = h.join();
    }
    if let Ok(mut slot) = pid_slot.lock() {
        *slot = None;
    }
    if exit.success() {
        Ok(())
    } else {
        let last = tail
            .lock()
            .map(|t| t.join("\n"))
            .unwrap_or_default();
        Err(format!("{label} failed (exit {:?}).\n{last}", exit.code()))
    }
}

/// Pull "123/1600" out of a tqdm-ish progress line.
pub fn parse_step_counter(line: &str) -> Option<(u64, u64)> {
    // Only the training bar counts. musubi labels it "steps: NN%|...| cur/total
    // [...]". The weight loader right before it draws a tqdm bar of its own
    // (521 tensors on the box, 06.09.2026) and the epoch line carries a total
    // of its own: the meter read "Training 27/521 ... 521/521" for three
    // minutes against a 400-step run, then fell back to 0/400.
    let line = line.trim_start();
    if !line.get(..5).is_some_and(|p| p.eq_ignore_ascii_case("steps")) {
        return None;
    }
    // Cheap scan without regex: find "N/M" where both sides are digits and M
    // looks like a step total (>= 10, filters version strings like 2/3).
    let bytes = line.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b != b'/' {
            continue;
        }
        let left_start = line[..i]
            .rfind(|c: char| !c.is_ascii_digit())
            .map(|p| p + 1)
            .unwrap_or(0);
        let right_end = line[i + 1..]
            .find(|c: char| !c.is_ascii_digit())
            .map(|p| i + 1 + p)
            .unwrap_or(line.len());
        if left_start >= i || right_end <= i + 1 {
            continue;
        }
        if let (Ok(cur), Ok(total)) = (line[left_start..i].parse::<u64>(), line[i + 1..right_end].parse::<u64>()) {
            if total >= 10 && cur <= total {
                return Some((cur, total));
            }
        }
    }
    None
}

// ── one-time environment install ─────────────────────────────────────────────

/// RAII claim on `state.trainer_install`'s "installing" slot. N2 (Opus review
/// of `3ef38668`): the check ("is one already running?") and the set ("mark
/// one as running") used to share a single lock, but the K5 validation step
/// added between them (`validate_trainer_root_candidate`, real disk IO) was
/// pulled OUT from under that lock, so the check and the set became two
/// separate locks with a window in between. Two concurrent calls could both
/// see `status != "installing"`, both pass, and both go on to start
/// `provision_trainer_env` against the same venv.
///
/// The fix moves the set back next to the check (claim the slot first, while
/// still holding the one lock, before any IO), and this guard is what makes a
/// failed claim reversible: validation runs AFTER the slot is claimed, so a
/// rejection has to hand the slot back rather than leave it stuck on
/// "installing" forever. `defuse()` disarms it once the install has
/// genuinely started (the spawned thread's own `set_status` calls own the
/// status from there); an undefused guard resets to "idle" on drop, which
/// covers every early return in between, including the `?` on validation
/// failure and on a poisoned `gpu_selection` lock.
struct InstallClaim<'a> {
    install: &'a Arc<Mutex<crate::state::InstallState>>,
    active: bool,
}

impl<'a> InstallClaim<'a> {
    /// The check-and-set itself, under ONE lock held only long enough to
    /// read the status and, if free, write it back to "installing". `None`
    /// means another caller already holds the slot. This is the exact
    /// sequence `install_character_trainer` needs before it does anything
    /// else, pulled into its own function (review-teil10.md M2) so the
    /// concurrency test below calls this PRODUCT code from two threads
    /// instead of a hand-copied stand-in that could drift from it.
    fn try_claim(install: &'a Arc<Mutex<crate::state::InstallState>>) -> Option<Self> {
        let mut st = install.lock().unwrap();
        if st.status == "installing" {
            return None;
        }
        st.status = "installing".to_string();
        Some(InstallClaim { install, active: true })
    }

    fn defuse(mut self) {
        self.active = false;
    }
}

impl Drop for InstallClaim<'_> {
    fn drop(&mut self) {
        if self.active {
            if let Ok(mut st) = self.install.lock() {
                st.status = "idle".to_string();
            }
        }
    }
}

#[allow(non_snake_case)]
#[tauri::command]
pub fn install_character_trainer(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    installPath: Option<String>,
) -> Result<serde_json::Value, String> {
    // Check-and-set under ONE lock, held only long enough to claim the slot,
    // never across the validation below (sysinfo disk lookup, create_dir_all,
    // a probe write). See `InstallClaim` for why a failed validation still
    // has to release the slot it just claimed.
    let claim = match InstallClaim::try_claim(&state.trainer_install) {
        Some(claim) => claim,
        None => return Ok(serde_json::json!({"status": "already_installing"})),
    };

    // K5 Blocker 2/3 (Opus review of `4fda5a0a`): validated and persisted
    // BEFORE the install starts, not after, and an empty field is the way
    // back to the default (point 3), not "leave whatever was there before".
    // Nothing at a previous customized location is touched or deleted here;
    // see `trainerRootHint` on the frontend for the sentence that says so.
    let trimmed = installPath.as_deref().map(str::trim).unwrap_or("");
    if trimmed.is_empty() {
        write_config_value("trainer_root", "");
    } else {
        let validated = validate_trainer_root_candidate(trimmed)?;
        write_config_value("trainer_root", &validated.to_string_lossy());
    }

    {
        let mut st = state.trainer_install.lock().unwrap();
        st.logs.clear();
        st.logs.push("Setting up the local character trainer...".to_string());
    }
    info!("character trainer install start");

    let root = trainer_root(&app);
    // An empty or unusable default Python is no longer a reason to stop here:
    // trainer_base_python surveys the machine and, when nothing fits, sets up
    // LU's own Python 3.12 itself. The old guard sent the customer to Settings for the one case
    // the setup can now handle on its own.
    let python_bin = state.python_bin.lock().unwrap().clone();

    let install = state.trainer_install.clone();
    let cancel = state.trainer_cancel.clone();
    let pid_slot = state.trainer_process.clone();
    let env_broken = state.trainer_env_broken.clone();
    // Cloned here, resolved (nvidia-smi and all) inside the thread: the same
    // card the setup's own smoke test measures is the one training pins to
    // later, see `resolve_trainer_gpu`.
    let gpu_selection = state.gpu_selection.lock().map_err(|e| e.to_string())?.clone();
    cancel.store(false, Ordering::SeqCst);
    // The slot stays claimed from here on; the thread's own set_status calls
    // take over reporting the status.
    claim.defuse();

    std::thread::spawn(move || {
        let device = resolve_trainer_gpu(&gpu_selection);
        match provision_trainer_env(&root, &python_bin, false, &install, "installing", &cancel, &pid_slot, device.as_ref()) {
            Ok(()) => {
                env_broken.store(false, Ordering::SeqCst);
                set_status(&install, "complete", "Trainer environment ready.")
            }
            Err(e) if e == "cancelled" => set_status(&install, "cancelled", &e),
            Err(e) => {
                // Same reason as on the repair path: the raw process error is
                // pip's rollback log, and the sentence that matters is above
                // it. And the environment is provably not ready, so say so.
                env_broken.store(true, Ordering::SeqCst);
                set_status(&install, "error", &install_failed_message(&e));
            }
        }
    });

    Ok(serde_json::json!({"status": "installing"}))
}

/// What has to happen to `<root>/venv` before the two pip steps can use it.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum VenvAction {
    Keep,
    Create,
    Rebuild,
}

/// Presence is not health, and the old check only asked about presence.
///
/// On Windows `venv\Scripts\python.exe` is a real copied binary. Upgrade
/// Python 3.11 to 3.13 and uninstall the old one and that file is still there,
/// still passes `exists()`, and dies on every start with a fatal
/// init_fs_encoding error because pyvenv.cfg points at a home that is gone.
/// The repair path then skipped step 2 (the venv was "there"), drove steps 3
/// and 4 with the dead interpreter, and reported "torch install failed", which
/// names neither the cause nor a way out. Worse, `start_character_training`
/// refuses to even reach the repair unless that same file exists, so on the
/// repair path the old guard could never once be true. On POSIX the identical
/// venv healed itself by accident: `venv/bin/python` is a symlink, and
/// `exists()` follows it, so a dead base made the check false.
///
/// The question is therefore whether the interpreter RUNS, and since ticket
/// 0004 also WHICH one it is: `python_version` is None for a venv that does
/// not start and the version for one that does, and a venv built from a
/// Python outside the trainer's range is exactly as unusable as a dead one.
/// It ran fine on a user's machine, its pip just refused musubi.
///
/// `arch_ok` is the Opus review's finding on this exact function: a venv
/// built from a 32-bit or ARM64 Python 3.11/3.12 reports a version
/// `trainer_supports_python` accepts, so before this it always read `Keep`
/// -- a user's "3.11-Umgebung loeschen half nicht" (Rebuild only ever fired
/// on the FIRST build; a Keep venv was never re-examined the same way) is
/// exactly the gap this closes. `true` on a platform where architecture is
/// not checked (see `trainer_python_probe`, Windows only) so this stays a
/// no-op everywhere else.
pub(crate) fn venv_action(python_exists: bool, python_version: Option<&str>, arch_ok: bool) -> VenvAction {
    match (python_exists, python_version) {
        (false, _) => VenvAction::Create,
        (true, None) => VenvAction::Rebuild,
        (true, Some(v)) if !trainer_supports_python(v) || !arch_ok => VenvAction::Rebuild,
        (true, Some(_)) => VenvAction::Keep,
    }
}

/// `python -m venv` arguments for the action. A rebuild has to CLEAR: keeping
/// the directory would keep a site-packages built for the interpreter that
/// just died, and pip would then repair on top of metadata for a Python
/// version that is no longer installed.
pub(crate) fn venv_create_args(action: VenvAction) -> &'static [&'static str] {
    match action {
        VenvAction::Rebuild => &["-m", "venv", "--clear"],
        _ => &["-m", "venv"],
    }
}

/// Why we are stopping when no Python on this machine can build the trainer
/// venv and LU has no Python of its own for this system either (an Intel
/// Mac, an ARM machine; everywhere else LU sets up its own 3.12 instead, see
/// `trainer_base_python`). `found` is every version that runs here, so the
/// sentence can say what IS installed instead of asking the customer to
/// guess. Settings > Install Python is deliberately not the pointer: it
/// short-circuits as soon as any Python exists, which on a 3.14 machine is
/// exactly the one that cannot help. The last sentence is the marker
/// `already_explained` looks for.
///
/// K4, 2026-09-18: `found` used to be versions alone, so the message named
/// what version was on the machine but not where LU looked or which install
/// it was reading. a user's rebuild loop (see `trainer_python_probe`)
/// is exactly the case where two Pythons report the same version and only
/// one of them is real; the path is what lets the customer, or us reading a
/// Discord paste, tell which is which.
pub(crate) fn no_trainer_python_message(found: &[(String, String)], os: &str) -> String {
    let have = if found.is_empty() {
        "no Python that starts".to_string()
    } else {
        found
            .iter()
            .map(|(path, version)| format!("Python {version} at {path}"))
            .collect::<Vec<_>>()
            .join(" and ")
    };
    let get = match os {
        "windows" => "Install Python 3.12 from https://www.python.org/downloads/windows/ (any install option, it does not need to be on PATH)",
        "macos" => "Install it with 'brew install python@3.12' or from https://www.python.org/downloads/macos/",
        _ => "Install it with your package manager (python3.12 on Debian, Ubuntu and Fedora, python312 from the AUR on Arch)",
    };
    format!(
        "The trainer needs Python {TRAINER_PYTHON_RANGE} and this machine has {have}. {get}, then press Set up trainer in Character Studio. LU finds it on its own."
    )
}

/// `(3, 12)` as the trainer's rule reads it.
fn trainer_accepts(version: (u32, u32)) -> bool {
    trainer_supports_python(&format!("{}.{}", version.0, version.1))
}

/// The interpreter that builds `<root>/venv`, decided before a clone and 2.5
/// GB of wheels. LU's default first, then every other Python on the machine,
/// each asked for its version. When none fits, LU's own Python 3.12, the
/// same one ComfyUI falls back to, through the same function
/// (`base_python::machine_or_own`): downloaded once into LU's data folder,
/// on every system the pin carries, without administrator rights. Until
/// 3.0.7 this was a winget install of Python.Python.3.12, on Windows only.
fn trainer_base_python(
    python_bin: &str,
    state: &Arc<Mutex<crate::state::InstallState>>,
    status_kind: &str,
    cancel: &Arc<std::sync::atomic::AtomicBool>,
) -> Result<(String, String), String> {
    let versioned = |paths: Vec<String>| -> Vec<(String, String)> {
        let mut seen: Vec<(String, String)> = Vec::new();
        for p in paths {
            if !crate::python::is_real_python(&p) || seen.iter().any(|(s, _)| s.eq_ignore_ascii_case(&p)) {
                continue;
            }
            // K4: a 32-bit or ARM64 Python answers `sys.version_info` exactly
            // like a normal one, builds a venv that looks complete, and only
            // dies once pip resolves torch, which reports as the wrong
            // Python-version message and sends the customer back to the same
            // interpreter. Excluding it here, before the venv is ever built,
            // is what makes the retry pick a different one instead of
            // looping (Discord 2026-09-16).
            // C31: a Python that does not start says why, with its exit code
            // and the stderr line that names the failure; it used to vanish
            // from the list without a trace.
            match trainer_python_probe(&p) {
                Ok((v, true)) => seen.push((p, v)),
                Ok((v, false)) => push_log(
                    state,
                    &format!("Skipping {p} (Python {v}): not a 64-bit x86 build, the trainer's PyTorch wheels do not exist for it."),
                ),
                Err(why) => push_log(state, &format!("Skipping {p}: it did not start from LU ({why}).")),
            }
        }
        seen
    };
    #[cfg(target_os = "windows")]
    if let Some(note) = python_env_note() {
        push_log(state, &note);
    }
    let mut paths = vec![python_bin.to_string()];
    paths.extend(crate::python::python_interpreters());
    let found = versioned(paths);
    let machine = choose_trainer_python(&found);
    if machine.is_none() && crate::private_python::version_here().is_some_and(trainer_accepts) {
        set_status(state, status_kind, &format!(
            "Setting up LU's own Python 3.12 for the trainer (this machine has {}, the trainer needs {TRAINER_PYTHON_RANGE}). The Pythons already installed stay as they are...",
            if found.is_empty() {
                "none that starts".to_string()
            } else {
                found.iter().map(|(_, v)| v.as_str()).collect::<Vec<_>>().join(" and ")
            }
        ));
    }
    let progress = crate::private_python::StatusProgress { status: state, cancel };
    let path = crate::commands::install::machine_or_own(
        machine.as_ref().map(|(p, _)| p.clone()),
        trainer_accepts,
        &progress,
        crate::commands::install::FOR_TRAINER,
    )?
    .ok_or_else(|| no_trainer_python_message(&found, std::env::consts::OS))?;
    let own_version = |p: &str| trainer_python_probe(p).ok().map(|(v, _)| v);
    let version = match machine {
        Some((_, v)) => v,
        None => own_version(&path)
            .ok_or_else(|| format!("LU's own Python at {path} did not start. A security program may be blocking it: allow LU's folder, then press Set up trainer in Character Studio."))?,
    };
    if path != python_bin {
        let default = found
            .first()
            .filter(|(p, _)| p == python_bin)
            .map_or("none".to_string(), |(_, v)| v.clone());
        push_log(state, &format!(
            "Building the trainer environment with Python {version} at {path}: the trainer needs {TRAINER_PYTHON_RANGE}, and LU's default Python here is {default}."
        ));
    }
    Ok((path, version))
}

fn musubi_source_marker(root: &Path) -> PathBuf {
    repo_dir(root).join(".lu-source")
}

/// The trainer source is there and is the pinned tag: either the archive this
/// version unpacks (marker file carrying the tag) or a git checkout from an
/// older LU, which is kept as it is.
pub(crate) fn musubi_source_present(root: &Path) -> bool {
    let repo = repo_dir(root);
    if !repo.join("src").join("musubi_tuner").exists() {
        return false;
    }
    repo.join(".git").exists()
        || fs::read_to_string(musubi_source_marker(root))
            .map(|s| s.trim() == MUSUBI_TAG)
            .unwrap_or(false)
}

/// Step 1 without a git binary: the tag as an archive, unpacked into place.
/// git is the fallback the source falls back to, not a requirement checked
/// up front, so a machine without it only hears about git once the archive
/// has already failed. On Linux that answer names the exact package manager
/// command (review Runde 2, B3: this used to say the opposite, "never
/// install git first", which stopped being true the moment the preflight
/// below was added); on Windows and macOS it stays the plain network
/// sentence it always was.
fn fetch_musubi_source(
    root: &Path,
    state: &Arc<Mutex<crate::state::InstallState>>,
    status_kind: &str,
    tag: &str,
    cancel: &Arc<std::sync::atomic::AtomicBool>,
    pid_slot: &Arc<Mutex<Option<u32>>>,
) -> Result<(), String> {
    set_status(state, status_kind, &format!("{tag} (1/4): getting musubi tuner {MUSUBI_TAG}..."));
    let archive_err = match download_musubi_archive(root, state, cancel) {
        Ok(()) => return Ok(()),
        Err(e) if e == "cancelled" => return Err(e),
        Err(e) => e,
    };
    // One git probe for both platform decisions (review Runde 2,
    // Nachbesserung 2: this used to run `git --version` a second time right
    // after git_download_preflight() already ran it). Linux setup
    // stolpstein (BERICHT-5-APPIMAGE.md): fresh Debian 13 and Fedora 43
    // cloud/desktop images ship no git at all, so name the exact package
    // manager command instead of a bare "could not download" there.
    let has_git = crate::commands::install::git::is_git_present();
    if !has_git {
        #[cfg(target_os = "linux")]
        {
            let hint = crate::commands::install::git::linux_git_missing_message(
                &crate::commands::install::git::read_os_release(),
            );
            return Err(format!("Could not download the trainer source: {archive_err}\n\n{hint}"));
        }
        #[cfg(not(target_os = "linux"))]
        {
            return Err(format!("Could not download the trainer source: {archive_err}"));
        }
    }
    push_log(state, &format!("Could not get the trainer source as an archive ({archive_err}); getting it with git instead."));
    let _ = fs::remove_dir_all(repo_dir(root));
    let mut clone = crate::process_util::foreign_system_command("git");
    clone.args(["clone", "--branch", MUSUBI_TAG, "--depth", "1", MUSUBI_REPO])
        .arg(repo_dir(root));
    run_streamed(clone, "git clone", state, cancel, pid_slot)
}

/// Download the tag archive into the trainer root, unpack it, move the one
/// folder it contains to `<root>/musubi-tuner`, and mark it with the tag.
/// Cancel is honoured between chunks, and a half download never becomes a
/// half source: the move happens last.
fn download_musubi_archive(
    root: &Path,
    state: &Arc<Mutex<crate::state::InstallState>>,
    cancel: &Arc<std::sync::atomic::AtomicBool>,
) -> Result<(), String> {
    let url = musubi_archive_url();
    let zip_path = root.join(format!("musubi-tuner-{MUSUBI_TAG}.zip"));
    let unpack_dir = root.join(".musubi-unpack");
    let client = reqwest::blocking::Client::builder()
        .user_agent(crate::app_identity::outgoing_agent!("2.6"))
        .connect_timeout(std::time::Duration::from_secs(30))
        .timeout(std::time::Duration::from_secs(1800))
        .build()
        .map_err(|e| format!("HTTP client: {}", os_error::english(&e)))?;
    let response = client
        .get(&url)
        .send()
        .map_err(|e| os_error::english(&e).to_string())?;
    if !response.status().is_success() {
        return Err(format!("HTTP {} from {url}", response.status()));
    }
    let mut file = fs::File::create(&zip_path)
        .map_err(|e| format!("could not write the archive: {}", os_error::english(&e)))?;
    let mut reader = BufReader::new(response);
    let mut buf = [0u8; 65536];
    let mut got: u64 = 0;
    loop {
        if cancel_requested(cancel) {
            drop(file);
            let _ = fs::remove_file(&zip_path);
            return Err("cancelled".to_string());
        }
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("the download broke off: {}", os_error::english(&e)))?;
        if n == 0 {
            break;
        }
        std::io::Write::write_all(&mut file, &buf[..n])
            .map_err(|e| format!("could not write the archive: {}", os_error::english(&e)))?;
        got += n as u64;
    }
    drop(file);
    push_log(state, &format!("Downloaded the trainer source ({:.1} MB), unpacking it...", got as f64 / 1e6));
    let _ = fs::remove_dir_all(&unpack_dir);
    let zipped = fs::File::open(&zip_path)
        .map_err(|e| format!("could not read the archive: {}", os_error::english(&e)))?;
    let mut archive = zip::ZipArchive::new(zipped)
        .map_err(|e| format!("the archive could not be read: {e}"))?;
    archive
        .extract(&unpack_dir)
        .map_err(|e| format!("the archive could not be unpacked: {e}"))?;
    let inner = fs::read_dir(&unpack_dir)
        .map_err(|e| format!("could not read the unpacked archive: {}", os_error::english(&e)))?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .find(|p| p.is_dir() && p.join("src").join("musubi_tuner").exists())
        .ok_or_else(|| "the archive did not contain the trainer source".to_string())?;
    let repo = repo_dir(root);
    let _ = fs::remove_dir_all(&repo);
    fs::rename(&inner, &repo)
        .map_err(|e| format!("could not move the trainer source into place: {}", os_error::english(&e)))?;
    fs::write(musubi_source_marker(root), MUSUBI_TAG)
        .map_err(|e| format!("could not mark the trainer source: {}", os_error::english(&e)))?;
    let _ = fs::remove_dir_all(&unpack_dir);
    let _ = fs::remove_file(&zip_path);
    Ok(())
}

/// Free room on the drive that holds the trainer folder against what the
/// setup is about to write, before the first byte. None when there is room.
pub(crate) fn disk_room_message(root: &Path, free: u64, needed_gib: u64) -> Option<String> {
    let need = needed_gib.saturating_mul(1024 * 1024 * 1024);
    if free >= need {
        return None;
    }
    Some(format!(
        "The drive holding the trainer folder ({}) has {:.1} GB free and the trainer setup needs about {needed_gib} GB before anything is downloaded (PyTorch alone is 2.5 GB and installs with both copies on disk). Free up room on that drive, then press Set up trainer in Character Studio.",
        root.display(),
        free as f64 / (1024.0 * 1024.0 * 1024.0)
    ))
}

/// A torch that will not load because a Windows runtime library is missing or
/// its native libraries fail to initialise: the class the Visual C++ runtime
/// install fixes (ticket 007, a user, on the ComfyUI side).
pub(crate) fn runtime_library_missing(tail: &str) -> bool {
    use crate::commands::install::pip::PipFailureKind as K;
    matches!(
        crate::commands::install::pip::pip_failure_kind(tail),
        K::MissingRuntimeLibrary | K::NativeLoadFailure
    )
}

/// The card's memory as the probe reports it, against the floor the CHOSEN
/// precision actually needs (Nachbesserung Runde 2: a fixed floor was
/// precision-blind, see `vram_floor_mib`).
#[cfg(test)]
pub(crate) fn vram_verdict(vram_mib: Option<u64>, precision: &TrainPrecision, preset: TrainPreset) -> Option<String> {
    vram_verdict_for(TrainBase::ZImage, vram_mib, precision, preset)
}

/// `vram_verdict` for the base the run trains. Z-Image keeps its sentences
/// word for word; the other bases say their floor is an estimate, because it
/// is one (`TrainBase::vram_floor_mib`).
pub(crate) fn vram_verdict_for(base: TrainBase, vram_mib: Option<u64>, precision: &TrainPrecision, preset: TrainPreset) -> Option<String> {
    let mib = vram_mib?;
    let floor = vram_floor_mib_for(base, precision, preset);
    if mib >= floor {
        return None;
    }
    let card = mib as f64 / 1024.0;
    let need = floor as f64 / 1024.0;
    let zimage = base == TrainBase::ZImage;
    // A card the Low VRAM recipe would take: say so, that is the way out on
    // the same machine (D20).
    if preset == TrainPreset::Standard && mib >= vram_floor_mib_for(base, precision, TrainPreset::LowVram) {
        let why = if zimage {
            "it was proven on a 12 GB card with fp8 weights and block swapping".to_string()
        } else {
            format!("that is the estimate for {} with fp8 weights and block swapping", base.label())
        };
        return Some(format!(
            "This card has {card:.0} GB of memory and the Normal training recipe needs {need:.0} GB: {why}. Switch the trainer to Low VRAM in the Train tab and press Create again, or train the same character in Cloud mode.",
        ));
    }
    let recipe = match (precision.fp8, preset, zimage) {
        (true, TrainPreset::Standard, true) => "it was proven on a 12 GB card with fp8 weights and block swapping".to_string(),
        (true, TrainPreset::Standard, false) => format!("that is the estimate for {} with fp8 weights and block swapping", base.label()),
        (true, TrainPreset::LowVram, _) => "even with the Low VRAM recipe the text encoder and the model's working set need that much".to_string(),
        (false, _, _) => "without fp8 weight storage this needs noticeably more headroom".to_string(),
    };
    Some(format!(
        "This card has {card:.0} GB of memory and the local training recipe needs {need:.0} GB: {recipe}, and below that the first training step runs out of memory after both cache steps. Character Studio in Cloud mode trains the same character without this limit.",
    ))
}

/// A41 / GitHub #260: a card the Normal recipe refuses but Low VRAM takes
/// (a 10 GB RTX 3080) used to end the run with "switch to Low VRAM". The run
/// now switches itself and says so: the sentence returned here is the
/// notice the panel shows for the whole run. None when nothing changes.
#[cfg(test)]
pub(crate) fn low_vram_fallback(vram_mib: Option<u64>, precision: &TrainPrecision, preset: TrainPreset) -> Option<String> {
    low_vram_fallback_for(TrainBase::ZImage, vram_mib, precision, preset)
}

pub(crate) fn low_vram_fallback_for(base: TrainBase, vram_mib: Option<u64>, precision: &TrainPrecision, preset: TrainPreset) -> Option<String> {
    let mib = vram_mib?;
    if preset != TrainPreset::Standard
        || vram_verdict_for(base, vram_mib, precision, TrainPreset::Standard).is_none()
        || vram_verdict_for(base, vram_mib, precision, TrainPreset::LowVram).is_some()
    {
        return None;
    }
    let card = mib as f64 / 1024.0;
    let need = vram_floor_mib_for(base, precision, TrainPreset::Standard) as f64 / 1024.0;
    Some(format!(
        "This card has {card:.0} GB and Normal training needs {need:.0} GB, so this run uses Low VRAM: 512 px, slower steps, slightly softer detail.",
    ))
}

/// The free memory (RAM) Krea 2 with Low VRAM starts with on a PC.
///
/// Measured on 01.12.2026 on a 32 GB PC with an RTX 5080, one whole run of
/// 1200 steps read every second: 22.6 GB were free when the training step
/// started and 3.5 GB at the least, so the PC had 19.1 GB less. It takes
/// that within about a minute and keeps it to the end, and the saves do not
/// add to it. 22 GB leaves about 3 GB. A start with 19.9 GB free (30.11.2026)
/// was down to 1.4 GB after 80 seconds. Low VRAM spares the card by keeping
/// 26 of the 28 blocks in RAM.
const KREA2_LOW_VRAM_RAM_MIB: u64 = 22 * 1024;

/// Room for the trainer's own Python and torch on top of the model. An
/// estimate, not measured.
const TRAINER_PROCESS_RAM_MIB: u64 = 2 * 1024;

/// The free memory (RAM) a run of the PC trainer needs before it starts.
///
/// Only Krea 2 with Low VRAM is measured. The rest is a lower bound from the
/// file size, not a measurement: every recipe swaps blocks, and with blocks
/// to swap musubi loads the whole model into RAM first (`trainer_base.py`,
/// `loading_device = "cpu" if blocks_to_swap > 0`), in fp8 at about half of
/// its bf16 size. Kept that low on purpose, so no run that works today is
/// refused.
fn ram_floor_mib_for(base: TrainBase, precision: &TrainPrecision, preset: TrainPreset) -> u64 {
    let file = base.downloads()[0].2 / (1024 * 1024);
    let halved = precision.fp8 && base.quantizes_dit();
    let model = if halved { file / 2 } else { file };
    let derived = model + TRAINER_PROCESS_RAM_MIB;
    match (base, preset) {
        (TrainBase::Krea2, TrainPreset::LowVram) => derived.max(KREA2_LOW_VRAM_RAM_MIB),
        _ => derived,
    }
}

/// Why a training does not start for lack of free memory, or None when there
/// is enough. An unread number (None, or a total of zero) is not held
/// against the machine. `what` names the run, `machine` is "computer" or
/// "Mac". Shared with the Mac's trainer (`mlx_train`).
pub(crate) fn ram_shortfall(what: &str, machine: &str, need_mib: u64, free_bytes: Option<u64>, total_bytes: u64) -> Option<String> {
    const MIB: u64 = 1024 * 1024;
    let free = free_bytes? / MIB;
    if free >= need_mib {
        return None;
    }
    let total = total_bytes / MIB;
    let gb = |mib: u64| mib as f64 / 1024.0;
    let need = format!("{what} needs about {:.0} GB of free memory (RAM)", gb(need_mib));
    // Closing programs cannot free more than the machine has.
    if total > 0 && total < need_mib {
        return Some(format!("{need}, and this {machine} has {:.0} GB in all. The training was not started.", gb(total)));
    }
    // In tenths, rounded apart (free down, missing up), so neither line
    // promises more than there is and a gap never reads as 0.0.
    let free_tenths = free * 10 / 1024;
    let missing_tenths = ((need_mib - free) * 10).div_ceil(1024);
    Some(format!(
        "{need}. This {machine} has {:.1} GB free, {:.1} GB too little. The training was not started. Close other programs and try again.",
        free_tenths as f64 / 10.0,
        missing_tenths as f64 / 10.0,
    ))
}

/// The run as the person set it up, for `ram_shortfall`.
fn ram_label(base: TrainBase, preset: TrainPreset) -> String {
    match preset {
        TrainPreset::Standard => format!("Training {}", base.label()),
        TrainPreset::LowVram => format!("Training {} with Low VRAM", base.label()),
    }
}

pub(crate) fn parse_vram_mib(stdout: &str) -> Option<u64> {
    stdout
        .lines()
        .find_map(|l| l.trim().strip_prefix("VRAM_MIB "))
        .and_then(|v| v.trim().parse().ok())
}

/// The memory of the card that is free when the run starts (`FREE_MIB`),
/// after ComfyUI gave its models back.
pub(crate) fn parse_free_mib(stdout: &str) -> Option<u64> {
    stdout
        .lines()
        .find_map(|l| l.trim().strip_prefix("FREE_MIB "))
        .and_then(|v| v.trim().parse().ok())
}

/// What the desktop and a browser hold on any card that also drives a
/// screen. A free figure within this of the floor still counts as enough:
/// Normal Z-Image training was proven on a 12 GB card that drove a screen.
const DESKTOP_SLACK_MIB: u64 = 1024;

/// 29.11.2026 on purple: Krea 2, Normal, on a 16 GB RTX 5080 of which other
/// programs held 3 GB. The card's size passed the 15 GB floor, the run filled
/// the card to 15.8 GB, single steps stalled for over two minutes, and nothing
/// before the start said that only 13.3 GB were free. The size of the card is
/// not what the run gets; what is free is. When that is below the
/// Normal floor and the Low VRAM floor takes it, the run switches before it
/// starts and says why.
pub(crate) fn low_vram_for_others(base: TrainBase, vram_mib: Option<u64>, free_mib: Option<u64>, precision: &TrainPrecision, preset: TrainPreset) -> Option<String> {
    let (card, free) = (vram_mib?, free_mib?);
    if preset != TrainPreset::Standard || free >= card {
        return None;
    }
    let need = vram_floor_mib_for(base, precision, TrainPreset::Standard);
    let low = vram_floor_mib_for(base, precision, TrainPreset::LowVram);
    if free + DESKTOP_SLACK_MIB >= need || free + DESKTOP_SLACK_MIB < low {
        return None;
    }
    let gb = |m: u64| m as f64 / 1024.0;
    Some(format!(
        "Other programs use {:.1} GB of this card's {:.0} GB, and Normal training of {} needs {:.0} GB, so this run uses Low VRAM: 512 px, slower steps, slightly softer detail. Close those programs and pick Normal for the next run.",
        gb(card - free), gb(card), base.label(), gb(need),
    ))
}

/// `(major, minor)` from the preflight's own `CAP 8 6` line -- the same
/// number `preflight_verdict` reads, kept as a pair here because the
/// training recipe (`train_precision_for_capability`) needs the minor digit
/// too (8.0 has hardware bf16, 7.9 does not exist, but the boundary is real).
pub(crate) fn parse_capability(stdout: &str) -> Option<(u32, u32)> {
    let rest = stdout.lines().find_map(|l| l.trim().strip_prefix("CAP "))?;
    let mut parts = rest.split_whitespace();
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    Some((major, minor))
}

/// The run's own dead ends, named. CUDA out of memory is the one a 12 GB card
/// hits when something else holds part of it (a browser playing video, a
/// game, ComfyUI with a model loaded), and the raw traceback says none of that.
/// Every step of the run ends the same way when its child fails: a cancel
/// stays a cancel, anything else goes through `training_failure_message`, so
/// a card that fills up during the latent or text-encoder cache gets the same
/// named cause and way out as one that fills up in the training step (the
/// cache steps used to hand the raw Python tail to the note).
fn end_failed_run(run: &Arc<Mutex<crate::state::InstallState>>, err: &str, vram_mib: Option<u64>) {
    if err == "cancelled" {
        set_status(run, "cancelled", err);
    } else if !names_its_error(err) && display_driver_reset_lately() {
        set_status(run, "error", &driver_reset_message(err));
    } else {
        set_status(run, "error", &training_failure_message(err, vram_mib));
    }
}

/// Whether the child's last words name an error of its own. A run ended from
/// outside the Python process prints nothing but its progress bar (29.11.2026:
/// "training failed (exit Some(1))" and twelve lines of "steps: 1% ...").
pub(crate) fn names_its_error(err: &str) -> bool {
    err.lines().any(|l| {
        let l = l.trim();
        l.starts_with("Traceback") || l.contains("Error:") || l.contains("Error(") || l.contains("Exception")
    })
}

/// The run stopped without an error of its own while Windows logged that the
/// graphics driver ended work on the card. That entry (nvlddmkm 153) is
/// written when the card runs into trouble, and also when a program on it is
/// ended from outside (seen on 29.11.2026: one at a cancel), so the sentence
/// names both and does not claim more.
pub(crate) fn driver_reset_message(err: &str) -> String {
    format!(
        "Training stopped without an error of its own, and at that moment Windows logged that the graphics driver ended work on the card. That happens when the card is full, or when the training was ended by another program. If nothing ended it on purpose: close other programs that use the card (a game, a 3D or video program, ComfyUI with a model loaded) or switch the trainer to Low VRAM, then press Create again. Last steps: {}",
        useful_tail(err)
    )
}

/// An NVIDIA driver entry (nvlddmkm) in the System log within the last
/// fifteen minutes. Off Windows there is no such log.
fn display_driver_reset_lately() -> bool {
    #[cfg(target_os = "windows")]
    {
        let mut q = foreign_system_command("wevtutil");
        q.args([
            "qe",
            "System",
            "/q:*[System[Provider[@Name='nvlddmkm'] and TimeCreated[timediff(@SystemTime) <= 900000]]]",
            "/c:1",
            "/f:text",
        ]);
        q.creation_flags(CREATE_NO_WINDOW);
        q.output().is_ok_and(|o| o.status.success() && !o.stdout.is_empty())
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

pub(crate) fn training_failure_message(err: &str, vram_mib: Option<u64>) -> String {
    let low = err.to_ascii_lowercase();
    if low.contains("out of memory") || low.contains("outofmemoryerror") {
        let card = vram_mib
            .map(|m| format!(" This card has {:.0} GB.", m as f64 / 1024.0))
            .unwrap_or_default();
        return format!(
            "Training ran out of memory on the card.{card} Normal training needs 12 GB free on the card while it runs, Low VRAM about 8 GB: close other apps that use it (a browser playing video, a game, ComfyUI with a model loaded), then press Create again. If the card has less than 12 GB, switch the trainer to Low VRAM in the Train tab, or train the same character in Cloud mode without this limit. Last steps: {}",
            useful_tail(err)
        );
    }
    err.to_string()
}

struct ProbeOutcome {
    verdict: Preflight,
    vram_mib: Option<u64>,
    free_mib: Option<u64>,
    /// `(major, minor)`, read once here so `start_character_training` builds
    /// its recipe from the exact same probe the VRAM check already used --
    /// not a second call that could in principle answer a different card.
    cap: Option<(u32, u32)>,
}

/// One probe for every place that asks whether the environment loads: the end
/// of a setup, the start of a run, and the check after a repair. `device`, if
/// given, pins this probe to the same single card the run itself trains on
/// (Opus review of K3: the VRAM check has to measure the card that trains,
/// not whatever the driver puts at index 0).
fn probe_trainer_env(root: &Path, vpy: &Path, gpu: Option<&str>, device: Option<&TrainerGpuChoice>, label: &str) -> ProbeOutcome {
    let mut probe = foreign_system_command(vpy);
    probe.args(["-c", TORCH_PREFLIGHT_PY]);
    trainer_child_env(&mut probe);
    apply_trainer_cache_env(&mut probe, root, trainer_root_is_customized());
    if let Some(choice) = device {
        pin_trainer_gpu(&mut probe, choice);
    }
    #[cfg(target_os = "windows")]
    probe.creation_flags(CREATE_NO_WINDOW);
    match probe.output() {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            ProbeOutcome {
                verdict: preflight_verdict(
                    out.status.success(),
                    &stdout,
                    &String::from_utf8_lossy(&out.stderr),
                    gpu,
                ),
                vram_mib: parse_vram_mib(&stdout),
                free_mib: parse_free_mib(&stdout),
                cap: parse_capability(&stdout),
            }
        }
        Err(e) => ProbeOutcome {
            verdict: Preflight::TorchBroken(format!(
                "could not run the trainer python ({label}): {}",
                os_error::english(&e)
            )),
            vram_mib: None,
            free_mib: None,
            cap: None,
        },
    }
}

/// Nachbesserung Runde 4 (Opus review, Runde 3 of bau/review-trainer.md):
/// bitsandbytes was the wrong reason. The real floor is bfloat16 itself, and
/// it is not optional the way `train_precision_for_capability` used to treat
/// it. Read in the trainer's own source (`src/musubi_tuner/zimage/`, the
/// only local model this trainer runs, see below):
///
/// - `zimage_utils.py:123`: loading the DiT's fp8 weight sets
///   `org_dtype = torch.bfloat16` ("model weight is fp8 in loading, but
///   original dtype is bfloat16") and dequantizes to bf16, never fp16.
/// - `zimage_utils.py:211`: the text encoder cache step wraps its forward
///   pass in `torch.autocast(device_type=..., dtype=torch.bfloat16)`,
///   hardcoded, independent of `--mixed_precision`.
/// - `zimage_train_network.py:146`: the sample-prompt path is hardcoded
///   bf16 too (unused here, since this trainer never samples).
///
/// `--mixed_precision fp16` therefore never reaches the step that actually
/// needs a dtype: the text encoder cache (`--fp8_llm`, set at
/// `trainer_child_env`'s call site below) hits `torch.autocast(...,
/// torch.bfloat16)` regardless, and a card without bf16 either raises out
/// of `is_bf16_supported()` or limps through an emulated path unusable for
/// a real run. fp16 was never a rescue for this model, it was a second,
/// silent way to die a few minutes further into the run. The honest fix is
/// the floor itself: compute capability 8.0, Ampere, the generation bf16
/// tensor cores start at.
///
/// This is currently a Z-Image-specific floor, not a general LU one: this
/// trainer drives exactly one local model (`zimage_train_network.py`, see
/// `training_command`), so one constant is enough today. A second local
/// trainer with its own dtype requirements would need its own floor, not a
/// wider one here.
const TRAINER_MIN_PROVEN_COMPUTE_CAP: (u32, u32) = (8, 0);

/// Refuses a card below `TRAINER_MIN_PROVEN_COMPUTE_CAP` in plain English,
/// before a single byte of torch downloads. Pure so the wording is a unit
/// test; the caller reads `cap` with `nvidia-smi --query-gpu=compute_cap`
/// (`detect_nvidia_compute_cap`), which needs no torch on disk, so this runs
/// even on a machine that has never had the trainer environment set up.
pub(crate) fn capability_floor_refusal(cap: (u32, u32), card_name: &str) -> Option<String> {
    let (major, minor) = cap;
    let (min_major, min_minor) = TRAINER_MIN_PROVEN_COMPUTE_CAP;
    if major > min_major || (major == min_major && minor >= min_minor) {
        return None;
    }
    Some(format!(
        "{card_name} has compute capability {major}.{minor}. Local character training needs at least compute capability {min_major}.{min_minor}: the model code of this trainer requires bfloat16, which this GPU generation does not support. This is a hardware floor, not a broken install; Character Studio in Cloud mode trains the same character with credits instead."
    ))
}

/// The four install steps, idempotent by design: an existing checkout and a
/// WORKING venv are kept, the two pip steps always run. One function because
/// the training run repairs its own environment with it (A2), and a repair
/// that drifted from the install would be a second, untested installer.
///
/// It only ever writes into `<root>/venv` and `<root>/musubi-tuner`. The
/// customer's datasets (`<root>/train`) and the multi-GB base models
/// (`<root>/models`) are never touched, which is why repair can run
/// unattended in the middle of a training start.
///
/// `status_kind` is the status the caller's state machine uses ("installing"
/// for the Set up button, "running" for a repair inside a training run) so
/// neither surface sees a status it cannot render.
#[allow(clippy::too_many_arguments)]
fn provision_trainer_env(
    root: &Path,
    python_bin: &str,
    repairing: bool,
    state: &Arc<Mutex<crate::state::InstallState>>,
    status_kind: &str,
    cancel: &Arc<std::sync::atomic::AtomicBool>,
    pid_slot: &Arc<Mutex<Option<u32>>>,
    device: Option<&TrainerGpuChoice>,
) -> Result<(), String> {
    let tag = if repairing { "Repairing the trainer environment" } else { "Setting up the trainer" };

    // Nachbesserung Runde 2, the honest refusal for a card genuinely below
    // the floor: read BEFORE anything downloads, including the 2.5 GB torch
    // install, with nvidia-smi alone so it needs no torch on disk yet. See
    // `capability_floor_refusal` for the floor and its source.
    if let Some(choice) = device {
        if let Some(cap) = crate::commands::install::detect_nvidia_compute_cap() {
            if let Some(msg) = capability_floor_refusal(cap, &choice.name) {
                return Err(msg);
            }
        }
    }

    // Decided first, before a clone, a venv and 2.5 GB of wheels: a machine
    // whose card has no PyTorch build should not have to pay for all of that
    // to find out. The probe is the vendor list, not nvidia-smi alone, which
    // is what left a user indistinguishable from a machine with
    // no GPU at all.
    // The card NAMES come along now, because the wheel question is no longer
    // "AMD yes or no": on Linux the answer depends on the family, and the name
    // is the only thing any probe here reports (round 12, torch_wheels.rs).
    let (has_nvidia, has_amd, amd_names) = crate::commands::torch_wheels::gpu_vendor_facts();
    let amd_names: Vec<&str> = amd_names.iter().map(String::as_str).collect();
    let cap = crate::commands::install::detect_nvidia_compute_cap_major();
    let (candidates, wheel_note) =
        match trainer_torch_plan(has_nvidia, cap, has_amd, &amd_names, std::env::consts::OS) {
            TorchPlan::Wheels { candidates, note } => (candidates, note),
            TorchPlan::NoWheels(why) => return Err(why),
        };
    // The channel is picked here and not inside the plan: the plan stays a
    // pure function the tests can drive, and only the real install pays for a
    // network probe.
    let torch_index = crate::commands::torch_wheels::first_live_index(
        candidates,
        crate::commands::torch_wheels::index_serves_torch,
    )
    .unwrap_or(candidates[0]);
    let wheel_note = format!("{wheel_note} (wheel index: {torch_index})");

    // Decided second, for the same reason: the interpreter the venv is built
    // from must be one the wheels and musubi accept, and LU's default Python
    // is whatever is newest on the machine.
    let (python_bin, base_version) = trainer_base_python(python_bin, state, status_kind, cancel)?;
    let python_bin = python_bin.as_str();

    let _ = fs::create_dir_all(root.join("models"));

    // Room before the first byte. A fresh install writes about 10 GB across
    // the trainer folder and pip's cache; a reinstall holds two copies of
    // torch for a moment; a repair that reinstalls nothing needs no room.
    let force_reinstall = torch_needs_replacing(
        repairing,
        cap,
        setup_was_interrupted(root),
        torch_installed(root),
        installed_torch_cuda(root),
        index_cuda(torch_index),
        torch_is_off_channel(installed_dist_version(root, "torch").as_deref()),
    );
    let needed_gib = if !torch_installed(root) {
        TRAINER_SETUP_NEEDS_GIB
    } else if force_reinstall {
        TRAINER_REINSTALL_NEEDS_GIB
    } else {
        1
    };
    if let Some(free) = crate::commands::download::available_space_for(root) {
        if let Some(msg) = disk_room_message(root, free, needed_gib) {
            return Err(msg);
        }
    }

    // 1) the pinned source (releases are the project's own stability advice),
    // as an archive, so no git is needed on the machine.
    if !musubi_source_present(root) {
        fetch_musubi_source(root, state, status_kind, tag, cancel, pid_slot)?;
    } else {
        push_log(state, "musubi tuner already present, keeping the pinned source.");
    }

    // 2) venv. Asked as "does its python run, and which one is it", not "is
    // the file there": see venv_action. A dead venv is exactly the state a
    // repair is called for, and it used to be the one state this step could
    // not fix; a venv from the wrong Python was kept and failed at step 4.
    let vpy_path = venv_python(root);
    let exists = vpy_path.exists();
    // Version AND architecture: see `venv_action`'s doc comment for why a
    // venv that answers "3.11" is not automatically one the trainer can use.
    let (venv_version, venv_arch_ok) = if !exists {
        (None, true)
    } else {
        // Asked the way the trainer starts it (C31): a venv that only fails
        // under LU's PYTHONHOME is not dead and must not be rebuilt for it.
        match trainer_python_probe(&vpy_path.to_string_lossy()) {
            Ok((v, ok)) => (Some(v), ok),
            Err(_) => (None, true),
        }
    };
    let action = venv_action(exists, venv_version.as_deref(), venv_arch_ok);
    if action != VenvAction::Keep {
        // A rebuild deletes what is there, and it only starts here because
        // trainer_base_python has already proven there is something to
        // rebuild WITH.
        if action == VenvAction::Rebuild {
            push_log(state, &match venv_version.as_deref() {
                Some(v) if !venv_arch_ok => format!(
                    "The trainer environment was built with Python {v} at {}, which is not a 64-bit x86 build: no PyTorch wheel exists for it. Rebuilding it with Python {base_version}, your training images and base models are left alone.",
                    vpy_path.display(),
                ),
                Some(v) => format!("The trainer environment was built with Python {v}, which the trainer cannot use (it needs {TRAINER_PYTHON_RANGE}). Rebuilding it with Python {base_version}, your training images and base models are left alone."),
                None => "The trainer environment is there but its Python does not start any more. Rebuilding it from scratch, your training images and base models are left alone.".to_string(),
            });
        }
        set_status(state, status_kind, &format!("{tag} (2/4): creating the training environment (venv)..."));
        let mut venv = foreign_system_command(python_bin);
        venv.args(venv_create_args(action)).arg(root.join("venv"));
        mark_setup_unfinished(root);
        if let Err(e) = run_streamed(venv, "venv create", state, cancel, pid_slot) {
            // Stopped halfway, the folder has a Python and no pip, and the next
            // run would keep it. It was unusable before this step anyway.
            let _ = fs::remove_dir_all(root.join("venv"));
            return Err(e);
        }
    }
    let vpy = venv_python(root).to_string_lossy().to_string();

    // C31 (Discord, 03.11.2026, Windows, Python 3.11.4): `python -m venv`
    // puts the pip its Python shipped with into the venv, 23.1.2 for 3.11.4.
    // A pip below 24 drops the jinja2 and typing_extensions wheels on the
    // PyTorch index ("inconsistent Name"), falls back to their sources and
    // dies on flit_core, which that index does not carry; the trainer then
    // said its Python was one it cannot use, and every retry kept the venv
    // and its pip. The same lift as the ComfyUI install (GH #211).
    if let Some(line) = crate::commands::install::lift_old_pip_before_torch(&vpy, state, Some(cancel)) {
        push_log(state, &line);
    }
    if cancel_requested(cancel) {
        return Err("cancelled".to_string());
    }

    // 3) torch, from the channel the plan above picked: Blackwell gets cu128,
    // every other NVIDIA card keeps cu121, an AMD card on Linux gets ROCm.
    set_status(state, status_kind, &format!("{tag} (3/4): installing PyTorch into the trainer venv (~2.5 GB, one time)..."));
    push_log(state, &wheel_note);
    // Only a run that really rewrites torch can leave it half there. A cancel
    // during a no-op pip check must not cost the next run 2.5 GB.
    if force_reinstall || !torch_installed(root) {
        mark_setup_unfinished(root);
    }
    remove_pip_leftovers(root);
    // B8: pip's temp folder for both pip steps, gone on every way out below.
    let _pip_tmp = SetupPipTmp::enter(root);
    let mut torch_args = vec!["-m", "pip", "install", "--progress-bar", "off", "--no-input"];
    // A finished but WRONG torch satisfies pip and would never be replaced:
    // cu121 on a Blackwell box, or the half install a repair was called for.
    if force_reinstall {
        torch_args.push("--force-reinstall");
    }
    torch_args.extend(["torch", "torchvision", "--index-url", torch_index]);
    let vpy_for_torch = vpy.clone();
    pip_with_retry(
        || {
            let mut torch = foreign_system_command(&vpy_for_torch);
            torch.args(&torch_args);
            apply_setup_cache_env(&mut torch, root, trainer_root_is_customized());
            torch
        },
        "torch install",
        state,
        cancel,
        pid_slot,
    )?;
    // pip finished, so torch is whole. A stop in the package step below is
    // caught by `musubi_installed` and does not need torch fetched again.
    mark_setup_finished(root);

    // 4) musubi + deps, with torch held where step 3 put it (A138). Without
    // the constraints, any dependency that wants a newer torch than the
    // channel has makes pip fetch PyPI's, which is what bitsandbytes 0.51.0
    // did to every cu121 install on 11.12.2026.
    set_status(state, status_kind, &format!("{tag} (4/4): installing the trainer package..."));
    let constraints_path = root.join(TRAINER_CONSTRAINTS_FILE);
    let constraints = trainer_constraints(
        installed_dist_version(root, "torch").as_deref(),
        installed_dist_version(root, "torchvision").as_deref(),
    );
    fs::write(&constraints_path, &constraints)
        .map_err(|e| format!("Could not write the trainer's pip constraints: {}", crate::os_error::english(&e)))?;
    push_log(state, &format!("Holding these versions: {}", constraints.lines().filter(|l| !l.starts_with('#')).collect::<Vec<_>>().join(", ")));
    let constraints_arg = constraints_path.to_string_lossy().to_string();
    let vpy_for_pkg = vpy.clone();
    pip_with_retry(
        || {
            let mut pkg = foreign_system_command(&vpy_for_pkg);
            pkg.args(["-m", "pip", "install", "--progress-bar", "off", "--no-input", "-c", &constraints_arg, "-e", "."])
                .current_dir(repo_dir(root));
            apply_setup_cache_env(&mut pkg, root, trainer_root_is_customized());
            pkg
        },
        "musubi install",
        state,
        cancel,
        pid_slot,
    )?;

    // 5) the environment has to LOAD, not just be on disk. A torch whose
    // native libraries will not start passed every step above and was found
    // out by the run, ten minutes later, with a traceback and a link to
    // microsoft.com. On Windows the missing piece is the Visual C++ runtime,
    // and winget installs it; the customer only has to say yes to Windows.
    set_status(state, status_kind, &format!("{tag}: checking that PyTorch loads..."));
    let gpu = training_gpu_label();
    let venv_exe = venv_python(root);
    if let Preflight::TorchBroken(first_tail) = probe_trainer_env(root, &venv_exe, gpu, device, "after setup").verdict {
        let mut tail = first_tail;
        if std::env::consts::OS == "windows" && runtime_library_missing(&tail) {
            set_status(
                state,
                status_kind,
                "Installing the Microsoft Visual C++ runtime that PyTorch loads (Windows will ask for permission)...",
            );
            match winget_install("Microsoft.VCRedist.2015+.x64", false, state, cancel, pid_slot) {
                Ok(()) => push_log(state, "The Visual C++ runtime is installed."),
                Err(e) if e == "cancelled" => return Err(e),
                Err(e) => push_log(state, &format!("LU could not install the Visual C++ runtime: {}", useful_tail(&e))),
            }
            match probe_trainer_env(root, &venv_exe, gpu, device, "after the runtime install").verdict {
                Preflight::TorchBroken(again) => tail = again,
                _ => {
                    log_setup_pip_cache_cleared(root, state);
                    return Ok(());
                }
            }
        }
        return Err(format!("PyTorch does not load in the trainer environment.\n{tail}"));
    }
    log_setup_pip_cache_cleared(root, state);
    Ok(())
}

/// Rough sizes for the line before the setup starts. The wheels decide the
/// real numbers, so the screen says "about".
const PLAN_PYTHON_BYTES: u64 = 60_000_000;
const PLAN_SOURCE_BYTES: u64 = 5_000_000;
const PLAN_TORCH_BYTES: u64 = 2_500_000_000;
const PLAN_PACKAGES_BYTES: u64 = 500_000_000;

/// What a press of Set up trainer would fetch on this machine, in order.
pub(crate) fn setup_plan_items(needs_python: bool, needs_source: bool, needs_torch: bool, needs_package: bool) -> Vec<(&'static str, u64)> {
    let mut items = Vec::new();
    if needs_python {
        items.push(("Python 3.12 for the trainer", PLAN_PYTHON_BYTES));
    }
    if needs_source {
        items.push(("Trainer source (musubi-tuner)", PLAN_SOURCE_BYTES));
    }
    if needs_torch {
        items.push(("PyTorch for your graphics card", PLAN_TORCH_BYTES));
    }
    if needs_package {
        items.push(("Trainer packages", PLAN_PACKAGES_BYTES));
    }
    items
}

/// Asked before the setup starts, so the screen can say what it will load.
/// Downloads nothing and changes nothing.
#[tauri::command]
pub async fn trainer_setup_plan(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        let root = trainer_root(&app);
        let python_bin = app.state::<AppState>().python_bin.lock().map(|p| p.clone()).unwrap_or_default();
        let has_venv = venv_python(&root).exists();
        let needs_python = !has_venv && {
            let mut paths = vec![python_bin];
            paths.extend(crate::python::python_interpreters());
            !paths.iter().any(|p| {
                crate::python::is_real_python(p)
                    && matches!(trainer_python_probe(p), Ok((v, true)) if trainer_supports_python(&v))
            })
        };
        let (has_nvidia, has_amd, amd_names) = crate::commands::torch_wheels::gpu_vendor_facts();
        let amd_names: Vec<&str> = amd_names.iter().map(String::as_str).collect();
        let cap = crate::commands::install::detect_nvidia_compute_cap_major();
        // The first channel of the plan, without the network probe of a real run.
        let wanted = match trainer_torch_plan(has_nvidia, cap, has_amd, &amd_names, std::env::consts::OS) {
            TorchPlan::Wheels { candidates, .. } => candidates.first().and_then(|c| index_cuda(c)),
            TorchPlan::NoWheels(_) => None,
        };
        let present = torch_installed(&root);
        let replaces = torch_needs_replacing(false, cap, setup_was_interrupted(&root), present, installed_torch_cuda(&root), wanted, torch_is_off_channel(installed_dist_version(&root, "torch").as_deref()));
        let items = setup_plan_items(needs_python, !musubi_source_present(&root), !present || replaces, !musubi_installed(&root));
        let download: u64 = items.iter().map(|(_, b)| b).sum();
        serde_json::json!({
            "items": items.iter().map(|(label, bytes)| serde_json::json!({ "label": label, "bytes": bytes })).collect::<Vec<_>>(),
            "downloadBytes": download,
            "diskGib": if !present { TRAINER_SETUP_NEEDS_GIB } else if replaces { TRAINER_REINSTALL_NEEDS_GIB } else { 1 },
            "replacesTorch": present && replaces,
            "interrupted": setup_was_interrupted(&root),
        })
    })
    .await
    .map_err(|e| format!("trainer_setup_plan task: {e}"))
}

/// A139: async plus `spawn_blocking`. Without a ComfyUI in the config the
/// ComfyUI folder comes from the disk search, which never runs on the main
/// thread; as a plain command this status would have answered without it.
#[tauri::command]
pub async fn character_trainer_status(app: tauri::AppHandle, base: Option<String>) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        character_trainer_status_blocking(&app, state.inner(), base)
    })
    .await
    .map_err(|e| format!("character_trainer_status task: {e}"))?
}

fn character_trainer_status_blocking(
    app: &tauri::AppHandle,
    state: &AppState,
    base: Option<String>,
) -> Result<serde_json::Value, String> {
    let base = TrainBase::from_arg(base.as_deref());
    let root = trainer_root(app);
    let comfy = active_comfy_dir(state);
    // File presence only, plus the one thing files cannot tell us. A torch
    // that is on disk but will not import passes every check above, so before
    // trainer_env_broken existed the Set up button stayed hidden in exactly
    // the state that needs it, and the run's error pointed at a button the
    // user could not see.
    let env_ready = venv_python(&root).exists()
        && repo_dir(&root).join("src").exists()
        && torch_installed(&root)
        && musubi_installed(&root)
        && !setup_was_interrupted(&root)
        && !state.trainer_env_broken.load(Ordering::SeqCst);
    let engine = crate::commands::comfy_folders::cached();
    let dit = resolve_base_file(&root, comfy.as_deref(), engine.as_ref(), base.dit_candidates(), "diffusion_models");
    let te = resolve_base_file(&root, comfy.as_deref(), engine.as_ref(), base.te_candidates(), "text_encoders");
    let vae = resolve_base_file(&root, comfy.as_deref(), engine.as_ref(), base.vae_candidates(), "vae");
    let install = state.trainer_install.lock().unwrap();
    // K5 point 3/5: `customized` lets the frontend say the truth about where
    // this install target actually is instead of assuming the default, and
    // `suggestedRoot` is the sibling-of-ComfyUI suggestion from point 5,
    // computed only while there is nothing customized yet to suggest over.
    let customized = trainer_root_is_customized();
    // `root` is exactly the default app-data trainer folder here: this branch
    // only runs when `customized` is false, and `trainer_root` returns that
    // same default in that case.
    let suggested_root = if customized { None } else { suggested_trainer_root(comfy.as_deref(), &root) };
    Ok(serde_json::json!({
        "envReady": env_ready,
        "basesReady": dit.is_some() && te.is_some() && vae.is_some(),
        "missingBases": missing_bases_for(base, [dit.is_some(), te.is_some(), vae.is_some()]),
        "base": base.suffix(),
        "baseRefusal": base.refusal(),
        "dit": dit.map(|p| p.to_string_lossy().to_string()),
        "textEncoder": te.map(|p| p.to_string_lossy().to_string()),
        "vae": vae.map(|p| p.to_string_lossy().to_string()),
        "root": root.to_string_lossy().to_string(),
        "customized": customized,
        "suggestedRoot": suggested_root,
        "install": { "status": install.status, "logs": install.logs },
    }))
}

// ── training-set staging ─────────────────────────────────────────────────────

#[allow(non_snake_case)]
#[tauri::command]
pub fn stage_training_image(
    app: tauri::AppHandle,
    setId: String,
    filename: String,
    fileBytes: Vec<u8>,
    caption: String,
) -> Result<serde_json::Value, String> {
    let set = sanitize_component(&setId);
    if set.is_empty() {
        return Err("invalid set id".to_string());
    }
    let img_dir = trainer_root(&app).join("train").join(&set).join("img");
    let staged = stage_image_into(&img_dir, &filename, &fileBytes, &caption)?;
    Ok(serde_json::json!({"staged": staged}))
}

/// The caption as it goes into the sidecar: one line, runs of whitespace
/// (line breaks a pasted description brings along) folded to one space, and
/// capped. musubi reads the whole file and only strips its ends
/// (dataset/datasources.py `get_caption`: `f.read().strip()`), so a line
/// break would land inside the prompt the text encoder sees.
pub(crate) fn caption_file_text(caption: &str) -> String {
    const MAX_CHARS: usize = 600;
    let folded = caption.split_whitespace().collect::<Vec<_>>().join(" ");
    folded.chars().take(MAX_CHARS).collect::<String>().trim_end().to_string()
}

/// Write one photo and its caption into the set's image folder, the layout
/// musubi expects with `caption_extension = ".txt"`: `name.png` next to
/// `name.txt` (docs/dataset_config.md, "the captions are stored in text files
/// with the same filename as the image"). Returns the photo's file name.
pub(crate) fn stage_image_into(img_dir: &Path, filename: &str, bytes: &[u8], caption: &str) -> Result<String, String> {
    let name = sanitize_component(filename.trim_end_matches(|c: char| c.is_ascii_alphanumeric()).trim_end_matches('.'));
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_ascii_lowercase();
    if !["png", "jpg", "jpeg", "webp"].contains(&ext.as_str()) {
        return Err("unsupported image type (png, jpg, webp)".to_string());
    }
    if bytes.is_empty() || bytes.len() > 40 * 1024 * 1024 {
        return Err("image is empty or larger than 40 MB".to_string());
    }
    fs::create_dir_all(img_dir).map_err(|e| format!("could not create the set dir: {}", os_error::english(&e)))?;
    let base = if name.is_empty() { format!("photo_{}", bytes.len() % 100000) } else { name };
    let stem = free_stem(img_dir, &base, &ext, bytes);
    fs::write(img_dir.join(format!("{stem}.{ext}")), bytes)
        .map_err(|e| format!("could not write the photo: {}", os_error::english(&e)))?;
    // Caption sidecar: trigger word comes first (the frontend builds it,
    // lib/train-captions.ts) because musubi has no trigger mechanism of its
    // own, the token must live in every caption. Since 3.0.8 (D28) a photo's
    // own description of what changes (clothes, hair, place) follows it.
    fs::write(img_dir.join(format!("{stem}.txt")), caption_file_text(caption))
        .map_err(|e| format!("could not write the caption: {}", os_error::english(&e)))?;
    Ok(format!("{stem}.{ext}"))
}

#[allow(non_snake_case)]
#[tauri::command]
pub fn clear_training_set(app: tauri::AppHandle, setId: String) -> Result<(), String> {
    let set = sanitize_component(&setId);
    if set.is_empty() {
        return Err("invalid set id".to_string());
    }
    let dir = trainer_root(&app).join("train").join(&set);
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| format!("could not clear the set: {}", os_error::english(&e)))?;
    }
    Ok(())
}

// ── the training run ─────────────────────────────────────────────────────────

/// The mixed-precision recipe a card's own compute capability can run.
/// Nachbesserung after the Opus review of `0e826c22`/`4a3ba7a0`: `--mixed_precision
/// bf16 --fp8_base --fp8_scaled --optimizer_type adamw8bit` used to be fixed
/// regardless of the card.
///
/// `--fp8_base`/`--fp8_scaled` are weight STORAGE, not a compute path: read
/// in the trainer's own source, `src/musubi_tuner/modules/fp8_optimization_utils.py:365-433`
/// (`fp8_linear_forward_patch`). SM 8.9 is required only for `use_scaled_mm`
/// (`torch._scaled_mm`, lines 409/411), which this recipe never sets; the
/// default path (lines 418-433) dequantizes the stored fp8 weight back to
/// bf16 and calls plain `F.linear`, which runs on any CUDA card. fp8 storage
/// therefore stays on for any measured card, regardless of capability.
///
/// `--optimizer_type adamw8bit` stays on too: bitsandbytes' README states
/// "SM60+ minimum" for its CUDA build, well below the floor bf16 itself
/// needs (see below), so any card that clears bf16 clears this too.
///
/// bf16 is NOT optional the way `--mixed_precision fp16` would suggest, and
/// this recipe never actually offers fp16 any more (Nachbesserung Runde 4,
/// Opus review Runde 3 of bau/review-trainer.md): read in the trainer's own
/// source, `src/musubi_tuner/zimage/zimage_utils.py:123` dequantizes the
/// DiT's fp8 weight straight to `torch.bfloat16` on load, and
/// `zimage_utils.py:211` wraps the text encoder cache step in
/// `torch.autocast(dtype=torch.bfloat16)`, hardcoded, independent of
/// `--mixed_precision`. A card without bf16 hardware therefore dies in the
/// text encoder cache step regardless of what this recipe picks; `fp16` was
/// never a rescue for this model, only a second, later, equally silent way
/// to die. `capability_floor_refusal` (compute capability 8.0, Ampere) is
/// what actually protects a card like this now, called before any card ever
/// reaches this function: `install_character_trainer`/`provision_trainer_env`
/// before the torch download, and `start_character_training` again before
/// every run, download or not. This function can therefore assume any
/// MEASURED capability it sees has already cleared that floor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TrainPrecision {
    pub(crate) mixed_precision: &'static str,
    pub(crate) save_precision: &'static str,
    pub(crate) fp8: bool,
    pub(crate) optimizer_type: &'static str,
}

/// `cap` is `None` only when the preflight could not read one at all (a
/// probe that failed to run, or a non-NVIDIA card `capability_floor_refusal`
/// has no opinion on), which should never reach step 3 on NVIDIA: kept
/// conservative (fp16, no fp8, plain AdamW) rather than assuming the best
/// case on an unmeasured card. Any MEASURED capability has already cleared
/// `capability_floor_refusal`'s bf16 floor by the time it reaches here, see
/// the doc comment on `TrainPrecision`.
pub(crate) fn train_precision_for_capability(cap: Option<(u32, u32)>) -> TrainPrecision {
    if cap.is_none() {
        return TrainPrecision { mixed_precision: "fp16", save_precision: "fp16", fp8: false, optimizer_type: "AdamW" };
    }
    TrainPrecision { mixed_precision: "bf16", save_precision: "bf16", fp8: true, optimizer_type: "adamw8bit" }
}

/// The dataset config every step of the run reads (docs/dataset_config.md):
/// the preset's square resolution, `.txt` captions next to the photos, batch 1.
pub(crate) fn dataset_toml(img_dir: &Path, cache_dir: &Path, repeats: usize, preset: TrainPreset) -> String {
    let res = preset.resolution();
    format!(
        "[general]\nresolution = [{res}, {res}]\ncaption_extension = \".txt\"\nbatch_size = 1\nenable_bucket = true\nbucket_no_upscale = false\n\n[[datasets]]\nimage_directory = '{}'\ncache_directory = '{}'\nnum_repeats = {}\n",
        img_dir.to_string_lossy().replace('\\', "/"),
        cache_dir.to_string_lossy().replace('\\', "/"),
        repeats,
    )
}

/// The files and numbers one run of step 3 is made of.
struct TrainStep<'a> {
    dit: &'a str,
    vae: &'a str,
    text_encoder: &'a str,
    dataset: &'a str,
    steps: &'a str,
    out_dir: &'a str,
    out_name: &'a str,
    precision: TrainPrecision,
    preset: TrainPreset,
    base: TrainBase,
}

/// Step 3, the train itself: the venv's own python runs musubi's trainer, the
/// same way steps 1, 2 and 4 do.
///
/// It used to be `accelerate launch <script>`, which is what musubi's README
/// writes, and that is what GitHub #121 (two cards) and the Discord
/// report (2026-09-09) died on:
///
///   RuntimeError: use_libuv was requested but PyTorch was build without
///   libuv support
///
/// `accelerate launch` with no `--num_processes` sets `num_processes =
/// torch.cuda.device_count()` and turns multi-GPU on by itself as soon as that
/// is more than one. A second card therefore silently swapped LU's one-card
/// recipe onto torch's elastic launcher, which opens a rendezvous TCPStore,
/// and the Windows wheels carry no libuv. That store is built from rendezvous
/// parameters and never reads the USE_LIBUV environment variable, so no
/// environment fix reaches it (`torch/distributed/elastic/rendezvous/
/// c10d_rendezvous_backend.py`, read 2026-09-11). `--num_processes 1` is no
/// answer either: a leftover `accelerate config` from any other tool is read
/// first, and a config that says MULTI_GPU turns the same flag into
/// "You need to use at least 2 processes to use `--multi_gpu`".
///
/// For a single process the launcher does nothing else: accelerate's
/// `simple_launcher` sets OMP_NUM_THREADS and runs `python <script> <args>`
/// (`prepare_simple_launcher_cmd_env`). So this is that, minus the launcher,
/// minus its guesses about the machine. `--mixed_precision bf16` was already
/// among the script's own arguments; musubi passes it to `Accelerator`.
fn training_command(vpy: &str, repo: &Path, step: &TrainStep<'_>) -> Command {
    let base = step.base;
    let mut cmd = foreign_system_command(vpy);
    // What `--num_cpu_threads_per_process 1` used to set, nothing more.
    cmd.current_dir(repo).env("OMP_NUM_THREADS", "1").arg(base.script("train_network"));
    cmd.args(base.model_version_args());
    cmd.args(["--dit", step.dit, "--vae", step.vae]);
    if base.train_reads_te_and_vae() {
        cmd.args(["--text_encoder", step.text_encoder]);
    }
    cmd.args(["--dataset_config", step.dataset]);
    cmd.args(["--sdpa", "--mixed_precision", step.precision.mixed_precision]);
    if step.precision.fp8 && base.quantizes_dit() {
        cmd.args(["--fp8_base", "--fp8_scaled"]);
    }
    cmd.args(["--blocks_to_swap", base.blocks_to_swap(step.preset)]);
    cmd.args(base.schedule_args());
    cmd.args(["--optimizer_type", step.precision.optimizer_type, "--gradient_checkpointing"]);
    if step.preset.offloads_activations() {
        cmd.arg("--gradient_checkpointing_cpu_offload");
    }
    cmd.args([
        "--max_data_loader_n_workers", "2", "--persistent_data_loader_workers",
        "--network_module", base.network_module(), "--network_dim", step.preset.network_dim(),
        "--network_alpha", step.preset.network_alpha(),
        "--max_train_steps", step.steps,
        "--save_precision", step.precision.save_precision,
        "--seed", "42",
        "--output_dir", step.out_dir,
        "--output_name", step.out_name,
    ]);
    cmd
}

#[allow(non_snake_case)]
// The arguments are the fields of the IPC call (api/trainer.ts), one each.
//
// A139: async plus `spawn_blocking`, like character_trainer_status. The
// "running" slot is taken under one lock, so two clicks still start one run.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn start_character_training(
    app: tauri::AppHandle,
    setId: String,
    name: String,
    triggerWord: String,
    steps: Option<u32>,
    preset: Option<String>,
    kind: Option<String>,
    base: Option<String>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        start_character_training_blocking(app.clone(), state.inner(), setId, name, triggerWord, steps, preset, kind, base)
    })
    .await
    .map_err(|e| format!("start_character_training task: {e}"))?
}

#[allow(clippy::too_many_arguments, non_snake_case)]
fn start_character_training_blocking(
    app: tauri::AppHandle,
    state: &AppState,
    setId: String,
    name: String,
    triggerWord: String,
    steps: Option<u32>,
    preset: Option<String>,
    kind: Option<String>,
    base: Option<String>,
) -> Result<serde_json::Value, String> {
    let preset = TrainPreset::from_arg(preset.as_deref());
    let kind = TrainKind::from_arg(kind.as_deref());
    let base = TrainBase::from_arg(base.as_deref());
    if let Some(why) = base.refusal() {
        set_status(&state.trainer_run, "error", why);
        return Err("base_not_trainable".to_string());
    }
    {
        let mut run = state.trainer_run.lock().unwrap();
        if run.status == "running" {
            return Ok(serde_json::json!({"status": "already_running"}));
        }
        run.status = "running".to_string();
        run.logs.clear();
        run.notice.clear();
        run.download_progress = 0;
        run.download_total = 0;
        run.logs.push("Preparing the training run...".to_string());
    }
    info!("character training start");

    let set = sanitize_component(&setId);
    let lora_name = sanitize_component(&name);
    let trigger = sanitize_component(&triggerWord);
    if set.is_empty() || lora_name.is_empty() || trigger.is_empty() {
        set_status(&state.trainer_run, "error", "Set, name and trigger word are required.");
        return Err("invalid arguments".to_string());
    }
    let steps = steps.unwrap_or(1200).clamp(100, 4000);
    push_log(&state.trainer_run, &format!("Trainer setting: {}, base model {}.", preset.label(), base.label()));

    let root = trainer_root(&app);
    let comfy = active_comfy_dir(state);
    let vpy = venv_python(&root);
    if !vpy.exists() {
        set_status(&state.trainer_run, "error", "Trainer environment is missing. Run the trainer install first.");
        return Err("trainer_not_installed".to_string());
    }
    // Held for the run's own repair path below: rebuilding the venv needs the
    // system python, not the venv one that may be the broken part.
    let python_bin = state.python_bin.lock().unwrap().clone();
    let engine = crate::commands::comfy_folders::cached();
    let (Some(dit), Some(te), Some(vae)) = (
        resolve_base_file(&root, comfy.as_deref(), engine.as_ref(), base.dit_candidates(), "diffusion_models"),
        resolve_base_file(&root, comfy.as_deref(), engine.as_ref(), base.te_candidates(), "text_encoders"),
        resolve_base_file(&root, comfy.as_deref(), engine.as_ref(), base.vae_candidates(), "vae"),
    ) else {
        let names: Vec<&str> = base.downloads().iter().map(|d| d.0.trim_end_matches(".safetensors")).collect();
        set_status(
            &state.trainer_run,
            "error",
            &format!(
                "The {} training base files are missing ({}). Press Download base files in the Train tab, then train again.",
                base.label(),
                names.join(" / "),
            ),
        );
        return Err("bases_missing".to_string());
    };
    let img_dir = root.join("train").join(&set).join("img");
    let photo_count = fs::read_dir(&img_dir)
        .map(|it| it.filter_map(Result::ok).filter(|e| {
            e.path().extension().and_then(|x| x.to_str())
                .map(|x| ["png", "jpg", "jpeg", "webp"].contains(&x.to_ascii_lowercase().as_str()))
                .unwrap_or(false)
        }).count())
        .unwrap_or(0);
    if photo_count < 4 {
        set_status(&state.trainer_run, "error", "Need at least 4 staged photos to train.");
        return Err("not_enough_photos".to_string());
    }

    // Copy the finished LoRA next to the other local LoRAs so the existing
    // chain picks it up. Fall back to the trainer root when ComfyUI is absent.
    let loras_dir = comfy
        .as_deref()
        .map(comfy_loras_dir)
        .unwrap_or_else(|| root.join("out"));

    let run = state.trainer_run.clone();
    let cancel = state.trainer_cancel.clone();
    let pid_slot = state.trainer_process.clone();
    let env_broken = state.trainer_env_broken.clone();
    // T-65: the training thread outlives this `State` borrow, so resolve
    // ComfyUI's ACTUAL address here (user-configured host/port from AppState,
    // not a hardcoded localhost:8188) and move the verdict in.
    let comfy_vram_target = crate::commands::process::comfy_vram_target(state);
    // Same reason, same pattern: resolved for real (nvidia-smi and all)
    // inside the thread, from the Hardware tab's own pick, so a repair mid
    // run and the training step after it measure and train the same card.
    let gpu_selection = state.gpu_selection.lock().map_err(|e| e.to_string())?.clone();
    cancel.store(false, Ordering::SeqCst);

    std::thread::spawn(move || {
        let set_dir = root.join("train").join(&set);
        let cache_dir = set_dir.join("cache");
        let out_dir = set_dir.join("out");
        let _ = fs::create_dir_all(&cache_dir);
        let _ = fs::create_dir_all(&out_dir);

        // Repeats sized so photos x repeats x epochs lands near the step goal
        // with batch 1 (steps/epoch = photos x repeats).
        let repeats = (steps as usize / photo_count / 8).clamp(2, 40);
        let toml = dataset_toml(&img_dir, &cache_dir, repeats, preset);
        let toml_path = set_dir.join("dataset.toml");
        if let Err(e) = fs::write(&toml_path, toml) {
            set_status(
                &run,
                "error",
                &format!("could not write dataset config: {}", os_error::english(&e)),
            );
            return;
        }

        let vpy_s = vpy.to_string_lossy().to_string();
        let repo = repo_dir(&root);
        let toml_s = toml_path.to_string_lossy().to_string();
        let dit_s = dit.to_string_lossy().to_string();
        let te_s = te.to_string_lossy().to_string();
        let vae_s = vae.to_string_lossy().to_string();

        // 0) preflight, and then repair rather than refuse. All three failure
        // classes used to pass every disk check and die mid-run as a raw error
        // the UI could not explain, and the only cure we offered was a Set up
        // button that did not render once the environment counted as ready
        // (a user D#102 with a stale cu121 torch with an
        // install that stopped before the trainer package). The customer
        // should not need install instructions, so the run fixes its own
        // environment and carries on.
        // Asked once and reused by both probes: the same vendor list the
        // install plans from, so the check and the repair cannot disagree
        // about what is in the machine.
        let gpu_label = training_gpu_label();
        // Resolved once, used everywhere below: the same card the VRAM
        // preflight measures is the one CUDA_VISIBLE_DEVICES pins the whole
        // run to (Opus review of K3: measuring device 0 while training
        // whatever the Hardware tab or the user's own environment chose was
        // the same class of bug as pinning the run to a bare index).
        let device = resolve_trainer_gpu(&gpu_selection);
        match &device {
            Some(d) => push_log(&run, &format!(
                "Training on {} (index {}, {}, {}).",
                d.name,
                d.index,
                d.source,
                d.memory_mib.map_or("memory unknown".to_string(), |m| format!("{:.0} GB", m as f64 / 1024.0)),
            )),
            None => push_log(&run, "Could not identify a single NVIDIA card to pin the run to; letting the driver pick."),
        }

        set_status(&run, "running", "Checking the training environment...");
        let first = probe_trainer_env(&root, &vpy, gpu_label, device.as_ref(), "first check");
        let verdict = first.verdict;
        let mut vram_mib = first.vram_mib;
        let mut free_mib = first.free_mib;
        let mut cap = first.cap;
        if !verdict.is_ok() {
            push_log(&run, &verdict.message());
            push_log(&run, "Repairing it now, no action needed. Your training images and base models are left alone.");
            let force = verdict.needs_torch_reinstall();
            if let Err(e) = provision_trainer_env(&root, &python_bin, force, &run, "running", &cancel, &pid_slot, device.as_ref()) {
                if e == "cancelled" {
                    set_status(&run, "cancelled", &e);
                    return;
                }
                // A repair that never finished leaves the environment exactly
                // as broken as one that finished and did not take, so it has
                // to say so out loud. It did not: the raw process error went
                // into the status line and envReady stayed true, because that
                // only folds in `trainer_env_broken` and nothing set it here.
                // The Set up button the message points at was therefore not on
                // screen. Measured on the box on 2026-08-15 with a full drive.
                env_broken.store(true, Ordering::SeqCst);
                set_status(&run, "error", &repair_aborted_message(&verdict, &e));
                return;
            }
            // Only a SECOND failure is a dead end. Report what is still wrong
            // plus the tail of the repair log, so the message names the cause
            // instead of the symptom.
            let repaired = probe_trainer_env(&root, &vpy, gpu_label, device.as_ref(), "after repair");
            let after = repaired.verdict;
            vram_mib = repaired.vram_mib;
            free_mib = repaired.free_mib;
            cap = repaired.cap;
            if !after.is_ok() {
                let tail = run.lock().ok()
                    .map(|st| st.logs.iter().rev().take(8).rev().cloned().collect::<Vec<_>>().join(" | "))
                    .unwrap_or_default();
                // The disk still LOOKS installed, so say out loud that it is
                // not, otherwise the Set up button this message points at
                // stays hidden and the customer is back where they started.
                env_broken.store(true, Ordering::SeqCst);
                set_status(&run, "error", &repair_failed_message(&after, &tail));
                return;
            }
            env_broken.store(false, Ordering::SeqCst);
            push_log(&run, "Trainer environment repaired, starting the run.");
        } else {
            env_broken.store(false, Ordering::SeqCst);
        }
        // Nachbesserung Runde 4: `provision_trainer_env`'s own
        // `capability_floor_refusal` call only fires on a fresh install or a
        // repair. A card that already has a HEALTHY environment (the common
        // case on a second run) skips that whole branch and would otherwise
        // reach `train_precision_for_capability` with a capability the
        // recipe cannot actually honour. This is the same refusal, reusing
        // the capability the preflight already measured instead of a second
        // nvidia-smi call, so every run gets it, downloaded or not.
        if let Some(c) = cap {
            let name = device.as_ref().map_or("This GPU", |d| d.name.as_str());
            if let Some(msg) = capability_floor_refusal(c, name) {
                set_status(&run, "error", &msg);
                return;
            }
        }
        // The recipe, chosen from the same capability the preflight just
        // read: the VRAM floor right below depends on it (Runde 2, a fixed
        // 12 GB floor was precision-blind).
        let precision = train_precision_for_capability(cap);
        push_log(&run, &format!(
            "Training recipe: {} mixed precision, fp8 weights {}, optimizer {}.",
            precision.mixed_precision,
            if precision.fp8 { "on" } else { "off" },
            precision.optimizer_type,
        ));

        // The card's memory, before ten minutes of caching: below the
        // recipe's own floor the run dies in the first training step.
        let mut preset = preset;
        if let Some(note) = low_vram_fallback_for(base, vram_mib, &precision, preset)
            .or_else(|| low_vram_for_others(base, vram_mib, free_mib, &precision, preset))
        {
            preset = TrainPreset::LowVram;
            if let Err(e) = fs::write(&toml_path, dataset_toml(&img_dir, &cache_dir, repeats, preset)) {
                set_status(&run, "error", &format!("could not write dataset config: {}", os_error::english(&e)));
                return;
            }
            if let Ok(mut s) = run.lock() {
                s.notice = note.clone();
            }
            set_status(&run, "running", &note);
        }
        if let Some(msg) = vram_verdict_for(base, vram_mib, &precision, preset) {
            set_status(&run, "error", &msg);
            return;
        }

        // The computer's own memory, before anything is cached: Low VRAM
        // moves the model from the card into RAM, and a run that fills it
        // slows the whole machine down. Asked after the preset is settled,
        // because the need depends on it.
        let ram_short = || {
            ram_shortfall(
                &ram_label(base, preset),
                "computer",
                ram_floor_mib_for(base, &precision, preset),
                crate::commands::system::available_memory_bytes(),
                crate::commands::system::total_memory_bytes(),
            )
        };
        let mut short = ram_short();
        // ComfyUI keeps its models in RAM as well. LU asks it to let go
        // before it refuses, and gives it a few seconds.
        if let (true, Ok(target)) = (short.is_some(), &comfy_vram_target) {
            if crate::commands::process::free_comfyui_memory_at(target).released() {
                push_log(&run, "Asked ComfyUI to release its models, because the computer is short of free memory.");
                for _ in 0..5 {
                    if wait_or_cancel(&cancel, 1) {
                        break;
                    }
                    short = ram_short();
                    if short.is_none() {
                        break;
                    }
                }
            }
        }
        if let Some(msg) = short.filter(|_| !cancel_requested(&cancel)) {
            set_status(&run, "error", &msg);
            return;
        }

        // Cancel can arrive while no child is alive: during the environment
        // probe (a plain Command::output, nothing in pid_slot) or between two
        // children. The flag alone does nothing then, and the next child
        // would be spawned only to be killed on its first poll, or, worse,
        // never noticed. Measured on the box on 06.09.2026: a Cancel 14 s
        // after Create left the run training on while the UI had gone idle.
        if cancel_requested(&cancel) {
            set_status(&run, "cancelled", "cancelled");
            return;
        }

        // K5 Punkt 13: read once and reused by every step below, rather than
        // re-reading config.json four times for what has to be the same
        // answer within one run.
        let cache_customized = trainer_root_is_customized();

        // 1) latent cache
        set_status(&run, "running", "Step 1/4: Caching image latents...");
        let mut c1 = foreign_system_command(&vpy_s);
        c1.current_dir(&repo)
            .arg(base.script("cache_latents"))
            .args(["--dataset_config", &toml_s, "--vae", &vae_s])
            .args(base.latent_cache_args());
        apply_trainer_cache_env(&mut c1, &root, cache_customized);
        if let Some(d) = &device {
            pin_trainer_gpu(&mut c1, d);
        }
        if let Err(e) = run_streamed(c1, "latent cache", &run, &cancel, &pid_slot) {
            end_failed_run(&run, &e, vram_mib);
            return;
        }

        if cancel_requested(&cancel) {
            set_status(&run, "cancelled", "cancelled");
            return;
        }
        // 2) text-encoder cache (fp8 keeps the 4B Qwen TE inside 12 GB)
        set_status(&run, "running", "Step 2/4: Caching text encoder outputs...");
        let mut c2 = foreign_system_command(&vpy_s);
        c2.current_dir(&repo)
            .arg(base.script("cache_text_encoder_outputs"))
            .args(["--dataset_config", &toml_s, "--text_encoder", &te_s, "--batch_size", preset.text_encoder_batch()])
            .args(base.te_cache_args());
        apply_trainer_cache_env(&mut c2, &root, cache_customized);
        if let Some(d) = &device {
            pin_trainer_gpu(&mut c2, d);
        }
        if let Err(e) = run_streamed(c2, "text encoder cache", &run, &cancel, &pid_slot) {
            end_failed_run(&run, &e, vram_mib);
            return;
        }

        if cancel_requested(&cancel) {
            set_status(&run, "cancelled", "cancelled");
            return;
        }
        // 3) the train itself — documented 12 GB combo: fp8 base + block swap
        // + gradient checkpointing + 8-bit optimizer. ComfyUI's model cache
        // would eat the same VRAM the trainer needs — ask it to let go first.
        match &comfy_vram_target {
            Ok(base) => {
                let outcome = crate::commands::process::free_comfyui_memory_at(base);
                if outcome.released() {
                    push_log(&run, "Freed ComfyUI's cached models to make room for training.");
                } else if let Some((target, why)) = outcome.not_responsible() {
                    // Used to be a silent `false`. On a 12 GB card the user is
                    // about to hit CUDA OOM, and "LU could not ask" is the one
                    // sentence that explains it.
                    push_log(
                        &run,
                        &format!("Did not free ComfyUI's VRAM ({target}): {why}"),
                    );
                }
            }
            Err((target, why)) => {
                push_log(&run, &format!("Did not free ComfyUI's VRAM ({target}): {why}"));
            }
        }
        set_status(&run, "running", &format!("Step 3/4: Training ({steps} steps). This runs for a while, the counter follows every step."));
        let steps_s = steps.to_string();
        let out_name = kind.output_name(&lora_name, base);
        let out_dir_s = out_dir.to_string_lossy().to_string();
        let mut c3 = training_command(&vpy_s, &repo, &TrainStep {
            dit: &dit_s,
            vae: &vae_s,
            text_encoder: &te_s,
            dataset: &toml_s,
            steps: &steps_s,
            out_dir: &out_dir_s,
            out_name: &out_name,
            precision,
            preset,
            base,
        });
        apply_trainer_cache_env(&mut c3, &root, cache_customized);
        if let Some(d) = &device {
            pin_trainer_gpu(&mut c3, d);
        }
        if let Err(e) = run_streamed(c3, "training", &run, &cancel, &pid_slot) {
            end_failed_run(&run, &e, vram_mib);
            return;
        }

        if cancel_requested(&cancel) {
            set_status(&run, "cancelled", "cancelled");
            return;
        }
        // 4) convert to the Diffusers key layout ComfyUI loads, straight into
        // the loras dir (musubi's documented `--target other` conversion).
        set_status(&run, "running", if base.converts_for_comfy() {
            "Step 4/4: Converting the LoRA for ComfyUI..."
        } else {
            "Step 4/4: Saving the LoRA to the LoRA folder..."
        });
        let trained = out_dir.join(format!("{out_name}.safetensors"));
        if !trained.exists() {
            set_status(&run, "error", "Training finished but the LoRA file was not written.");
            return;
        }
        let _ = fs::create_dir_all(&loras_dir);
        let final_path = loras_dir.join(format!("{out_name}.safetensors"));
        if base.converts_for_comfy() {
            let mut c4 = foreign_system_command(&vpy_s);
            c4.current_dir(&repo).args([
                "src/musubi_tuner/convert_lora.py",
                "--input", &trained.to_string_lossy(),
                "--output", &final_path.to_string_lossy(),
            ]);
            c4.args(base.convert_args());
            apply_trainer_cache_env(&mut c4, &root, cache_customized);
            if let Some(d) = &device {
                pin_trainer_gpu(&mut c4, d);
            }
            if let Err(e) = run_streamed(c4, "lora convert", &run, &cancel, &pid_slot) {
                end_failed_run(&run, &e, vram_mib);
                return;
            }
        } else if let Err(e) = fs::copy(&trained, &final_path) {
            // FLUX.2 and Krea 2 keep the module names ComfyUI maps itself
            // (`TrainBase::converts_for_comfy`): the file goes over as it is.
            set_status(&run, "error", &format!("could not copy the LoRA into the LoRA folder: {}", os_error::english(&e)));
            return;
        }
        // The set's photos now belong to this file: Edit hands them out as
        // reference images of the character (character_files.rs). A style's
        // pictures are no one's likeness, so they stay out of that.
        if kind == TrainKind::Character {
            crate::commands::character_files::write_training_marker(&set_dir, &final_path);
        }

        set_status(&run, "complete", &kind.finished_line(&format!("{out_name}.safetensors"), &final_path, &trigger));
        info!("character training complete");
    });

    Ok(serde_json::json!({"status": "running"}))
}

#[tauri::command]
pub fn character_training_status(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let run = state.trainer_run.lock().unwrap();
    Ok(serde_json::json!({
        "status": run.status,
        "phase": run.phase,
        // A41: set when the run switched itself to Low VRAM, empty otherwise.
        "notice": run.notice,
        "logs": run.logs.iter().rev().take(30).rev().collect::<Vec<_>>(),
        "step": run.download_progress,
        "totalSteps": run.download_total,
    }))
}

// ASYNC + spawn_blocking: a SYNCHRONOUS Tauri command runs on the MAIN thread.
// The State borrow cannot cross into the blocking pool, so the handle is
// re-resolved there from the AppHandle (same pattern as engine.rs/whisper.rs).
#[tauri::command]
pub async fn cancel_character_training(app: tauri::AppHandle) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        cancel_character_training_blocking(&state)
    })
    .await
    .map_err(|e| format!("cancel_character_training task: {e}"))?
}

/// Kill a live trainer child and its tree.
///
/// Shared with `AppState::shutdown_subprocesses`: the trainer PID lives in
/// AppState like every other long-running child, but shutdown never killed it,
/// so quitting mid-training left an orphaned Python process holding the GPU
/// with no UI left to stop it. The whole tree matters: the train step keeps
/// two persistent data loader workers of its own under it.
pub(crate) fn kill_trainer_tree(pid: u32) {
    // This used to be `taskkill /T /F` on Windows and a bare `kill -9`
    // elsewhere, and both left the worker alive. Measured on the box
    // 2026-08-15: a cancelled run killed `accelerate` and the python directly
    // under it, while the two processes BELOW those kept the card at 100
    // percent for as long as anyone watched. `/T` resolves the tree in one
    // shot and loses whatever hangs under a process it has just killed.
    //
    // The shell tool already solved this: collect the tree with sysinfo and
    // kill the leaves first. One mechanism for both is also one place to fix
    // the next time a child learns to spawn children.
    crate::commands::shell::kill_tree(pid);
}

pub(crate) fn cancel_character_training_blocking(state: &AppState) -> Result<(), String> {
    state.trainer_cancel.store(true, Ordering::SeqCst);
    // Kill the live child directly too: pip and the trainer ignore the flag.
    if let Ok(mut slot) = state.trainer_process.lock() {
        if let Some(pid) = slot.take() {
            kill_trainer_tree(pid);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    // Card names exactly as the probes spell them, round 12. The wheel matrix
    // behind them was read out of the published wheels on 2026-08-30 and lives
    // in torch_wheels.rs; these are only the strings.
    const RX_7900: &str = "AMD Radeon RX 7900 XTX";
    const RX_6700: &str = "AMD Radeon RX 6700 XT";
    const RX_5700: &str = "AMD Radeon RX 5700 XT";
    const AMD_APU: &str = "AMD Radeon(TM) Graphics";

    /// GH #183: a trained LoRA goes into the configured shared `loras`
    /// folder, and a base model downloaded there is found for the next run.
    #[test]
    fn training_reads_and_writes_the_configured_folders() {
        let root = std::env::temp_dir().join(format!("lu-train-183-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let comfy = root.join("ComfyUI");
        let shared = root.join("shared");
        std::fs::create_dir_all(&comfy).unwrap();
        std::fs::create_dir_all(shared.join("vae")).unwrap();
        std::fs::write(shared.join("vae").join("ae.safetensors"), b"x").unwrap();
        // Without a config: the instance folder, as before.
        assert_eq!(super::comfy_loras_dir(&comfy), comfy.join("models").join("loras"));
        std::fs::write(
            comfy.join("extra_model_paths.yaml"),
            format!("s:\n  base_path: '{}'\n  loras: loras\n  vae: vae\n", shared.display()),
        )
        .unwrap();
        assert_eq!(super::comfy_loras_dir(&comfy), shared.join("loras"));
        let trainer_root = root.join("trainer");
        assert_eq!(
            super::resolve_base_file(&trainer_root, Some(&comfy), None, &["ae.safetensors"], "vae"),
            Some(shared.join("vae").join("ae.safetensors")),
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Discord 25.10.2026 (Comfy Desktop): the base files sat in a folder the
    /// running ComfyUI scans and the downloader writes to, outside
    /// `<ComfyUI>/models` and outside any config LU reads. The panel called all
    /// three missing and the download answered "exists" for each.
    #[test]
    fn base_files_in_a_folder_the_running_comfyui_reports_are_found() {
        let root = std::env::temp_dir().join(format!("lu-train-engine-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let comfy = root.join("ComfyUI-Installs").join("ComfyUI").join("ComfyUI");
        let shared = root.join("shared-models");
        std::fs::create_dir_all(comfy.join("models").join("text_encoders")).unwrap();
        std::fs::create_dir_all(shared.join("text_encoders")).unwrap();
        std::fs::write(shared.join("text_encoders").join("qwen_3_4b.safetensors"), b"x").unwrap();
        let trainer_root = root.join("trainer");
        // What LU knew before: nothing in the instance folder, no config.
        assert_eq!(super::resolve_base_file(&trainer_root, Some(&comfy), None, super::TE_CANDIDATES, "text_encoders"), None);
        let engine = crate::commands::comfy_folders::ComfyFolders::parse(&serde_json::json!({
            "text_encoders": [
                comfy.join("models").join("text_encoders").to_string_lossy(),
                shared.join("text_encoders").to_string_lossy(),
            ],
        }));
        assert_eq!(
            super::resolve_base_file(&trainer_root, Some(&comfy), Some(&engine), super::TE_CANDIDATES, "text_encoders"),
            Some(shared.join("text_encoders").join("qwen_3_4b.safetensors")),
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Cancelling a training run has to reach the process that actually holds
    /// the card, not just the launcher.
    ///
    /// The 2.6.5 build failed exactly here: `Cancel` killed `accelerate` and
    /// the python under it, while the two below kept computing. This test
    /// builds the same shape, a parent with a grandchild, and fails if
    /// anything survives. With the old body (`kill -9` on the parent alone,
    /// `taskkill /T` on Windows) it is red.
    #[cfg(unix)]
    #[test]
    fn cancelling_a_run_takes_the_grandchildren_with_it() {
        use std::process::{Command, Stdio};
        let mut child = Command::new("bash")
            .arg("-c")
            .arg("sleep 40 & sleep 40")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn bash");
        let pid = child.id();
        std::thread::sleep(std::time::Duration::from_millis(400));

        let mut sys = sysinfo::System::new();
        sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
        let unten = crate::commands::shell::descendants(pid, &sys);
        assert!(!unten.is_empty(), "bash spawned nothing, the test setup is wrong");

        super::kill_trainer_tree(pid);
        let _ = child.wait();

        let frist = std::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let mut jetzt = sysinfo::System::new();
            jetzt.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
            let am_leben: Vec<u32> = unten
                .iter()
                .copied()
                .filter(|p| jetzt.process(sysinfo::Pid::from_u32(*p)).is_some())
                .collect();
            if am_leben.is_empty() {
                break;
            }
            assert!(
                std::time::Instant::now() < frist,
                "these survived the cancel: {am_leben:?}",
            );
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }

    /// The other half of the same bug: the cancel branch must not wait on the
    /// reader threads. They block in read() on a pipe a surviving grandchild
    /// still holds, so joining there left the run on "running" for good.
    #[test]
    fn the_cancel_branch_does_not_join_the_reader_threads() {
        let src = include_str!("trainer.rs");
        // The reader closure above the wait loop checks the same flag (it
        // drops what the dying child prints), so anchor on the loop itself.
        let warte = &src[src.find("fn run_child(").expect("run_child")..];
        let warte = &warte[warte.find("let exit = loop {").expect("wait loop")..];
        let zweig = warte
            .split("if cancel.load(Ordering::SeqCst) {")
            .nth(1)
            .expect("cancel branch")
            .split("return Err(\"cancelled\".to_string());")
            .next()
            .expect("end of the cancel branch");
        assert!(
            !zweig.contains("h.join()"),
            "the cancel branch waits on the reader threads again",
        );
        assert!(
            zweig.contains("kill_trainer_tree(child.id())"),
            "the cancel branch no longer kills the whole tree",
        );
    }

    #[test]
    fn blackwell_routes_to_cu128_and_older_cards_keep_cu121() {
        use super::torch_index_for_cap;
        assert_eq!(torch_index_for_cap(Some(12))[0], "https://download.pytorch.org/whl/cu128");
        assert_eq!(torch_index_for_cap(Some(13))[0], "https://download.pytorch.org/whl/cu128");
        assert_eq!(torch_index_for_cap(Some(9))[0], "https://download.pytorch.org/whl/cu121");
        assert_eq!(torch_index_for_cap(Some(8))[0], "https://download.pytorch.org/whl/cu121");
        assert_eq!(torch_index_for_cap(None)[0], "https://download.pytorch.org/whl/cu121");
    }

    #[test]
    fn an_amd_box_gets_the_rocm_wheels_on_linux_and_an_honest_no_on_windows() {
        use super::{trainer_torch_plan, TorchPlan};
        // A user: no NVIDIA card, so the old probe answered None
        // and the plan was the same cu121 a machine with no GPU at all gets.
        match trainer_torch_plan(false, None, true, &[RX_7900], "linux") {
            TorchPlan::Wheels { candidates, note } => {
                assert!(
                    candidates.iter().all(|c| c.contains("/rocm")),
                    "an AMD card may only be offered ROCm channels: {candidates:?}",
                );
                assert_eq!(candidates, crate::commands::torch_wheels::ROCM_CHANNELS);
                assert!(note.contains("AMD"), "the log line names the card: {note}");
                // Never sold as proven: the 8 bit optimizer is CUDA only here.
                assert!(note.contains("Honest limit"), "note hides the limit: {note}");
            }
            other => panic!("an AMD card on Linux wants the ROCm wheels, got {other:?}"),
        }
        // Windows and macOS have no ROCm wheel to install at all, so the only
        // honest move is to say so before anything is downloaded.
        for os in ["windows", "macos"] {
            match trainer_torch_plan(false, None, true, &[RX_7900], os) {
                TorchPlan::NoWheels(why) => {
                    assert!(why.contains("Linux only"), "{os}: {why}");
                    assert!(why.contains("ZLUDA"), "{os} answer ignores ZLUDA: {why}");
                    assert!(why.contains("nothing was downloaded"), "{os}: {why}");
                    // It carries its own way out, so the generic wrapper with
                    // the "check your disk" step has to leave it alone.
                    assert!(super::already_explained(&why), "{os} answer gets rewrapped");
                }
                other => panic!("{os} has no ROCm wheel, got {other:?}"),
            }
        }
    }

    // ── Runde 13: the Linux brake reaches the trainer too ─────────────────
    //
    // 3570ce53 held the uncovered AMD families back on the ComfyUI path. The
    // trainer walked the same road with the same map and no brake: RDNA 1 and
    // the RX 6400 to 6750 would have pulled the ROCm wheels, imported torch,
    // enumerated the device, and died at the first kernel. ComfyUI can fall
    // back to the processor there; a LoRA run cannot, so the trainer refuses,
    // which is the answer it already gives on Windows.

    #[test]
    fn a_linux_card_with_no_kernels_is_refused_before_anything_is_downloaded() {
        use super::{trainer_torch_plan, TorchPlan};
        for name in [RX_6700, RX_5700, "AMD Radeon RX 6600 XT", "AMD Radeon RX 6500 XT"] {
            match trainer_torch_plan(false, None, true, &[name], "linux") {
                TorchPlan::NoWheels(why) => {
                    // the measured fact, from torch_wheels and not restated here
                    assert!(why.contains("no official ROCm wheel carries kernels"), "{name}: {why}");
                    assert!(why.contains("invalid device function"), "{name}: {why}");
                    // and the trainer's own consequence, which is not ComfyUI's
                    assert!(why.contains("nothing was downloaded"), "{name}: {why}");
                    assert!(!why.contains("installing the processor build"), "{name}: {why}");
                    // it carries its own way out, so the disk-and-network
                    // wrapper has to leave it alone
                    assert!(super::already_explained(&why), "{name} answer gets rewrapped");
                }
                other => panic!("{name} would die at the first kernel, got {other:?}"),
            }
        }
    }

    #[test]
    fn the_rdna2_workaround_is_named_to_the_trainer_only_where_it_can_work() {
        use super::{trainer_torch_plan, TorchPlan};
        let why = |name: &str| match trainer_torch_plan(false, None, true, &[name], "linux") {
            TorchPlan::NoWheels(w) => w,
            other => panic!("{name}: {other:?}"),
        };
        // gfx1030 kernels ARE in the wheels, so an RDNA 2 card can be pointed
        // at them, and the sentence names the trainer rather than ComfyUI.
        assert!(why(RX_6700).contains("HSA_OVERRIDE_GFX_VERSION=10.3.0"));
        assert!(why(RX_6700).contains("before starting the trainer"));
        assert!(why(RX_6700).contains("LU does not do that for you"));
        // RDNA 1 has no neighbour and must not be sent chasing one.
        assert!(!why(RX_5700).contains("HSA_OVERRIDE"));
    }

    #[test]
    fn negative_control_the_brake_only_catches_the_measured_families() {
        use super::{trainer_torch_plan, TorchPlan};
        // Cards the wheels do carry, and a card whose name says nothing, keep
        // the ROCm channels they had before this commit.
        for name in [RX_7900, "AMD Radeon RX 9070 XT", "AMD Radeon RX 6800 XT", AMD_APU] {
            match trainer_torch_plan(false, None, true, &[name], "linux") {
                TorchPlan::Wheels { candidates, .. } => {
                    assert_eq!(candidates, crate::commands::torch_wheels::ROCM_CHANNELS, "{name}")
                }
                other => panic!("{name} must keep the ROCm wheels, got {other:?}"),
            }
        }
        // A box with an uncovered card AND a covered one trains on the covered
        // one, so the brake must not take the wheels away from it.
        assert!(matches!(
            trainer_torch_plan(false, None, true, &[RX_6700, RX_7900], "linux"),
            TorchPlan::Wheels { .. },
        ));
        // and it is an AMD brake on Linux: an NVIDIA box is untouched
        assert!(matches!(
            trainer_torch_plan(true, Some(8), true, &[RX_6700], "linux"),
            TorchPlan::Wheels { candidates, .. } if candidates[0].contains("/cu"),
        ));
    }

    #[test]
    fn the_windows_refusal_tells_the_truth_of_the_round_12_research() {
        use super::{trainer_torch_plan, TorchPlan};
        let TorchPlan::NoWheels(why) = trainer_torch_plan(false, None, true, &[RX_7900], "windows")
        else {
            panic!("windows still has no trainer wheels for an AMD card");
        };
        // The channel names of 2026-08-19 are gone, and the ones that are named
        // are the ones torch_wheels actually walks.
        assert!(!why.contains("rocm6.2"), "{why}");
        assert!(!why.contains("rocm7.0"), "{why}");
        assert!(why.contains("rocm7.2"), "{why}");
        // The claim that no Windows ROCm PyTorch exists is gone with them, and
        // the reason the trainer still says no is named instead.
        assert!(why.contains("AMD publishes its own Windows ROCm wheels"), "{why}");
        assert!(why.contains("8 bit optimizer"), "{why}");
        // The AMD sentence belongs to Windows and nowhere else.
        let TorchPlan::NoWheels(mac) = trainer_torch_plan(false, None, true, &[RX_7900], "macos")
        else {
            panic!("macos still has no trainer wheels for an AMD card");
        };
        assert!(!mac.contains("Windows ROCm wheels"), "{mac}");
        assert!(mac.contains("Linux only"), "{mac}");
    }

    #[test]
    fn negative_control_every_nvidia_case_plans_exactly_as_before() {
        use super::{torch_index_for_cap, trainer_torch_plan, TorchPlan};
        // The AMD branch is new, the NVIDIA ones must not have moved. Every
        // case has to leave the plan with the index torch_index_for_cap picks
        // on its own, including the machine with no GPU at all.
        for (has_nvidia, cap, has_amd) in [
            (true, Some(12u32), false),
            (true, Some(8), false),
            (true, None, false),
            (false, None, false),
            // A box with both cards trains on the NVIDIA one.
            (true, Some(8), true),
        ] {
            match trainer_torch_plan(has_nvidia, cap, has_amd, &[RX_6700], "windows") {
                TorchPlan::Wheels { candidates, .. } => assert_eq!(
                    candidates,
                    torch_index_for_cap(cap),
                    "nvidia={has_nvidia} cap={cap:?} amd={has_amd} moved channel",
                ),
                other => panic!("nvidia={has_nvidia} cap={cap:?} must install, got {other:?}"),
            }
        }
    }

    #[test]
    fn preflight_names_a_torch_that_cannot_reach_the_amd_card() {
        use super::{preflight_verdict, Preflight};
        // The CUDA wheels the old plan put on a user's box: torch imports,
        // reports no device, and every check passed. The run then walked into
        // step 1 and died there with the training script's own traceback.
        let out = "TORCH_OK 2.3.1+cu121\nCUDA 0\nMUSUBI_OK\n";
        let v = preflight_verdict(true, out, "", Some("AMD"));
        assert_eq!(v, Preflight::GpuUnreachable { vendor: "AMD".into() });
        assert!(v.message().contains("AMD"));
        assert!(v.message().contains("no usable GPU"));
        // A wrong build is exactly what pip has to be forced past.
        assert!(v.needs_torch_reinstall());
        // Negative control: the identical output on a machine that really has
        // no card is a healthy processor only environment and stays Ok.
        assert!(preflight_verdict(true, out, "", None).is_ok());
    }

    #[test]
    fn a_rocm_arch_list_is_not_read_as_cuda_kernel_numbers() {
        use super::{preflight_verdict, Preflight};
        // A ROCm build lists gfx names, not sm names, and a user's RX 9070
        // XT is gfx1201. This is the environment the Linux branch of the plan
        // now creates, so the check has to survive it.
        let rocm = "TORCH_OK 2.9.1+rocm6.4\nCUDA 1\nCAP 12 0\nARCHS gfx1030 gfx1100 gfx1201\nMUSUBI_OK\n";
        assert!(preflight_verdict(true, rocm, "", Some("AMD")).is_ok());
        // What the old expression made of that list: it stripped every non
        // digit and dropped the last one, so gfx1201 came out as 120.
        let old_arch_max = ["gfx1030", "gfx1100", "gfx1201"]
            .iter()
            .filter_map(|a| {
                let d: String = a.chars().filter(char::is_ascii_digit).collect();
                d[..d.len() - 1].parse::<u32>().ok()
            })
            .max();
        assert_eq!(old_arch_max, Some(120), "gfx1201 was read as 120");
        // 120 is not a compute capability, and that is why nobody noticed: it
        // sits so far above every real one that `cap > max` could not fire in
        // either direction. The guard was inert on ROCm rather than wrong out
        // loud, so a genuine ROCm kernel gap goes past it unnamed. Skipping
        // the gfx names is honest about that instead of pretending to check.
        assert!(12 <= old_arch_max.unwrap(), "the comparison could never fire");
        // Positive control: a real CUDA arch list is still read exactly as it
        // was, so the gfx guard did not blunt the check it sits in.
        assert_eq!(
            preflight_verdict(
                true,
                "TORCH_OK 2.3.1+cu121\nCUDA 1\nCAP 12 0\nARCHS sm_90\nMUSUBI_OK\n",
                "",
                Some("NVIDIA"),
            ),
            Preflight::KernelsTooOld { cap: 12, max: 9 },
        );
    }

    #[test]
    fn preflight_fails_loud_when_torch_does_not_import() {
        use super::{preflight_verdict, Preflight};
        let v = preflight_verdict(
            false,
            "",
            "Traceback (most recent call last):\nModuleNotFoundError: No module named 'torch'",
            Some("NVIDIA"),
        );
        assert_eq!(
            v,
            Preflight::TorchBroken("ModuleNotFoundError: No module named 'torch'".into())
        );
        assert!(v.message().contains("No module named 'torch'"));
        assert!(v.needs_torch_reinstall());
    }

    #[test]
    fn preflight_names_the_kernel_gap_on_blackwell_with_cu121() {
        use super::{preflight_verdict, Preflight};
        let out = "TORCH_OK 2.3.1+cu121\nCAP 12 0\nARCHS sm_50 sm_60 sm_70 sm_75 sm_80 sm_86 sm_90\nMUSUBI_OK\n";
        let v = preflight_verdict(true, out, "", Some("NVIDIA"));
        assert_eq!(v, Preflight::KernelsTooOld { cap: 12, max: 9 });
        assert!(v.message().contains("compute capability 12.x"));
        assert!(v.message().contains("no kernels"));
        // The wrong build is already installed, so pip has to be forced.
        assert!(v.needs_torch_reinstall());
    }

    /// The Opus review's lower bound (Nachbesserung 1): a card OLDER than
    /// this build's kernel floor. `preflight_names_the_kernel_gap_on_blackwell_with_cu121`
    /// above is the mirror case; this direction never had a test before.
    #[test]
    fn preflight_names_a_card_below_the_kernel_floor() {
        use super::{preflight_verdict, Preflight};
        // A hypothetical build whose kernels start at sm_70, read against a
        // Maxwell-class card (compute capability 5.0). The concrete melder
        // (Tesla P100, 6.0) is NOT this case -- both real channels carry
        // kernels well below 6.0 -- which is exactly why this stays a
        // synthetic, defensive test rather than a reproduction.
        let out = "TORCH_OK 2.7.0+cu128\nCAP 5 0\nNAME Tesla M40\nARCHS sm_70 sm_75 sm_80 sm_86 sm_90\nMUSUBI_OK\n";
        let v = preflight_verdict(true, out, "", Some("NVIDIA"));
        assert_eq!(
            v,
            Preflight::CardBelowKernelFloor { cap_major: 5, cap_minor: 0, min: 7, name: Some("Tesla M40".to_string()) },
        );
        assert!(v.message().contains("Tesla M40"), "{}", v.message());
        assert!(v.message().contains("5.0"), "{}", v.message());
        assert!(v.message().contains("7.0"), "{}", v.message());
        // No channel trainer_torch_plan picks would fix this: reinstalling is
        // pointless, unlike KernelsTooOld where a newer channel might help.
        assert!(!v.needs_torch_reinstall());
    }

    /// Nachbesserung Runde 2: the pre-download refusal, entirely separate
    /// from `CardBelowKernelFloor` above (that one reads torch's OWN kernel
    /// list, after ~2.5 GB already downloaded; this one reads nvidia-smi
    /// alone, before any of it).
    ///
    /// Nachbesserung Runde 4 (Opus review Runde 3): the floor moved from
    /// bitsandbytes' SM60 to compute capability 8.0. bitsandbytes was never
    /// the real constraint; zimage_utils.py hardcodes bfloat16 in the text
    /// encoder cache step regardless of `--mixed_precision`
    /// (`src/musubi_tuner/zimage/zimage_utils.py:211`), so a card without
    /// bf16 hardware dies there no matter what the optimizer floor allows.
    #[test]
    fn capability_floor_refuses_a_card_without_bf16_hardware() {
        use super::capability_floor_refusal;
        // Maxwell, compute capability 5.0: below the floor by a wide margin.
        let msg = capability_floor_refusal((5, 0), "Tesla M40").expect("below the floor");
        assert!(msg.contains("Tesla M40"), "{msg}");
        assert!(msg.contains("5.0"), "{msg}");
        assert!(msg.contains("8.0"), "names the floor: {msg}");
        assert!(msg.contains("bfloat16"), "names the real reason: {msg}");
        assert!(msg.contains("Cloud mode"), "names the way out: {msg}");
    }

    /// Tesla P100, a user's card: compute capability 6.0. Runde 2 left
    /// this card unrefused (bitsandbytes' own SM60 floor); Runde 3's review
    /// found that wrong, since bf16 is hardcoded in the text encoder cache
    /// step regardless of the optimizer. This is the concrete melder case
    /// the fix protects.
    #[test]
    fn capability_floor_now_refuses_pascal_the_concrete_melder_case() {
        use super::capability_floor_refusal;
        let msg = capability_floor_refusal((6, 0), "Tesla P100").expect("Pascal has no bf16 hardware");
        assert!(msg.contains("Tesla P100"), "{msg}");
        assert!(msg.contains("6.0"), "{msg}");
        assert!(msg.contains("bfloat16"), "{msg}");
    }

    #[test]
    fn capability_floor_clears_ampere_the_proof_box_case() {
        use super::capability_floor_refusal;
        // RTX 3060, our own proof box: compute capability 8.6, above the
        // 8.0 floor.
        assert!(capability_floor_refusal((8, 6), "GeForce RTX 3060").is_none());
        // Exactly the floor clears it too.
        assert!(capability_floor_refusal((8, 0), "Some Ampere Card").is_none());
    }

    #[test]
    fn preflight_catches_the_trainer_package_a_healthy_torch_hides() {
        use super::{preflight_verdict, Preflight};
        // A user: the install died between torch and `pip install -e .`.
        // torch imports, CUDA is fine, and the run still cannot start.
        let out = "TORCH_OK 2.7.0+cu128\nCAP 8 6\nARCHS sm_80 sm_86 sm_90\n";
        let v = preflight_verdict(true, out, "", Some("NVIDIA"));
        assert_eq!(v, Preflight::PackageMissing);
        assert!(v.message().contains("musubi_tuner"));
        // Nothing is wrong with torch here, so it must not be reinstalled.
        assert!(!v.needs_torch_reinstall());
    }

    #[test]
    fn preflight_passes_on_a_matching_build_and_on_cpu_only() {
        use super::preflight_verdict;
        let ok = "TORCH_OK 2.7.0+cu128\nCAP 12 0\nARCHS sm_80 sm_90 sm_100 sm_120 compute_120\nMUSUBI_OK\n";
        assert!(preflight_verdict(true, ok, "", Some("NVIDIA")).is_ok());
        // No card in the machine, so a torch that sees no device is exactly
        // what a healthy processor only environment looks like.
        assert!(preflight_verdict(true, "TORCH_OK 2.3.1\nMUSUBI_OK\n", "", None).is_ok());
    }

    #[test]
    fn negative_control_the_old_verdict_called_the_package_gap_healthy() {
        use super::{preflight_verdict, Preflight};
        // The old rule was "torch imports and the kernels fit, therefore ready".
        // Replayed on a user's environment it says ready; the new one
        // does not. This is the whole of the bug in two lines.
        let out = "TORCH_OK 2.7.0+cu128\nCAP 8 6\nARCHS sm_80 sm_86 sm_90\n";
        let old_rule_says_ready = out.contains("TORCH_OK");
        assert!(old_rule_says_ready);
        assert_ne!(preflight_verdict(true, out, "", Some("NVIDIA")), Preflight::Ok);
    }

    #[test]
    fn the_probe_script_prints_every_marker_the_verdict_reads() {
        use super::TORCH_PREFLIGHT_PY;
        // A marker renamed on one side only would silently turn every run into
        // a repair loop, so the two are pinned against each other here.
        for marker in ["TORCH_OK", "CUDA", "CAP", "ARCHS", "MUSUBI_OK"] {
            assert!(TORCH_PREFLIGHT_PY.contains(marker), "probe never prints {marker}");
        }
        // find_spec, not import: importing pulls the whole training stack.
        assert!(TORCH_PREFLIGHT_PY.contains("find_spec('musubi_tuner')"));
    }

    #[test]
    fn env_is_not_ready_until_the_trainer_package_is_there_too() {
        use super::{musubi_installed, torch_installed};
        use std::fs;
        let root = std::env::temp_dir().join(format!("lu-trainer-musubi-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let sp = root.join("venv").join("Lib").join("site-packages");
        fs::create_dir_all(&sp).unwrap();

        // torch landed, the trainer package did not: counted as ready before.
        let torch = sp.join("torch");
        fs::create_dir_all(&torch).unwrap();
        fs::write(torch.join("version.py"), "__version__ = '2.7.0'").unwrap();
        assert!(torch_installed(&root));
        assert!(!musubi_installed(&root));

        // `pip install -e .` leaves a dist-info plus an __editable__ .pth,
        // never a package directory, so the marker has to accept those.
        fs::create_dir_all(sp.join("musubi_tuner-0.1.0.dist-info")).unwrap();
        assert!(musubi_installed(&root));

        let root2 = std::env::temp_dir().join(format!("lu-trainer-musubi-pth-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root2);
        let sp2 = root2.join("venv").join("lib").join("python3.11").join("site-packages");
        fs::create_dir_all(&sp2).unwrap();
        assert!(!musubi_installed(&root2));
        fs::write(sp2.join("__editable__.musubi_tuner-0.1.0.pth"), "/src").unwrap();
        assert!(musubi_installed(&root2));

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&root2);
    }

    #[test]
    fn a_half_install_is_not_ready_until_torch_lands() {
        use super::torch_installed;
        use std::fs;
        let root = std::env::temp_dir().join(format!("lu-trainer-torch-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);

        // venv exists, torch does not: the case.
        fs::create_dir_all(root.join("venv").join("lib").join("python3.11").join("site-packages")).unwrap();
        assert!(!torch_installed(&root));

        // unix layout
        let unix_torch = root
            .join("venv").join("lib").join("python3.11").join("site-packages").join("torch");
        fs::create_dir_all(&unix_torch).unwrap();
        fs::write(unix_torch.join("version.py"), "__version__ = '2.7.0'").unwrap();
        assert!(torch_installed(&root));

        // windows layout on its own
        let root2 = std::env::temp_dir().join(format!("lu-trainer-torch-win-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root2);
        let win_torch = root2.join("venv").join("Lib").join("site-packages").join("torch");
        fs::create_dir_all(&win_torch).unwrap();
        fs::write(win_torch.join("version.py"), "__version__ = '2.7.0'").unwrap();
        assert!(torch_installed(&root2));

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&root2);
    }

    /// `config.json` is one real file on disk, shared by every test in this
    /// module, and `cargo test` runs them concurrently on one process. Any
    /// test that reads or writes the `trainer_root` key through
    /// `read_config_value`/`write_config_value` takes this lock first, or
    /// two such tests can interleave their reads and writes of the same
    /// file.
    fn config_json_test_guard() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        LOCK.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The environment of a built command, as pairs a test can read.
    fn env_of(cmd: &std::process::Command) -> Vec<(String, Option<String>)> {
        cmd.get_envs()
            .map(|(k, v)| (
                k.to_string_lossy().into_owned(),
                v.map(|v| v.to_string_lossy().into_owned()),
            ))
            .collect()
    }

    #[test]
    fn every_trainer_child_gets_utf8_stdio() {
        let mut cmd = std::process::Command::new("python");
        super::trainer_child_env(&mut cmd);
        let envs = env_of(&cmd);
        assert!(envs.contains(&("PYTHONIOENCODING".into(), Some("utf-8".into()))));
        assert!(envs.contains(&("PYTHONUTF8".into(), Some("1".into()))));
        // GitHub #121: the knob is set on every platform, so it is one code
        // path, readable by a test on any machine. Elsewhere it is what torch
        // does by default anyway.
        assert!(
            envs.contains(&("USE_LIBUV".into(), Some("0".into()))),
            "the libuv knob is gone from the trainer children",
        );
    }

    /// K3, 2026-09-18, nachgebessert nach dem Opus-Review: `pin_trainer_gpu`,
    /// not `trainer_child_env`, is what keeps `torch.cuda.device_count() > 1`
    /// from being true inside a trainer child: the review's finding that a
    /// hardcoded index "0" is neither guaranteed to be the strong card nor
    /// respects the Hardware tab's own picker or a user-set
    /// `CUDA_VISIBLE_DEVICES`.
    #[test]
    fn pin_trainer_gpu_narrows_the_child_to_the_chosen_card() {
        let mut cmd = std::process::Command::new("python");
        let choice = super::TrainerGpuChoice {
            index: 1,
            name: "RTX 3090 Ti".to_string(),
            memory_mib: Some(24564),
            uuid: None,
            source: "the Hardware tab's GPU selection",
        };
        super::pin_trainer_gpu(&mut cmd, &choice);
        let envs = env_of(&cmd);
        assert!(
            envs.contains(&("CUDA_VISIBLE_DEVICES".into(), Some("1".into()))),
            "the chosen card's index is not what the child sees: {envs:?}",
        );
        assert!(
            envs.contains(&("CUDA_DEVICE_ORDER".into(), Some("PCI_BUS_ID".into()))),
            "BLOCKER B2 (Runde 2): without this, CUDA's own FASTEST_FIRST default \
             can pin a different physical card than the index promises: {envs:?}",
        );
    }

    /// GPU-UUID Nachzug (review 2026-09-18 Runde 2, "UUID statt Index"): when
    /// `detect_gpus()` could name the chosen card's uuid, the child must see
    /// THAT, not the bare index -- the whole point being independence from
    /// detection order, which a plain index re-introduces the moment
    /// anything hotplugs or gets renumbered between detection and launch.
    /// `CUDA_DEVICE_ORDER` stays set regardless, as the fallback net.
    #[test]
    fn pin_trainer_gpu_prefers_the_uuid_over_the_index_when_known() {
        let mut cmd = std::process::Command::new("python");
        let choice = super::TrainerGpuChoice {
            index: 1,
            name: "RTX 3090 Ti".to_string(),
            memory_mib: Some(24564),
            uuid: Some("GPU-3eb045fd-0000-0000-0000-000000000000".to_string()),
            source: "the Hardware tab's GPU selection",
        };
        super::pin_trainer_gpu(&mut cmd, &choice);
        let envs = env_of(&cmd);
        assert!(
            envs.contains(&(
                "CUDA_VISIBLE_DEVICES".into(),
                Some("GPU-3eb045fd-0000-0000-0000-000000000000".into())
            )),
            "the uuid form must win over the bare index: {envs:?}",
        );
        assert!(
            envs.contains(&("CUDA_DEVICE_ORDER".into(), Some("PCI_BUS_ID".into()))),
            "CUDA_DEVICE_ORDER must stay set even when a uuid is used: {envs:?}",
        );
    }

    /// Trainer-3.0.1-Folgeauftrag B1: every foreign program trainer.rs starts
    /// (python, pip, winget, the venv it builds) now goes through
    /// `foreign_system_command`, the same AppImage-cleanup adapter the
    /// engine branch introduced for K11/K14. That adapter strips
    /// `LD_LIBRARY_PATH`/`PYTHONHOME`/etc. the moment the `Command` is
    /// built; `pin_trainer_gpu` and `trainer_child_env` run AFTER that, on
    /// the same `Command`. This locks the order in: the trainer-specific
    /// variables have to survive a real AppImage cleanup, not merely avoid
    /// being on the poisoned list by accident.
    ///
    /// Uses the guarded `APPDIR` env mutation `process_util`'s own tests
    /// use, since `std::env` is process-wide and `cargo test` runs this
    /// file's tests concurrently on one binary.
    #[test]
    fn trainer_env_survives_the_appimage_cleanup_the_adapter_runs_first() {
        let _guard = crate::process_util::appimage_env_test_guard();
        std::env::set_var("APPDIR", "/tmp/.mount_LocallieGkad");
        std::env::set_var(
            "LD_LIBRARY_PATH",
            "/tmp/.mount_LocallieGkad/usr/lib:/tmp/.mount_LocallieGkad/usr/lib/x86_64-linux-gnu",
        );
        let mut cmd = super::foreign_system_command("python3");
        super::trainer_child_env(&mut cmd);
        let choice = super::TrainerGpuChoice {
            index: 1,
            name: "RTX 3090 Ti".to_string(),
            memory_mib: Some(24564),
            uuid: None,
            source: "the Hardware tab's GPU selection",
        };
        super::pin_trainer_gpu(&mut cmd, &choice);
        cmd.env("HF_HOME", "/data/lu/trainer/cache/huggingface");
        let envs = env_of(&cmd);
        assert!(
            envs.contains(&("LD_LIBRARY_PATH".into(), None)),
            "the AppImage-poisoned LD_LIBRARY_PATH must actually be gone: {envs:?}",
        );
        assert!(
            envs.contains(&("CUDA_VISIBLE_DEVICES".into(), Some("1".into()))),
            "the GPU pin must survive the adapter's cleanup: {envs:?}",
        );
        assert!(
            envs.contains(&("CUDA_DEVICE_ORDER".into(), Some("PCI_BUS_ID".into()))),
            "CUDA_DEVICE_ORDER must survive the adapter's cleanup: {envs:?}",
        );
        assert!(
            envs.contains(&("PYTHONUTF8".into(), Some("1".into()))),
            "trainer_child_env's variables must survive the adapter's cleanup: {envs:?}",
        );
        assert!(
            envs.contains(&("HF_HOME".into(), Some("/data/lu/trainer/cache/huggingface".into()))),
            "the trainer's own cache variables must survive the adapter's cleanup: {envs:?}",
        );
        std::env::remove_var("APPDIR");
        std::env::remove_var("LD_LIBRARY_PATH");
    }

    // ── B2 (K5 Punkt 13): pip/HF/torch caches follow trainer_root ──────────

    /// The five cache variables, all under the SAME root, none collapsing
    /// onto each other.
    #[test]
    fn every_cache_follows_the_configured_root() {
        let root = Path::new("/mnt/big-drive/musubi");
        let env = super::trainer_cache_env(root);
        assert_eq!(env.len(), 5);
        for (name, path) in &env {
            assert!(
                path.starts_with(root),
                "{name} ({}) is not under the configured trainer_root {}",
                path.display(),
                root.display(),
            );
        }
        let names: Vec<&str> = env.iter().map(|(n, _)| *n).collect();
        assert_eq!(names, ["PIP_CACHE_DIR", "HF_HOME", "HF_XET_CACHE", "TORCH_HOME", "XDG_CACHE_HOME"]);
        let hf_home = &env[1].1;
        let hf_xet = &env[2].1;
        assert!(hf_xet.starts_with(hf_home), "HF_XET_CACHE must live under HF_HOME: {hf_xet:?} / {hf_home:?}");
    }

    /// Negative control: two DIFFERENT roots must not collapse onto the same
    /// cache directory. A function that ignored its argument and always
    /// returned a fixed path would still pass the "under root" check above
    /// for a single root; this catches that.
    #[test]
    fn two_different_roots_get_two_different_cache_trees() {
        let a = super::trainer_cache_env(Path::new("/data/a"));
        let b = super::trainer_cache_env(Path::new("/data/b"));
        for ((_, pa), (_, pb)) in a.iter().zip(b.iter()) {
            assert_ne!(pa, pb, "{pa:?} should differ from {pb:?}");
        }
    }

    /// Migration case: the user DID set a custom `trainer_root`, so the
    /// caches are meant to follow it there. Behavioural test against
    /// `apply_trainer_cache_env` itself (not the real config file), the same
    /// function every real call site calls with `trainer_root_is_customized()`.
    #[test]
    fn a_customized_root_redirects_every_cache_onto_it() {
        let root = Path::new("/mnt/big-drive/musubi");
        let mut cmd = std::process::Command::new("python");
        super::apply_trainer_cache_env(&mut cmd, root, true);
        let envs = env_of(&cmd);
        for (name, path) in super::trainer_cache_env(root) {
            assert!(
                envs.contains(&(name.to_string(), Some(path.to_string_lossy().into_owned()))),
                "{name} must point under the customized root: {envs:?}",
            );
        }
    }

    /// Negative control, the actual point of B2: on the DEFAULT root
    /// (`customized: false`), nothing is set at all. A customer who never
    /// touched the `trainer_root` setting keeps pip/HF/torch pointed at
    /// wherever they already were; setting these variables unconditionally
    /// would silently orphan a multi-GB cache already sitting at the OS
    /// default location and pay for the same downloads a second time.
    #[test]
    fn the_default_root_leaves_every_cache_variable_unset() {
        let root = Path::new("/mnt/big-drive/musubi");
        let mut cmd = std::process::Command::new("python");
        super::apply_trainer_cache_env(&mut cmd, root, false);
        assert_eq!(cmd.get_envs().count(), 0, "the default root must not touch the child's environment at all");
    }

    /// `trainer_root_is_customized` mirrors exactly the check `trainer_root`
    /// itself makes on the same config key: present and non-empty is
    /// customized, missing or blank ("", an explicitly cleared override,
    /// distinct from a missing key, and `trainer_root` itself treats the
    /// two identically, falling through to its default join in both cases)
    /// is the default. Exercised against the REAL `config.json`
    /// `read_config_value`/`write_config_value` read and write (there is no
    /// dependency injection for it in this file), guarded so a run on a
    /// machine that already has a `trainer_root` override set does not lose
    /// it.
    #[test]
    fn trainer_root_is_customized_matches_trainer_roots_own_override_check() {
        let _guard = config_json_test_guard();
        let backup = super::read_config_value("trainer_root");
        super::write_config_value("trainer_root", "");
        assert!(!super::trainer_root_is_customized(), "an explicitly empty override must read as the default, not as customized");
        super::write_config_value("trainer_root", "/mnt/big-drive/musubi");
        assert!(super::trainer_root_is_customized(), "a real override must read as customized");
        match backup {
            Some(value) => super::write_config_value("trainer_root", &value),
            None => {
                // write_config_value has no delete: put back an empty
                // override, which trainer_root_is_customized reads the same
                // way as "the key was never there" (see the doc comment
                // above), so a machine with no prior override is left
                // exactly as it started.
                super::write_config_value("trainer_root", "");
            }
        }
    }

    // ── K5 Nachbesserung (Opus review of `4fda5a0a`, three blockers) ───────

    #[test]
    fn a_leading_tilde_is_never_accepted() {
        assert!(super::starts_with_tilde("~/LU-Trainer"));
        assert!(super::starts_with_tilde("~"));
        assert!(!super::starts_with_tilde("/home/alex/LU-Trainer"), "an absolute path must not be flagged");
        assert!(!super::starts_with_tilde("D:\\LU-Trainer"), "a drive path must not be flagged");
    }

    /// BLOCKER 1: the field's own example must be an absolute path on every
    /// platform, never the tilde Rust does not resolve.
    #[test]
    fn the_example_path_is_absolute_on_every_platform() {
        assert!(!super::example_trainer_path().starts_with('~'), "the example itself must not be the mistake it warns against");
    }

    /// BLOCKER 1, negative control: a leading tilde is refused before
    /// anything is written or created, so the historic bug (a literal folder
    /// named `~`) cannot happen any more.
    #[test]
    fn validate_trainer_root_candidate_rejects_a_leading_tilde() {
        let err = super::validate_trainer_root_candidate("~/LU-Trainer").expect_err("a tilde must be refused");
        assert!(err.contains('~'), "the message must name the actual problem: {err}");
        assert!(!Path::new("~").exists(), "no literal ~ folder must have been created");
    }

    /// BLOCKER 2, negative control: a relative path is refused, not silently
    /// resolved against the process's current directory.
    #[test]
    fn validate_trainer_root_candidate_rejects_a_relative_path() {
        let err = super::validate_trainer_root_candidate("LU-Trainer").expect_err("a relative path must be refused");
        assert!(err.contains("absolute"), "the message must say why: {err}");
    }

    /// BLOCKER 2, the fix itself: an absolute, creatable, writable path is
    /// accepted, the directory exists afterward, and the write probe this
    /// function used to prove writability is cleaned up again.
    #[test]
    fn validate_trainer_root_candidate_accepts_a_real_absolute_folder() {
        let root = std::env::temp_dir().join(format!("lu-trainer-validate-ok-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        // Room is given, not measured: a build machine with a nearly full
        // drive refused this folder for a reason the test is not about.
        let roomy = |_: &Path| Some(u64::MAX);
        let accepted = super::validate_trainer_root_candidate_with(&root.to_string_lossy(), roomy)
            .expect("a real, writable folder must be accepted");
        assert_eq!(accepted, root);
        assert!(root.is_dir(), "the folder must exist after validation");
        assert!(!root.join(".lu-write-check").exists(), "the write probe must be cleaned up, not left behind");
        fs::remove_dir_all(&root).unwrap();
    }

    /// A drive without room is refused before anything is created, so the
    /// rejection leaves no empty folder behind.
    #[test]
    fn validate_trainer_root_candidate_refuses_a_full_drive_and_creates_nothing() {
        let root = std::env::temp_dir().join(format!("lu-trainer-validate-full-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let full = |_: &Path| Some(1024 * 1024 * 1024);
        let err = super::validate_trainer_root_candidate_with(&root.to_string_lossy(), full)
            .expect_err("a drive with 1 GB free must be refused");
        assert!(err.contains("1.0 GB free"), "the message must name the room that is there: {err}");
        assert!(!root.exists(), "a refusal on room must not leave a folder behind");
    }

    /// BLOCKER 2, negative control on the write-then-check order: pointing
    /// the candidate at a path that already exists as a plain FILE (not a
    /// folder) cannot be created as a directory, so validation must fail
    /// instead of silently writing the probe next to an unrelated file.
    #[test]
    fn validate_trainer_root_candidate_rejects_a_path_that_is_already_a_file() {
        let file = std::env::temp_dir().join(format!("lu-trainer-validate-file-{}", std::process::id()));
        fs::write(&file, b"not a folder").unwrap();
        let err = super::validate_trainer_root_candidate(&file.to_string_lossy());
        assert!(err.is_err(), "a path that is already a file must be refused, not treated as an installable folder");
        fs::remove_file(&file).unwrap();
    }

    /// BLOCKER 3, honesty: the suggestion is a sibling of the ComfyUI folder,
    /// never the ComfyUI folder's own subtree, and it is a plain string for a
    /// placeholder, not a value this function ever persists. Uses the
    /// injected form of the drive check (review-teil10.md M1) because this
    /// test asserts what happens when the drives DO differ, and a real
    /// second filesystem is not something a test runner can rely on having.
    ///
    /// The paths are the ones the platform reading this actually has. The
    /// suggestion is built with `Path::join`, so it carries the separator of
    /// the platform it was built on, and a Unix-shaped literal claimed a
    /// mixed `E:/...\LU-Trainer` was wrong when Windows had written the only
    /// correct answer it could.
    #[test]
    fn suggested_trainer_root_proposes_a_sibling_of_comfyui_when_the_drive_really_differs() {
        let (comfy, default_root, expected) = if cfg!(windows) {
            ("E:\\ComfyUI", "C:\\AppData\\musubi", "E:\\LU-Trainer")
        } else {
            ("/mnt/e/ComfyUI", "/mnt/c/AppData/musubi", "/mnt/e/LU-Trainer")
        };
        let suggestion = super::suggested_trainer_root_with(
            Some(Path::new(comfy)),
            Path::new(default_root),
            |_, _| Some(false),
        )
        .expect("a known ComfyUI folder on a different drive must produce a suggestion");
        assert_eq!(suggestion, expected);
    }

    /// Negative control on the separator itself: whatever the suggestion is,
    /// it must be a path this platform can open, not a mixture. A string built
    /// by hand instead of by `Path::join` is what this catches.
    #[test]
    fn the_suggested_root_uses_only_this_platforms_separator() {
        let (comfy, default_root) = if cfg!(windows) {
            ("E:\\ComfyUI", "C:\\AppData\\musubi")
        } else {
            ("/mnt/e/ComfyUI", "/mnt/c/AppData/musubi")
        };
        let suggestion = super::suggested_trainer_root_with(
            Some(Path::new(comfy)),
            Path::new(default_root),
            |_, _| Some(false),
        )
        .expect("a known ComfyUI folder on a different drive must produce a suggestion");
        let foreign = if cfg!(windows) { '/' } else { '\\' };
        assert!(
            !suggestion.contains(foreign),
            "the suggestion mixes separators and cannot be opened as typed: {suggestion}"
        );
    }

    /// M1, the fix itself: a ComfyUI folder that is on the SAME drive as the
    /// default trainer root must not produce a suggestion, because the
    /// caption built from it ("Your model folder is on another drive")
    /// would be false and a fresh install's default target would move for
    /// every customer with a known ComfyUI folder, not only the ones with a
    /// genuinely separate drive. This is the case review-teil10.md M1 named
    /// directly (ComfyUI and app data both on `C:`).
    #[test]
    fn suggested_trainer_root_is_none_when_the_drive_is_the_same() {
        let comfy = Path::new("/mnt/c/ComfyUI");
        let default_root = Path::new("/mnt/c/AppData/musubi");
        assert_eq!(super::suggested_trainer_root_with(Some(comfy), default_root, |_, _| Some(true)), None);
    }

    /// Negative control for the drive check itself: when it cannot be
    /// determined at all, the function must not guess by falling back to
    /// "assume different" (which would reproduce M1) or "assume same"
    /// (which would silently drop a real suggestion). Either wrong fallback
    /// would still pass the two tests above, since those pin `Some(false)`
    /// resp. `Some(true)` directly; this test is the one that catches a
    /// `.unwrap_or(..)` sneaking into the `?` on `same_drive(..)?`.
    #[test]
    fn suggested_trainer_root_is_none_when_the_drive_cannot_be_determined() {
        let comfy = Path::new("/mnt/e/ComfyUI");
        let default_root = Path::new("/mnt/c/AppData/musubi");
        assert_eq!(super::suggested_trainer_root_with(Some(comfy), default_root, |_, _| None), None);
    }

    /// Negative control: no known ComfyUI folder means no suggestion, not a
    /// guess. Goes through the real, non-injected function: `comfy_dir?`
    /// returns before `same_drive` is ever called, so the real platform
    /// drive check plays no part in this case.
    #[test]
    fn suggested_trainer_root_is_none_without_a_known_comfyui_folder() {
        assert_eq!(super::suggested_trainer_root(None, Path::new("/mnt/c/AppData/musubi")), None);
    }

    /// The real, platform-specific `same_drive` end to end: two paths that
    /// genuinely exist on the SAME filesystem (both under the process' own
    /// temp directory) must suppress the suggestion. This is the
    /// "Gleiches-Laufwerk-Fall" review-teil10.md M1 asked for, proven
    /// against actual `stat`/prefix behaviour rather than an injected
    /// closure.
    #[test]
    #[cfg(unix)]
    fn suggested_trainer_root_real_same_drive_check_suppresses_a_same_drive_suggestion() {
        let base = std::env::temp_dir().join(format!("lu-trainer-same-drive-{}", std::process::id()));
        let comfy = base.join("ComfyUI");
        let default_root = base.join("AppData").join("musubi");
        fs::create_dir_all(&comfy).unwrap();
        // `default_root` itself does not need to exist: the walk climbs to
        // the nearest existing ancestor, here `base`, which is on the same
        // device as `comfy` because both are under the same temp directory.
        assert_eq!(super::suggested_trainer_root(Some(&comfy), &default_root), None);
        fs::remove_dir_all(&base).unwrap();
    }

    /// Windows form of the same real, non-injected check: a drive letter is
    /// part of the path text, so both the same-drive and the
    /// different-drive case are real assertions here, no injected closure
    /// needed and no filesystem access required.
    #[test]
    #[cfg(windows)]
    fn suggested_trainer_root_real_same_drive_check_on_windows() {
        let comfy_same = Path::new(r"C:\ComfyUI");
        let default_root = Path::new(r"C:\Users\kunde\AppData\Roaming\lu\musubi");
        assert_eq!(super::suggested_trainer_root(Some(comfy_same), default_root), None);

        let comfy_other = Path::new(r"E:\ComfyUI");
        assert_eq!(
            super::suggested_trainer_root(Some(comfy_other), default_root),
            Some(r"E:\LU-Trainer".to_string())
        );

        // Case must not matter: lowercase drive letter, same drive as above.
        let comfy_lower = Path::new(r"c:\Games\ComfyUI");
        assert_eq!(super::suggested_trainer_root(Some(comfy_lower), default_root), None);

        // A UNC share is a different prefix from a drive letter, even one
        // pointing at the very same physical machine, because there is no
        // portable way to prove otherwise from the path text alone. The
        // ComfyUI folder needs one path segment PAST the share itself
        // (`\\nas\media\ComfyUI`, not `\\nas\ComfyUI`): a bare
        // `\\server\share` is the whole prefix and root together on
        // Windows, so `Path::parent()` on it alone returns `None` and
        // `suggested_trainer_root` would bail out before it ever reaches
        // the drive comparison (Opus review-teil11.md B1).
        let comfy_unc = Path::new(r"\\nas\media\ComfyUI");
        assert_eq!(
            super::suggested_trainer_root(Some(comfy_unc), default_root),
            Some(r"\\nas\media\LU-Trainer".to_string())
        );
    }

    /// K5 point 3: an empty install path is the way back to the default, not
    /// a no-op that keeps whatever `trainer_root` already held. Exercised
    /// against the real config file like the other `trainer_root_is_customized`
    /// test above, since `install_character_trainer` itself needs a live
    /// `AppHandle` this module's tests do not build.
    #[test]
    fn an_empty_install_path_clears_a_previous_override_the_same_way_install_character_trainer_does() {
        let _guard = config_json_test_guard();
        let backup = super::read_config_value("trainer_root");
        super::write_config_value("trainer_root", "/mnt/big-drive/musubi");
        assert!(super::trainer_root_is_customized());
        // This is the exact branch `install_character_trainer` takes for a
        // None/empty `installPath`: reproduced here because that function
        // needs a real `AppHandle`.
        let trimmed = "";
        if trimmed.is_empty() {
            super::write_config_value("trainer_root", "");
        }
        assert!(!super::trainer_root_is_customized(), "an empty submission must reset to the default, not keep the old override");
        match backup {
            Some(value) => super::write_config_value("trainer_root", &value),
            None => super::write_config_value("trainer_root", ""),
        }
    }

    /// Source check that `install_character_trainer` actually validates
    /// before it persists, in that order -- the one thing a behavioural test
    /// against the real function cannot pin down without a live `AppHandle`
    /// and a background thread.
    #[test]
    fn install_character_trainer_validates_before_it_persists() {
        // N3 (Opus review of `3ef38668`): this used to cut a fixed 1800-byte
        // window out of the function body, which would have broken from the
        // wrong cause (an out-of-bounds slice, or a `write_at` that quietly
        // stops matching) the day the function grows or a comment shifts the
        // cut point. Searching the rest of the file after `body_start`
        // instead of a fixed window avoids that: `write_at`'s needle is
        // unique in the whole file (checked via grep), and `validate_at`'s
        // needle also occurs later on, inside this very test and in a
        // comment further down, but both of those sit well after the real
        // call at the top of `install_character_trainer`, so `find` still
        // lands on the production call first, before either later needle
        // can be reached.
        let src = include_str!("trainer.rs");
        let body_start = src.find("pub fn install_character_trainer(").expect("install_character_trainer");
        let body = &src[body_start..];
        let validate_at = body.find("validate_trainer_root_candidate(trimmed)?").expect("validation call");
        let write_at = body.find("write_config_value(\"trainer_root\", &validated").expect("persist call");
        assert!(validate_at < write_at, "the candidate must be validated before it is written to config.json");
    }

    /// N2 (Opus review of `3ef38668`): the check ("already installing?") and
    /// the set ("claim the slot") used to be two separate locks with the
    /// expensive path validation running unlocked in between, so two
    /// concurrent calls could both see an idle status and both go on to
    /// start `provision_trainer_env`. review-teil10.md M2: a hand-copied
    /// reimplementation of the check-and-set here would keep passing even if
    /// tomorrow's edit pulled the real `InstallClaim::try_claim` apart into
    /// two locks again, so this test calls that function directly, the exact
    /// primitive `install_character_trainer` claims the slot through (the
    /// full command still needs a live `AppHandle` this module's tests do
    /// not build, same reason as the two tests above; `try_claim` is the
    /// entire check-and-set, everything after it is unrelated IO).
    ///
    /// Both threads are held at a `Barrier` until they can both attempt the
    /// claim in the same instant, and the "expensive check" is a real sleep
    /// AFTER the slot is claimed and the lock released, so if `try_claim`
    /// were still split into two separate locks (the bug) a second thread
    /// timed to land inside that sleep would see "idle" and wrongly win too.
    /// Repeated many times because a race is a probability, not a fact: one
    /// lucky interleaving proves nothing.
    ///
    /// Negative control run by hand for this review (a temporary variant,
    /// not part of this commit): replacing the single lock here with two
    /// SEPARATE locks, one for the read and one for the write (the exact N2
    /// shape), reproduced double claims across four separate runs of 200
    /// reps each: 4, 5, 6 and 10 double claims out of 200. The real
    /// `InstallClaim::try_claim` version below stayed at 0 double claims out
    /// of 200 every time it was run.
    #[test]
    fn only_one_of_two_concurrent_installs_claims_the_slot() {
        const REPETITIONS: usize = 200;
        for rep in 0..REPETITIONS {
            let install: Arc<Mutex<crate::state::InstallState>> = Arc::new(Mutex::new(crate::state::InstallState::default()));
            let barrier = std::sync::Barrier::new(2);

            let attempt = |install: &Arc<Mutex<crate::state::InstallState>>| -> &'static str {
                barrier.wait();
                match super::InstallClaim::try_claim(install) {
                    None => "already_installing",
                    Some(claim) => {
                        // Stands in for `validate_trainer_root_candidate`'s
                        // real disk IO: long enough that a still-racy
                        // check-and-set would let a second thread's check
                        // land inside this window and see "idle".
                        std::thread::sleep(std::time::Duration::from_millis(5));
                        claim.defuse();
                        "installing"
                    }
                }
            };

            let (a, b) = std::thread::scope(|scope| {
                let t1 = scope.spawn(|| attempt(&install));
                let t2 = scope.spawn(|| attempt(&install));
                (t1.join().unwrap(), t2.join().unwrap())
            });

            let outcomes = [a, b];
            assert_eq!(
                outcomes.iter().filter(|o| **o == "installing").count(),
                1,
                "rep {rep}: exactly one of the two concurrent attempts must claim the slot: got {outcomes:?}"
            );
            assert_eq!(
                outcomes.iter().filter(|o| **o == "already_installing").count(),
                1,
                "rep {rep}: the loser must see already_installing, not a second successful claim: got {outcomes:?}"
            );
        }
    }

    /// N2, negative control: a claim that is dropped WITHOUT `defuse()` (the
    /// shape of a failed `validate_trainer_root_candidate`) must hand the
    /// slot back, not leave it stuck on "installing" forever. Without this,
    /// N2's own fix would trade a rare double-install race for a guaranteed
    /// permanent lockout on the very first rejected path.
    #[test]
    fn a_claim_dropped_without_defusing_releases_the_slot_for_the_next_attempt() {
        let install: Arc<Mutex<crate::state::InstallState>> = Arc::new(Mutex::new(crate::state::InstallState::default()));
        {
            let mut st = install.lock().unwrap();
            st.status = "installing".to_string();
        }
        let claim = super::InstallClaim { install: &install, active: true };
        assert_eq!(install.lock().unwrap().status, "installing", "the claim starts out holding the slot");
        drop(claim); // simulates `validate_trainer_root_candidate(trimmed)?` returning Err

        assert_eq!(install.lock().unwrap().status, "idle", "an undefused claim must reset the slot, not leave it stuck on installing");

        // And a fresh attempt can now claim it, proving the slot is really free.
        let mut st = install.lock().unwrap();
        assert_ne!(st.status, "installing");
        st.status = "installing".to_string();
    }

    /// The priority order the review asked for: the Hardware tab's own pick
    /// wins, then a `CUDA_VISIBLE_DEVICES` already on the process, then the
    /// card with the most memory -- never a bare index 0.
    #[test]
    fn choose_trainer_gpu_prefers_the_hardware_tab_pick() {
        let cards = vec![
            crate::commands::gpu::DetectedGpu {
                index: 0,
                vendor: "nvidia".into(),
                name: "RTX 3050".into(),
                memory_mib: Some(8192),
                source: "nvidia-smi".into(),
                note: None,
                note_severity: None,
                arch: None,
                uuid: None,
                shared_memory_mib: None,
            },
            crate::commands::gpu::DetectedGpu {
                index: 1,
                vendor: "nvidia".into(),
                name: "RTX 3090 Ti".into(),
                memory_mib: Some(24564),
                source: "nvidia-smi".into(),
                note: None,
                note_severity: None,
                arch: None,
                uuid: None,
                shared_memory_mib: None,
            },
        ];
        let selection = crate::commands::gpu::GpuSelection { vendor: "nvidia".into(), indices: vec![1] };
        let choice = super::choose_trainer_gpu(&cards, &selection, None).expect("a card was chosen");
        assert_eq!(choice.index, 1);
        assert_eq!(choice.source, "the Hardware tab's GPU selection");
    }

    /// Without a Hardware-tab pick, a `CUDA_VISIBLE_DEVICES` the user already
    /// set on the process is respected, narrowed to its strongest entry, not
    /// overwritten with a default.
    #[test]
    fn choose_trainer_gpu_respects_an_existing_cuda_visible_devices() {
        let cards = vec![
            crate::commands::gpu::DetectedGpu {
                index: 0,
                vendor: "nvidia".into(),
                name: "Tesla P100 (display)".into(),
                memory_mib: Some(4096),
                source: "nvidia-smi".into(),
                note: None,
                note_severity: None,
                arch: None,
                uuid: None,
                shared_memory_mib: None,
            },
            crate::commands::gpu::DetectedGpu {
                index: 1,
                vendor: "nvidia".into(),
                name: "Tesla P100".into(),
                memory_mib: Some(16384),
                source: "nvidia-smi".into(),
                note: None,
                note_severity: None,
                arch: None,
                uuid: None,
                shared_memory_mib: None,
            },
        ];
        let selection = crate::commands::gpu::GpuSelection::default();
        let choice = super::choose_trainer_gpu(&cards, &selection, Some("1")).expect("a card was chosen");
        assert_eq!(choice.index, 1);
        assert_eq!(choice.source, "the CUDA_VISIBLE_DEVICES already set for this process");
    }

    /// GPU-UUID Nachzug: a user who set `CUDA_VISIBLE_DEVICES` to a
    /// `GPU-<uuid>` themselves (outside LU) is honoured exactly the same as
    /// one who used a plain index -- the uuid form is not a second, unread
    /// spelling.
    #[test]
    fn choose_trainer_gpu_matches_an_existing_cuda_visible_devices_given_as_a_uuid() {
        let cards = vec![
            crate::commands::gpu::DetectedGpu {
                index: 0,
                vendor: "nvidia".into(),
                name: "Tesla P100 (display)".into(),
                memory_mib: Some(4096),
                source: "nvidia-smi".into(),
                note: None,
                note_severity: None,
                arch: None,
                uuid: Some("GPU-aaaa".into()),
                shared_memory_mib: None,
            },
            crate::commands::gpu::DetectedGpu {
                index: 1,
                vendor: "nvidia".into(),
                name: "Tesla P100".into(),
                memory_mib: Some(16384),
                source: "nvidia-smi".into(),
                note: None,
                note_severity: None,
                arch: None,
                uuid: Some("GPU-bbbb".into()),
                shared_memory_mib: None,
            },
        ];
        let selection = crate::commands::gpu::GpuSelection::default();
        let choice = super::choose_trainer_gpu(&cards, &selection, Some("GPU-bbbb")).expect("a card was chosen");
        assert_eq!(choice.index, 1);
        assert_eq!(choice.uuid.as_deref(), Some("GPU-bbbb"));
        assert_eq!(choice.source, "the CUDA_VISIBLE_DEVICES already set for this process");
    }

    /// The normal (no existing env var, no user override) priority also
    /// carries the uuid through, so `pin_trainer_gpu` can prefer it.
    #[test]
    fn choose_trainer_gpu_carries_the_uuid_through_on_the_hardware_tab_pick() {
        let cards = vec![crate::commands::gpu::DetectedGpu {
            index: 0,
            vendor: "nvidia".into(),
            name: "RTX 3060".into(),
            memory_mib: Some(12288),
            source: "nvidia-smi".into(),
            note: None,
            note_severity: None,
            arch: None,
            uuid: Some("GPU-cccc".into()),
            shared_memory_mib: None,
        }];
        let selection = crate::commands::gpu::GpuSelection { vendor: "nvidia".into(), indices: vec![0] };
        let choice = super::choose_trainer_gpu(&cards, &selection, None).expect("a card was chosen");
        assert_eq!(choice.uuid.as_deref(), Some("GPU-cccc"));
    }

    /// Neither a Hardware-tab pick nor an existing env var: the card with the
    /// most memory wins, not index 0. CUDA without `CUDA_DEVICE_ORDER` sorts
    /// fastest-first, which is not the same promise.
    #[test]
    fn choose_trainer_gpu_falls_back_to_the_most_memory_not_index_zero() {
        let cards = vec![
            crate::commands::gpu::DetectedGpu {
                index: 0,
                vendor: "nvidia".into(),
                name: "RTX 3050".into(),
                memory_mib: Some(8192),
                source: "nvidia-smi".into(),
                note: None,
                note_severity: None,
                arch: None,
                uuid: None,
                shared_memory_mib: None,
            },
            crate::commands::gpu::DetectedGpu {
                index: 1,
                vendor: "nvidia".into(),
                name: "RTX 3090 Ti".into(),
                memory_mib: Some(24564),
                source: "nvidia-smi".into(),
                note: None,
                note_severity: None,
                arch: None,
                uuid: None,
                shared_memory_mib: None,
            },
        ];
        let selection = crate::commands::gpu::GpuSelection::default();
        let choice = super::choose_trainer_gpu(&cards, &selection, None).expect("a card was chosen");
        assert_eq!(choice.index, 1, "index 0 was chosen instead of the card with more memory");
        assert_eq!(choice.source, "the card with the most memory");
    }

    /// Positive control, path 1 of 2: the setup's own smoke test. It runs
    /// `python -c "import torch ..."` outside run_child, so its environment is
    /// its own and has to carry the same knob.
    #[test]
    fn the_setup_smoke_test_carries_the_libuv_knob() {
        let src = include_str!("trainer.rs");
        let probe = &src[src.find("fn probe_trainer_env(").expect("probe")..];
        let probe = &probe[..probe.find("/// The four install steps").expect("end of probe")];
        assert!(
            probe.contains("trainer_child_env(&mut probe)"),
            "the smoke test builds its child without the trainer environment",
        );
        assert!(probe.contains("TORCH_PREFLIGHT_PY"), "the smoke test still imports torch");
        // And the function it calls really sets it (the assertion above only
        // proves the call).
        let mut cmd = std::process::Command::new("python");
        super::trainer_child_env(&mut cmd);
        assert!(env_of(&cmd).contains(&("USE_LIBUV".into(), Some("0".into()))));
    }

    /// Positive control, path 2 of 2: the training run. The command is built
    /// here exactly as the run builds it, then handed the environment
    /// `run_child` gives every child it spawns.
    #[test]
    fn the_training_child_carries_the_libuv_knob() {
        let mut cmd = super::training_command(
            "/tmp/venv/bin/python",
            std::path::Path::new("/tmp/musubi-tuner"),
            &super::TrainStep {
                dit: "/m/dit.safetensors",
                vae: "/m/ae.safetensors",
                text_encoder: "/m/qwen.safetensors",
                dataset: "/t/set.toml",
                steps: "400",
                out_dir: "/t/out",
                out_name: "char_dave_zimage",
                precision: super::train_precision_for_capability(Some((8, 9))),
                preset: super::TrainPreset::Standard,
                base: super::TrainBase::ZImage,
            },
        );
        super::trainer_child_env(&mut cmd);
        let envs = env_of(&cmd);
        assert!(
            envs.contains(&("USE_LIBUV".into(), Some("0".into()))),
            "the training child lost the libuv knob",
        );
        assert!(
            envs.contains(&("OMP_NUM_THREADS".into(), Some("1".into()))),
            "the one thread the launcher used to set is gone",
        );
    }

    /// The root of GitHub #121: a second card used to turn `accelerate launch`
    /// into torch's elastic launcher, whose rendezvous store never reads
    /// USE_LIBUV. The train step runs the script itself now.
    #[test]
    fn the_training_step_runs_the_script_not_a_distributed_launcher() {
        let cmd = super::training_command(
            "/tmp/venv/bin/python",
            std::path::Path::new("/tmp/musubi-tuner"),
            &super::TrainStep {
                dit: "/m/dit.safetensors",
                vae: "/m/ae.safetensors",
                text_encoder: "/m/qwen.safetensors",
                dataset: "/t/set.toml",
                steps: "400",
                out_dir: "/t/out",
                out_name: "char_dave_zimage",
                precision: super::train_precision_for_capability(Some((8, 9))),
                preset: super::TrainPreset::Standard,
                base: super::TrainBase::ZImage,
            },
        );
        assert_eq!(
            cmd.get_program().to_string_lossy(),
            "/tmp/venv/bin/python",
            "the train step must run the venv's python, like steps 1, 2 and 4",
        );
        let args: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(args.first().map(String::as_str), Some("src/musubi_tuner/zimage_train_network.py"));
        assert!(!args.iter().any(|a| a == "launch"), "the launcher is back: {args:?}");
        assert!(
            !args.iter().any(|a| a == "--num_cpu_threads_per_process"),
            "a launcher flag survived into the script's own arguments",
        );
        // The recipe itself is unchanged, and the script still gets the
        // precision the launcher used to be told about as well.
        for flag in ["--fp8_base", "--fp8_scaled", "--blocks_to_swap", "--gradient_checkpointing", "--mixed_precision"] {
            assert!(args.iter().any(|a| a == flag), "{flag} is missing from the recipe");
        }
        assert_eq!(args.iter().filter(|a| *a == "--mixed_precision").count(), 1);
        let src = include_str!("trainer.rs");
        let code = &src[..src.find("#[cfg(test)]").expect("tests start")];
        assert!(
            !code.contains("accelerate.exe") && !code.contains("\"launch\""),
            "the accelerate launcher is back in the production code",
        );
    }

    // ── Nachbesserung 1 (Runde 4 corrected again): bf16 is not optional for
    // this model, so it is no longer part of what this function decides ──
    // Runde 2 had bf16 fall back to fp16 below compute capability 8.0. Runde
    // 3's Opus review found that fp16 was never a real rescue: zimage_utils.py
    // hardcodes bfloat16 in the text encoder cache step regardless of
    // `--mixed_precision` (see the doc comment on TrainPrecision), so a card
    // that cannot do bf16 dies there anyway. `capability_floor_refusal` now
    // refuses such a card before this function is ever called with its
    // capability, which makes the old fp16 branch dead code: deleted.

    #[test]
    fn train_precision_gives_any_measured_card_the_full_bf16_recipe() {
        use super::train_precision_for_capability;
        // Every one of these has already cleared capability_floor_refusal's
        // 8.0 floor in practice; the function no longer branches on the
        // exact number, only on whether one was measured at all.
        for cap in [(8, 0), (8, 6), (8, 9), (9, 0), (12, 0)] {
            let p = train_precision_for_capability(Some(cap));
            assert_eq!(p.mixed_precision, "bf16", "{cap:?}");
            assert_eq!(p.save_precision, "bf16", "{cap:?}");
            assert!(p.fp8, "{cap:?}");
            assert_eq!(p.optimizer_type, "adamw8bit", "{cap:?}");
        }
    }

    #[test]
    fn train_precision_with_no_measured_capability_stays_conservative() {
        use super::train_precision_for_capability;
        let unknown = train_precision_for_capability(None);
        assert_eq!(unknown.mixed_precision, "fp16");
        assert!(!unknown.fp8, "an unmeasured card gets the fully conservative recipe, fp8 included");
        assert_eq!(unknown.optimizer_type, "AdamW");
    }

    /// Positive control: a user's Tesla P100 (compute capability 6.0)
    /// must never reach `training_command` at all any more; it is refused
    /// by `capability_floor_refusal` before the trainer environment is even
    /// installed. See `capability_floor_now_refuses_pascal_the_concrete_melder_case`.
    #[test]
    fn pascal_is_refused_before_training_command_is_ever_built() {
        use super::capability_floor_refusal;
        assert!(
            capability_floor_refusal((6, 0), "Tesla P100").is_some(),
            "a card this function would have to build fp16 for must be refused first",
        );
    }

    #[test]
    fn the_training_command_keeps_fp8_on_an_ampere_card() {
        let cmd = super::training_command(
            "/tmp/venv/bin/python",
            std::path::Path::new("/tmp/musubi-tuner"),
            &super::TrainStep {
                dit: "/m/dit.safetensors",
                vae: "/m/ae.safetensors",
                text_encoder: "/m/qwen.safetensors",
                dataset: "/t/set.toml",
                steps: "400",
                out_dir: "/t/out",
                out_name: "char_dave_zimage",
                precision: super::train_precision_for_capability(Some((8, 6))),
                preset: super::TrainPreset::Standard,
                base: super::TrainBase::ZImage,
            },
        );
        let args: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert!(args.iter().any(|a| a == "--fp8_base"), "the 3060 proof box needs fp8 to fit in 12 GB: {args:?}");
        assert!(args.iter().any(|a| a == "--fp8_scaled"), "{args:?}");
    }

    #[test]
    fn a_second_photo_never_overwrites_the_first() {
        use super::free_stem;
        use std::fs;
        let dir = std::env::temp_dir().join(format!("lu-trainer-stem-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // "foto (1).png" and "foto [1].png" both sanitise to the same stem.
        let first = free_stem(&dir, "foto__1_", "png", b"AAAA");
        assert_eq!(first, "foto__1_");
        fs::write(dir.join(format!("{first}.png")), b"AAAA").unwrap();
        fs::write(dir.join(format!("{first}.txt")), "caption one").unwrap();

        let second = free_stem(&dir, "foto__1_", "png", b"BBBB");
        assert_ne!(second, first, "a different photo must not reuse the stem");

        // The caption sidecar collides too, even with a different extension.
        let third = free_stem(&dir, "foto__1_", "jpg", b"CCCC");
        assert_ne!(third, first);

        // Re-staging the SAME bytes keeps the stem — no duplicate on re-upload.
        let again = free_stem(&dir, "foto__1_", "png", b"AAAA");
        assert_eq!(again, first);

        let _ = fs::remove_dir_all(&dir);
    }

    use super::*;

    #[test]
    fn step_counter_parses_tqdm_lines() {
        assert_eq!(parse_step_counter("steps:  8%|▊| 123/1600 [02:10<26:04]"), Some((123, 1600)));
        assert_eq!(parse_step_counter("steps:   9%|▉         | 35/400 [06:34<1:08:38, 11.28s/it]"), Some((35, 400)));
        assert_eq!(parse_step_counter("no counter here"), None);
        // version-ish fragments with tiny totals are ignored
        assert_eq!(parse_step_counter("steps: python 3/4 things"), None);
    }

    #[test]
    fn only_the_training_bar_moves_the_step_counter() {
        // The DiT loader draws its own tqdm bar right before training starts
        // (521 tensors on the box, 06.09.2026); for three minutes the meter
        // counted it up to 521/521 against a 400-step run. Epoch lines carry
        // a total of their own as well.
        assert_eq!(parse_step_counter("41/521 [00:10<02:00, 4.0it/s]"), None);
        assert_eq!(parse_step_counter("Loading: 100%|██████████| 521/521 [02:10<00:00]"), None);
        assert_eq!(parse_step_counter("epoch 1/16"), None);
    }

    #[test]
    fn sanitize_component_strips_path_syntax() {
        assert_eq!(sanitize_component("../../evil"), "evil");
        assert_eq!(sanitize_component("my char!"), "my_char");
        assert_eq!(sanitize_component("lumi"), "lumi");
    }
}

#[cfg(test)]
mod shutdown_tests {
    /// Quitting during a training run used to leave the trainer alive: the PID
    /// is in AppState like every other long-running child, but
    /// shutdown_subprocesses skipped it. This asserts the wiring exists — the
    /// kill itself is an OS call, so what is checkable here is that shutdown
    /// reaches for the trainer slot at all, and that the slot is emptied so a
    /// second pass cannot re-kill a recycled PID.
    #[test]
    fn shutdown_takes_the_trainer_pid_and_clears_the_slot() {
        let slot: std::sync::Mutex<Option<u32>> = std::sync::Mutex::new(Some(4242));

        // What state.rs does, in the same order.
        let taken = { slot.lock().unwrap().take() };

        assert_eq!(taken, Some(4242), "shutdown must pick the trainer pid up");
        assert!(
            slot.lock().unwrap().is_none(),
            "the slot must be empty afterwards so a later pass cannot kill a recycled pid",
        );
    }

    // ── a venv that is present but dead (review 2026-08-14) ─────────────────
    //
    // Windows user upgrades Python 3.11 to 3.13 and uninstalls the old one.
    // `venv\Scripts\python.exe` is a real copied binary, so it is still there
    // and still passes exists(), but it aborts during interpreter init because
    // pyvenv.cfg names a home that is gone. The old step 2 asked only about
    // presence, so the repair kept the dead venv and drove the two pip steps
    // with it, and the run died as "torch install failed (exit 103)". It could
    // never recover: start_character_training refuses to reach the repair
    // unless that same file exists, so on the repair path the old guard was
    // false every single time, and the Set up button stays hidden because the
    // status probe counts files too.

    #[test]
    fn a_venv_whose_python_no_longer_starts_gets_rebuilt() {
        use super::{venv_action, venv_create_args, VenvAction};
        assert_eq!(venv_action(true, None, true), VenvAction::Rebuild);
        // A rebuild must clear: the old site-packages belongs to an
        // interpreter that no longer exists, and pip would repair on top of it.
        assert_eq!(venv_create_args(VenvAction::Rebuild), ["-m", "venv", "--clear"]);
    }

    #[test]
    fn a_working_venv_is_kept_and_a_missing_one_is_created() {
        use super::{venv_action, venv_create_args, VenvAction};
        assert_eq!(venv_action(true, Some("3.11.7"), true), VenvAction::Keep);
        assert_eq!(venv_action(false, None, true), VenvAction::Create);
        // POSIX: venv/bin/python is a symlink, so a dead base already shows up
        // as absent. That is why this only ever bit Windows.
        assert_eq!(venv_action(false, Some("3.12.1"), true), VenvAction::Create);
        assert_eq!(venv_create_args(VenvAction::Create), ["-m", "venv"]);
        assert_eq!(venv_create_args(VenvAction::Keep), ["-m", "venv"]);
    }

    // ── ticket 0004: the venv from the wrong Python ─────────
    //
    // His machine has Python 3.14.6 and nothing older. LU used it for the
    // venv, torch from cu128 installed fine, and step 4 died on "Package
    // 'musubi-tuner' requires a different Python: 3.14.6 not in
    // '<3.13,>=3.10'", which 2.6.7 reported as "check that you are online".
    // On the next attempt the venv was there and ran, so step 2 kept it, and
    // the same wall came back on every update since August.

    #[test]
    fn a_venv_from_a_python_the_trainer_cannot_use_is_rebuilt_not_kept() {
        use super::{venv_action, VenvAction};
        assert_eq!(venv_action(true, Some("3.14.6"), true), VenvAction::Rebuild, "a user's venv");
        assert_eq!(venv_action(true, Some("3.13.5"), true), VenvAction::Rebuild, "the box's newest Python");
        assert_eq!(venv_action(true, Some("3.9.13"), true), VenvAction::Rebuild, "too old is as wrong as too new");
        for v in ["3.10.6", "3.11.7", "3.12.1"] {
            assert_eq!(venv_action(true, Some(v), true), VenvAction::Keep, "{v}");
        }
    }

    /// K4, nachgebessert nach dem Opus-Review: before this, `arch_ok` did not
    /// exist and a venv built from a 32-bit or ARM64 Python 3.11 -- a version
    /// `trainer_supports_python` accepts -- always read Keep on this Keep
    /// path, so "delete the 3.11 environment" (a user was told this) had
    /// nothing to do here: the NEXT setup run rebuilt with the same bad
    /// interpreter, because nothing on the Keep path ever asked its
    /// architecture.
    #[test]
    fn a_venv_from_the_wrong_architecture_is_rebuilt_even_with_a_good_version() {
        use super::{venv_action, VenvAction};
        assert_eq!(
            venv_action(true, Some("3.11.7"), false),
            VenvAction::Rebuild,
            "a right-looking version must not save a wrong-architecture venv",
        );
        assert_eq!(venv_action(true, Some("3.11.7"), true), VenvAction::Keep);
    }

    #[test]
    fn the_trainer_range_is_the_one_musubi_and_the_cu121_index_agree_on() {
        use super::trainer_supports_python;
        assert!(trainer_supports_python("3.10.0"));
        assert!(trainer_supports_python("3.12.11"));
        assert!(!trainer_supports_python("3.13.0"));
        assert!(!trainer_supports_python("3.14.6"));
        assert!(!trainer_supports_python("3.9.99"));
        assert!(!trainer_supports_python("4.0.0"));
        assert!(!trainer_supports_python("Python 3.11"), "not a version, not a match");
        assert!(!trainer_supports_python(""));
    }

    #[test]
    fn the_setup_keeps_lus_python_when_it_fits_and_otherwise_takes_the_newest_that_does() {
        use super::choose_trainer_python;
        let pair = |p: &str, v: &str| (p.to_string(), v.to_string());
        // LU's default fits: kept, even though a newer supported one exists,
        // so a working venv is never rebuilt because a Python appeared.
        let got = choose_trainer_python(&[pair("C:\\py311", "3.11.7"), pair("C:\\py312", "3.12.1")]);
        assert_eq!(got, Some(pair("C:\\py311", "3.11.7")));
        // A user: the default is 3.14, and there is a 3.10 and a 3.12
        // further down the list. The newest that fits wins.
        let got = choose_trainer_python(&[
            pair("C:\\py314", "3.14.6"),
            pair("C:\\py310", "3.10.6"),
            pair("C:\\py312", "3.12.1"),
            pair("C:\\py313", "3.13.5"),
        ]);
        assert_eq!(got, Some(pair("C:\\py312", "3.12.1")));
        // Only 3.14: nothing fits, and the caller has to say so or install one.
        assert_eq!(choose_trainer_python(&[pair("C:\\py314", "3.14.6")]), None);
        assert_eq!(choose_trainer_python(&[]), None);
    }

    #[test]
    fn when_no_python_fits_the_message_names_what_is_there_and_where_to_get_one() {
        use super::{install_failed_message, no_trainer_python_message, repair_aborted_message, Preflight};
        let found = vec![("C:\\Python314\\python.exe".to_string(), "3.14.6".to_string())];
        let win = no_trainer_python_message(&found, "windows");
        assert!(win.contains("3.10, 3.11 or 3.12"), "{win}");
        assert!(win.contains("has Python 3.14.6"), "{win}");
        // K4: the path is what tells two same-version Pythons apart.
        assert!(win.contains("at C:\\Python314\\python.exe"), "{win}");
        assert!(win.contains("python.org/downloads/windows"), "{win}");
        // Since 3.0.7 LU sets up its own Python instead of running winget;
        // this sentence is only reached where it has none for the system.
        assert!(!win.contains("winget"), "{win}");
        assert!(win.contains("Set up trainer"), "{win}");
        // Settings > Install Python short-circuits as soon as ANY Python exists,
        // which on this machine is the one that cannot help.
        assert!(!win.contains("Settings"), "{win}");
        let linux = no_trainer_python_message(&found, "linux");
        assert!(linux.contains("package manager") && !linux.contains("python.org"), "{linux}");
        let mac = no_trainer_python_message(&found, "macos");
        assert!(mac.contains("brew install python@3.12"), "{mac}");
        let none = no_trainer_python_message(&[], "windows");
        assert!(none.contains("no Python that starts"), "{none}");
        // It carries its own way out, so neither wrapper may bury it.
        assert_eq!(install_failed_message(&win), win);
        assert_eq!(repair_aborted_message(&Preflight::TorchBroken("x".into()), &win), win);
    }

    #[test]
    fn sockenmonsters_pip_line_is_named_as_a_python_version_problem_not_a_network_one() {
        use super::install_failed_message;
        let msg = install_failed_message(
            "musubi install failed (exit Some(1)).\nERROR: Package 'musubi-tuner' requires a different Python: 3.14.6 not in '<3.13,>=3.10'",
        );
        assert!(msg.contains("3.10, 3.11 or 3.12"), "{msg}");
        assert!(msg.contains("Set up trainer"), "{msg}");
        assert!(!msg.contains("Check that you are online"), "still the 2.6.7 sentence: {msg}");
    }

    /// The probe directory is per-process now (`test_dir` puts the pid and the
    /// thread id in the name and sweeps up on `Drop`). It used to be the FIXED
    /// `<temp>/lu-trainer-venv-probe/python-not-an-interpreter`, deleted at the
    /// end of the test — so a concurrent copy of this binary removed the file
    /// between this copy's `write` and its `exists`. Measured on 01.09.2026
    /// under six concurrent copies of the suite, ten rounds: 1 of 60 runs, and
    /// the message it failed with — "the file is there, which is all the old
    /// check asked" — pointed at the production code rather than at the
    /// fixture.
    #[test]
    fn presence_alone_never_counts_as_a_working_interpreter() {
        let dir = crate::os_paths::test_dir("trainer-venv-probe");
        let fake = dir.join("python-not-an-interpreter");
        std::fs::write(&fake, b"pyvenv.cfg points at a home that is gone").unwrap();
        assert!(fake.exists(), "the file is there, which is all the old check asked");
        assert!(super::trainer_python_probe(&fake.to_string_lossy()).is_err(), "but it does not run, which is the question");
        assert!(super::trainer_python_probe(&dir.join("nothing-here").to_string_lossy()).is_err());
    }

    #[test]
    fn step_two_asks_whether_the_venv_runs_not_whether_it_exists() {
        // Same guard as the state.rs one below: the whole fix is which
        // question step 2 asks, and a revert to exists() would pass every
        // other test in this file.
        let src = include_str!("trainer.rs");
        let step2 = &src[src.find("    // 2) venv").expect("step 2 marker")..];
        let step2 = &step2[..step2.find("// 3) torch").expect("step 3 marker")];
        assert!(
            step2.contains("venv_action(exists, venv_version.as_deref(), venv_arch_ok)"),
            "step 2 must decide with venv_action on the venv's version, not with a bare exists()",
        );
        assert!(
            !step2.contains("if !venv_python(root).exists()"),
            "the presence-only guard is back",
        );
        assert!(
            step2.contains("venv_create_args(action)"),
            "a rebuild has to pass --clear, which only venv_create_args does",
        );
    }

    // ── a dead end has to name the way out (review 2026-08-14) ──────────────
    //
    // The repair fails a second time on an offline machine or a full disk.
    // Preflight::message() was rewritten as a pure diagnosis, and the
    // instruction the pre-A2 text carried ("Run the trainer install again from
    // Character Studio") was not replaced anywhere, so the customer was left
    // with a verdict and a pip log tail. Worse, the readiness probe is a
    // file-presence check: a torch that is on disk but will not import still
    // counts as ready, so the Set up button was not even on screen.

    #[test]
    fn the_terminal_message_says_what_to_do_next() {
        use super::{repair_failed_message, Preflight};
        let msg = repair_failed_message(
            &Preflight::TorchBroken("No module named 'torch'".into()),
            "pip install torch | connection reset",
        );
        assert!(msg.contains("PyTorch is missing or broken"), "keeps the diagnosis");
        assert!(msg.contains("The automatic repair did not fix it."), "says it already tried");
        assert!(msg.contains("Set up trainer"), "names the button, verbatim as the UI labels it");
        assert!(msg.contains("online") && msg.contains("room"), "names the two usual blockers");
        assert!(msg.ends_with("Last steps: pip install torch | connection reset"), "log tail last");
    }

    /// The repair that never finished used to hand the customer the raw process
    /// error. Measured on the box on 2026-08-15: twelve `Moving to ...` lines
    /// from pip's rollback, and the one sentence that said why somewhere above
    /// them, off the top of the status line.
    #[test]
    fn a_repair_that_stopped_early_names_the_cause_instead_of_quoting_pip() {
        use super::{repair_aborted_message, Preflight};
        let mut roh = String::from("torch install failed (exit Some(1)).\n");
        roh.push_str("ERROR: Could not install packages due to an OSError: [Errno 28] No space left on device\n");
        for i in 0..12 {
            roh.push_str(&format!(
                "Moving to c:\\users\\alice\\musubi\\venv\\lib\\site-packages\\torch\\lib\\part{i}.dll\n"
            ));
        }
        let msg = repair_aborted_message(&Preflight::TorchBroken("No module named 'torch'".into()), &roh);

        assert!(!msg.contains("Moving to"), "pip rollback noise is still in the message: {msg}");
        assert!(msg.contains("The automatic repair stopped before it finished."), "{msg}");
        assert!(msg.contains("Set up trainer"), "names no button: {msg}");
        assert!(
            msg.contains("ran out of room") && msg.contains("7 GB"),
            "the disk case is not named with a real number: {msg}",
        );
        assert!(
            !msg.contains("about 3 GB"),
            "still promises the environment fits in 3 GB, which a torch reinstall does not: {msg}",
        );
    }

    /// Same disk case on the other two paths into the same dead end.
    #[test]
    fn a_full_drive_is_named_on_every_path_into_the_dead_end() {
        use super::{install_failed_message, repair_failed_message, Preflight};
        let voll = "ERROR: Could not install packages due to an OSError: [Errno 28] No space left on device";
        for msg in [
            install_failed_message(voll),
            repair_failed_message(&Preflight::PackageMissing, voll),
        ] {
            assert!(msg.contains("ran out of room"), "{msg}");
            assert!(msg.contains("Set up trainer"), "{msg}");
        }
        // And a failure that is not about the disk keeps the usual two.
        let netz = install_failed_message("ERROR: connection reset by peer");
        assert!(netz.contains("online") && netz.contains("room"), "{netz}");
        assert!(!netz.contains("ran out of room"), "{netz}");
    }

    /// One error already carries its own way out, and it points at a different
    /// button. Wrapping it would bury that and quote it back as a log tail.
    #[test]
    fn an_error_that_already_names_its_button_is_left_alone() {
        use super::{install_failed_message, no_trainer_python_message, repair_aborted_message, Preflight};
        let eigen = no_trainer_python_message(&[("C:\\Python314\\python.exe".to_string(), "3.14.6".to_string())], "windows");
        assert_eq!(install_failed_message(&eigen), eigen);
        assert_eq!(
            repair_aborted_message(&Preflight::TorchBroken("x".into()), &eigen),
            eigen,
        );
    }

    /// Befund B: after a repair that stopped early the environment is broken,
    /// but `envReady` folds in `trainer_env_broken` only, and nothing set it on
    /// this branch. So the app called the environment healthy and the button
    /// the message points at was not on screen.
    #[test]
    fn a_repair_that_stopped_early_also_reports_the_environment_as_not_ready() {
        let src = include_str!("trainer.rs");
        let zweig = src
            .split("if let Err(e) = provision_trainer_env(")
            .nth(1)
            .expect("the repair call")
            .split("let after = probe_env(")
            .next()
            .expect("end of the repair branch");
        assert!(
            zweig.contains("env_broken.store(true, Ordering::SeqCst)"),
            "a repair that stopped early leaves envReady true",
        );
        assert!(
            zweig.contains("repair_aborted_message"),
            "the raw process error goes into the status line again",
        );
        // The Set up button path has the same two halves.
        let knopf = src
            .split("match provision_trainer_env(&root, &python_bin, false,")
            .nth(1)
            .expect("the install call")
            .split("Ok(serde_json::json!")
            .next()
            .expect("end of the install thread");
        assert!(knopf.contains("env_broken.store(true, Ordering::SeqCst)"), "{knopf}");
        assert!(knopf.contains("install_failed_message"), "{knopf}");
    }

    // ── A2 stage one: the setup step told everyone to check the network ────
    //
    // A user (Discord #general, 2026-08-27), confirmed by a user
    // and by a user in GH #121 on 2026-08-29: "Setting up the trainer
    // environment failed. Check that you are online" while online, with the
    // firewall off. Every failure class ended in that one sentence, because
    // there was only one sentence.

    #[test]
    fn a_missing_visual_cpp_runtime_does_not_send_the_customer_to_the_router() {
        use super::install_failed_message;
        let log = "torch install failed (exit Some(1)).\nImportError: VCOMP140.DLL was not found";
        let msg = install_failed_message(log);
        assert!(msg.contains("Set up trainer"), "no button: {msg}");
        assert!(!msg.contains("Check that you are online"), "still blames the network: {msg}");
        if cfg!(target_os = "windows") {
            assert!(msg.contains("Visual C++"), "the real cause is unnamed: {msg}");
            assert!(msg.contains("latest-supported-vc-redist"), "no way to get it: {msg}");
        } else {
            assert!(msg.contains("package manager"), "{msg}");
        }
    }

    #[test]
    fn the_visual_cpp_advice_is_only_given_where_it_exists() {
        // Negative control for the platform split: sending a Linux user to
        // microsoft.com is the same class of mistake as sending an online user
        // to their router. Both texts compile everywhere, so a Mac tests both.
        use super::next_step_for_log;
        let dll = "ImportError: VCOMP140.DLL was not found";
        let win = next_step_for_log(dll, "FALLBACK", "windows");
        let linux = next_step_for_log(dll, "FALLBACK", "linux");
        assert!(win.contains("Visual C++") && win.contains("vc-redist"), "{win}");
        assert!(!linux.contains("Visual C++"), "Linux is sent to microsoft.com: {linux}");
        assert!(!linux.contains("microsoft.com"), "{linux}");
        assert!(linux.contains("package manager"), "{linux}");
        assert!(linux.contains("Set up trainer"), "{linux}");

        let native = "OSError: [WinError 1114] initialization routine failed";
        let win_native = next_step_for_log(native, "FALLBACK", "windows");
        let linux_native = next_step_for_log(native, "FALLBACK", "linux");
        assert!(win_native.contains("Visual C++"), "{win_native}");
        assert!(!linux_native.contains("Visual C++"), "{linux_native}");
        assert!(linux_native.to_lowercase().contains("driver"), "{linux_native}");
    }

    #[test]
    fn a_wrong_wheel_is_not_dressed_up_as_a_broken_machine() {
        // "Torch not compiled with CUDA enabled" used to get the native
        // library text, which sends the customer to install a redistributable
        // and update a driver for a problem that is neither.
        use super::next_step_for_log;
        for os in ["windows", "linux"] {
            let step = next_step_for_log("AssertionError: Torch not compiled with CUDA enabled", "FALLBACK", os);
            assert!(step.contains("probes the card again"), "{os}: {step}");
            assert!(!step.contains("Visual C++"), "{os}: {step}");
            assert!(step.contains("Set up trainer"), "{os}: {step}");
        }
    }

    #[test]
    fn the_refused_write_is_worded_for_every_platform() {
        // Negative control for wording: the sentence has to be true on a Mac
        // and on Linux too, where nothing called Windows refuses anything.
        use super::next_step_for_log;
        let step = next_step_for_log("ERROR: [WinError 5] Access is denied", "FALLBACK", "linux");
        assert!(!step.contains("Windows refused"), "names the wrong system: {step}");
        assert!(step.contains("Set up trainer"), "{step}");
        // And the Windows wordings for a refused write have to reach this arm
        // at all, which they did not before: neither contains "permission".
        for log in ["ERROR: [WinError 5] Access is denied", "ERROR: Access is denied"] {
            assert_ne!(next_step_for_log(log, "FALLBACK", "windows"), "FALLBACK", "{log}");
        }
    }

    #[test]
    fn an_unsupported_python_is_named_as_such() {
        use super::install_failed_message;
        let msg = install_failed_message(
            "torch install failed (exit Some(1)).\nERROR: Could not find a version that satisfies the requirement torch",
        );
        assert!(msg.contains("3.10, 3.11 or 3.12"), "{msg}");
        assert!(!msg.contains("Check that you are online"), "{msg}");
    }

    #[test]
    fn a_real_network_failure_still_gets_the_network_sentence() {
        // Negative control. The point is not to stop saying "check that you
        // are online", it is to stop saying it when it is not true.
        use super::install_failed_message;
        for log in [
            "torch install failed (exit Some(1)).\nConnectionResetError: connection reset by peer",
            "torch install failed (exit Some(1)).\nReadTimeoutError: read timed out",
            "torch install failed (exit Some(1)).\nsomething nobody has a rule for",
        ] {
            let msg = install_failed_message(log);
            assert!(msg.contains("online") && msg.contains("room"), "lost the usual two: {msg}");
        }
    }

    #[test]
    fn the_full_drive_still_wins_over_every_other_verdict() {
        // Negative control for the ordering: a disk-full rollback names a DLL
        // under torch\lib on every line it prints, and the disk sentence is
        // the one with the measured number in it.
        use super::next_step_for_log;
        let mut log = String::from("OSError: [Errno 28] No space left on device\n");
        log.push_str("Moving to c:\\users\\x\\musubi\\venv\\lib\\site-packages\\torch\\lib\\vcomp140.dll\n");
        for os in ["windows", "linux"] {
            let step = next_step_for_log(&log, "FALLBACK", os);
            assert!(step.contains("7 GB"), "{os}: {step}");
        }
    }

    #[test]
    fn every_replacement_step_still_names_the_button() {
        use super::next_step_for_log;
        for log in [
            "VCOMP140.DLL was not found",
            "[WinError 1114] initialization routine failed",
            "ERROR: Could not find a version that satisfies the requirement torch",
            "PermissionError: [Errno 13] Permission denied",
            "error: externally-managed-environment",
            "AssertionError: Torch not compiled with CUDA enabled",
        ] {
            for os in ["windows", "linux", "macos"] {
                let step = next_step_for_log(log, "FALLBACK", os);
                assert_ne!(step, "FALLBACK", "no verdict for {log:?} on {os}");
                assert!(step.contains("Set up trainer"), "{log:?} on {os} has no way out: {step}");
            }
        }
    }

    #[test]
    fn every_failure_class_carries_a_next_step_and_a_healthy_one_does_not() {
        use super::Preflight;
        for v in [
            Preflight::TorchBroken("x".into()),
            Preflight::KernelsTooOld { cap: 12, max: 9 },
            Preflight::PackageMissing,
        ] {
            assert!(v.next_step().contains("Set up trainer"), "{v:?} has no way out");
        }
        assert_eq!(Preflight::Ok.next_step(), "");
    }

    #[test]
    fn missing_bases_names_only_the_absent_files_with_their_size() {
        // Box run: only z_image_bf16 was missing, the panel still said 19 GB.
        let only_dit = super::missing_bases([false, true, true]);
        assert_eq!(only_dit.len(), 1);
        assert_eq!(only_dit[0]["filename"], "z_image_bf16.safetensors");
        assert_eq!(only_dit[0]["subfolder"], "diffusion_models");
        assert_eq!(only_dit[0]["bytes"], 12_309_866_400u64);
        assert!(super::missing_bases([true, true, true]).is_empty());
        let all = super::missing_bases([false, false, false]);
        let names: Vec<&str> = all.iter().map(|v| v["filename"].as_str().unwrap()).collect();
        assert_eq!(names, ["z_image_bf16.safetensors", "qwen_3_4b.safetensors", "ae.safetensors"]);
        // Each download target is one the status itself would resolve.
        assert_eq!(super::BASE_DOWNLOADS[0].0, super::DIT_CANDIDATES[0]);
        assert_eq!(super::BASE_DOWNLOADS[1].0, super::TE_CANDIDATES[0]);
        assert_eq!(super::BASE_DOWNLOADS[2].0, super::VAE_CANDIDATES[0]);
    }

    #[test]
    fn a_failed_repair_makes_the_environment_report_as_not_ready() {
        // The button the message points at only renders on envReady false, and
        // the file checks alone cannot see a broken interpreter or a torch
        // that imports nothing. Source-pinned for the same reason as the
        // state.rs guard below: the whole fix is this one `&&`.
        let src = include_str!("trainer.rs");
        let status = &src[src.find("fn character_trainer_status_blocking").expect("status fn")..];
        let status = &status[..status.find("\"basesReady\"").expect("json body")];
        assert!(
            status.contains("&& !state.trainer_env_broken.load(Ordering::SeqCst)"),
            "envReady no longer folds in the failed repair",
        );
        // And it must be cleared again, or one bad run hides the trainer for
        // the rest of the session.
        assert!(src.contains("env_broken.store(false, Ordering::SeqCst)"));
        assert!(src.contains("env_broken.store(true, Ordering::SeqCst)"));
    }

    #[test]
    fn state_shutdown_actually_references_the_trainer() {
        // Cheap guard against the wiring being dropped in a future refactor:
        // the fix is one call in state.rs and nothing else would notice.
        let state_rs = include_str!("../state.rs");
        assert!(
            state_rs.contains("trainer_process") && state_rs.contains("kill_trainer_tree"),
            "shutdown_subprocesses no longer kills the trainer",
        );
    }
}

// ── the whole journey, ticket 0004 follow-up (06.09.2026) ───────────────────
//
// The owner's line: the app cannot afford to hand anyone instructions; from the
// first error to a finished training, everything has to happen in the app.
// These pin the pieces that replaced a pointer with an action: no git needed,
// room checked before the first byte, a dropped download retried, the Visual
// C++ runtime installed instead of linked, winget kept out of the note, the
// card's memory checked before ten minutes of caching, and the one dead end
// the run still has (out of memory) named with its way out.
#[cfg(test)]
mod journey_tests {
    use super::*;

    fn fresh_state() -> Arc<Mutex<crate::state::InstallState>> {
        Arc::new(Mutex::new(crate::state::InstallState::default()))
    }

    #[test]
    fn winget_runs_silent_with_both_agreements_and_a_scope_only_for_user_packages() {
        let user = winget_install_args("Python.Python.3.12", true);
        assert_eq!(user[..2], ["install", "Python.Python.3.12"]);
        assert!(user.contains(&"--silent".to_string()));
        assert!(user.contains(&"--accept-package-agreements".to_string()));
        assert!(user.contains(&"--accept-source-agreements".to_string()));
        assert_eq!(user[user.len() - 2..], ["--scope", "user"]);
        // The Visual C++ runtime only installs machine wide; a scope would
        // make winget refuse it.
        let machine = winget_install_args("Microsoft.VCRedist.2015+.x64", false);
        assert!(!machine.iter().any(|a| a == "--scope"), "{machine:?}");
        assert!(machine.contains(&"--silent".to_string()));
    }

    #[test]
    fn a_quiet_child_keeps_its_tail_for_the_error_and_writes_nothing_into_the_log() {
        let state = fresh_state();
        let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let pid = Arc::new(Mutex::new(None));
        let mk = || {
            #[cfg(target_os = "windows")]
            {
                let mut c = Command::new("cmd");
                c.args(["/c", "echo geheim & exit 3"]);
                c
            }
            #[cfg(not(target_os = "windows"))]
            {
                let mut c = Command::new("sh");
                c.args(["-c", "echo geheim; exit 3"]);
                c
            }
        };
        let err = run_quiet(mk(), "probe", &state, &cancel, &pid).unwrap_err();
        assert!(err.contains("geheim"), "the tail must survive for the failure message: {err}");
        assert!(
            !state.lock().unwrap().logs.iter().any(|l| l.contains("geheim")),
            "a quiet child's lines must not reach the note under the button"
        );
        // Negative control: the streamed variant does put them there.
        let err = run_streamed(mk(), "probe", &state, &cancel, &pid).unwrap_err();
        assert!(err.contains("geheim"));
        assert!(state.lock().unwrap().logs.iter().any(|l| l.contains("geheim")));
    }

    #[test]
    fn only_a_network_failure_is_worth_a_retry() {
        assert!(is_transient_network("torch install failed (exit Some(1)).\nConnectionResetError: connection reset by peer"));
        assert!(is_transient_network("ReadTimeoutError: read timed out"));
        assert!(is_transient_network("ERROR: 429 Too Many Requests "));
        assert!(!is_transient_network("ERROR: No matching distribution found for torch"));
        assert!(!is_transient_network("OSError: [Errno 28] No space left on device"));
        assert!(!is_transient_network("cancelled"));
    }

    #[test]
    fn the_room_check_answers_before_the_first_byte_and_carries_its_own_way_out() {
        let root = Path::new("C:\\Users\\d\\musubi");
        let gib = 1024u64 * 1024 * 1024;
        let msg = disk_room_message(root, 5 * gib + gib / 2, 10).expect("5.5 GB is not enough for 10");
        assert!(msg.contains("5.5 GB free"), "{msg}");
        assert!(msg.contains("about 10 GB"), "{msg}");
        assert!(msg.contains("Set up trainer"), "{msg}");
        assert!(msg.contains(&root.display().to_string()), "names the drive: {msg}");
        // It must not be wrapped in "check that you are online".
        assert_eq!(install_failed_message(&msg), msg);
        assert!(disk_room_message(root, 20 * gib, 10).is_none());
        assert!(disk_room_message(root, 7 * gib, 7).is_none(), "exactly enough is enough");
    }

    #[test]
    fn the_source_counts_as_present_for_an_archive_with_the_tag_or_an_older_git_checkout() {
        let dir = crate::os_paths::test_dir("trainer-source");
        assert!(!musubi_source_present(&dir), "nothing there yet");
        let pkg = repo_dir(&dir).join("src").join("musubi_tuner");
        fs::create_dir_all(&pkg).unwrap();
        assert!(!musubi_source_present(&dir), "a bare folder without a tag is not the pinned source");
        fs::write(musubi_source_marker(&dir), "v0.0.1").unwrap();
        assert!(!musubi_source_present(&dir), "a different tag is not this release");
        fs::write(musubi_source_marker(&dir), format!("{MUSUBI_TAG}\n")).unwrap();
        assert!(musubi_source_present(&dir), "the archive of this tag");
        fs::remove_file(musubi_source_marker(&dir)).unwrap();
        fs::create_dir_all(repo_dir(&dir).join(".git")).unwrap();
        assert!(musubi_source_present(&dir), "a git checkout from an older LU is kept");
        fs::remove_dir_all(&pkg).unwrap();
        assert!(!musubi_source_present(&dir), "a checkout without the package is not usable");
    }

    #[test]
    fn the_archive_url_names_the_pinned_tag_on_the_codeload_host() {
        let url = musubi_archive_url();
        assert!(url.starts_with("https://codeload.github.com/kohya-ss/musubi-tuner/zip/refs/tags/"), "{url}");
        assert!(url.ends_with(MUSUBI_TAG), "{url}");
    }

    #[test]
    fn the_probe_reports_the_cards_memory_and_the_floor_is_twelve_gigabytes() {
        assert!(TORCH_PREFLIGHT_PY.contains("VRAM_MIB"), "the probe script has to print it");
        assert_eq!(parse_vram_mib("TORCH_OK 2.5.1\nCUDA 1\nCAP 8 6\nARCHS sm_86\nVRAM_MIB 12288\n"), Some(12288));
        assert_eq!(parse_vram_mib("TORCH_OK 2.5.1\nCUDA 0\n"), None);
        assert!(TORCH_PREFLIGHT_PY.contains("FREE_MIB"), "the probe says what is free");
        assert_eq!(parse_free_mib("VRAM_MIB 16303\nFREE_MIB 13364\n"), Some(13364));
        assert_eq!(parse_free_mib("VRAM_MIB 16303\n"), None);
        let fp8_on = train_precision_for_capability(Some((8, 6)));
        assert!(vram_verdict(Some(12288), &fp8_on, TrainPreset::Standard).is_none(), "the box's 12 GB card trains");
        assert!(vram_verdict(Some(16 * 1024), &fp8_on, TrainPreset::Standard).is_none());
        assert!(vram_verdict(None, &fp8_on, TrainPreset::Standard).is_none(), "no card reported is the processor case, handled elsewhere");
        let small = vram_verdict(Some(8 * 1024), &fp8_on, TrainPreset::Standard).expect("8 GB is below the floor");
        assert!(small.contains("8 GB"), "{small}");
        assert!(small.contains("12 GB"), "{small}");
        assert!(small.contains("Cloud mode"), "names the way that works: {small}");
    }

    /// Nachbesserung Runde 2: the floor moves with the precision that will
    /// actually run. An unmeasured card (fp8 off, the fully conservative
    /// fallback) needs more headroom than the fp8-on floor the 3060 box
    /// proved -- a card between the two floors must be refused only in the
    /// no-fp8 case, not the fp8 one.
    #[test]
    fn vram_floor_follows_the_chosen_precision_not_a_fixed_number() {
        let fp8_on = train_precision_for_capability(Some((8, 6)));
        let fp8_off = train_precision_for_capability(None);
        assert!(fp8_on.fp8);
        assert!(!fp8_off.fp8);
        let between = 16 * 1024; // 16 GB: above the fp8 floor, below the no-fp8 one.
        assert!(vram_verdict(Some(between), &fp8_on, TrainPreset::Standard).is_none(), "16 GB trains fine with fp8 on");
        let msg = vram_verdict(Some(between), &fp8_off, TrainPreset::Standard).expect("16 GB is below the no-fp8 floor");
        assert!(msg.contains("16 GB"), "{msg}");
        assert!(msg.contains("24 GB"), "names the higher floor: {msg}");
    }

    /// Nachbesserung Runde 4: `provision_trainer_env`'s own
    /// `capability_floor_refusal` call only runs on a fresh install or a
    /// repair. A card with an already-healthy environment (the common case
    /// on every run after the first) skipped that branch entirely and would
    /// have reached `train_precision_for_capability` unrefused -- this
    /// wiring test pins the second call site `start_character_training`
    /// needs so that gap cannot come back silently.
    #[test]
    fn every_run_checks_the_capability_floor_before_choosing_a_precision() {
        let src = include_str!("trainer.rs");
        let body = &src[src.find("fn start_character_training_blocking").expect("start fn")..];
        let body = &body[..body.find("pub fn character_training_status").expect("end of run")];
        let floor_at = body.find("capability_floor_refusal(").expect("the run checks the floor at all");
        let precision_at = body.find("train_precision_for_capability(cap)").expect("the run picks a precision");
        assert!(floor_at < precision_at, "the floor must be checked before a precision is chosen, not after");
    }

    /// 30.11.2026, 32 GB PC with an RTX 5080: Krea 2 with Low VRAM started
    /// with 19.9 GB free and had 1.4 GB left 80 seconds later.
    #[test]
    fn krea_2_with_low_vram_does_not_start_with_the_memory_that_was_too_little() {
        const GIB: u64 = 1 << 30;
        let bf16 = super::train_precision_for_capability(Some((12, 0)));
        let need = super::ram_floor_mib_for(super::TrainBase::Krea2, &bf16, super::TrainPreset::LowVram);
        assert_eq!(need, 22 * 1024);
        assert!(need < 22_580 * 1024 / 1000, "the whole run of 01.12.2026 started with 22.58 GB free and must not be refused");
        let what = super::ram_label(super::TrainBase::Krea2, super::TrainPreset::LowVram);
        let free = 199 * GIB / 10 + (1 << 20);
        let msg = super::ram_shortfall(&what, "computer", need, Some(free), 32 * GIB).expect("refused");
        assert_eq!(
            msg,
            "Training Krea 2 with Low VRAM needs about 22 GB of free memory (RAM). This computer has 19.9 GB free, 2.1 GB too little. The training was not started. Close other programs and try again."
        );
        assert!(super::ram_shortfall(&what, "computer", need, Some(22 * GIB), 32 * GIB).is_none(), "exactly enough starts");
        assert!(super::ram_shortfall(&what, "computer", need, None, 32 * GIB).is_none(), "an unread number is not held against the machine");
        let hair = super::ram_shortfall(&what, "computer", need, Some(22 * GIB - (1 << 20)), 32 * GIB).expect("one MiB short");
        assert!(hair.contains("21.9 GB free, 0.1 GB too little"), "{hair}");
        // A machine that does not have that much is not told to close programs.
        let small = super::ram_shortfall(&what, "computer", need, Some(12 * GIB), 16 * GIB).expect("refused");
        assert!(small.contains("has 16 GB in all") && !small.contains("Close other programs"), "{small}");
    }

    #[test]
    fn every_base_has_its_own_memory_need_and_the_unmeasured_ones_stay_low() {
        use super::{TrainBase as B, TrainPreset as P};
        let bf16 = super::train_precision_for_capability(Some((12, 0)));
        let no_fp8 = super::train_precision_for_capability(None);
        for preset in [P::Standard, P::LowVram] {
            // Half of the bf16 file plus the process: what musubi holds in RAM at least.
            for (base, file) in [(B::ZImage, 12_309_866_400u64), (B::Flux2Klein, 7_751_105_712)] {
                let need = super::ram_floor_mib_for(base, &bf16, preset);
                assert_eq!(need, file / (1 << 20) / 2 + 2048, "{base:?}");
                assert!(need < 8 * 1024, "{base:?}: {need} MiB would refuse runs that work today");
                assert!(super::ram_floor_mib_for(base, &no_fp8, preset) > need, "{base:?}: without fp8 the whole file is in RAM");
            }
        }
        let krea = super::ram_floor_mib_for(B::Krea2, &bf16, P::Standard);
        assert!(krea > 8 * 1024 && krea < 22 * 1024, "Normal is derived, not the Low VRAM measurement: {krea}");
    }

    #[test]
    fn a_run_checks_the_memory_after_the_preset_is_settled_and_before_the_first_step() {
        let src = include_str!("trainer.rs");
        let run = &src[src.find("fn start_character_training_blocking").expect("start fn")..];
        let run = &run[..run.find("pub fn character_training_status").expect("end of run")];
        let at = |needle: &str| run.find(needle).unwrap_or_else(|| panic!("missing: {needle}"));
        let check = at("let mut short = ram_short();");
        assert!(at("preset = TrainPreset::LowVram;") < check, "the need depends on the preset that really runs");
        let asks_comfy = check + run[check..].find("free_comfyui_memory_at(").expect("ComfyUI is asked before the refusal");
        let refuses = check + run[check..].find("short.filter(").expect("the refusal");
        assert!(asks_comfy < refuses, "ComfyUI lets go before LU refuses");
        assert!(refuses < at("Step 1/4: Caching image latents"), "nothing is cached before the check");
    }

    #[test]
    fn every_step_of_the_run_ends_a_failure_through_the_same_door() {
        // A card that fills up during the latent or text-encoder cache used to
        // hand the raw Python tail to the note; only the training step named
        // the cause. All four children now end through end_failed_run.
        let src = include_str!("trainer.rs");
        let run = &src[src.find("fn start_character_training_blocking").expect("start fn")..];
        let run = &run[..run.find("pub fn character_training_status").expect("end of run")];
        assert_eq!(run.matches("if let Err(e) = run_streamed(c").count(), 4, "the run drives four children");
        assert_eq!(run.matches("end_failed_run(&run, &e, vram_mib)").count(), 4, "each child failure goes through the helper");
        assert!(!run.contains("{ \"cancelled\" } else { \"error\" }"), "a raw error still reaches the note");
    }

    #[test]
    fn out_of_memory_in_the_run_is_named_with_its_way_out_and_other_errors_pass_through() {
        let oom = "training failed (exit Some(1)).\ntorch.OutOfMemoryError: CUDA out of memory. Tried to allocate 512.00 MiB";
        let msg = training_failure_message(oom, Some(12288));
        assert!(msg.contains("ran out of memory"), "{msg}");
        assert!(msg.contains("This card has 12 GB"), "{msg}");
        assert!(msg.contains("close other apps"), "{msg}");
        assert!(msg.contains("Cloud mode"), "{msg}");
        assert!(msg.contains("Last steps:"), "{msg}");
        let other = "training failed (exit Some(1)).\nKeyError: 'foo'";
        assert_eq!(training_failure_message(other, Some(12288)), other);
    }

    #[test]
    fn the_runtime_library_class_is_the_one_the_visual_cpp_install_fixes() {
        assert!(runtime_library_missing("ImportError: VCOMP140.DLL was not found"));
        assert!(runtime_library_missing("OSError: [WinError 1114] initialization routine failed"));
        assert!(runtime_library_missing("ImportError: DLL load failed while importing _C"));
        assert!(!runtime_library_missing("ModuleNotFoundError: No module named 'torch'"));
        assert!(!runtime_library_missing("AssertionError: Torch not compiled with CUDA enabled"));
    }

    #[test]
    fn a_torch_that_does_not_load_after_setup_names_the_cause_not_the_network() {
        // What provision returns when the probe fails on a missing runtime
        // and the install could not fix it: the wrapper has to pick the
        // Visual C++ sentence on Windows, and never the network one.
        use super::next_step_for_log;
        let err = "PyTorch does not load in the trainer environment.\nImportError: VCOMP140.DLL was not found";
        let step = next_step_for_log(err, "FALLBACK", "windows");
        assert!(step.contains("Visual C++"), "{step}");
        assert!(!install_failed_message(err).contains("Check that you are online"));
    }

    #[test]
    fn the_setup_takes_the_paths_that_act_instead_of_pointing() {
        let src = include_str!("trainer.rs");
        let body = &src[src.find("fn provision_trainer_env(").expect("provision")..];
        let body = &body[..body.find("pub fn character_trainer_status").expect("end of provision")];
        assert!(body.contains("fetch_musubi_source(root, state, status_kind, tag, cancel, pid_slot)?"), "step 1 must go through the archive path");
        assert!(!body.contains("Command::new(\"git\")"), "provision itself must not require git");
        assert!(body.contains("disk_room_message(root, free, needed_gib)"), "room is asked before the first byte");
        assert_eq!(body.matches("pip_with_retry(").count(), 2, "both pip steps retry a dropped download");
        assert!(body.contains("probe_trainer_env(root, &venv_exe, gpu, device, \"after setup\")"), "the setup proves the environment loads");
        assert!(body.contains("winget_install(\"Microsoft.VCRedist.2015+.x64\", false"), "the runtime is installed, not linked");
        let base = &src[src.find("fn trainer_base_python(").expect("base")..];
        let base = &base[..base.find("fn musubi_source_marker").expect("end of base")];
        // 3.0.7: no winget for Python any more, LU's own Python through the
        // function ComfyUI uses too, on every system the pin carries.
        assert!(base.contains("crate::commands::install::machine_or_own("), "Python comes through the shared own-Python path");
        assert!(!base.contains("winget_install(\"Python.Python.3.12\""), "the second, Windows-only way is gone");
        let code = &src[..src.find("#[cfg(test)]").expect("tests start")];
        assert!(!code.contains("run_streamed(winget"), "winget lines never stream into the note");
    }

    /// The interpreter is decided BEFORE the setup spends anything. A machine
    /// with only Python 3.13 or 3.14 has to be told so in one sentence, not
    /// after an archive, a venv and 2.5 GB of wheels (ticket 0004,
    /// A user 2026-09-05, whose setup died in pip's step 4 with
    /// "requires a different Python").
    #[test]
    fn the_python_rule_is_enforced_before_anything_is_downloaded() {
        let src = include_str!("trainer.rs");
        let body = &src[src.find("fn provision_trainer_env(").expect("provision")..];
        let body = &body[..body.find("pub fn character_trainer_status").expect("end of provision")];
        let gate = body.find("trainer_base_python(python_bin").expect("the interpreter is chosen");
        for later in ["fetch_musubi_source(", "foreign_system_command(python_bin)", "pip_with_retry(", "create_dir_all("] {
            let at = body.find(later).unwrap_or_else(|| panic!("{later} is gone from the setup"));
            assert!(gate < at, "{later} runs before the Python rule is enforced");
        }
        assert!(body.contains("trainer_base_python(python_bin, state, status_kind, cancel)?"),
            "a Python the trainer cannot use has to end the setup, not warn");
        // The sentence names the versions, and the range is the one musubi and
        // the wheels agree on.
        assert_eq!(TRAINER_PYTHON_RANGE, "3.10, 3.11 or 3.12");
        let msg = no_trainer_python_message(&[("C:\\Python314\\python.exe".to_string(), "3.14.6".to_string())], "windows");
        assert!(msg.contains("3.10, 3.11 or 3.12"), "{msg}");
        assert!(msg.contains("3.14.6"), "the message names what is on the machine: {msg}");
        assert!(!trainer_supports_python("3.13.0") && !trainer_supports_python("3.14.6"));
    }
}

#[cfg(test)]
mod progress_line_tests {
    use super::*;
    use std::io::Cursor;

    fn collect(bytes: &[u8]) -> Vec<String> {
        let mut out = Vec::new();
        for_each_progress_line(Cursor::new(bytes.to_vec()), |l| out.push(l));
        out
    }

    #[test]
    fn a_carriage_return_ends_a_line_like_a_newline_does() {
        assert_eq!(collect(b"a\rb\rc\nd"), ["a", "b", "c", "d"]);
        assert_eq!(collect(b"\r\n\r"), Vec::<String>::new(), "empty segments are not lines");
        assert_eq!(collect(b"tail without newline"), ["tail without newline"]);
    }

    #[test]
    fn every_tqdm_redraw_reaches_the_step_counter() {
        let stream = b"steps:   0%|          | 0/400 [00:00<?, ?it/s]\rsteps:   0%|          | 1/400 [00:11<1:16:00, 11.4s/it]\rsteps:   0%|          | 2/400 [00:23<1:16:00, 11.4s/it]\n";
        let steps: Vec<(u64, u64)> = collect(stream).iter().filter_map(|l| parse_step_counter(l)).collect();
        assert_eq!(steps, [(0, 400), (1, 400), (2, 400)], "each \\r update is its own line");
    }

    #[test]
    fn a_cancel_with_no_child_alive_still_ends_the_run_before_the_next_spawn() {
        // The probe runs Command::output (nothing in pid_slot) and between two
        // children nothing is alive either, so Cancel there only sets the flag.
        // Each of the four children is preceded by a check of that flag.
        let src = include_str!("trainer.rs");
        let body = &src[src.find("fn start_character_training_blocking").expect("start fn")..];
        let body = &body[..body.find("info!(\"character training complete\")").expect("end of the run")];
        let checks = body.matches("if cancel_requested(&cancel) {").count();
        assert_eq!(checks, 4, "one cancel check per child, before its spawn");
        for label in ["\"latent cache\"", "\"text encoder cache\"", "\"training\"", "\"lora convert\""] {
            let spawn = body.find(label).expect(label);
            let check = body[..spawn].rfind("if cancel_requested(&cancel) {").expect("a check before the spawn");
            assert!(body[check..spawn].matches("run_streamed(").count() == 1, "the check right before {label}");
        }
    }

    #[test]
    fn what_the_dying_child_prints_after_a_cancel_is_not_the_log() {
        // The box showed a raw KeyboardInterrupt traceback in the live log
        // under a status of "cancelled" (06.09.2026): the tree was being
        // killed and the reader kept forwarding its last breaths.
        let src = include_str!("trainer.rs");
        let body = &src[src.find("fn run_child(").expect("run_child")..];
        let body = &body[..body.find("let exit = loop").expect("wait loop")];
        let reader = &body[body.find("for_each_progress_line(stream").expect("reader")..];
        let gate = reader.find("if cancel.load(Ordering::SeqCst)").expect("the reader checks the cancel flag");
        let log = reader.find("push_child_line(&run, trimmed)").expect("the reader logs");
        assert!(gate < log, "the cancel check comes before anything reaches the log");
    }

    #[test]
    fn the_child_reader_no_longer_waits_for_a_newline() {
        let src = include_str!("trainer.rs");
        let body = &src[src.find("fn run_child(").expect("run_child")..];
        let body = &body[..body.find("let exit = loop").expect("wait loop")];
        assert!(body.contains("for_each_progress_line(stream"), "the reader goes through the \\r-aware splitter");
        assert!(!body.contains(".lines()"), "BufRead::lines would hide tqdm updates until the epoch ends");
    }
}

/// Review Runde 2, B1: nothing may delete the Linux git preflight in
/// `fetch_musubi_source` or move it after the `git clone` it is meant to
/// guard, without a test going red. Same technique as
/// process_util.rs's `the_argv_matchers_share_one_refresh`.
#[cfg(test)]
mod git_preflight_call_site_guard {
    #[test]
    fn fetch_musubi_source_checks_git_before_clone() {
        let src = include_str!("trainer.rs");
        let fn_start = src
            .find("fn fetch_musubi_source(")
            .expect("fetch_musubi_source is gone from trainer.rs");
        let body = &src[fn_start..];

        let at_probe = body.find("is_git_present()").expect(
            "fetch_musubi_source no longer probes git before falling back to it: a \
             fresh Debian 13 or Fedora 43 box without git would clone straight into \
             a cryptic spawn error again instead of the distro-specific hint",
        );
        // The probe alone is not the whole guarantee: review Runde 2 merged
        // the old git_download_preflight() call into is_git_present() plus
        // this direct call to the same Linux hint builder, to avoid running
        // `git --version` twice. Anchoring only on is_git_present() would
        // stay green even if someone deleted the `#[cfg(target_os =
        // "linux")]` arm that actually builds the distro-specific message,
        // so the hint builder call has to be found too.
        let at_hint = body.find("linux_git_missing_message(").expect(
            "fetch_musubi_source no longer builds the Linux-specific git hint: a \
             fresh Debian 13 or Fedora 43 box without git would get the bare \
             network sentence again instead of the package manager command",
        );
        let at_clone = body
            .find("\"clone\"")
            .expect("the git clone literal is gone from fetch_musubi_source");

        assert!(
            at_probe < at_clone,
            "is_git_present() (byte {at_probe}) must run before the clone \
             (byte {at_clone}), not after"
        );
        assert!(
            at_hint < at_clone,
            "linux_git_missing_message(...) (byte {at_hint}) must run before the \
             clone (byte {at_clone}), not after"
        );
        assert!(
            at_probe < at_hint,
            "is_git_present() (byte {at_probe}) must be checked before building \
             the Linux hint (byte {at_hint}), not the other way round"
        );
    }
}

// ── 3.0.8 D28/D20: per photo captions and the Low VRAM recipe ───────────────
#[cfg(test)]
mod captions_and_low_vram_tests {
    use super::*;

    fn temp_set(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lu-trainer-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn args_for(preset: TrainPreset) -> Vec<String> {
        args_for_base(preset, TrainBase::ZImage)
    }

    fn args_for_base(preset: TrainPreset, base: TrainBase) -> Vec<String> {
        let cmd = training_command(
            "/tmp/venv/bin/python",
            Path::new("/tmp/musubi-tuner"),
            &TrainStep {
                dit: "/m/dit.safetensors",
                vae: "/m/ae.safetensors",
                text_encoder: "/m/qwen.safetensors",
                dataset: "/t/set.toml",
                steps: "1200",
                out_dir: "/t/out",
                out_name: "char_dave_zimage",
                precision: train_precision_for_capability(Some((8, 6))),
                preset,
                base,
            },
        );
        cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect()
    }

    fn value_of<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
        args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).map(String::as_str)
    }

    #[test]
    fn a_photo_and_its_own_caption_land_side_by_side_as_musubi_reads_them() {
        let dir = temp_set("caption");
        let staged = stage_image_into(&dir, "beach day.jpg", b"JPEGDATA", "davechar, a photo of davechar, red jacket, short hair, at the beach")
            .expect("staged");
        assert_eq!(staged, "beach_day.jpg");
        assert_eq!(fs::read(dir.join("beach_day.jpg")).unwrap(), b"JPEGDATA");
        // Same stem, `.txt`: what `caption_extension = ".txt"` makes musubi open.
        assert_eq!(
            fs::read_to_string(dir.join("beach_day.txt")).unwrap(),
            "davechar, a photo of davechar, red jacket, short hair, at the beach",
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_caption_is_one_line_without_stray_whitespace_and_capped() {
        assert_eq!(caption_file_text("  davechar,\n red jacket\r\n\tbeach  "), "davechar, red jacket beach");
        assert_eq!(caption_file_text("davechar, a photo of davechar"), "davechar, a photo of davechar");
        let long = format!("davechar, {}", "word ".repeat(400));
        let capped = caption_file_text(&long);
        assert!(capped.chars().count() <= 600, "{}", capped.len());
        assert!(capped.starts_with("davechar, "), "the trigger word stays in front");
        assert!(!capped.ends_with(' '));
    }

    #[test]
    fn staging_still_refuses_what_it_refused_before() {
        let dir = temp_set("refuse");
        assert!(stage_image_into(&dir, "x.gif", b"GIF", "c").is_err());
        assert!(stage_image_into(&dir, "x.png", b"", "c").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_dataset_config_carries_the_presets_resolution_and_the_txt_captions() {
        let img = Path::new("/t/set/img");
        let cache = Path::new("/t/set/cache");
        let normal = dataset_toml(img, cache, 10, TrainPreset::Standard);
        assert!(normal.contains("resolution = [768, 768]"), "{normal}");
        assert!(normal.contains("caption_extension = \".txt\""), "{normal}");
        assert!(normal.contains("num_repeats = 10"), "{normal}");
        let low = dataset_toml(img, cache, 10, TrainPreset::LowVram);
        assert!(low.contains("resolution = [512, 512]"), "{low}");
        assert!(low.contains("caption_extension = \".txt\""), "{low}");
    }

    #[test]
    fn the_normal_recipe_is_unchanged() {
        let args = args_for(TrainPreset::Standard);
        assert_eq!(value_of(&args, "--blocks_to_swap"), Some("16"));
        assert_eq!(value_of(&args, "--network_dim"), Some("32"));
        assert_eq!(value_of(&args, "--network_alpha"), Some("32"));
        assert!(!args.iter().any(|a| a == "--gradient_checkpointing_cpu_offload"), "{args:?}");
        assert!(args.iter().any(|a| a == "--gradient_checkpointing"));
        assert!(args.iter().any(|a| a == "--fp8_base") && args.iter().any(|a| a == "--fp8_scaled"));
    }

    #[test]
    fn the_low_vram_recipe_swaps_the_most_blocks_z_image_allows_and_offloads_activations() {
        let args = args_for(TrainPreset::LowVram);
        // 28 = num_blocks (30) - 2, the assert in zimage_model.py enable_block_swap.
        assert_eq!(value_of(&args, "--blocks_to_swap"), Some("28"));
        assert_eq!(value_of(&args, "--network_dim"), Some("16"));
        assert_eq!(value_of(&args, "--network_alpha"), Some("16"));
        assert!(args.iter().any(|a| a == "--gradient_checkpointing_cpu_offload"), "{args:?}");
        // The offload only works on top of gradient checkpointing.
        assert!(args.iter().any(|a| a == "--gradient_checkpointing"));
        assert!(args.iter().any(|a| a == "--fp8_base") && args.iter().any(|a| a == "--fp8_scaled"));
        // Nothing beyond what musubi-tuner v0.3.4 declares for this script.
        let known = [
            "--dit", "--vae", "--text_encoder", "--dataset_config", "--sdpa", "--mixed_precision", "--fp8_base",
            "--fp8_scaled", "--blocks_to_swap", "--timestep_sampling", "--weighting_scheme", "--discrete_flow_shift",
            "--optimizer_type", "--learning_rate", "--gradient_checkpointing", "--gradient_checkpointing_cpu_offload",
            "--max_data_loader_n_workers", "--persistent_data_loader_workers", "--network_module", "--network_dim",
            "--network_alpha", "--max_train_steps", "--save_precision", "--seed", "--output_dir", "--output_name",
        ];
        for a in args.iter().filter(|a| a.starts_with("--")) {
            assert!(known.contains(&a.as_str()), "{a} is not an argument this recipe has evidence for");
        }
    }

    #[test]
    fn the_preset_arrives_as_text_and_anything_unknown_is_normal() {
        assert_eq!(TrainPreset::from_arg(Some("low-vram")), TrainPreset::LowVram);
        assert_eq!(TrainPreset::from_arg(Some(" low-vram ")), TrainPreset::LowVram);
        assert_eq!(TrainPreset::from_arg(Some("standard")), TrainPreset::Standard);
        assert_eq!(TrainPreset::from_arg(Some("ultra")), TrainPreset::Standard);
        assert_eq!(TrainPreset::from_arg(None), TrainPreset::Standard, "an older frontend sends nothing");
        assert_eq!(TrainPreset::LowVram.text_encoder_batch(), "1");
        assert_eq!(TrainPreset::Standard.text_encoder_batch(), "8");
    }

    #[test]
    fn a_card_others_fill_trains_krea_2_with_low_vram_and_says_why() {
        let fp8 = train_precision_for_capability(Some((12, 0)));
        // purple, 29.11.2026: 16303 MiB, 13364 MiB free after ComfyUI let go.
        let note = low_vram_for_others(TrainBase::Krea2, Some(16303), Some(13364), &fp8, TrainPreset::Standard).expect("switch");
        assert!(note.contains("Other programs use 2.9 GB of this card's 16 GB"), "{note}");
        assert!(note.contains("Krea 2") && note.contains("Low VRAM"), "{note}");
        // The same card with the room the recipe needs keeps Normal.
        assert!(low_vram_for_others(TrainBase::Krea2, Some(16303), Some(15800), &fp8, TrainPreset::Standard).is_none());
        // A picked Low VRAM, an unknown free figure: nothing to say.
        assert!(low_vram_for_others(TrainBase::Krea2, Some(16303), Some(13364), &fp8, TrainPreset::LowVram).is_none());
        assert!(low_vram_for_others(TrainBase::Krea2, Some(16303), None, &fp8, TrainPreset::Standard).is_none());
        // A 12 GB card that drives a screen keeps Normal Z-Image, as proven.
        assert!(low_vram_for_others(TrainBase::ZImage, Some(12282), Some(11300), &fp8, TrainPreset::Standard).is_none());
        // The run asks it right after the card-size fallback.
        let src = include_str!("trainer.rs");
        assert!(src.contains(".or_else(|| low_vram_for_others(base, vram_mib, free_mib, &precision, preset))"));
    }

    #[test]
    fn a_run_the_display_driver_ended_is_named() {
        let tail = "training failed (exit Some(1)).\nsteps:   1%|          | 13/1200 [03:33<5:24:20, 16.39s/it, avr_loss=0.0792]";
        assert!(!names_its_error(tail));
        assert!(names_its_error("training failed (exit Some(1)).\ntorch.OutOfMemoryError: CUDA out of memory."));
        assert!(names_its_error("Traceback (most recent call last):\n  File x"));
        let msg = driver_reset_message(tail);
        assert!(msg.starts_with("Training stopped without an error of its own"), "{msg}");
        assert!(msg.contains("ended by another program"), "{msg}");
        assert!(msg.contains("Low VRAM") && msg.contains("13/1200"), "{msg}");
    }

    #[test]
    fn an_eight_gigabyte_card_is_pointed_at_low_vram_and_then_let_in() {
        let fp8 = train_precision_for_capability(Some((8, 6)));
        // An 8 GB card reports a little under 8192 MiB.
        let eight = 8188;
        let normal = vram_verdict(Some(eight), &fp8, TrainPreset::Standard).expect("Normal refuses 8 GB");
        assert!(normal.contains("Low VRAM"), "{normal}");
        assert!(normal.contains("Cloud mode"), "{normal}");
        assert!(vram_verdict(Some(eight), &fp8, TrainPreset::LowVram).is_none(), "Low VRAM takes an 8 GB card");
        // The 12 GB box trains with both.
        assert!(vram_verdict(Some(12288), &fp8, TrainPreset::LowVram).is_none());
    }

    #[test]
    fn a_six_gigabyte_card_stays_out_even_with_low_vram() {
        let fp8 = train_precision_for_capability(Some((8, 6)));
        let msg = vram_verdict(Some(6 * 1024), &fp8, TrainPreset::LowVram).expect("6 GB is below the Low VRAM floor");
        assert!(msg.contains("6 GB"), "{msg}");
        assert!(msg.contains("Cloud mode"), "{msg}");
        let normal = vram_verdict(Some(6 * 1024), &fp8, TrainPreset::Standard).expect("and below Normal");
        assert!(!normal.contains("Switch the trainer to Low VRAM"), "Low VRAM would not fit either: {normal}");
    }

    #[test]
    fn without_fp8_low_vram_has_no_lower_floor_of_its_own() {
        let no_fp8 = train_precision_for_capability(None);
        assert_eq!(vram_floor_mib(&no_fp8, TrainPreset::LowVram), vram_floor_mib(&no_fp8, TrainPreset::Standard));
        assert_eq!(vram_floor_mib(&train_precision_for_capability(Some((8, 6))), TrainPreset::LowVram), 7680);
    }

    #[test]
    fn a41_a_ten_gigabyte_card_switches_itself_to_low_vram_and_says_so() {
        // GitHub #260: RTX 3080, 10 GB, reports about 10240 MiB.
        let fp8 = train_precision_for_capability(Some((8, 6)));
        let ten = 10240;
        let note = low_vram_fallback(Some(ten), &fp8, TrainPreset::Standard).expect("Normal on 10 GB falls back");
        assert!(note.contains("10 GB") && note.contains("Low VRAM"), "{note}");
        assert!(vram_verdict(Some(ten), &fp8, TrainPreset::LowVram).is_none(), "and Low VRAM then lets it in");
        // Nothing changes where Normal fits, where Low VRAM is already chosen,
        // where even Low VRAM is too small, or where the card is unknown.
        assert!(low_vram_fallback(Some(12288), &fp8, TrainPreset::Standard).is_none());
        assert!(low_vram_fallback(Some(ten), &fp8, TrainPreset::LowVram).is_none());
        assert!(low_vram_fallback(Some(6 * 1024), &fp8, TrainPreset::Standard).is_none());
        assert!(low_vram_fallback(None, &fp8, TrainPreset::Standard).is_none());
    }

    #[test]
    fn a41_the_switch_rewrites_the_dataset_and_reaches_the_panel() {
        let src = include_str!("trainer.rs");
        let run = &src[src.find("fn start_character_training_blocking").expect("start fn")..];
        let run = &run[..run.find("pub fn character_training_status").expect("end of run")];
        let at = run.find("low_vram_fallback_for(base, vram_mib, &precision, preset)").expect("the run asks");
        let verdict = run.find("vram_verdict_for(base, vram_mib, &precision, preset)").expect("then the verdict");
        assert!(at < verdict, "the switch comes before the refusal");
        let between = &run[at..verdict];
        assert!(between.contains("preset = TrainPreset::LowVram"));
        assert!(between.contains("dataset_toml(&img_dir, &cache_dir, repeats, preset)"), "512 px dataset for Low VRAM");
        assert!(between.contains("s.notice = note"));
        assert!(run.contains("run.notice.clear()"), "a new run starts without the last one's notice");
        assert!(src.contains("\"notice\": run.notice"), "the status hands it to the panel");
    }

    #[test]
    fn the_run_threads_the_preset_into_every_place_that_depends_on_it() {
        let src = include_str!("trainer.rs");
        let run = &src[src.find("fn start_character_training_blocking").expect("start fn")..];
        let run = &run[..run.find("pub fn character_training_status").expect("end of run")];
        assert!(run.contains("TrainPreset::from_arg(preset.as_deref())"));
        assert!(run.contains("dataset_toml(&img_dir, &cache_dir, repeats, preset)"));
        assert!(run.contains("vram_verdict_for(base, vram_mib, &precision, preset)"));
        assert!(run.contains("preset.text_encoder_batch()"));
        assert!(run.contains("            preset,\n            base,\n        });"), "the training step gets the preset and the base");
    }

    #[test]
    fn a_style_run_writes_a_style_file_and_an_older_frontend_trains_a_character() {
        assert_eq!(TrainKind::from_arg(Some("style")), TrainKind::Style);
        assert_eq!(TrainKind::from_arg(Some(" style ")), TrainKind::Style);
        assert_eq!(TrainKind::from_arg(Some("character")), TrainKind::Character);
        assert_eq!(TrainKind::from_arg(Some("pose")), TrainKind::Character);
        assert_eq!(TrainKind::from_arg(None), TrainKind::Character, "an older frontend sends nothing");
        assert_eq!(TrainKind::Character.output_name("anna", TrainBase::ZImage), "char_anna_zimage");
        assert_eq!(TrainKind::Style.output_name("inkwash", TrainBase::ZImage), "style_inkwash_zimage");
        // The Use shelf and the Edit references read `char_..._zimage`; a style
        // must not look like one (character_files.rs `trigger_of`).
        assert!(crate::commands::character_files::trigger_of("style_inkwash_zimage.safetensors").is_none());
        let style = TrainKind::Style.finished_line("style_inkwash_zimage.safetensors", Path::new("/l/x"), "inkwash");
        assert!(style.starts_with("Style ready"), "{style}");
        assert!(!style.contains("Character"), "{style}");
    }

    #[test]
    fn the_run_threads_the_kind_into_the_file_name_and_keeps_a_style_out_of_the_references() {
        let src = include_str!("trainer.rs");
        let run = &src[src.find("fn start_character_training_blocking").expect("start fn")..];
        let run = &run[..run.find("pub fn character_training_status").expect("end of run")];
        assert!(run.contains("TrainKind::from_arg(kind.as_deref())"));
        assert!(run.contains("let out_name = kind.output_name(&lora_name, base);"));
        assert!(!run.contains("format!(\"char_{lora_name}_zimage\")"));
        let marker = run.find("write_training_marker").expect("the marker call");
        assert!(run[..marker].ends_with("if kind == TrainKind::Character {\n            crate::commands::character_files::"), "only a character's photos become references");
    }

    // ── 3.1.4: the base models ──────────────────────────────────────────

    #[test]
    fn the_base_arrives_as_text_and_anything_unknown_is_z_image() {
        assert_eq!(TrainBase::from_arg(Some("flux2klein")), TrainBase::Flux2Klein);
        assert_eq!(TrainBase::from_arg(Some(" krea2 ")), TrainBase::Krea2);
        assert_eq!(TrainBase::from_arg(Some("ideogram4")), TrainBase::Ideogram4);
        assert_eq!(TrainBase::from_arg(Some("qwenimage21")), TrainBase::Qwen21);
        assert_eq!(TrainBase::from_arg(Some("sdxl")), TrainBase::ZImage);
        assert_eq!(TrainBase::from_arg(None), TrainBase::ZImage, "an older frontend sends nothing");
        for b in [TrainBase::ZImage, TrainBase::Flux2Klein, TrainBase::Qwen21, TrainBase::Krea2, TrainBase::Ideogram4] {
            assert_eq!(TrainBase::from_arg(Some(b.suffix())), b, "the suffix is the id the frontend sends");
            assert!(super::TRAIN_BASE_SUFFIXES.contains(&b.suffix()));
        }
    }

    #[test]
    fn the_file_name_carries_the_base_and_z_image_keeps_its_name() {
        assert_eq!(TrainKind::Character.output_name("anna", TrainBase::ZImage), "char_anna_zimage");
        assert_eq!(TrainKind::Character.output_name("anna", TrainBase::Flux2Klein), "char_anna_flux2klein");
        assert_eq!(TrainKind::Style.output_name("ink", TrainBase::Krea2), "style_ink_krea2");
        assert_eq!(
            crate::commands::character_files::trigger_of("char_anna_flux2klein.safetensors").as_deref(),
            Some("anna"),
        );
    }

    #[test]
    fn z_image_keeps_its_exact_recipe() {
        let args = args_for(TrainPreset::Standard);
        assert_eq!(args.first().map(String::as_str), Some("src/musubi_tuner/zimage_train_network.py"));
        assert_eq!(value_of(&args, "--network_module"), Some("networks.lora_zimage"));
        assert_eq!(value_of(&args, "--discrete_flow_shift"), Some("2.0"));
        assert_eq!(value_of(&args, "--timestep_sampling"), Some("shift"));
        assert_eq!(value_of(&args, "--text_encoder"), Some("/m/qwen.safetensors"));
        assert!(!args.iter().any(|a| a == "--model_version"));
        assert_eq!(TrainBase::ZImage.downloads(), super::BASE_DOWNLOADS);
        assert_eq!(TrainBase::ZImage.dit_candidates(), super::DIT_CANDIDATES);
        assert!(TrainBase::ZImage.refusal().is_none());
        assert!(TrainBase::ZImage.converts_for_comfy());
        assert_eq!(TrainBase::ZImage.te_cache_args(), ["--fp8_llm"]);
    }

    #[test]
    fn flux2_klein_trains_the_base_4b_with_its_own_script_and_module() {
        let args = args_for_base(TrainPreset::Standard, TrainBase::Flux2Klein);
        assert_eq!(args.first().map(String::as_str), Some("src/musubi_tuner/flux_2_train_network.py"));
        assert_eq!(value_of(&args, "--model_version"), Some("klein-base-4b"));
        assert_eq!(value_of(&args, "--network_module"), Some("networks.lora_flux_2"));
        assert_eq!(value_of(&args, "--timestep_sampling"), Some("flux2_shift"));
        assert_eq!(value_of(&args, "--text_encoder"), Some("/m/qwen.safetensors"), "the train step requires it (docs/flux_2.md)");
        assert!(args.iter().any(|a| a == "--fp8_base") && args.iter().any(|a| a == "--fp8_scaled"));
        // 13 is the Klein 4B maximum with fp8 (docs/flux_2.md table).
        assert_eq!(value_of(&args_for_base(TrainPreset::LowVram, TrainBase::Flux2Klein), "--blocks_to_swap"), Some("13"));
        // The real file name on the hub has a hyphen the doc leaves out.
        assert_eq!(TrainBase::Flux2Klein.dit_candidates(), ["flux-2-klein-base-4b.safetensors"]);
        assert_eq!(TrainBase::Flux2Klein.te_candidates(), super::TE_CANDIDATES, "the Qwen3 4B of Z-Image is shared");
        assert!(!TrainBase::Flux2Klein.converts_for_comfy());
        assert!(TrainBase::Flux2Klein.refusal().is_none());
    }

    #[test]
    fn krea2_trains_raw_without_the_text_encoder_in_the_train_step() {
        let args = args_for_base(TrainPreset::Standard, TrainBase::Krea2);
        assert_eq!(args.first().map(String::as_str), Some("src/musubi_tuner/krea2_train_network.py"));
        assert_eq!(value_of(&args, "--network_module"), Some("networks.lora_krea2"));
        assert_eq!(value_of(&args, "--timestep_sampling"), Some("krea2_shift"));
        assert!(!args.iter().any(|a| a == "--text_encoder"), "only needed for samples (docs/krea2.md)");
        // Krea 2 refuses plain fp8: both flags or none.
        assert!(args.iter().any(|a| a == "--fp8_base") && args.iter().any(|a| a == "--fp8_scaled"));
        assert_eq!(value_of(&args_for_base(TrainPreset::LowVram, TrainBase::Krea2), "--blocks_to_swap"), Some("26"));
        assert_eq!(TrainBase::Krea2.dit_candidates(), ["krea2_raw_bf16.safetensors"]);
        assert!(TrainBase::Krea2.te_cache_args().is_empty(), "the cache script has no fp8 switch");
        assert!(TrainBase::Krea2.refusal().is_none());
    }

    #[test]
    fn ideogram4_and_qwen21_are_refused_with_their_reason_but_ideogram4_has_a_recipe() {
        assert!(TrainBase::Qwen21.refusal().unwrap().contains("development branch"));
        // The dev commit is written down, and nothing installs it yet.
        assert_eq!(MUSUBI_QWEN21_COMMIT.len(), 40);
        assert_eq!(MUSUBI_TAG, "v0.3.4");
        assert_eq!(TrainBase::Qwen21.blocks_to_swap(TrainPreset::LowVram), "28", "under the 32 blocks");
        assert!(TrainBase::Qwen21.converts_for_comfy());
        assert_eq!(TrainBase::Qwen21.convert_args(), ["--target", "other", "--diffusers_prefix", "transformer"]);
        assert_eq!(TrainBase::ZImage.convert_args(), ["--target", "other"]);
        assert!(TrainBase::Ideogram4.refusal().unwrap().contains("no Ideogram 4 image model"));
        let args = args_for_base(TrainPreset::LowVram, TrainBase::Ideogram4);
        assert_eq!(args.first().map(String::as_str), Some("src/musubi_tuner/ideogram4_train_network.py"));
        assert!(!args.iter().any(|a| a == "--fp8_base"), "the DiT is published in fp8 and loaded as such");
        assert_eq!(value_of(&args, "--blocks_to_swap"), Some("33"));
        assert_eq!(value_of(&args, "--timestep_sampling"), Some("ideogram4_shift"));
    }

    #[test]
    fn each_base_has_its_own_floor_and_z_image_keeps_the_measured_one() {
        let fp8 = train_precision_for_capability(Some((8, 6)));
        let twelve = Some(12 * 1024);
        assert!(super::vram_verdict_for(TrainBase::ZImage, twelve, &fp8, TrainPreset::Standard).is_none());
        assert!(super::vram_verdict_for(TrainBase::Flux2Klein, twelve, &fp8, TrainPreset::Standard).is_none());
        let krea = super::vram_verdict_for(TrainBase::Krea2, twelve, &fp8, TrainPreset::Standard).expect("Krea 2 Normal needs more than 12 GB");
        assert!(krea.contains("estimate for Krea 2"), "{krea}");
        assert!(super::vram_verdict_for(TrainBase::Krea2, twelve, &fp8, TrainPreset::LowVram).is_none());
        assert!(super::low_vram_fallback_for(TrainBase::Krea2, twelve, &fp8, TrainPreset::Standard).is_some(), "a 12 GB card falls back to Low VRAM for Krea 2");
        assert!(super::vram_verdict_for(TrainBase::Krea2, Some(8 * 1024), &fp8, TrainPreset::LowVram).is_some());
        // Z-Image's sentences are unchanged.
        assert_eq!(
            super::vram_verdict_for(TrainBase::ZImage, Some(8 * 1024), &fp8, TrainPreset::Standard),
            super::vram_verdict(Some(8 * 1024), &fp8, TrainPreset::Standard),
        );
    }

    #[test]
    fn the_run_resolves_and_reports_the_files_of_its_base() {
        let src = include_str!("trainer.rs");
        let run = &src[src.find("fn start_character_training_blocking").expect("start fn")..];
        let run = &run[..run.find("pub fn character_training_status").expect("end of run")];
        assert!(run.contains("let base = TrainBase::from_arg(base.as_deref());"));
        assert!(run.contains("base.refusal()"));
        for slot in ["base.dit_candidates()", "base.te_candidates()", "base.vae_candidates()"] {
            assert!(run.contains(slot), "{slot}");
        }
        assert!(run.contains(".arg(base.script(\"cache_latents\"))"));
        assert!(run.contains(".arg(base.script(\"cache_text_encoder_outputs\"))"));
        assert!(!run.contains("DIT_CANDIDATES"), "the run must not fall back to the Z-Image files");
    }
}

/// C31 (Discord, 03.11.2026): Windows, Python 3.11.4 and 3.12, the trainer
/// setup said its Python was one it cannot use, and the log ended at
/// "character trainer install start".
#[cfg(test)]
mod c31_old_pip_and_log_guard {
    fn body_of<'a>(src: &'a str, start: &str, end: &str) -> &'a str {
        let body = &src[src.find(start).expect(start)..];
        &body[..body.find(end).expect(end)]
    }

    #[test]
    fn an_old_pip_in_the_trainer_venv_is_lifted_before_pytorch() {
        let src = include_str!("trainer.rs");
        let body = body_of(src, "fn provision_trainer_env(", "\n}\n");
        let venv = body.find("let vpy = venv_python(root)").expect("the venv is decided");
        let lift = body.find("lift_old_pip_before_torch(&vpy, state, Some(cancel))").expect("the trainer lifts pip like the ComfyUI install");
        let torch = body.find("(3/4): installing PyTorch").expect("the PyTorch step");
        assert!(venv < lift && lift < torch, "after the venv (kept or new), before PyTorch");
        // It runs on every path through here, the repair inside a run included:
        // a kept venv is exactly the one that looped.
        assert!(!body[venv..lift].contains("VenvAction::"), "not only for a new venv");
    }

    #[test]
    fn the_lift_asks_for_pip_24_from_pypi() {
        let line = "pip 23.1.2 from C:\\Users\\a\\AppData\\Roaming\\com.purpledoubled.locally-uncensored\\musubi\\venv\\Lib\\site-packages\\pip (python 3.11)";
        let args = crate::commands::install::pip_upgrade_before_torch_args(Some(line)).expect("pip 23.1.2 from Python 3.11.4 is lifted");
        assert_eq!(args.last().map(String::as_str), Some("pip>=24.0"));
        assert!(!args.iter().any(|a| a.contains("index-url")), "pip comes from PyPI: {args:?}");
        assert_eq!(crate::commands::install::pip_upgrade_before_torch_args(Some("pip 24.0 from x (python 3.12)")), None);
    }

    #[test]
    fn the_setup_steps_and_the_error_reach_the_log_file() {
        let src = include_str!("trainer.rs");
        let push = body_of(src, "fn push_log(", "\n}\n");
        assert!(push.contains("info!("), "LU's own lines go to the log file");
        let status = body_of(src, "fn set_status(", "\n}\n");
        assert!(status.contains("warn!(") && status.contains("info!("), "headlines go there, an error as a warning");
        // pip, musubi and tqdm stay in the panel only.
        let child = body_of(src, "fn push_child_line(", "\n}\n");
        assert!(!child.contains("info!(") && !child.contains("warn!("));
        let run = body_of(src, "fn run_child(", "let exit = loop");
        assert!(run.contains("push_child_line(&run, trimmed)"));
        assert!(!run.contains("push_log(&run, trimmed)"), "a training run would flood the log");
    }
}

/// C31 Nachtrag (Discord, 03.11.2026, Windows): the setup ended before the
/// trainer folder existed, with "none that starts" on a machine whose
/// Python 3.11 and 3.12 run in a cmd window. The trainer now starts its
/// Pythons without PYTHONHOME/PYTHONPATH on Windows, and every Python it
/// skips is logged with the reason.
#[cfg(test)]
mod c31_python_that_does_not_start {
    use super::*;

    fn body_of<'a>(src: &'a str, start: &str, end: &str) -> &'a str {
        let body = &src[src.find(start).expect(start)..];
        &body[..body.find(end).expect(end)]
    }

    const INIT_FS_ENCODING: &str = "Python path configuration:\r\n  PYTHONHOME = 'C:\\Users\\a\\AppData\\Local\\Programs\\Python\\Python313'\r\n  PYTHONPATH = (not set)\r\nFatal Python error: init_fs_encoding: failed to get the Python codec of the filesystem encoding\r\nPython runtime state: core initialized\r\nModuleNotFoundError: No module named 'encodings'\r\n\r\nCurrent thread 0x00001a2c (most recent call first):\r\n  <no Python frame>\r\n";

    #[test]
    fn a_python_that_dies_at_start_up_is_named_with_exit_code_and_cause() {
        assert_eq!(
            probe_failure_detail(Some(1), INIT_FS_ENCODING),
            "exit code 1: Fatal Python error: init_fs_encoding: failed to get the Python codec of the filesystem encoding"
        );
        // Negative control: without the pick, the last line would be this.
        assert!(INIT_FS_ENCODING.trim_end().ends_with("<no Python frame>"));
        assert_eq!(
            probe_failure_detail(Some(1), "Traceback (most recent call last):\n  File \"<string>\", line 1\nImportError: DLL load failed\n"),
            "exit code 1: ImportError: DLL load failed"
        );
        assert_eq!(probe_failure_detail(Some(9009), ""), "exit code 9009");
        assert_eq!(probe_failure_detail(None, "  \n"), "no exit code");
    }

    #[test]
    fn the_trainer_drops_pythonhome_and_pythonpath_on_windows_only() {
        let mut cmd = Command::new("python");
        trainer_child_env(&mut cmd);
        let removed = |k: &str| cmd.get_envs().any(|(n, v)| n == k && v.is_none());
        assert_eq!(removed("PYTHONHOME"), cfg!(target_os = "windows"));
        assert_eq!(removed("PYTHONPATH"), cfg!(target_os = "windows"));
        // What the trainer sets stays set.
        assert!(cmd.get_envs().any(|(n, v)| n == "PYTHONUTF8" && v.is_some()));
    }

    #[test]
    fn every_trainer_python_question_goes_through_the_trainer_probe() {
        let src = include_str!("trainer.rs");
        let base = body_of(src, "fn trainer_base_python(", "\n}\n");
        assert!(base.contains("trainer_python_probe(&p)"));
        assert!(base.contains("it did not start from LU ({why})"), "a skipped Python says why");
        assert!(!base.contains("None => {}"), "nothing is dropped without a line");
        assert!(!base.contains("python_version_and_arch"));
        let provision = body_of(src, "fn provision_trainer_env(", "\n}\n");
        assert!(provision.contains("trainer_python_probe(&vpy_path.to_string_lossy())"), "the venv check too");
        let listing = body_of(src, "fn python_version_next_step(", "\n}\n");
        assert!(listing.contains("does not start from LU: {why}"));
        let probe = body_of(src, "fn trainer_python_probe(", "\n}\n");
        assert!(probe.contains("trainer_child_env(&mut cmd)"));
    }

    #[test]
    fn comfyui_and_the_other_python_calls_keep_their_environment() {
        // The fix is the trainer's: python_command, which ComfyUI and every
        // other lane use, does not drop PYTHONHOME.
        let python = include_str!("../python.rs");
        let shared = body_of(python, "pub fn python_command<", "\n}\n");
        assert!(shared.contains("let mut cmd = Command::new(python_bin)"), "the shared builder itself");
        assert!(!shared.contains("env_remove"), "no variable is dropped there");
    }

    #[cfg(unix)]
    #[test]
    fn the_probe_reports_a_failing_interpreter_and_reads_a_working_one() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let fake = dir.path().join("python3.11");
        fs::write(&fake, "#!/bin/sh\necho 'Fatal Python error: init_fs_encoding: failed' >&2\necho '  <no Python frame>' >&2\nexit 1\n").unwrap();
        fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
        let err = trainer_python_probe(&fake.to_string_lossy()).unwrap_err();
        assert_eq!(err, "exit code 1: Fatal Python error: init_fs_encoding: failed");
        let gone = dir.path().join("python3.13");
        assert!(trainer_python_probe(&gone.to_string_lossy()).unwrap_err().starts_with("it could not be started: "));
        if let Ok(real) = which::which("python3") {
            let (v, arch_ok) = trainer_python_probe(&real.to_string_lossy()).expect("a working python3 answers");
            assert!(python_major_minor(&v).is_some(), "{v}");
            assert!(arch_ok, "off Windows the architecture is not checked");
        }
    }
}

#[cfg(test)]
mod setup_tests {
    use super::*;

    #[test]
    fn an_rtx_50_with_the_right_torch_is_not_reinstalled() {
        // David's PC, 21.11.2026: every Set up on a 5080 ran --force-reinstall.
        assert!(!torch_needs_replacing(false, Some(12), false, true, Some((12, 8)), Some((12, 8)), false));
        assert!(!torch_needs_replacing(false, Some(12), false, true, Some((13, 0)), Some((12, 8)), false), "a newer build serves the card");
    }

    #[test]
    fn torch_is_replaced_when_it_is_wrong_or_half_there() {
        assert!(torch_needs_replacing(false, Some(12), false, true, Some((12, 1)), Some((12, 8)), false), "cu121 on Blackwell");
        assert!(torch_needs_replacing(false, Some(12), false, true, None, Some((12, 8)), false), "a CPU build on Blackwell");
        assert!(torch_needs_replacing(false, Some(8), true, true, Some((12, 1)), Some((12, 1)), false), "an interrupted setup");
        assert!(torch_needs_replacing(true, Some(8), false, true, Some((12, 1)), Some((12, 1)), false), "a repair");
    }

    #[test]
    fn a_torch_from_pypi_is_replaced_on_every_card() {
        // A138, 11.12.2026: bitsandbytes 0.51.0 pulled PyPI's torch 2.15.0
        // into cu121 venvs. On Windows that is a CPU build (no CUDA in its
        // version.py), on Linux a CUDA build of PyPI's choice; neither carries
        // a channel tag, and both must go, also on a pre-Blackwell card.
        assert!(torch_is_off_channel(Some("2.15.0")));
        assert!(!torch_is_off_channel(Some("2.5.1+cu121")));
        assert!(!torch_is_off_channel(Some("2.9.1+rocm6.4")));
        assert!(!torch_is_off_channel(None), "no torch is a first install, not a wrong one");
        assert!(torch_needs_replacing(false, Some(8), false, true, None, Some((12, 1)), true), "Windows: CPU torch on an RTX 30");
        assert!(torch_needs_replacing(false, Some(8), false, true, Some((13, 0)), Some((12, 1)), true), "Linux: PyPI's CUDA torch");
        assert!(torch_needs_replacing(false, None, false, true, None, None, true), "a ROCm venv that got PyPI's torch");
        assert!(!torch_needs_replacing(false, Some(8), false, false, None, Some((12, 1)), true), "nothing there to replace");
    }

    #[test]
    fn the_constraints_hold_torch_to_the_exact_build_and_pin_bitsandbytes() {
        let c = trainer_constraints(Some("2.5.1+cu121"), Some("0.20.1+cu121"));
        let pins: Vec<&str> = c.lines().filter(|l| !l.starts_with('#')).collect();
        assert_eq!(pins, ["torch==2.5.1+cu121", "torchvision==0.20.1+cu121", "bitsandbytes==0.50.2"]);
        // Nothing readable: bitsandbytes is still pinned, torch is not guessed.
        let c = trainer_constraints(None, None);
        assert_eq!(c.lines().filter(|l| !l.starts_with('#')).collect::<Vec<_>>(), ["bitsandbytes==0.50.2"]);
        // 0.51.0 wants torch>=2.6; the cu121 channel ends at 2.5.1.
        assert!(!TRAINER_PINS.iter().any(|p| p.starts_with("bitsandbytes==0.51")));
    }

    #[test]
    fn the_installed_versions_are_read_from_the_dist_info_names() {
        let root = std::env::temp_dir().join(format!("lu-a138-dist-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let sp = root.join("venv").join("lib").join("python3.12").join("site-packages");
        fs::create_dir_all(sp.join("torch-2.5.1+cu121.dist-info")).unwrap();
        fs::create_dir_all(sp.join("torchvision-0.20.1+cu121.dist-info")).unwrap();
        fs::create_dir_all(sp.join("torch_audio_helper-1.0.dist-info")).unwrap();
        assert_eq!(installed_dist_version(&root, "torch").as_deref(), Some("2.5.1+cu121"));
        assert_eq!(installed_dist_version(&root, "torchvision").as_deref(), Some("0.20.1+cu121"));
        assert_eq!(installed_dist_version(&root, "bitsandbytes"), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_trainer_package_is_installed_with_the_constraints() {
        // The proof that step 4 cannot swap torch again: the constraints are
        // written from what step 3 left, and handed to that very pip call.
        let src = include_str!("trainer.rs");
        let body = &src[src.find("fn provision_trainer_env(").expect("provision")..];
        let step4 = &body[body.find("// 4) musubi + deps").expect("step 4")..];
        let step4 = &step4[..step4.find("\"musubi install\"").expect("musubi install")];
        let write = step4.find("fs::write(&constraints_path").expect("constraints written in step 4");
        let pip = step4.find(r#""-c", &constraints_arg, "-e", ".""#).expect("pip gets -c before -e .");
        assert!(write < pip, "written before pip runs");
        assert!(step4.contains(r#"installed_dist_version(root, "torch")"#));
        assert!(step4.contains(r#"installed_dist_version(root, "torchvision")"#));
    }

    #[test]
    fn nothing_to_replace_on_a_first_install_or_an_older_card() {
        assert!(!torch_needs_replacing(false, Some(12), false, false, None, Some((12, 8)), false));
        assert!(!torch_needs_replacing(false, Some(8), false, true, Some((12, 1)), Some((12, 8)), false));
        assert!(!torch_needs_replacing(false, None, false, true, None, None, false));
    }

    #[test]
    fn the_cuda_build_is_read_from_torch_and_from_the_index() {
        assert_eq!(torch_cuda_in_version_file("__version__ = '2.7.1+cu128'\ncuda: Optional[str] = '12.8'\n"), Some((12, 8)));
        assert_eq!(torch_cuda_in_version_file("cuda = '12.1'\n"), Some((12, 1)));
        assert_eq!(torch_cuda_in_version_file("cuda: Optional[str] = None\n"), None);
        assert_eq!(index_cuda("https://download.pytorch.org/whl/cu128"), Some((12, 8)));
        assert_eq!(index_cuda("https://download.pytorch.org/whl/cu121/"), Some((12, 1)));
        assert_eq!(index_cuda("https://download.pytorch.org/whl/rocm6.3"), None);
        assert_eq!(index_cuda("https://download.pytorch.org/whl/cpu"), None);
    }

    #[test]
    fn a_stopped_setup_is_remembered_across_a_restart_and_pip_leftovers_go() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let site = root.join("venv").join("Lib").join("site-packages");
        fs::create_dir_all(site.join("~orch")).unwrap();
        fs::create_dir_all(site.join("torch")).unwrap();
        assert!(!setup_was_interrupted(root));
        mark_setup_unfinished(root);
        assert!(setup_was_interrupted(root));
        remove_pip_leftovers(root);
        assert!(!site.join("~orch").exists(), "pip's parked copy is gone");
        assert!(site.join("torch").exists(), "the package itself stays");
        mark_setup_finished(root);
        assert!(!setup_was_interrupted(root));
    }

    #[test]
    fn the_plan_names_only_what_is_missing() {
        assert!(setup_plan_items(false, false, false, false).is_empty());
        let all = setup_plan_items(true, true, true, true);
        assert_eq!(all.len(), 4);
        let bytes: u64 = all.iter().map(|(_, b)| b).sum();
        assert!((3_000_000_000..3_200_000_000).contains(&bytes), "the screen says about 3 GB: {bytes}");
    }
}

/// purple test 3.1.7, F3: the setup left about 2.8 GB of pip downloads in the
/// global pip cache of the user's profile, and they stayed there after LU was
/// removed. The setup now keeps pip's cache in the trainer folder and empties
/// that one folder once the environment loads.
#[cfg(test)]
mod f3_the_setup_cleans_its_own_pip_cache {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("lu-trainer-f3-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn the_setup_pip_calls_write_into_the_trainer_folder_even_on_the_default_root() {
        let root = Path::new("/data/musubi");
        let mut cmd = Command::new("python");
        apply_setup_cache_env(&mut cmd, root, false);
        let envs: Vec<(String, Option<String>)> = cmd
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned())))
            .collect();
        let tmp = Some(root.join("cache").join("pip-tmp").to_string_lossy().into_owned());
        assert_eq!(
            envs,
            vec![
                ("PIP_CACHE_DIR".to_string(), Some(root.join("cache").join("pip").to_string_lossy().into_owned())),
                ("TEMP".to_string(), tmp.clone()),
                ("TMP".to_string(), tmp.clone()),
                ("TMPDIR".to_string(), tmp),
            ],
            "only pip moves on the default root, the model caches stay where they were",
        );
        assert_eq!(setup_pip_cache(root), trainer_cache_env(root)[0].1, "the same folder the customized root uses");
    }

    #[test]
    fn clearing_removes_only_the_trainer_pip_cache() {
        let root = scratch("only");
        let pip = root.join("cache").join("pip").join("http-v2");
        fs::create_dir_all(&pip).unwrap();
        fs::write(pip.join("torch.whl"), vec![0u8; 4096]).unwrap();
        let hf = root.join("cache").join("huggingface");
        fs::create_dir_all(&hf).unwrap();
        fs::write(hf.join("model.safetensors"), b"keep").unwrap();
        fs::create_dir_all(root.join("venv")).unwrap();

        let (dir, bytes) = clear_setup_pip_cache(&root).expect("there was a cache to clear");
        assert_eq!(dir, root.join("cache").join("pip"));
        assert_eq!(bytes, 4096);
        assert!(!dir.exists());
        assert!(hf.join("model.safetensors").exists(), "the model cache is not the setup's to clear");
        assert!(root.join("venv").exists());
        assert!(clear_setup_pip_cache(&root).is_none(), "nothing left, nothing to say");
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_its_place_is_not_followed() {
        let root = scratch("link");
        let elsewhere = root.join("someone-elses-cache");
        fs::create_dir_all(&elsewhere).unwrap();
        fs::write(elsewhere.join("wheel"), b"x").unwrap();
        fs::create_dir_all(root.join("cache")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, root.join("cache").join("pip")).unwrap();
        assert!(clear_setup_pip_cache(&root).is_none());
        assert!(elsewhere.join("wheel").exists());
        let _ = fs::remove_dir_all(&root);
    }

    /// B8: a stop while pip unpacks torch. pip is killed and cannot clean up;
    /// what it unpacked stays in the setup's temp folder, and the guard
    /// takes the folder away when the setup ends, however it ends.
    #[test]
    fn b8_a_stopped_setup_leaves_no_pip_temp_behind() {
        let root = scratch("b8");
        {
            let _tmp = SetupPipTmp::enter(&root);
            let unpack = setup_pip_tmp(&root).join("pip-unpack-x1y2");
            fs::create_dir_all(&unpack).unwrap();
            fs::write(unpack.join("torch-2.9.1-cp312-win_amd64.whl"), vec![0u8; 8192]).unwrap();
            // The stop: the setup returns with an error from here.
        }
        assert!(!setup_pip_tmp(&root).exists(), "pip's temp folder must go with the setup");
        assert!(root.join("cache").exists(), "nothing else of the trainer folder is touched");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn b8_a_leftover_of_a_killed_app_goes_at_the_next_setup() {
        let root = scratch("b8-left");
        fs::create_dir_all(setup_pip_tmp(&root).join("pip-install-old")).unwrap();
        let tmp = SetupPipTmp::enter(&root);
        assert!(setup_pip_tmp(&root).is_dir());
        assert!(!setup_pip_tmp(&root).join("pip-install-old").exists());
        drop(tmp);
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn b8_a_link_in_the_temp_place_is_not_followed() {
        let root = scratch("b8-link");
        let elsewhere = root.join("someone-elses-temp");
        fs::create_dir_all(&elsewhere).unwrap();
        fs::write(elsewhere.join("keep"), b"x").unwrap();
        fs::create_dir_all(root.join("cache")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, setup_pip_tmp(&root)).unwrap();
        drop(SetupPipTmp::enter(&root));
        assert!(elsewhere.join("keep").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn b8_the_guard_stands_before_both_pip_steps() {
        let src = include_str!("trainer.rs");
        let start = src.find("fn provision_trainer_env(").expect("provision");
        let body = &src[start..start + src[start..].find("\n}\n").expect("end")];
        let guard = body.find("let _pip_tmp = SetupPipTmp::enter(root);").expect("the setup has no pip temp guard");
        let torch = body.find("\"torch install\"").expect("torch step");
        assert!(guard < torch, "the guard must stand before the torch step");
    }

    #[test]
    fn the_setup_uses_it_and_clears_it_only_after_the_environment_loads() {
        let src = include_str!("trainer.rs");
        let start = src.find("fn provision_trainer_env(").expect("provision");
        let body = &src[start..start + src[start..].find("\n}\n").expect("end")];
        assert_eq!(body.matches("apply_setup_cache_env(&mut").count(), 2, "torch and the package step");
        assert!(!body.contains("apply_trainer_cache_env(&mut"), "no setup pip call left on the old cache rule");
        let probe = body.find("\"after setup\")").expect("probe");
        let cleared: Vec<usize> = body.match_indices("log_setup_pip_cache_cleared(root, state)").map(|(i, _)| i).collect();
        assert_eq!(cleared.len(), 2, "both ways out that end in a loading environment");
        assert!(cleared.iter().all(|&i| i > probe), "never before the environment was proven to load");
    }
}
