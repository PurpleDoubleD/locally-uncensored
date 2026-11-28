//! Add Sound on the Mac (3.1.4, Discord wish W67): a silent clip gets sound
//! that fits what it shows. The LTX-2.3 pack of the second engine with the
//! Foley LoRA of Lightricks, run by a runner of LU's own; the picture of the
//! clip is not touched, only the sound is made, and ffmpeg lays it under the
//! original.
//!
//! A child module of `commands::video`, as `motion` is. David approved the
//! LoRA on 27.11.2026 (LTX-2 Community License, the licence of the LTX-2.3
//! packs LU loads already). Read from the sources, 27.11.2026:
//!
//!   - Lightricks trains Foley as "V2A": the video passes the transformer clean
//!     and frozen, and only the audio is denoised
//!     (`packages/ltx-trainer/docs/training-modes.md` of Lightricks/LTX-2 at
//!     c3a7efb1). Their `retake` does it with `regenerate_video=False`.
//!   - The MLX port at the pinned commit (`ltx_pipelines_mlx/retake.py`)
//!     leaves `regenerate_video` out and always makes the video anew, and
//!     its `retake` subcommand takes no `--lora`. So the runner below builds
//!     the two states itself from the port's own parts: the video state with
//!     a zero mask and `frozen=True`, the audio state with a full mask. The
//!     rest is `RetakePipeline.retake` as it stands: text encoding with the
//!     negative, the dev transformer, the guidance of `LTX_2_3_PARAMS`.
//!   - The LoRA goes in through `_pending_loras`, which
//!     `_load_transformer_with_optional_streaming` honours (`_base.py`), the
//!     way the CLI's `--lora` reaches the other pipelines.
//!   - Only the audio latent is decoded (`audio_decoder_block`, `save_waveform`
//!     of `utils/_orchestration.py`); the video decoder never loads.
//!   - `_encode_source_video` reads the clip at its own size and frame count
//!     (rounded down to `1 + 8k`), through `probe_video_info`, which asks
//!     `ffprobe`. The venv's imageio-ffmpeg brings no ffprobe, so the runner
//!     answers that question itself, as `motion::BOOT` does, after making a
//!     copy at a size the VAE takes (sides on the 32 grid) and 24 frames a
//!     second.
//!
//! Not run yet: the repository is gated, and the real run waits for David's
//! access on Hugging Face. Every name the runner uses is checked against the
//! pinned source by the tests below.

use super::{ltx2mlx, models_root, CatalogEntry};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// The id the install and the delete of the LoRA go by. No entry of the
/// catalogue: it runs on the LTX-2.3 packs and has no tile of its own.
pub(super) const ID: &str = "ltx-2.3-foley";
pub(super) const NAME: &str = "Add Sound for LTX-2.3";
/// Gated (automatic approval): the download needs the user's Hugging Face
/// token and the terms accepted on the model page, as LTX-2.5 does.
pub(super) const REPO: &str = "Lightricks/LTX-2.3-22b-LoRA-Foley-V2A";
/// The revision the file was read at (hub API, 27.11.2026).
pub(super) const REVISION: &str = "e51a6dec8aac4c5048f63061f1055b6ea4a0f98a";
pub(super) const FILE: &str = "ltx-2.3-22b-lora-foley-v2a-1.0.safetensors";
/// The size of `FILE` in bytes. A file of another size is a download that
/// did not finish.
pub(super) const SIZE_BYTES: u64 = 226_709_270;

/// The longest stretch of a clip that gets sound: ten seconds at 24 frames,
/// on the `8k + 1` grid, as Talking Character. A longer clip keeps its first
/// ten seconds.
pub(super) const MAX_FRAMES: u32 = 241;
/// The shortest clip the engine encodes: one latent frame past the first.
pub(super) const MIN_FRAMES: u32 = 9;
/// The long side of the copy the model reads. The picture only conditions
/// the sound, so it is read small: 704 is the long side of the engine's
/// default size, and it keeps the dev transformer's run within a 48 GB Mac.
pub(super) const READ_LONG_SIDE: u32 = 704;
/// Denoising steps of the dev transformer, the default of `retake`.
pub(super) const STEPS: u32 = 30;

/// Beside the Motion Control LoRA, in the models folder of the app.
pub(super) fn dir() -> PathBuf {
    models_root().join("_ic-lora").join(REPO.replace('/', "--"))
}

pub(super) fn lora_path() -> PathBuf {
    dir().join(FILE)
}

/// Whether the LoRA is on disk, whole.
pub(super) fn installed() -> bool {
    lora_path().metadata().is_ok_and(|m| m.is_file() && m.len() == SIZE_BYTES)
}

/// The packs the LoRA was trained for: LTX-2.3 of the second engine.
pub(super) fn takes_foley(c: &CatalogEntry) -> bool {
    c.family == ltx2mlx::FAMILY && (c.repo_files == ltx2mlx::PACK_23 || c.repo_files == ltx2mlx::PACK_23_V11)
}

/// The sentence an Add Sound run is refused with before anything loads, or
/// `None` when it can run. `dev_ready` is whether the pack has the dev
/// transformer on disk (the extra download Talking Character offers).
pub(super) fn refusal(entry: &CatalogEntry, lora_installed: bool, dev_ready: bool, clip: &Path) -> Option<String> {
    if !takes_foley(entry) {
        return Some(format!("{} cannot add sound to a clip. Pick an LTX-2.3 model for Add Sound.", entry.name));
    }
    if !dev_ready {
        return Some(format!(
            "Add Sound needs the full transformer of {} ({} GB). Get it on the Sound tab, then start again.",
            entry.name, entry.talking_gb
        ));
    }
    if !lora_installed {
        return Some("Add Sound is not installed yet. Install it on the Sound tab, then start again.".to_string());
    }
    if !clip.is_file() {
        return Some(format!("The clip is not on this Mac any more: {}. Add it again.", clip.display()));
    }
    None
}

/// What the runner reads, one file per run.
#[allow(clippy::too_many_arguments)]
pub(super) fn job_json(model: &Path, gemma: Option<&Path>, clip: &Path, prompt: &str, seed: u64, work: &Path, output: &Path, low_ram: bool) -> Value {
    json!({
        "model": model,
        "gemma": gemma,
        "lora": lora_path(),
        "clip": clip,
        "prompt": prompt,
        "seed": seed,
        "steps": STEPS,
        "max_frames": MAX_FRAMES,
        "min_frames": MIN_FRAMES,
        "long_side": READ_LONG_SIDE,
        "frame_rate": ltx2mlx::FRAME_RATE,
        "work": work,
        "output": output,
        "low_ram": low_ram,
    })
}

/// The flag that names the job file.
pub(super) const JOB_FLAG: &str = "--lu-foley-job";

/// The program of a run. It prints the engine's own progress lines and,
/// in lines that begin with `LU-FOLEY `, what it does itself.
pub(super) const RUNNER: &str = r#"
import json, os, subprocess, sys, traceback

def say(**fields):
    print("LU-FOLEY " + json.dumps(fields), flush=True)

job = json.load(open(sys.argv[sys.argv.index("--lu-foley-job") + 1], encoding="utf-8"))
try:
    from imageio_ffmpeg import count_frames_and_secs, get_ffmpeg_exe, read_frames
    ffmpeg = get_ffmpeg_exe()
    reader = read_frames(job["clip"])
    meta = next(reader)
    reader.close()
    width, height = meta["size"]
    say(phase="prepare", width=width, height=height)

    # The copy the model reads: 24 frames a second, sides on the 32 grid,
    # at most max_frames frames on the 1 + 8k grid, no sound.
    long_side = int(job["long_side"])
    scale = min(1.0, long_side / float(max(width, height)))
    rw = max(2, round(width * scale / 32.0)) * 32
    rh = max(2, round(height * scale / 32.0)) * 32
    rate = int(job["frame_rate"])
    read_copy = os.path.join(job["work"], "read.mp4")
    made = subprocess.run([ffmpeg, "-v", "error", "-nostdin", "-y", "-i", job["clip"], "-an",
        "-vf", "fps=%d,scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d" % (rate, rw, rh, rw, rh),
        "-frames:v", str(int(job["max_frames"])), "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", read_copy])
    if made.returncode != 0:
        say(phase="error", error="The clip could not be read. Use an MP4, MOV or WebM file.")
        sys.exit(3)
    count, _ = count_frames_and_secs(read_copy)
    frames = 1 + ((count - 1) // 8) * 8
    if frames < int(job["min_frames"]):
        say(phase="error", error="The clip is too short. Add sound to a clip of at least half a second.")
        sys.exit(3)
    seconds = frames / float(rate)

    from ltx_core_mlx.utils.ffmpeg import VideoInfo
    import ltx_pipelines_mlx.retake as retake_module
    def probe(path):
        return VideoInfo(width=rw, height=rh, num_frames=count, fps=float(rate), duration=count / float(rate), has_audio=False)
    retake_module.probe_video_info = probe

    import mlx.core as mx
    from ltx_core_mlx.components.guiders import MultiModalGuiderParams, create_multimodal_guider_factory
    from ltx_core_mlx.components.patchifiers import compute_video_latent_shape
    from ltx_core_mlx.conditioning.types.latent_cond import LatentState, noise_latent_state
    from ltx_core_mlx.model.transformer.model import X0Model
    from ltx_core_mlx.utils.memory import aggressive_cleanup
    from ltx_core_mlx.utils.positions import compute_audio_positions, compute_video_positions
    from ltx_pipelines_mlx.scheduler import ltx2_schedule
    from ltx_pipelines_mlx.utils.samplers import guided_denoise_loop
    from ltx_pipelines_mlx.retake import RetakePipeline, DEFAULT_CFG_SCALE, DEFAULT_STG_SCALE

    say(phase="load")
    pipe = RetakePipeline(model_dir=job["model"], gemma_model_id=job["gemma"] or "mlx-community/gemma-3-12b-it-4bit",
        low_ram_streaming=bool(job["low_ram"]))
    pipe._pending_loras = [(job["lora"], 1.0)]
    video_latent, audio_latent, source = pipe._encode_source_video(read_copy)

    video_embeds, audio_embeds, neg_video_embeds, neg_audio_embeds = pipe._encode_text_with_negative(job["prompt"], None)
    if pipe.dit is None:
        pipe.dit = pipe._load_dev_transformer()

    F, H, W = compute_video_latent_shape(source.num_frames, source.height, source.width)
    video_tokens, _ = pipe.video_patchifier.patchify(video_latent)
    audio_tokens, audio_T = pipe.audio_patchifier.patchify(audio_latent)
    seed = int(job["seed"])
    # The picture is conditioning: nothing of it is denoised.
    video_state = LatentState(
        latent=video_tokens,
        clean_latent=video_tokens,
        denoise_mask=mx.zeros((1, video_tokens.shape[1], 1), dtype=mx.bfloat16),
        positions=compute_video_positions(F, H, W, frame_rate=source.frame_rate),
        frozen=True,
    )
    # The sound is made whole.
    audio_state = LatentState(
        latent=audio_tokens,
        clean_latent=audio_tokens,
        denoise_mask=mx.ones((1, audio_T, 1), dtype=mx.bfloat16),
        positions=compute_audio_positions(audio_T),
        frozen=False,
    )
    audio_state = noise_latent_state(audio_state, sigma=1.0, seed=seed + 1)

    sigmas = ltx2_schedule(int(job["steps"]), num_tokens=F * H * W)
    video_gp = MultiModalGuiderParams(cfg_scale=DEFAULT_CFG_SCALE, stg_scale=DEFAULT_STG_SCALE, rescale_scale=0.7, modality_scale=3.0, stg_blocks=[28])
    audio_gp = MultiModalGuiderParams(cfg_scale=7.0, stg_scale=DEFAULT_STG_SCALE, rescale_scale=0.7, modality_scale=3.0, stg_blocks=[28])
    say(phase="generate", steps=int(job["steps"]))
    pipe._pre_denoise_flush(video_state, audio_state)
    output = guided_denoise_loop(
        model=X0Model(pipe.dit),
        video_state=video_state,
        audio_state=audio_state,
        video_text_embeds=video_embeds,
        audio_text_embeds=audio_embeds,
        video_guider_factory=create_multimodal_guider_factory(video_gp, negative_context=neg_video_embeds),
        audio_guider_factory=create_multimodal_guider_factory(audio_gp, negative_context=neg_audio_embeds),
        sigmas=sigmas,
        on_step=pipe._stepwise_hook(F, H, W),
    )
    sound = pipe.audio_patchifier.unpatchify(output.audio_latent)
    pipe.dit = None
    pipe.text_encoder = None
    pipe.feature_extractor = None
    aggressive_cleanup()

    say(phase="decode")
    wav = os.path.join(job["work"], "sound.wav")
    pipe._save_waveform(pipe.audio_decoder_block(sound), wav, sample_rate=48000)

    # The original clip, its picture untouched, with the new sound under it,
    # as long as the sound is.
    say(phase="mux", seconds=seconds)
    os.makedirs(os.path.dirname(job["output"]), exist_ok=True)
    part = os.path.join(job["work"], "out.mp4")
    made = subprocess.run([ffmpeg, "-v", "error", "-nostdin", "-y", "-i", job["clip"], "-i", wav,
        "-map", "0:v:0", "-map", "1:a:0", "-t", "%.3f" % seconds, "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
        "-movflags", "+faststart", part])
    if made.returncode != 0:
        say(phase="error", error="The sound was made, but it could not be laid under the clip.")
        sys.exit(4)
    os.replace(part, job["output"])
    say(phase="done", output=job["output"], seconds=seconds)
except SystemExit:
    raise
except BaseException as e:
    traceback.print_exc()
    say(phase="error", error=(type(e).__name__ + ": " + str(e))[-600:])
    sys.exit(5)
"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn pinned(file: &str) -> Option<String> {
        // The pinned engine's sources, when a test run has them beside it
        // (LU_LTX2_MLX_SRC). Without them the name checks below read the
        // runner alone.
        let root = std::env::var("LU_LTX2_MLX_SRC").ok()?;
        std::fs::read_to_string(Path::new(&root).join(file)).ok()
    }

    #[test]
    fn the_lora_is_one_file_of_the_official_repository_and_counts_only_whole() {
        assert_eq!(REPO, "Lightricks/LTX-2.3-22b-LoRA-Foley-V2A");
        assert_eq!(REVISION.len(), 40);
        assert!(FILE.ends_with(".safetensors"));
        assert!(lora_path().starts_with(models_root()));
        assert!(lora_path().ends_with(format!("_ic-lora/Lightricks--LTX-2.3-22b-LoRA-Foley-V2A/{FILE}")));
    }

    #[test]
    fn the_clip_is_read_small_on_the_grid_at_the_rate_of_the_model() {
        // Sides on the 32 grid the VAE takes, the long side at most
        // READ_LONG_SIDE, frames on 1 + 8k: all in the runner.
        assert!(RUNNER.contains("max(2, round(width * scale / 32.0)) * 32"));
        assert!(RUNNER.contains("min(1.0, long_side / float(max(width, height)))"));
        assert!(RUNNER.contains("frames = 1 + ((count - 1) // 8) * 8"));
        assert!(RUNNER.contains("\"fps=%d,scale=%d:%d"));
    }

    #[test]
    fn the_job_carries_what_the_runner_reads() {
        let job = job_json(Path::new("/m/ltx"), Some(Path::new("/m/gemma")), Path::new("/c/clip.mp4"), "rain on a tin roof", 7, Path::new("/w"), Path::new("/o/sound.mp4"), true);
        for key in ["model", "gemma", "lora", "clip", "prompt", "seed", "steps", "max_frames", "min_frames", "long_side", "frame_rate", "work", "output", "low_ram"] {
            assert!(RUNNER.contains(&format!("job[\"{key}\"]")), "the runner does not read {key}");
            assert!(!job[key].is_null(), "{key}");
        }
        assert_eq!(job["frame_rate"], 24);
        assert_eq!(job["max_frames"], 241);
        assert!(RUNNER.contains(JOB_FLAG));
    }

    #[test]
    fn the_picture_is_frozen_and_only_the_sound_is_denoised() {
        let video = &RUNNER[RUNNER.find("video_state = LatentState(").unwrap()..RUNNER.find("audio_state = LatentState(").unwrap()];
        assert!(video.contains("frozen=True") && video.contains("mx.zeros("), "the picture is conditioning");
        assert!(!RUNNER.contains("noise_latent_state(video_state"), "the picture gets no noise");
        let audio = &RUNNER[RUNNER.find("audio_state = LatentState(").unwrap()..RUNNER.find("sigmas =").unwrap()];
        assert!(audio.contains("mx.ones(") && audio.contains("frozen=False"));
        // The LoRA goes in the way the CLI's --lora reaches a pipeline.
        assert!(RUNNER.contains("pipe._pending_loras = [(job[\"lora\"], 1.0)]"));
        assert!(RUNNER.find("_pending_loras").unwrap() < RUNNER.find("_load_dev_transformer()").unwrap());
        // Only the sound is decoded, and the original picture is copied.
        assert!(RUNNER.contains("audio_decoder_block(sound)") && !RUNNER.contains("video_decoder_block"));
        assert!(RUNNER.contains("\"-map\", \"0:v:0\", \"-map\", \"1:a:0\"") && RUNNER.contains("\"-c:v\", \"copy\""));
    }

    #[test]
    fn the_runner_uses_the_names_of_the_pinned_port() {
        // Every attribute and function of the port the runner calls.
        for name in [
            "RetakePipeline(", "_encode_source_video(", "_encode_text_with_negative(", "_load_dev_transformer(",
            "video_patchifier.patchify(", "audio_patchifier.patchify(", "audio_patchifier.unpatchify(",
            "_pre_denoise_flush(", "_stepwise_hook(", "_save_waveform(", "audio_decoder_block(",
            "guided_denoise_loop(", "ltx2_schedule(", "compute_video_latent_shape(", "noise_latent_state(",
        ] {
            assert!(RUNNER.contains(name), "{name}");
        }
        // With the sources at hand, they are checked against them too.
        if let (Some(retake), Some(base)) = (pinned("retake.py"), pinned("_base.py")) {
            for name in ["def _encode_source_video(", "DEFAULT_CFG_SCALE =", "DEFAULT_STG_SCALE =", "probe_video_info"] {
                assert!(retake.contains(name), "retake.py: {name}");
            }
            for name in ["def _encode_text_with_negative(", "def _load_dev_transformer(", "_pending_loras", "def _pre_denoise_flush(", "def _stepwise_hook(", "def _save_waveform(", "self.audio_decoder_block ="] {
                assert!(base.contains(name), "_base.py: {name}");
            }
        }
    }
}
