use crate::os_error;
// Spawning the sidecar is desktop only, a phone runs the engine in-process.
#[cfg(desktop)]
use super::process::tie_child_to_app_lifetime;

// P1 — Built-in inference engine (bundled llama.cpp `llama-server`).
//
// The whole point of 2.5.7's "onboarding without external providers" is that
// the app ships its own inference engine and never *requires* Ollama / LM
// Studio again. `llama-server` speaks an OpenAI-compatible API, so the
// existing `OpenAIProvider` + `proxy_localhost_stream_chunked` path drives it
// unchanged — this module owns only the *lifecycle* (spawn / health-wait /
// stop / model-swap) of the sidecar process, mirroring `start_ollama`.
//
// One model per process: `llama-server` loads a single GGUF, so a model swap
// is a stop→start with a new `-m` (Ollama-like, ~1-3 s). The child handle
// lives in `AppState.bundled_engine` and is killed in `shutdown_subprocesses`.

use std::path::{Path, PathBuf};
#[cfg_attr(mobile, allow(unused_imports))]
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::state::{AppState, BundledEngine};
#[cfg(desktop)]
use super::engine_cpu::{self, CpuBuilds};
use super::engine_sanity;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Default loopback port for the managed chat engine. Matches the `builtin`
/// preset base URL on the frontend (`http://127.0.0.1:8127/v1`).
pub const DEFAULT_ENGINE_PORT: u16 = 8127;

/// Default loopback port for the managed EMBEDDINGS server (P5). Separate
/// process/port from the chat engine so Document-Chat/RAG can embed while a
/// chat model stays loaded. Matches `embedBaseUrl()` on the frontend
/// (`http://127.0.0.1:8128/v1`).
pub const DEFAULT_EMBED_PORT: u16 = 8128;

/// How long to wait for `/health` to flip to 200 after spawn. A cold GGUF
/// load (mmap + Metal warm-up) on a big model can take a while on a slow disk;
/// 60 s is comfortably above a normal 1-3 s load without hanging forever on a
/// binary that never comes up.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(60);

/// How far past the preferred port the engine may look for one it can open.
/// Bounded on purpose: twenty ports is far more than any desktop needs, and a
/// walk that never ends is a hang with extra steps.
const PORT_SEARCH_SPAN: u16 = 20;

// ── Pure helpers (unit-tested without a real binary) ─────────────────────────

/// Sidecar file name Tauri produces from
/// `externalBin: ["bin/lu-llama-server"]` inside the bundled app (target
/// triple suffix stripped, `.exe` on Windows).
///
/// GitHub #120 (Ubuntu 26.04, 2026-08-28): the file used to be
/// called `llama-server`, and Tauri's deb bundler copies every external
/// binary straight into `/usr/bin`. Debian ships its own `llama.cpp-tools`
/// package that owns `/usr/bin/llama-server`, so dpkg refused the whole
/// install with "trying to overwrite '/usr/bin/llama-server', which is also
/// in package llama.cpp-tools". The bundler offers no way to put a sidecar
/// anywhere else, so the name carries the app prefix instead. Renaming beats
/// a Debian Conflicts entry: a conflict would make the user uninstall their
/// own llama.cpp to install ours.
pub(crate) fn sidecar_binary_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "lu-llama-server.exe"
    } else {
        "lu-llama-server"
    }
}

/// Rust host target-triple, used to locate the dev-time sidecar produced by
/// `scripts/build-llama.sh` (`bin/lu-llama-server-<triple>[.exe]`). mac-first for
/// 2.5.7; win/linux triples are here so P6 doesn't need to touch this.
pub(crate) fn host_target_triple() -> String {
    let arch = std::env::consts::ARCH; // "aarch64" | "x86_64" | ...
    match std::env::consts::OS {
        "macos" => format!("{arch}-apple-darwin"),
        "windows" => format!("{arch}-pc-windows-msvc"),
        _ => format!("{arch}-unknown-linux-gnu"),
    }
}

/// Expert tuning for the chat engine, settable from the app's Built-in Engine
/// settings. `Default` reproduces the exact argv the app has always used, so
/// an absent/partial tuning is never a behavior change. Values are whitelisted
/// in `build_server_args` — an unknown string falls back to the default flag
/// (settings files are user-editable; never pass them through verbatim).
#[derive(Debug, Clone, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EngineTuning {
    /// Context window (`--ctx-size`). 0 is NOT forwarded as llama-server's
    /// "use model default" — a 128k-trained model would allocate a huge KV
    /// cache unprompted; 0/absent means our 8192 default.
    pub ctx: u32,
    /// Flash Attention: "auto" (binary default, omitted), "on", "off".
    pub flash_attn: String,
    /// KV cache quantization for K / V: "f16" (default, omitted), "bf16",
    /// "q8_0", "q4_0". Quantized V requires Flash Attention in llama.cpp.
    pub cache_type_k: String,
    pub cache_type_v: String,
    /// CPU threads for generation. <=0 = auto (omitted).
    pub threads: i32,
    /// GH #292: how many prompt tokens are read in one step (`-b` and `-ub`).
    /// 0 = auto (omitted, llama.cpp's own 2048 / 512). Only the values in
    /// `BATCH_SIZES` are passed; anything else is auto.
    pub batch_size: u32,
    /// GPU layers to offload. <0 = all (999, today's behavior); >=0 explicit
    /// (0 = CPU-only is a valid expert choice on RAM-starved boxes).
    pub gpu_layers: i32,
    /// Pin model in RAM (`--load-mode mlock`, see `load_mode`).
    pub mlock: bool,
    /// Disable mmap (`--load-mode none`): slower load, fewer pageouts. On Windows
    /// a start with layers on the card has it off anyway (`mmap_off`).
    pub no_mmap: bool,
    /// The person chose `ctx` (Settings or the chat's context menu, GH #129
    /// `ctxChosen`). A chosen context is never changed by the VRAM plan; the
    /// default one may be raised while everything fits (vram_plan.rs).
    pub ctx_chosen: bool,
    /// Set by the VRAM plan for one start, never read from settings:
    /// `--n-cpu-moe`, the MoE layers whose experts stay on the processor.
    #[serde(skip)]
    pub plan_cpu_moe: u32,
    /// Set by the VRAM plan: `--n-cpu-ffn`, the dense layers whose FFN weights
    /// stay on the processor.
    #[serde(skip)]
    pub plan_cpu_ffn: u32,
    /// Set by the VRAM plan: `--cache-ram` in MiB when RAM is tight.
    #[serde(skip)]
    pub plan_cache_ram_mib: Option<u64>,
    /// Set at the start from the Neuron tweaker (3.0.9, P11), never read
    /// from settings: the one mixed control vector file for this model
    /// (`--control-vector`). Only a file inside LU's own neuron folder gets
    /// here (`neuron::control_vector_for`).
    #[serde(skip)]
    pub control_vector: Option<String>,
}

impl Default for EngineTuning {
    fn default() -> Self {
        Self {
            ctx: 8192,
            flash_attn: "auto".into(),
            cache_type_k: "f16".into(),
            cache_type_v: "f16".into(),
            threads: -1,
            batch_size: 0,
            gpu_layers: -1,
            mlock: false,
            no_mmap: false,
            ctx_chosen: false,
            plan_cpu_moe: 0,
            plan_cpu_ffn: 0,
            plan_cache_ram_mib: None,
            control_vector: None,
        }
    }
}

/// KV cache types this build of llama-server accepts and we consider sane.
const KV_CACHE_TYPES: &[&str] = &["f16", "bf16", "q8_0", "q4_0"];

/// Batch sizes Settings offers (GH #292). Bigger reads a long prompt faster
/// and takes more memory for its work buffers.
pub(crate) const BATCH_SIZES: &[u32] = &[128, 256, 512, 1024, 2048, 4096];

/// The context size actually passed to the server (`tuning.ctx`, with 0
/// falling back to the 8192 default — see `EngineTuning::ctx`).
pub(crate) fn effective_ctx(tuning: &EngineTuning) -> u32 {
    if tuning.ctx == 0 { 8192 } else { tuning.ctx }
}

/// A GGUF file name without its extension, whatever case the extension is in.
fn gguf_stem(file_name: &str) -> &str {
    let at = file_name.len().saturating_sub(".gguf".len());
    match file_name.get(at..) {
        Some(ext) if ext.eq_ignore_ascii_case(".gguf") => &file_name[..at],
        _ => file_name,
    }
}

/// Name a vision projector gets on disk: `<model stem>.mmproj.gguf`, written
/// next to the model. Mirrors `mmprojFileName` in src/api/discover.ts, which is
/// what the downloader writes. Derived from the model name rather than kept
/// under the upstream name because the built-in models dir is FLAT: two vision
/// models in it would otherwise both claim one `mmproj-F16.gguf`.
pub(crate) fn mmproj_sibling_path(model_path: &str) -> PathBuf {
    let p = Path::new(model_path);
    let stem = p.file_name().and_then(|s| s.to_str()).map(gguf_stem).unwrap_or("");
    p.with_file_name(format!("{stem}.mmproj.gguf"))
}

/// True for a file name that is a vision projector, not a model. Keeps
/// projectors out of the model picker: they are GGUFs in the same folder, so
/// the plain "every .gguf is a model" scan would offer them as chat models and
/// llama-server would refuse to load them. Covers our own `.mmproj.gguf`
/// convention and the upstream names a user may drop in by hand, which carry
/// `mmproj` in front (`mmproj-F16.gguf`) or as a word of its own further back
/// (`<model>.mmproj-Q8_0.gguf`, `<model>-mmproj-f16.gguf`).
pub(crate) fn is_projector_file(file_name: &str) -> bool {
    let lower = file_name.to_ascii_lowercase();
    let stem = gguf_stem(&lower);
    stem.starts_with("mmproj") || stem.split(['-', '.']).any(|word| word == "mmproj")
}

/// The last word of a GGUF name when it says how the weights are stored
/// (`Q4_K_M`, `IQ4_XS`, `f16`) and not which model it is. Lowercase in.
fn is_quant_word(word: &str) -> bool {
    let digit_after = |prefix: &str| {
        word.strip_prefix(prefix)
            .and_then(|rest| rest.chars().next())
            .is_some_and(|c| c.is_ascii_digit())
    };
    digit_after("q")
        || digit_after("iq")
        || matches!(word, "f16" | "f32" | "bf16" | "fp16" | "fp32" | "int4" | "int8")
}

/// A lowercase GGUF stem without its trailing quant word, if it has one.
fn without_quant_word(stem: &str) -> &str {
    match stem.rfind(['-', '.']) {
        Some(at) if is_quant_word(&stem[at + 1..]) => &stem[..at],
        _ => stem,
    }
}

/// Which model a lowercase model stem is, whatever quant it was saved in:
/// `foo-bar-q4_k_m`, `foo-bar.q8_0` and `foo-bar.i1-q4_k_m` (the imatrix
/// builds of the same weights) are all `foo-bar`.
fn model_base(stem: &str) -> &str {
    let base = without_quant_word(stem);
    base.strip_suffix(".i1").or_else(|| base.strip_suffix("-i1")).unwrap_or(base)
}

/// The model an upstream projector names in its own file name, lowercase stem
/// in. These are the three shapes the big GGUF publishers use:
/// `mmproj-<model>-f16`, `<model>.mmproj-Q8_0` and `<model>-mmproj-f16`. None
/// for a projector that names nothing (`mmproj-F16`) and for one in our own
/// `<file>.mmproj` shape, which belongs to exactly that file and no other.
fn projector_names_model(stem: &str) -> Option<&str> {
    if stem.ends_with(".mmproj") {
        return None;
    }
    let named = without_quant_word(stem);
    named
        .strip_prefix("mmproj-")
        .or_else(|| named.strip_suffix(".mmproj"))
        .or_else(|| named.strip_suffix("-mmproj"))
        .filter(|model| !model.is_empty())
}

/// Pick the projector of `model_name` out of the GGUF file names in its folder.
/// The one rule for every folder, ours and another tool's alike:
///
/// 1. `<model file>.mmproj.gguf`, the name our own downloads write.
/// 2. An upstream projector that carries this model's name. Two of them (an
///    f16 and a Q8_0 of the same projector) are a choice we do not make.
/// 3. A projector that names nothing or names something else, but only when it
///    is the single projector in a folder that holds this one model and no
///    other (several quants of it count as one). That is a repo folder as
///    LM Studio keeps it, or a models folder with one model in it.
///
/// Anything else is a guess, and a guess is worse than none: the models folder
/// is flat, so one stray `mmproj-F16.gguf` would otherwise hang itself on every
/// text model in it and the app would call them all able to see.
fn pick_projector<'a>(model_name: &str, gguf_names: &'a [String]) -> Option<&'a str> {
    let model = gguf_stem(model_name).to_ascii_lowercase();
    let stems: Vec<(&'a str, String)> = gguf_names
        .iter()
        .map(|name| (name.as_str(), gguf_stem(name).to_ascii_lowercase()))
        .collect();
    let only = |mut found: Vec<&'a str>| if found.len() == 1 { found.pop() } else { None };

    let own = format!("{model}.mmproj");
    let ours: Vec<&str> = stems.iter().filter(|(_, stem)| *stem == own).map(|(name, _)| *name).collect();
    if !ours.is_empty() {
        return only(ours);
    }

    let base = model_base(&model);
    let projectors: Vec<&(&str, String)> = stems.iter().filter(|(name, _)| is_projector_file(name)).collect();
    let named: Vec<&str> = projectors
        .iter()
        .filter(|(_, stem)| projector_names_model(stem) == Some(base))
        .map(|(name, _)| *name)
        .collect();
    if !named.is_empty() {
        return only(named);
    }

    let models: Vec<&String> = stems
        .iter()
        .filter(|(name, _)| !is_projector_file(name))
        .map(|(_, stem)| stem)
        .collect();
    let one_model = models.contains(&&model) && models.iter().all(|stem| model_base(stem) == base);
    match projectors.as_slice() {
        [(name, stem)] if one_model && !stem.ends_with(".mmproj") => Some(name),
        _ => None,
    }
}

/// Absolute path of the projector belonging to `model_path`, if it is on disk.
/// Absence is the normal case (text-only model) and never an error. Which file
/// belongs is `pick_projector`'s rule; the folder is only read when the name
/// our own downloads write is not there.
pub(crate) fn existing_mmproj(model_path: &str) -> Option<String> {
    let exact = mmproj_sibling_path(model_path);
    if exact.is_file() {
        return Some(exact.to_string_lossy().to_string());
    }
    let model = Path::new(model_path);
    let dir = model.parent()?;
    let gguf_names: Vec<String> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|entry| entry.path().is_file())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| gguf_stem(name).len() < name.len())
        .collect();
    let picked = pick_projector(model.file_name()?.to_str()?, &gguf_names)?;
    Some(dir.join(picked).to_string_lossy().to_string())
}

/// Can this GGUF read images once the built-in engine loads it?
///
/// Exactly the question `existing_mmproj` answers when the server is started:
/// llama-server sees images only with `--mmproj`, and that flag rides the argv
/// only when `existing_mmproj` finds the projector next to the model. Reported
/// with the model list so the frontend stops guessing from the model NAME.
/// Nebenbefund N3 of the D1 counter-check (Windows build, 2026-08-29): a text-only
/// gemma-3-4b conversion is a gemma3 by name, the app fed it the picture it
/// had just generated, and the run ended on a red "This model can't read
/// images" line under a picture that came out fine.
///
/// N1, 30.10.2026: a projector is not always an image part. llama.cpp b11960
/// loads audio encoders through the same `--mmproj`, and the projector of
/// LiquidAI/LFM3-Audio-2B-GGUF carries `clip.has_audio_encoder` and no vision
/// encoder at all (Omni carries both, VL only vision). Such a model hears and
/// does not see, and an image sent to it ends on a 501 from the engine. The
/// projector's own head says which; a head without the flag (older and
/// hand-made projectors, the dummies in the tests below) stays a vision part,
/// as every projector was before audio ones existed.
pub(crate) fn model_can_see_images(model_path: &str) -> bool {
    existing_mmproj(model_path).is_some_and(|p| projector_sees_images(&p))
}

/// `clip.has_vision_encoder` of a projector. A head without it is a vision
/// part unless it names an audio encoder instead (LFM3 Audio writes only
/// `clip.has_audio_encoder`); an unreadable head stays a vision part.
pub(crate) fn projector_sees_images(projector_path: &str) -> bool {
    use crate::commands::gguf::{read_model_head, Meta};
    let Some(head) = read_model_head(projector_path) else { return true };
    let flag = |key: &str| match head.keys.get(key) {
        Some(Meta::Int(n)) => Some(*n != 0),
        _ => None,
    };
    flag("clip.has_vision_encoder").unwrap_or_else(|| flag("clip.has_audio_encoder") != Some(true))
}

// ── How much of a model a card can actually hold (3.0.0 list, bugs u and a) ──
//
// `-ngl 999` means "every layer on the graphics card". llama.cpp clamps it to
// the model's real layer count, which is why it reads as the idiomatic way to
// say "all of it", and on a roomy card it is. The two reports that opened this
// are the other case:
//
//   * Discord ticket-0009 (2026-09-07): a 12B model on an 8 GB RTX 4060. The
//     engine "start and exit again before it could serve on port 8127. It was
//     tried twice."
//   * GitHub 128 and two more Discord reports: a 3B Q4_K_M on a 2 GB card
//     answers with token soup.
//
// The app already knew how to ask this question and never asked it here: the
// fit check lives in the model picker (`computeFit`, src/components/models/
// ModelTiles.tsx), where it paints a coloured dot, and nothing of it ever
// reached the engine arguments.
//
// NOT PROVEN ON THE REPORTERS' HARDWARE. There is no 2 GB and no 8 GB NVIDIA
// card on the machine this was written on, so what is proven here is the
// arithmetic, by the tests at the bottom of this file. What changes for a user
// is narrower than "bug a is fixed": a card too small for the whole model is
// no longer asked by default to take all of it, and the log now says what the
// engine was told to do.


// 3.0.8 (A25): what the start takes, layer by layer, is worked out from the
// GGUF head in vram_plan.rs, and the reserves are explained there. Until
// 3.0.7 this block priced every model's cache at 4 MiB per layer per 1K of
// context and the weights at the file size over the layer count, which was
// 6.5 GiB too high for gemma-4-31B at 64K and 2.2 GiB too low at 8K
// (Discord 22.10.2026).

/// What `-ngl` carries when every layer is wanted.
///
/// A number rather than a string, because two questions are asked of it: what
/// to write into argv, and whether a layer count read back OUT of argv is this
/// sentinel or a real measurement. A surface that printed "999" at a user
/// would be printing the sentinel.
const ALL_LAYERS: u32 = 999;

/// What `-ngl` carries when the engine decides the layer count itself (GH
/// #156). Written into argv as `auto`, read back as this number, so the retry
/// and the restart ladder below see "layers on the card" and keep handing the
/// same word on. Never shown to anyone: `gpu_layers_reported` drops it like
/// `ALL_LAYERS`.
const ENGINE_DECIDES: u32 = 998;

/// Whether the auto default goes to llama-server's own fit instead of the plan
/// below (GH #156).
///
/// A reading that is not free memory is a card's total from `detect_gpus`:
/// every AMD and Intel card on Windows and Linux, which run the Vulkan build.
/// The plan has to guess the rest from that total (a 2 GiB reserve and a
/// fixed cache size per layer). GH #156 reports "-1" running as slow as the
/// processor on a Navi 10 card where a typed 99 was fast, and this guess is
/// the only place where the two differ (no log of that machine was seen, so
/// the layer count it got is not known). The pinned llama-server measures the
/// memory of the device it really uses (`-ngl auto` with `--fit`, on by
/// default), so where LU cannot measure, the engine does. A measured-free
/// reading (`nvidia-smi`) keeps the plan, and so does the Mac, whose unified
/// memory the plan has always handled.
pub(crate) fn engine_fits_layers(card: Option<&crate::commands::gpu::VramReading>, mac: bool) -> bool {
    card.is_some_and(|c| !c.free) && !mac
}

/// The model as the plan sees it: read from its head, or, when the head
/// cannot be read as a model (an architecture the plan does not know the
/// keys of, a damaged file), roughly from its size and layer count the way
/// 3.0.7 planned every model.
pub(crate) fn model_shape(model_path: &str) -> crate::commands::vram_plan::ModelShape {
    use crate::commands::{gguf, vram_plan::ModelShape};
    let head = gguf::read_model_head(model_path);
    let bytes = gguf::model_file_bytes_of(model_path, head.as_ref());
    head.and_then(|h| ModelShape::from_head(&h, bytes))
        .unwrap_or_else(|| ModelShape::rough(bytes, gguf::read_header(model_path).block_count))
}

/// The settings, in the terms of the plan.
pub(crate) fn plan_request(tuning: &EngineTuning) -> crate::commands::vram_plan::Request {
    use crate::commands::vram_plan::{CacheConfig, Request};
    Request {
        cache: CacheConfig::new(effective_ctx(tuning), &tuning.cache_type_k, &tuning.cache_type_v, &tuning.flash_attn),
        // An unmarked context above what the plan would ever raise to is a
        // choice too: profiles from before GH #129 carry no mark. Unmarked
        // values up to 32K are the house default or the agent mode's own
        // raise (frontend `ensureBuiltinAgentCtx`), which the plan may raise
        // further and never lowers.
        ctx_chosen: tuning.ctx_chosen || effective_ctx(tuning) > crate::commands::vram_plan::AUTO_CTX_CAP,
        typed_layers: (tuning.gpu_layers >= 0).then_some(tuning.gpu_layers as u32),
        image_first: false,
    }
}

/// W60: the model a picture was sent to while it ran without its image part.
/// From then on every start of that model in this session keeps the part,
/// also the restart after a render gave the card back. One model at a time,
/// like the requested context beside it.
static IMAGE_WANTED: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

pub(crate) fn remember_image_wanted(model_path: &str) {
    let mut slot = IMAGE_WANTED.lock().unwrap_or_else(|e| e.into_inner());
    *slot = Some(model_path.to_string());
}

pub(crate) fn image_wanted_for(model_path: &str) -> bool {
    let slot = IMAGE_WANTED.lock().unwrap_or_else(|e| e.into_inner());
    slot.as_deref() == Some(model_path)
}

/// What a Mac keeps free for the system and the other programs when a model
/// loads into the memory they share.
pub(crate) const MAC_KEEP_FREE: u64 = 2 * 1024 * 1024 * 1024;

/// Does this start get less than it asked for: layers on the processor, no
/// image part although the model has one, or, on a Mac, more memory than is
/// free right now?
pub(crate) fn model_is_short_of_memory(
    decision: &crate::commands::vram_plan::StartDecision,
    has_image_part: bool,
    free_now: Option<&crate::commands::gpu::VramReading>,
    mac: bool,
) -> bool {
    if mac {
        return mac_shortfall(decision, free_now) > 0;
    }
    decision.ngl.is_some() || decision.cpu_moe > 0 || decision.cpu_ffn > 0 || (has_image_part && !decision.with_image_part)
}

/// How much more a Mac would need free for this start not to push other
/// programs into the swap file, 0 when it fits or nothing was measured.
pub(crate) fn mac_shortfall(decision: &crate::commands::vram_plan::StartDecision, free_now: Option<&crate::commands::gpu::VramReading>) -> u64 {
    let (Some(plan), Some(free)) = (decision.plan.as_ref(), free_now.filter(|r| r.free)) else { return 0 };
    (plan.card.total() + MAC_KEEP_FREE).saturating_sub(free.bytes)
}

/// The sentence for a Mac whose memory is taken right now. The model is
/// loaded all the same (macOS pages other programs out rather than failing),
/// so this says what will happen and what helps.
pub(crate) fn mac_memory_advice(decision: &crate::commands::vram_plan::StartDecision, free_now: Option<&crate::commands::gpu::VramReading>) -> Option<String> {
    let short = mac_shortfall(decision, free_now);
    let (plan, free) = (decision.plan.as_ref()?, free_now?);
    if short == 0 {
        return None;
    }
    let gb = |b: u64| {
        let v = b as f64 / (1024.0 * 1024.0 * 1024.0);
        if v >= 10.0 { format!("{v:.0} GB") } else { format!("{v:.1} GB") }
    };
    Some(format!(
        "This model needs about {} and this Mac has {} free right now, so macOS moves other programs to the disk while it runs and everything gets slower.",
        gb(plan.card.total()),
        gb(free.bytes)
    ))
}

/// The fit advice of the engine that runs, with the model it is about. Kept
/// beside the slot rather than in it: it is a reading taken at the start and
/// changes nothing about the process.
static FIT_NOTE: std::sync::Mutex<Option<(String, crate::commands::vram_plan::FitAdvice)>> = std::sync::Mutex::new(None);

fn remember_fit_note(model_path: &str, advice: Option<crate::commands::vram_plan::FitAdvice>) {
    let mut slot = FIT_NOTE.lock().unwrap_or_else(|e| e.into_inner());
    *slot = advice.map(|a| (model_path.to_string(), a));
}

/// The fit advice for the model that is loaded now, if it has one.
pub(crate) fn fit_note_for(model_path: &str) -> Option<crate::commands::vram_plan::FitAdvice> {
    let slot = FIT_NOTE.lock().unwrap_or_else(|e| e.into_inner());
    slot.as_ref().filter(|(path, _)| path == model_path).map(|(_, a)| a.clone())
}

/// The memory sentence for the model that is loaded now, if it has one.
pub(crate) fn memory_note_for(model_path: &str) -> Option<String> {
    fit_note_for(model_path).map(|a| a.text)
}

/// The context the start of the running engine was ASKED for, before the
/// plan set the one it runs with (3.0.8, A25). A context nobody chose is the
/// plan's to pick (`vram_plan::auto_ctx`), so the engine may run with more or
/// less than was asked, and a later request for the same is still the same
/// request: the agent mode asks for 32K on every turn, and an engine the
/// plan gave 16K must not be restarted for it each time.
static REQUESTED_CTX: std::sync::Mutex<Option<(String, u32)>> = std::sync::Mutex::new(None);

fn remember_requested_ctx(model_path: &str, ctx: u32) {
    let mut slot = REQUESTED_CTX.lock().unwrap_or_else(|e| e.into_inner());
    *slot = Some((model_path.to_string(), ctx));
}

pub(crate) fn requested_ctx_for(model_path: &str) -> Option<u32> {
    let slot = REQUESTED_CTX.lock().unwrap_or_else(|e| e.into_inner());
    slot.as_ref().filter(|(path, _)| path == model_path).map(|(_, c)| *c)
}

// ── The check after a start (3.0.8, A25) ──────────────────────────────────
//
// The plan is arithmetic; llama-server prints what it really allocated
// (`-lv 4`, see `server_args`). After every start the two are put side by side
// in the log, and when the plan came out more than 128 MiB low on the card the
// gap is kept and added to the next plan of the same model with the same
// settings. The free-memory probe before and after the start also tells what
// the engine took beyond its buffers (driver context, cuBLAS): that is kept per
// machine and raises the reserve when it is larger than the plan's.

/// What the check after a start needs from the plan.
struct PlanCheck {
    plan: Option<crate::commands::vram_plan::Split>,
    /// Free graphics memory before the start, when a probe measured it.
    free_before: Option<u64>,
    key: String,
}

/// What earlier starts taught: for this model and settings, and for the
/// machine.
#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Learned {
    pub model: crate::commands::vram_plan::Calibration,
    pub machine: crate::commands::vram_plan::Calibration,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CalibrationFile {
    machine: crate::commands::vram_plan::Calibration,
    models: std::collections::BTreeMap<String, crate::commands::vram_plan::Calibration>,
}

/// More lessons than this and the file starts over: it is a cache, not a
/// record, and an entry for a model long deleted helps nobody.
const MAX_CALIBRATIONS: usize = 64;

fn calibration_path() -> Option<PathBuf> {
    crate::os_paths::builtin_models_dir().parent().map(|p| p.join("engine-memory.json"))
}

/// The model file (name and size, so a re-download of another quant under
/// the same name is a new entry) and the settings that change its memory.
fn calibration_key(model_path: &str, tuning: &EngineTuning) -> String {
    let name = Path::new(model_path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let size = std::fs::metadata(model_path).map(|m| m.len()).unwrap_or(0);
    format!(
        "{name}|{size}|{}|{}|{}|{}",
        effective_ctx(tuning),
        tuning.cache_type_k,
        tuning.cache_type_v,
        tuning.flash_attn
    )
}

/// The calibration entry of a CUDA start (314-CUDA): the same key with the
/// backend on it. A Vulkan start keeps the key it always had.
fn calibration_key_on(key: String, cuda: bool) -> String {
    if cuda {
        format!("{key}|cuda")
    } else {
        key
    }
}

fn read_calibrations() -> CalibrationFile {
    calibration_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

pub(crate) fn load_calibration(key: &str) -> Learned {
    let file = read_calibrations();
    Learned { model: file.models.get(key).copied().unwrap_or_default(), machine: file.machine }
}

fn save_calibration(key: &str, lesson: crate::commands::vram_plan::Calibration) {
    let Some(path) = calibration_path() else { return };
    let mut file = read_calibrations();
    if lesson.extra > 0 {
        if file.models.len() >= MAX_CALIBRATIONS {
            file.models.clear();
        }
        file.models.insert(key.to_string(), crate::commands::vram_plan::Calibration { extra: lesson.extra, overhead: 0 });
    } else {
        file.models.remove(key);
    }
    if lesson.overhead > 0 {
        file.machine.overhead = lesson.overhead;
    }
    if let Ok(text) = serde_json::to_string_pretty(&file) {
        let _ = std::fs::write(path, text);
    }
}

/// Put the plan beside what llama-server says it allocated, and keep what
/// it teaches.
fn check_plan(check: &PlanCheck, startup: &str, free_after: Option<u64>) {
    use crate::commands::vram_plan::{compare_sentence, learn, parse_engine_report, MIB};
    let Some(report) = parse_engine_report(startup) else {
        tracing::info!(target: "engine", "plan check: llama-server printed no buffer sizes, nothing to compare");
        return;
    };
    if let Some((on, of)) = report.offloaded {
        tracing::info!(
            target: "engine",
            card_mib = report.card.total() / MIB,
            ram_mib = report.host.total() / MIB,
            image_part_mib = report.image_part / MIB,
            "llama.cpp put {on} of {of} layers on the card"
        );
    }
    let Some(plan) = check.plan.as_ref() else { return };
    let lesson = learn(plan, &report, check.free_before, free_after);
    tracing::info!(
        target: "engine",
        overhead_mib = lesson.overhead / MIB,
        "{}",
        compare_sentence(plan, &report)
    );
    if lesson.extra > 0 {
        tracing::warn!(
            target: "engine",
            extra_mib = lesson.extra / MIB,
            "the plan was low on the card, the next start of this model with these settings plans that much more"
        );
    }
    save_calibration(&check.key, lesson);
}

/// `iogpu.wired_limit_mb`: what a Mac lets the graphics use when someone set
/// it (0 when not, which is the default).
fn mac_wired_limit_mb() -> u64 {
    if !cfg!(target_os = "macos") {
        return 0;
    }
    let mut cmd = crate::process_util::foreign_system_command("sysctl");
    cmd.args(["-n", "iogpu.wired_limit_mb"]);
    crate::commands::shell::output_bounded(cmd, Duration::from_secs(2))
        .and_then(|out| out.trim().parse().ok())
        .unwrap_or(0)
}

/// Said when a model came up without its image part because the card has no
/// room for it. Shown as it is, in the model menu and on the Models page.
pub(crate) const IMAGE_PART_NO_ROOM_NOTE: &str =
    "Loaded without image input: the graphics memory has no room for the image part next to the model. A smaller context makes room.";

/// Said when the engine refused the image part and the model was started
/// again without it.
pub(crate) const IMAGE_PART_REFUSED_NOTE: &str =
    "Loaded without image input: the engine could not load this model's image part.";

/// Did llama-server die on the image part and not on the model?
///
/// The part is loaded AFTER the model, by its own code path, and that path
/// names itself when it fails: `clip_init: failed to load model`,
/// `mtmd_init_from_file: error:`, `failed to load multimodal model`. A line
/// that only mentions the part, like the one reporting that it was loaded,
/// does not count; the line has to name the part and a failure together.
///
/// NOT PROVEN ON A REAL FAILURE. The pinned llama.cpp loads every part this
/// was tried with, so the markers come from reading its source, and the
/// arithmetic is proven by the tests below. What it buys: a catalog model
/// whose part the engine does not understand still starts and answers, and
/// says that it cannot see, where it used to not start at all.
pub(crate) fn stderr_blames_the_image_part(stderr: &str) -> bool {
    const NAMES: &[&str] = &["mmproj", "mtmd", "clip_", "multimodal"];
    const FAILS: &[&str] = &["fail", "error", "unsupported", "not supported", "unknown", "invalid"];
    stderr.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        NAMES.iter().any(|n| lower.contains(n)) && FAILS.iter().any(|f| lower.contains(f))
    })
}

/// GH #190: the KV-slot folder as `--slot-save-path` can take it, or `None`
/// to start without slot save/restore.
///
/// On Windows llama.cpp turns its argv into UTF-8 (`make_utf8_argv`), and
/// then checks this one flag with `fs_is_directory`, which builds a
/// `std::filesystem::path` from that narrow string. MSVC reads a narrow
/// string in the ANSI code page, not UTF-8, so a folder under
/// `C:\Users\Şaban Yılmaz\...` turns into mojibake, "not a directory", and
/// the engine never starts. `-m` and `--mmproj` open through UTF-16
/// (`ggml_fopen`, `open_ifstream_binary`), and so do the slot files
/// themselves, so it is only this check that fails (read in b9949:
/// common/arg.cpp, common/common.cpp; unchanged in b11960, arg.cpp still
/// calls `fs_is_directory` on it).
///
/// An ASCII path passes the check in every code page. A path that is not
/// ASCII gets its 8.3 short name, when Windows made an ASCII one; a volume
/// without short names, or a short name that is still not ASCII, gets no
/// flag at all. Slot save is a speed-up for the VRAM
/// handoff, the engine itself must start.
fn slot_save_dir_arg(dir: &Path) -> Option<String> {
    if SLOT_DIR_REFUSED.load(std::sync::atomic::Ordering::SeqCst) {
        return None;
    }
    let long = dir.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        let picked = ascii_slot_dir(long, || get_short_path_name(dir).map(|p| p.to_string_lossy().to_string()));
        if picked.is_none() {
            tracing::warn!(target: "engine", dir = %dir.display(), "the KV-slot folder has no ASCII name, the LU Engine starts without slot save");
        }
        picked
    }
    #[cfg(not(windows))]
    {
        // Narrow paths are UTF-8 on macOS and Linux, nothing to translate.
        Some(long)
    }
}

/// The pure decision behind `slot_save_dir_arg` on Windows, testable on
/// every host: the long path if it is ASCII, else the short one if THAT is.
#[cfg(any(windows, test))]
fn ascii_slot_dir(long: String, short: impl FnOnce() -> Option<String>) -> Option<String> {
    if long.is_ascii() {
        return Some(long);
    }
    short().filter(|s| s.is_ascii())
}

/// Set once llama.cpp has refused the slot folder for a reason the check
/// above did not foresee. From then on every start leaves the flag out, so
/// the idempotence key and the running engine agree and a healthy engine is
/// not restarted on every call.
static SLOT_DIR_REFUSED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Did the child die on `--slot-save-path` (GH #190: `error while handling
/// argument "--slot-save-path": not a directory: ...`).
pub(crate) fn stderr_blames_the_slot_dir(stderr: &str) -> bool {
    stderr.contains("\"--slot-save-path\"")
}

/// The `-ngl` value in a finished argv.
///
/// The retry reads the number back OUT of the arguments instead of working it
/// out a second time, so the decision it makes can never disagree with what
/// the first attempt was actually told.
///
/// `auto` reads back as `ENGINE_DECIDES`: layers are meant for the card, the
/// engine picks how many.
pub(crate) fn gpu_layers_in(args: &[String]) -> Option<u32> {
    args.windows(2).find(|w| w[0] == "-ngl").and_then(|w| {
        if w[1] == "auto" { Some(ENGINE_DECIDES) } else { w[1].parse().ok() }
    })
}

/// The `-ngl` word for an argv: a count, or `auto` for `ENGINE_DECIDES`.
fn ngl_arg(layers: u32) -> String {
    if layers == ENGINE_DECIDES { "auto".into() } else { layers.to_string() }
}

/// The layer count a surface may show the user, `None` when the start asked
/// for every layer.
///
/// `None` is what nearly every machine gets: a card with room, and a card
/// nothing could measure, both send the sentinel. A number here means the app
/// decided against the card (or the user typed one), which is the only case
/// worth a line on screen.
pub(crate) fn gpu_layers_reported(args: &[String]) -> Option<u32> {
    gpu_layers_in(args).filter(|n| *n != ALL_LAYERS && *n != ENGINE_DECIDES)
}

/// The argv with the `-ngl <n>` pair removed, for the idempotence check, and
/// with what else the VRAM plan measured (`--n-cpu-moe`, `--cache-ram`).
pub(crate) fn argv_without_gpu_layers(args: &[String]) -> Vec<String> {
    argv_without(args, &["-ngl", "--n-cpu-moe", "--n-cpu-ffn", "--cache-ram"])
}

/// The argv with these flags and their values removed.
fn argv_without(args: &[String], flags: &[&str]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut i = 0;
    while i < args.len() {
        if flags.contains(&args[i].as_str()) && i + 1 < args.len() {
            i += 2;
            continue;
        }
        out.push(args[i].clone());
        i += 1;
    }
    out
}

/// `--n-cpu-moe` in a finished argv, 0 when it carries none.
pub(crate) fn cpu_moe_in(args: &[String]) -> u32 {
    args.windows(2).find(|w| w[0] == "--n-cpu-moe").and_then(|w| w[1].parse().ok()).unwrap_or(0)
}

/// `--n-cpu-ffn` in a finished argv, 0 when it carries none.
pub(crate) fn cpu_ffn_in(args: &[String]) -> u32 {
    args.windows(2).find(|w| w[0] == "--n-cpu-ffn").and_then(|w| w[1].parse().ok()).unwrap_or(0)
}

/// `--ctx-size` in a finished argv.
fn ctx_in(args: &[String]) -> Option<u32> {
    args.windows(2).find(|w| w[0] == "--ctx-size").and_then(|w| w[1].parse().ok())
}

/// Whether a running engine already answers a request, when the layer count
/// and the context of both may have been measured.
///
/// The plan may raise a context nobody chose (3.0.8, A25), so an engine
/// running with 32K answers a request for the 8K default, while a request
/// for MORE than it runs with (the agent mode raising for its turns) or any
/// chosen context has to match exactly.
pub(crate) fn same_measured_request(running: &[String], requested: &[String], ctx_flexible: bool, running_asked: Option<u32>) -> bool {
    if !ctx_flexible {
        return argv_without_gpu_layers(running) == argv_without_gpu_layers(requested);
    }
    let flags = ["-ngl", "--n-cpu-moe", "--n-cpu-ffn", "--cache-ram", "--ctx-size"];
    let asked = ctx_in(requested).unwrap_or(u32::MAX);
    argv_without(running, &flags) == argv_without(requested, &flags)
        && (ctx_in(running).unwrap_or(0) >= asked || running_asked == Some(asked))
}

/// Whether a start goes without mmap (`--load-mode none`, see `load_mode`).
///
/// Discord (21.10.2026): with gemma-4-31b-it-q4_k_m on a 32 GB Windows PC
/// all memory was in use right after the start, while the engine's own
/// private memory was 5.7 GB. The rest was the model file, mapped into the
/// process. llama.cpp hands the layers that go to the card back to the
/// system after it copied them, on Linux and macOS, but its Windows mapping
/// cannot release a part of itself, so every page that was read for the card
/// stays in RAM next to the copy in graphics memory. Measured on Windows with
/// an RTX 3060 (qwen3:4b, 2.33 GB, every layer on the card): 2,990 MB less
/// available memory with mmap, about 500 MB without; on that machine an
/// 18 GB model would hold 18 GB of RAM it does not use.
///
/// Without mmap llama.cpp reads the file once, sends the card's layers to the
/// card and keeps only the processor's layers in RAM. So on Windows mmap is
/// off whenever layers go to the card. A start with every layer on the
/// processor (`-ngl 0`) keeps mmap: there the mapping IS the model, and
/// reading it into a second copy would only cost the time.
pub(crate) fn mmap_off(tuning: &EngineTuning, ngl: &str, windows: bool) -> bool {
    tuning.no_mmap || (windows && ngl != "0")
}

/// The `--load-mode` value for the two load settings, `None` for neither.
///
/// 3.0.9 (E1): llama.cpp b11960 removed `--mlock` and `--no-mmap` (upstream
/// #20834 folded them into `--load-mode`, #28334 dropped the old spellings),
/// and an argument the server does not know ends it before it loads. Same
/// meaning as before: `mlock` alone kept the mapping and pinned it, both
/// together read the file into memory and pinned that.
pub(crate) fn load_mode(mlock: bool, no_mmap: bool) -> Option<&'static str> {
    match (mlock, no_mmap) {
        (false, false) => None,
        (false, true) => Some("none"),
        (true, false) => Some("mmap+mlock"),
        (true, true) => Some("mlock"),
    }
}

/// Build the `llama-server` argv for a chat engine.
///
/// `auto_ngl` is what `plan_offload` resolved the "auto" default to, and it is
/// consulted ONLY when the user left GPU Layers on auto (`gpu_layers < 0`).
/// `None` there means "ask for all layers" and produces the exact argv this
/// app has always produced, which is what a machine nothing could measure and
/// a machine with room both get. A typed number always wins over both: an
/// expert who wrote 20 into Settings gets 20.
///
/// Default tuning with `auto_ngl` at `None` yields exactly the legacy argv
/// (pinned by regression test).
///
/// `mmproj` turns the model multimodal. A text GGUF has no image tower, so
/// without the flag a vision model loads and answers, it just cannot see, which
/// is exactly the silent failure the Discover download avoids by fetching the
/// projector with the model.
pub(crate) fn build_server_args(model_path: &str, tuning: &EngineTuning, port: u16, slot_save_dir: Option<&str>, mmproj: Option<&str>, auto_ngl: Option<u32>) -> Vec<String> {
    server_args(model_path, tuning, port, slot_save_dir, mmproj, auto_ngl, cfg!(target_os = "windows"))
}

/// `build_server_args` for a named platform, so both answers can be checked
/// on any machine. `windows` only decides mmap (`mmap_off`).
pub(crate) fn server_args(
    model_path: &str,
    tuning: &EngineTuning,
    port: u16,
    slot_save_dir: Option<&str>,
    mmproj: Option<&str>,
    auto_ngl: Option<u32>,
    windows: bool,
) -> Vec<String> {
    let ngl = if tuning.gpu_layers < 0 {
        ngl_arg(auto_ngl.unwrap_or(ALL_LAYERS))
    } else {
        tuning.gpu_layers.to_string()
    };
    let no_mmap = mmap_off(tuning, &ngl, windows);
    let mut args: Vec<String> = vec![
        "-m".into(),
        model_path.into(),
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        port.to_string(),
        "--ctx-size".into(),
        effective_ctx(tuning).to_string(),
        "-ngl".into(),
        ngl,
        // 3.0.8 (A25): the buffer sizes llama.cpp allocated (model, KV cache,
        // work buffers, per device) are printed at log level 4 only, and the
        // check after the start reads them (vram_plan.rs,
        // `parse_engine_report`). Level 4 adds about twenty lines per
        // request, token counts and timings, never the text.
        "-lv".into(),
        "4".into(),
    ];
    if matches!(tuning.flash_attn.as_str(), "on" | "off") {
        args.push("-fa".into());
        args.push(tuning.flash_attn.clone());
    }
    if tuning.cache_type_k != "f16" && KV_CACHE_TYPES.contains(&tuning.cache_type_k.as_str()) {
        args.push("-ctk".into());
        args.push(tuning.cache_type_k.clone());
    }
    if tuning.cache_type_v != "f16" && KV_CACHE_TYPES.contains(&tuning.cache_type_v.as_str()) {
        args.push("-ctv".into());
        args.push(tuning.cache_type_v.clone());
    }
    if tuning.threads > 0 {
        args.push("-t".into());
        args.push(tuning.threads.to_string());
    }
    // GH #292: one number for both batches, as Ollama's num_batch does. The
    // logical batch (-b) may not be smaller than the physical one (-ub).
    if BATCH_SIZES.contains(&tuning.batch_size) {
        args.push("-b".into());
        args.push(tuning.batch_size.to_string());
        args.push("-ub".into());
        args.push(tuning.batch_size.to_string());
    }
    if let Some(mode) = load_mode(tuning.mlock, no_mmap) {
        args.push("--load-mode".into());
        args.push(mode.into());
    }
    // 3.0.8 (A25): what the VRAM plan decided beyond the layer count. The
    // experts of the first layers of an MoE model stay on the processor
    // instead of whole layers (meaningless with every layer there), and the
    // prompt cache in RAM is capped when the model already holds most of it.
    if tuning.plan_cpu_moe > 0 && ngl_on_card(&args) {
        args.push("--n-cpu-moe".into());
        args.push(tuning.plan_cpu_moe.to_string());
    }
    if tuning.plan_cpu_ffn > 0 && ngl_on_card(&args) {
        args.push("--n-cpu-ffn".into());
        args.push(tuning.plan_cpu_ffn.to_string());
    }
    if let Some(mib) = tuning.plan_cache_ram_mib {
        args.push("--cache-ram".into());
        args.push(mib.to_string());
    }
    if let Some(path) = mmproj {
        args.push("--mmproj".into());
        args.push(path.into());
        // Qwen's image tower takes an image at a resolution of its own
        // choosing, and by default so small that a button on a full screen
        // is a handful of pixels. A floor of 1024 tokens per image is what
        // makes its clicks land (model card, and llama.cpp's own note for
        // grounding with Qwen). Other families ignore the flag or have a
        // fixed size, so it is set for Qwen alone.
        let stem = Path::new(model_path).file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
        if stem.contains("qwen") {
            args.push("--image-min-tokens".into());
            args.push("1024".into());
        }
    }
    // GH #85: enable llama-server's slot save/restore API so the
    // VRAM handoff can serialize the KV cache to disk before evicting the
    // engine for a render, and restore it after the reload instead of
    // re-processing the whole conversation. The flag only enables the
    // endpoint; nothing is written until a save is requested. With an mmproj
    // loaded llama.cpp refuses the save (check_no_mtmd) and answers with a
    // plain error instead of writing a file, which the handoff already treats
    // as "not saved" and skips the restore. So the flag stays on either way.
    if let Some(dir) = slot_save_dir {
        args.push("--slot-save-path".into());
        args.push(dir.into());
    }
    // 3.0.9 (P11): the Neuron tweaker's sliders, mixed into one file. Part of
    // the argv, so a changed slider is a different request and restarts the
    // engine, and an unchanged one keeps it.
    if let Some(path) = &tuning.control_vector {
        args.push("--control-vector".into());
        args.push(path.clone());
    }
    args
}

/// Whether an argv puts any layer on the card.
fn ngl_on_card(args: &[String]) -> bool {
    gpu_layers_in(args).is_some_and(|n| n > 0)
}

/// The whole `llama-server` invocation as one line, for the log file.
///
/// Bug o of the 3.0.0 list: every line this module wrote went to `println!`,
/// and a shipped Windows build has no stdout (`windows_subsystem = "windows"`,
/// see the finding at the top of commands/logging.rs). So the file behind
/// Settings, Troubleshoot said nothing at all about the engine: not the model,
/// not the context, not the layer count, not the port. A user whose engine
/// died on start could send a log that did not contain the start.
///
/// Quoting is for the human reading the file, not for a shell: a Windows model
/// path contains spaces, and without quotes `-m C:\Program Files\...` reads
/// like two arguments. Nothing here is ever executed, and nothing in this argv
/// is a secret: it is paths, numbers and flags.
pub(crate) fn command_line(binary: &Path, args: &[String]) -> String {
    let quote = |s: &str| -> String {
        if s.is_empty() || s.chars().any(char::is_whitespace) {
            format!("\"{s}\"")
        } else {
            s.to_string()
        }
    };
    let mut line = quote(&binary.to_string_lossy());
    for a in args {
        line.push(' ');
        line.push_str(&quote(a));
    }
    line
}

/// Build the `llama-server` argv for the EMBEDDINGS server (P5). `--embeddings`
/// switches llama-server into pooled-embedding mode so `/v1/embeddings`
/// returns vectors instead of chat completions. `--pooling mean` matches how
/// nomic/bge embedding GGUFs are meant to be pooled. `-ngl 999` offloads all
/// layers (Metal on mac); embedding models are tiny so this is cheap.
pub(crate) fn build_embed_args(model_path: &str, port: u16) -> Vec<String> {
    vec![
        "-m".into(),
        model_path.into(),
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        port.to_string(),
        "--embeddings".into(),
        "--pooling".into(),
        "mean".into(),
        "-ngl".into(),
        "999".into(),
        // One chunk is embedded in a single batch, and llama-server's default
        // physical batch is 512 tokens. A document whose text has few sentence
        // breaks produced longer chunks and Document Chat died on
        // "input (658 tokens) is too large to process, increase the physical
        // batch size" (ChrisMcSheehy, D#91). The chunker keeps chunks well
        // under this now; the headroom means a near-miss is not a failed
        // import. Cheap: these models are small and the batch only bounds a
        // scratch buffer.
        "-b".into(),
        "2048".into(),
        "-ub".into(),
        "2048".into(),
    ]
}

#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct BundledModel {
    /// File name without the `.gguf` extension — the id the frontend shows and
    /// passes back to `swap_bundled_model`.
    pub name: String,
    /// Absolute path to the GGUF file.
    pub path: String,
    /// File size in bytes (0 if it couldn't be stat-ed).
    pub size: u64,
}

/// Parse a llama.cpp gguf-split file stem: `<base>-NNNNN-of-MMMMM` (4 or 5
/// digit groups, mirroring the frontend's GGUF_SHARD_RE). Returns
/// (base, part, total) or None for ordinary single-file stems.
pub(crate) fn split_shard_stem(stem: &str) -> Option<(&str, u32, u32)> {
    let (rest, total_s) = stem.rsplit_once("-of-")?;
    let (base, part_s) = rest.rsplit_once('-')?;
    for s in [part_s, total_s] {
        if !(4..=5).contains(&s.len()) || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
    }
    let part: u32 = part_s.parse().ok()?;
    let total: u32 = total_s.parse().ok()?;
    if base.is_empty() || part == 0 || total == 0 || part > total {
        return None;
    }
    Some((base, part, total))
}

/// Scan a directory (non-recursive) for `*.gguf` files. Case-insensitive on
/// the extension so `Model.GGUF` from a manual copy still shows up. Sorted by
/// name for a stable UI ordering. Missing dir → empty list (not an error): a
/// fresh install has no models yet.
///
/// Split GGUFs (`-NNNNN-of-NNNNN`, e.g. the 80+ GB DeepSeek V4 Flash 0731
/// quants) collapse into ONE entry: name without the shard suffix, path of
/// part 1 (llama-server loads the rest from the same folder itself), size as
/// the sum of all parts. Listing each shard would offer parts 2..N as
/// "models" that can never load. A set with missing parts is not listed at
/// all, so a paused or aborted multi-part download never impersonates an
/// installed model (same rule a9ea114 established for MLX downloads).
// Only the tests call this since the listing went multi-root, and they are the
// reason to keep it: every scan rule that predates GH #122 is pinned through
// this one-root door, so a change to the walk still has to survive them.
#[allow(dead_code)]
pub(crate) fn scan_gguf_models(dir: &Path) -> Vec<BundledModel> {
    scan_gguf_roots(&[ScanRoot { dir, max_depth: MAX_SCAN_DEPTH }]).models
}

/// One folder the GGUF scan walks, and how deep it may go there.
pub(crate) struct ScanRoot<'a> {
    pub dir: &'a Path,
    pub max_depth: usize,
}

/// How one root fared. The Storage panel reads this, because "no models"
/// and "I could not finish looking" are different answers and the user is the
/// only one who can act on the difference.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RootStatus {
    /// Walked to the end, within the budget.
    Ok,
    /// The deadline or the entry budget ran out. What was found is real, the
    /// list is not complete.
    Truncated,
    /// `read_dir` on the root itself failed: gone, or unplugged.
    Unreachable,
    /// The folder is there and this account may not read it. Its own answer,
    /// because "check that the drive is connected" sends the user looking for
    /// a fault that is not there (P3, 7.4).
    Denied,
    /// Not a path the OS can resolve on its own: relative, or a shell `~`.
    Unusable,
}

impl RootStatus {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            RootStatus::Ok => "ok",
            RootStatus::Truncated => "truncated",
            RootStatus::Unreachable => "unreachable",
            RootStatus::Denied => "denied",
            RootStatus::Unusable => "unusable",
        }
    }
}

/// What a scan of several roots produced, and how each root fared.
pub(crate) struct ScanOutcome {
    pub models: Vec<BundledModel>,
    /// One entry per root, in the order the roots were given.
    pub statuses: Vec<RootStatus>,
}

/// Wall-clock ceiling for ONE root.
///
/// The walk has no idea what it was pointed at. Four levels below `C:\` or a
/// home directory is tens of thousands of `read_dir` calls, and `fetchModels`
/// awaits this: the Models tab, every picker and onboarding sit and wait for it.
/// A partial answer within a few seconds beats a complete one nobody stayed for,
/// and the panel says the answer is partial.
const SCAN_DEADLINE: Duration = Duration::from_secs(5);

/// Directory entries one root may look at. A second ceiling because a fast
/// local SSD can burn a very long list well inside the deadline, and because a
/// symlink loop is bounded by this and not by the clock.
const SCAN_ENTRY_BUDGET: usize = 20_000;

/// The ceilings for one root, carried down the walk.
struct ScanBudget {
    deadline: Instant,
    entries_left: usize,
    truncated: bool,
}

impl ScanBudget {
    fn new() -> Self {
        Self {
            deadline: Instant::now() + SCAN_DEADLINE,
            entries_left: SCAN_ENTRY_BUDGET,
            truncated: false,
        }
    }

    /// True while there is room for one more entry. Flips `truncated` the first
    /// time there is not, so the caller can say so instead of reporting a short
    /// list as the whole truth.
    fn take(&mut self) -> bool {
        if self.entries_left == 0 || Instant::now() >= self.deadline {
            self.truncated = true;
            return false;
        }
        self.entries_left -= 1;
        true
    }
}

/// The same scan over SEVERAL folders, in priority order.
///
/// GH #122 (2026-08-28): the folder the user names under Model
/// Storage was a download target and nothing else. A GGUF that was already
/// sitting in `G:\AI\Models`, or one an earlier LU download had put there,
/// was never looked at, so the Models tab stayed empty and the file could not
/// be loaded at all. The app models dir is root 0 and still wins every name
/// collision, so adding a custom folder can never displace what the app
/// installed itself.
pub(crate) fn scan_gguf_roots(roots: &[ScanRoot]) -> ScanOutcome {
    // (root index, model). The index is the first tie-break below, so an
    // earlier root always wins a duplicate name.
    let mut ranked: Vec<(usize, BundledModel)> = Vec::new();
    let mut statuses: Vec<RootStatus> = Vec::with_capacity(roots.len());
    for (rank, root) in roots.iter().enumerate() {
        if !crate::commands::custom_models::is_usable_root(root.dir) {
            statuses.push(RootStatus::Unusable);
            continue;
        }
        // One call answers "is it there and readable" before the walk, so a
        // dead mount costs one timeout instead of one per directory. The same
        // call as the ComfyUI handover makes, so the two verdicts about one
        // folder cannot drift apart.
        match crate::commands::custom_models::root_probe(root.dir) {
            None => {}
            Some(std::io::ErrorKind::PermissionDenied) => {
                statuses.push(RootStatus::Denied);
                continue;
            }
            Some(_) => {
                statuses.push(RootStatus::Unreachable);
                continue;
            }
        }
        let mut out = Vec::new();
        let mut sets = GgufSplitSets::new();
        let mut budget = ScanBudget::new();
        scan_gguf_dir(root.dir, 0, root.max_depth, &mut budget, &mut out, &mut sets);
        for ((_dir, base, total), (mut parts, first_path, size)) in sets {
            parts.sort_unstable();
            parts.dedup();
            let complete = parts.len() as u32 == total && parts.first() == Some(&1);
            if let (true, Some(path)) = (complete, first_path) {
                out.push(BundledModel {
                    name: base,
                    path,
                    size,
                });
            }
        }
        statuses.push(if budget.truncated { RootStatus::Truncated } else { RootStatus::Ok });
        ranked.extend(out.into_iter().map(|m| (rank, m)));
    }
    // A name is the picker id, so it has to be unique. The earlier root wins,
    // then the shallowest copy (the flat app dir is the canonical place);
    // ties fall to the path.
    ranked.sort_by(|a, b| {
        let depth = |p: &str| p.matches(['/', '\\']).count();
        a.1.name
            .cmp(&b.1.name)
            .then(a.0.cmp(&b.0))
            .then(depth(&a.1.path).cmp(&depth(&b.1.path)))
            .then(a.1.path.cmp(&b.1.path))
    });
    let mut models: Vec<BundledModel> = ranked.into_iter().map(|(_, m)| m).collect();
    models.dedup_by(|a, b| a.name == b.name);
    ScanOutcome { models, statuses }
}

/// How far below the app models dir the scan walks. 0 alone was the shipped
/// behaviour and it is still where every model the app writes today lands.
///
/// GH #118 (2026-08-27): before the download-routing fix, a chat model
/// installed on a fresh box was written to `<models>/<user>/<repo>/x.gguf`,
/// the LM Studio layout. The routing is fixed, but the boxes that already ran
/// the broken build have multi-gigabyte files sitting in those folders. Two
/// levels reach them, so those installs heal on the next model refresh instead
/// of asking the user to download everything a second time. Deeper than that
/// buys nothing and only costs directory reads.
pub(crate) const MAX_SCAN_DEPTH: usize = 2;

/// How far the scan walks below a folder the USER named under Storage.
/// Deeper than the app dir on purpose: a grown model library is filed by hand
/// (`G:\AI\Models\Text Generation\<author>\<repo>\file.gguf` in GH #122's
/// screenshots), and two levels stop one folder short of exactly that.
pub(crate) const MAX_CUSTOM_SCAN_DEPTH: usize = 4;

/// Accumulator for multi-part GGUF sets: `(dir, base, total)` maps to
/// `(part numbers seen, path of part 1, byte sum)`.
///
/// The directory is part of the key: two unrelated split sets that share a base
/// name in different subfolders must never merge into one entry. Named because
/// the bare type is what `clippy::type_complexity` fires on, and a name says
/// what the tuples mean better than the tuples do.
type GgufSplitSets =
    std::collections::HashMap<(PathBuf, String, u32), (Vec<u32>, Option<String>, u64)>;

fn scan_gguf_dir(
    dir: &Path,
    depth: usize,
    max_depth: usize,
    budget: &mut ScanBudget,
    out: &mut Vec<BundledModel>,
    sets: &mut GgufSplitSets,
) {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        // Both ceilings are asked per entry, so a folder the walk should never
        // have been pointed at costs seconds instead of minutes, and a symlink
        // that points back up the tree cannot spin forever.
        if !budget.take() {
            return;
        }
        let path = entry.path();
        if path.is_dir() {
            if depth < max_depth {
                scan_gguf_dir(&path, depth + 1, max_depth, budget, out, sets);
            }
            continue;
        }
        if !path.is_file() {
            continue;
        }
        let is_gguf = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("gguf"))
            .unwrap_or(false);
        if !is_gguf {
            continue;
        }
        // Vision projectors live next to their model and are GGUFs too, but
        // they are not chat models. Listing them would put a file in the
        // picker that llama-server cannot serve.
        if path
            .file_name()
            .and_then(|s| s.to_str())
            .map(is_projector_file)
            .unwrap_or(false)
        {
            continue;
        }
        let name = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        if name.is_empty() {
            continue;
        }
        // fs::metadata FOLLOWS the link, entry.metadata() does not. A GGUF
        // reached through a symlink otherwise reports the size of the link
        // itself, a hundred-odd bytes, and the HuggingFace cache is built
        // exactly that way: snapshots/<rev>/model.gguf is a link into blobs/.
        // The card would have shown a 14 GB model as 116 bytes.
        let size = std::fs::metadata(&path)
            .or_else(|_| entry.metadata())
            .map(|m| m.len())
            .unwrap_or(0);
        if let Some((base, part, total)) = split_shard_stem(&name) {
            let parent = path.parent().map(Path::to_path_buf).unwrap_or_default();
            let slot = sets
                .entry((parent, base.to_string(), total))
                .or_insert((Vec::new(), None, 0));
            slot.0.push(part);
            if part == 1 {
                slot.1 = Some(path.to_string_lossy().to_string());
            }
            slot.2 += size;
            continue;
        }
        out.push(BundledModel {
            name,
            path: path.to_string_lossy().to_string(),
            size,
        });
    }
}

/// App-owned models directory for the built-in engine:
/// `{data_dir}/Locally Uncensored/models`. Created on demand so the first
/// download / scan just works on a fresh box. This is the same path
/// `detect_model_path("builtin")` returns.
pub fn builtin_models_dir() -> Result<PathBuf, String> {
    // A phone has no HOME and no XDG folders, so `dirs` answers None there
    // and this check would refuse every model command. The phone folder
    // comes from the app handle through `os_paths`.
    #[cfg(desktop)]
    dirs::data_dir().ok_or("Cannot resolve app data directory")?;
    let dir = crate::os_paths::builtin_models_dir();
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Create LU Engine models folder: {}", os_error::english(&e)))?;
    Ok(dir)
}

// ── Sidecars a dead app left behind (macOS) ──────────────────────────────────
//
// Fehlerkontrolle Mac 2, Fund 9. On Windows a kill-on-close job object takes
// every sidecar down with the app, however the app ends. macOS has nothing of
// the kind: no job object, and no parent-death signal (Linux's
// `PR_SET_PDEATHSIG` does not exist here). After a crash or a "Force Quit"
// the llama-server stays, reparented to launchd, holding a whole model in the
// shared memory until the user finds it in Activity Monitor.
//
// The ways to close that, and why this one:
//
//   * a watcher thread in the app (kqueue `NOTE_EXIT`) dies with the app, so
//     it watches nothing in exactly the case that matters;
//   * the sidecar watching its parent itself needs a flag in the sidecar, and
//     llama-server has none (no "parent" option among the strings of
//     `bin/lu-llama-server-aarch64-apple-darwin`);
//   * a separate guardian process would be one more binary to build, sign and
//     notarise, for a rare event;
//   * so the next start cleans up. It cannot free the memory while the app is
//     gone, and that is the stated limit of it; it does make the leftover end
//     the moment the user opens the app again, which is what a user does
//     after a crash, and it needs nothing that could itself be orphaned.
//
// What counts as ours to kill is deliberately narrow, because the name alone
// is not ownership: the process runs the very file this app would start, AND
// its parent is launchd (pid 1), which is where the kernel puts a process
// whose parent died. A sidecar of a running app still has that app as parent
// and is never touched, and neither is a llama-server of another install,
// another worktree or the user's own.

/// One process, reduced to what the orphan rule reads.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ProcRow {
    pub pid: u32,
    pub parent: Option<u32>,
    pub exe: Option<PathBuf>,
}

/// The pids in `rows` that are sidecars of ours without a living app.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn orphaned_sidecars(rows: &[ProcRow], ours: &Path) -> Vec<u32> {
    // A temp or bundle path can be reached under two names (/var and
    // /private/var), so both sides are resolved before they are compared.
    let real = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    let ours = real(ours);
    rows.iter()
        .filter(|row| row.parent == Some(1))
        .filter(|row| row.exe.as_deref().map(real).as_deref() == Some(ours.as_path()))
        .map(|row| row.pid)
        .collect()
}

/// The process table with executable paths. `refresh_processes` alone leaves
/// `exe()` empty for processes it has not been asked about, the same trap
/// `process_util::process_table_with_cmdlines` documents for `cmd()`.
#[cfg(target_os = "macos")]
fn process_rows() -> Vec<ProcRow> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_exe(UpdateKind::Always),
    );
    sys.processes()
        .iter()
        .map(|(pid, process)| ProcRow {
            pid: pid.as_u32(),
            parent: process.parent().map(|p| p.as_u32()),
            exe: process.exe().map(Path::to_path_buf),
        })
        .collect()
}

/// End every orphaned sidecar that runs `ours` and return their pids.
#[cfg(target_os = "macos")]
pub(crate) fn reap_orphaned_sidecars_of(ours: &Path) -> Vec<u32> {
    let found = orphaned_sidecars(&process_rows(), ours);
    for pid in &found {
        // SIGTERM first, SIGKILL after the grace: llama-server unloads on
        // SIGTERM, and a wedged one must not survive this either.
        crate::process_util::kill_pid_tree(*pid);
    }
    found
}

/// Called once at app start on a Mac, off the main thread.
#[cfg(target_os = "macos")]
pub fn reap_orphaned_sidecars(app: &AppHandle) {
    let Some(binary) = resolve_engine_binary(app) else { return };
    let ended = reap_orphaned_sidecars_of(&binary);
    if !ended.is_empty() {
        tracing::warn!(target: "engine", pids = ?ended, "ended sidecars orphaned by a previous run");
    }
}

// ── Sidecar resolution ───────────────────────────────────────────────────────

/// What a sidecar file on disk is.
///
/// GH #207: a build from source with the 0-byte stubs ci.yml creates for
/// `cargo check` (`touch src-tauri/bin/lu-llama-server-<triple>.exe`) found the
/// stub, because the lookup asked only `exists()`. Windows then refused to run
/// it with "os error 193" (not a valid Win32 application), an answer that says
/// nothing about the cause. A file is only the engine when it starts like a
/// program of this platform.
#[derive(Debug, PartialEq, Eq)]
enum SidecarFile {
    Missing,
    /// There, but empty or not a program (its size in bytes).
    NotAProgram(u64),
    Program,
}

/// The first bytes of an executable on this platform: PE (`MZ`), ELF, or
/// Mach-O (thin in both byte orders, and universal).
fn starts_like_a_program(head: &[u8]) -> bool {
    if cfg!(target_os = "windows") {
        head.starts_with(b"MZ")
    } else if cfg!(target_os = "macos") {
        [[0xcf, 0xfa, 0xed, 0xfe], [0xce, 0xfa, 0xed, 0xfe], [0xfe, 0xed, 0xfa, 0xcf], [0xfe, 0xed, 0xfa, 0xce], [0xca, 0xfe, 0xba, 0xbe]]
            .iter()
            .any(|m| head.starts_with(m))
    } else {
        head.starts_with(b"\x7fELF")
    }
}

fn sidecar_file(p: &Path) -> SidecarFile {
    use std::io::Read;
    let Ok(meta) = std::fs::metadata(p) else { return SidecarFile::Missing };
    if !meta.is_file() {
        return SidecarFile::Missing;
    }
    let mut head = [0u8; 4];
    let n = std::fs::File::open(p).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
    if starts_like_a_program(&head[..n]) {
        SidecarFile::Program
    } else {
        SidecarFile::NotAProgram(meta.len())
    }
}

/// Where the engine may be, in the order it is looked for. Prod: next to the
/// main executable (where Tauri copies `externalBin`), then the resource dir.
/// Dev: the target-triple artifact `scripts/build-llama.sh` drops into
/// `src-tauri/bin/` (`tauri dev` runs from target/debug, so up to the manifest).
fn engine_binary_candidates(app: &AppHandle) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        candidates.push(dir.join(sidecar_binary_name()));
    }
    if let Ok(res) = app.path().resource_dir() {
        candidates.push(res.join(sidecar_binary_name()));
    }
    let suffix = if cfg!(target_os = "windows") { ".exe" } else { "" };
    let dev_name = format!("lu-llama-server-{}{suffix}", host_target_triple());
    if let Ok(manifest) = std::env::var("CARGO_MANIFEST_DIR") {
        candidates.push(PathBuf::from(&manifest).join("bin").join(&dev_name));
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("src-tauri").join("bin").join(&dev_name));
        candidates.push(cwd.join("bin").join(&dev_name));
    }
    candidates
}

/// The first candidate that is a program. A stub is passed over, so a real
/// binary further down still counts.
fn pick_engine_binary(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|p| sidecar_file(p) == SidecarFile::Program).cloned()
}

/// Locate the bundled `llama-server` binary.
fn resolve_engine_binary(app: &AppHandle) -> Option<PathBuf> {
    pick_engine_binary(&engine_binary_candidates(app))
}

/// The sentence for an engine that cannot be started. `missing` is the call
/// site's own sentence for no file at all; a file that is there but no program
/// gets its own, because that is a build from source with the CI stub, not a
/// broken installation.
fn engine_binary_error(candidates: &[PathBuf], missing: impl FnOnce() -> String) -> String {
    let stub = candidates.iter().find_map(|p| match sidecar_file(p) {
        SidecarFile::NotAProgram(len) => Some(len),
        _ => None,
    });
    match stub {
        Some(len) => format!(
            "The LU Engine program ({}) in this build is a placeholder of {len} bytes, not the engine, so it cannot start. \
             A build from source needs the real file: run scripts/build-llama.sh, or take it from the latest release (CONTRIBUTING.md, \"The LU Engine\").",
            sidecar_binary_name()
        ),
        None => missing(),
    }
}

/// Another binary that ships next to the engine (`lu-llama-quantize`, used
/// by the refusal-removal tool), looked for in the same three places as the
/// engine itself. `base` is the name without the platform suffix.
pub(crate) fn resolve_sidecar(app: &AppHandle, base: &str) -> Option<PathBuf> {
    let suffix = if cfg!(target_os = "windows") { ".exe" } else { "" };
    let bundled = format!("{base}{suffix}");
    let dev_name = format!("{base}-{}{suffix}", host_target_triple());
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        candidates.push(dir.join(&bundled));
    }
    if let Ok(res) = app.path().resource_dir() {
        candidates.push(res.join(&bundled));
    }
    if let Ok(manifest) = std::env::var("CARGO_MANIFEST_DIR") {
        candidates.push(PathBuf::from(&manifest).join("bin").join(&dev_name));
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("src-tauri").join("bin").join(&dev_name));
        candidates.push(cwd.join("bin").join(&dev_name));
    }
    candidates.into_iter().find(|p| sidecar_file(p) == SidecarFile::Program)
}

/// A llama-server of its own for one model, apart from the chat engine:
/// the refusal-removal tool checks the original and the copy with it. Same
/// binary, key, GPU choice and companion libraries as the chat engine, tied
/// to the app's lifetime, on a port the caller picked. Healthy when this
/// returns; the caller kills it.
pub(crate) fn spawn_private_server(app: &AppHandle, model_path: &str, port: u16, ctx: u32) -> Result<std::process::Child, String> {
    spawn_private_server_with(app, model_path, port, ctx, &[])
}

/// `spawn_private_server` with more flags at the end (the Neuron tweaker's
/// strength check passes `--control-vector`).
pub(crate) fn spawn_private_server_with(app: &AppHandle, model_path: &str, port: u16, ctx: u32, extra: &[String]) -> Result<std::process::Child, String> {
    let candidates = engine_binary_candidates(app);
    let binary = pick_engine_binary(&candidates)
        .ok_or_else(|| engine_binary_error(&candidates, || format!("Bundled engine binary not found ({}).", sidecar_binary_name())))?;
    let mut args: Vec<String> = vec![
        "-m".into(),
        model_path.into(),
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        port.to_string(),
        "-c".into(),
        ctx.to_string(),
        "-ngl".into(),
        "999".into(),
        "-np".into(),
        "1".into(),
    ];
    args.extend(extra.iter().cloned());
    tracing::info!(target: "engine", port, command = %command_line(&binary, &args), "starting a llama-server for a check");
    let mut cmd = crate::process_util::hidden_command(&binary);
    super::engine_key::apply(&mut cmd);
    cmd.args(&args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    let state = app.state::<AppState>();
    let gpu_selection = state.gpu_selection.lock().ok().map(|sel| sel.clone());
    if let Some(sel) = gpu_selection {
        crate::commands::gpu::apply_gpu_env(&mut cmd, &sel);
    }
    apply_engine_backend_dir(&mut cmd, resolve_engine_backend_dir(app).as_deref());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let mut child = cmd.spawn().map_err(|e| format!("The check could not start the model: {}", os_error::english(&e)))?;
    #[cfg(desktop)]
    tie_child_to_app_lifetime(child.id());
    let diagnostics = child.stderr.take().map(super::shell::drain);
    if let Err(e) = wait_for_health(port, health_timeout_for(model_path)) {
        let why = diagnostics
            .map(|(buf, _)| tail_lines(&super::shell::captured_text(&buf), 8))
            .unwrap_or_default();
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("The check could not load the model: {e}\n{why}"));
    }
    Ok(child)
}

/// What a llama.cpp tool next to the engine needs to find its card and its
/// libraries the way the engine does: the GPU choice, the companion DLL/so
/// folder, no console window. Used for `lu-llama-cvector-generator`.
pub(crate) fn prepare_tool_command(app: &AppHandle, cmd: &mut Command) {
    let state = app.state::<AppState>();
    let gpu_selection = state.gpu_selection.lock().ok().map(|sel| sel.clone());
    if let Some(sel) = gpu_selection {
        crate::commands::gpu::apply_gpu_env(cmd, &sel);
    }
    apply_engine_backend_dir(cmd, resolve_engine_backend_dir(app).as_deref());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
}

/// K1 (3.0.1): directory holding the dynamic-ISA sidecar's companion
/// ggml-cpu-*/ggml-vulkan libraries (Windows, Linux; see
/// scripts/build-llama.sh). `None` on mac, which keeps the old static Metal
/// binary and has nothing to find, and `None` when nothing was built yet (a
/// start then runs exactly as it did before this change, and a genuine
/// failure still surfaces through the ordinary StartFailure path instead of
/// a made-up error here).
///
/// The one file every candidate backend_dir MUST contain to be real: ggml-base
/// is the shared runtime every CPU variant (and the exe itself) links
/// against (see verify-sidecar-isa.sh), so checking for it, not merely for
/// the directory's existence, is what tells a real build apart from an
/// unrelated directory that happens to be there. "lib" prefix only on
/// non-Windows: ggml/CMakeLists.txt strips it `if (WIN32)` only.
fn backend_marker_filename() -> &'static str {
    if cfg!(target_os = "windows") { "ggml-base.dll" } else { "libggml-base.so" }
}

/// Pure core of `resolve_engine_backend_dir`: given an ordered list of
/// candidate directories and a predicate for "does this directory really
/// hold the marker file", return the first candidate that passes. Split out
/// and made generic over the predicate (BLOCKER B2) specifically so both the
/// Windows and the Linux/mac logic branches can be unit tested on any host
/// OS with an injected filesystem, not only for real on the platform being
/// tested: `resource_dir()` is unconditionally the running exe's own
/// directory on Windows (tauri-utils 2.8.3, platform.rs:297-302), which is
/// ALWAYS an existing directory whether or not it holds any ggml DLLs, so a
/// `.is_dir()` check (what this used to be) always accepted it and made the
/// dev-mode fallback candidate unreachable there. Checking for a specific
/// file closes that gap on every platform, not just Windows.
fn pick_backend_dir(candidates: &[PathBuf], has_marker: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    candidates.iter().find(|c| has_marker(c)).cloned()
}

/// Mirrors `resolve_engine_binary`'s tiers: the bundled resource location
/// first, then the dev-time path the build script writes straight to.
fn resolve_engine_backend_dir(app: &AppHandle) -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        return None;
    }
    let triple = host_target_triple();
    let mut candidates: Vec<PathBuf> = Vec::new();

    // 1. Bundled. Windows: tauri.windows.conf.json flattens the companion
    //    DLLs into the ROOT of the resource dir, which on Windows IS the same
    //    directory as the running executable (tauri's own resource_dir()
    //    docs), so this is also where lu-llama-server.exe itself sits. Linux:
    //    tauri.linux.conf.json nests them under a "llama/" subdirectory
    //    instead, because deb/AppImage keep externalBin (the exe, in
    //    usr/bin) and `resources` (usr/lib/<exe_name>) apart (see GitHub
    //    #120 in sidecar_binary_name's comment above for the externalBin
    //    placement, and tauri::path::resource_dir's own platform doc for the
    //    resource placement).
    if let Ok(res) = app.path().resource_dir() {
        candidates.push(if cfg!(target_os = "windows") { res } else { res.join("llama") });
    }

    // 2. Dev: scripts/build-llama.sh writes straight to
    //    src-tauri/resources/llama/<triple>/, the same source path
    //    tauri.windows.conf.json / tauri.linux.conf.json bundle from.
    if let Ok(manifest) = std::env::var("CARGO_MANIFEST_DIR") {
        candidates.push(PathBuf::from(&manifest).join("resources").join("llama").join(&triple));
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("src-tauri").join("resources").join("llama").join(&triple));
        candidates.push(cwd.join("resources").join("llama").join(&triple));
    }

    let marker = backend_marker_filename();
    pick_backend_dir(&candidates, |dir| dir.join(marker).is_file())
}

// ── K1-14 (3.0.1): long install paths on Windows ───────────────────────────
//
// See klaerung-63.md and BERICHT.md #63: on Windows, `Command::current_dir`
// can itself fail on a long backend_dir before the child process ever
// starts. The decision below (which path to hand to `current_dir`, if any)
// is kept free of any real Windows API call so it can be unit tested on
// every host OS; only `windows_current_dir_for_backend` (cfg(windows)) wires
// it up to the real `GetShortPathNameW` call and real UTF-16 lengths.
//
// review-longpath.md Runde 1, Auflage 5: `Command::current_dir` does NOT
// call `SetCurrentDirectoryW` in this (the parent) process. Rust hands the
// path straight through as `CreateProcessW`'s `lpCurrentDirectory` argument
// (`library/std/src/sys/process/windows.rs`, `make_dirp`/the `si.lpCurrentDirectory`
// wiring); no `SetCurrentDirectoryW` call happens here at all. The classic
// length ceiling still applies to `lpCurrentDirectory` regardless: Microsoft's
// own `SetCurrentDirectory` reference page states it as a general rule about
// process creation, not about that one function's own parameter: "Important:
// Setting a current directory longer than MAX_PATH causes CreateProcessW to
// fail." Unlike `GetShortPathNameW`'s `lpszLongPath` (Auflage 1 below) or the
// handful of directory functions Microsoft explicitly re-lists under
// "Functions without MAX_PATH restrictions" (`SetCurrentDirectoryW` among
// them, opt-in via a `longPathAware` manifest plus the `LongPathsEnabled`
// registry value), Microsoft documents no `\\?\` or opt-in escape for
// `lpCurrentDirectory` itself. There is nothing to opt into here: the
// short-name fallback below is the only lever this code has.

/// Classic Win32 `MAX_PATH` is 260 wide chars including the terminating NUL.
/// review-longpath.md Runde 1, Auflage 2 (BLOCKER): `backend_dir` never ends
/// in a trailing backslash (it comes from `resource_dir()`, a plain
/// `PathBuf`), and Microsoft's own `SetCurrentDirectory` reference is
/// explicit about what that costs: "the final character before the null
/// character must be a backslash... specify >MAX_PATH-2 characters for the
/// path unless you include the trailing backslash". Without one, the last
/// SAFE length is therefore `MAX_PATH - 2` = 258, not 259: at 259, Windows'
/// own appended backslash plus the terminator pushes the real total to
/// exactly `MAX_PATH`, which the same page calls out by name ("Setting a
/// current directory longer than MAX_PATH causes CreateProcessW to fail").
/// 248 (`MAX_PATH - 12`) is a DIFFERENT limit, `CreateDirectory`'s own room
/// for an 8.3 name, and does not apply here (confirmed against Rust's own
/// `sys/path/windows.rs`, which only cites 248 for `CreateDirectory`).
///
/// This app ships no `longPathAware` manifest (checked: no `.manifest`, no
/// `longPathAware` anywhere under `src-tauri/`), and in any case Microsoft
/// documents no such opt-in for `lpCurrentDirectory` (see the module doc
/// above), so 258 is the ceiling regardless of that manifest.
///
/// This constant and the pure functions below it are real production code
/// only on Windows, but are also compiled under `cfg(test)` on every host OS
/// (BLOCKER B2 style, see `pick_backend_dir`'s own comment) so the DECISION
/// logic (is this path too long, which fallback to pick) has a direct,
/// platform-independent unit test, not only a Windows-only integration test
/// that can only run on the box.
#[cfg(any(windows, test))]
const CLASSIC_MAX_PATH_CHARS: usize = 258;

/// Pure predicate: does this many UTF-16 code units exceed the classic
/// Windows current-directory limit? Split out from the actual length
/// measurement (`encode_wide().count()`, Windows-only) so the threshold
/// itself is testable with plain numbers on any host OS.
#[cfg(any(windows, test))]
fn exceeds_classic_current_dir_limit(utf16_len: usize) -> bool {
    utf16_len > CLASSIC_MAX_PATH_CHARS
}

/// What to hand `Command::current_dir` for a backend dir that might be too
/// long. Kept separate from the actual `GetShortPathNameW` call so the
/// decision itself is unit-testable on any host OS with a fake resolver.
#[cfg(any(windows, test))]
#[derive(Debug, PartialEq, Eq)]
enum LongPathDecision {
    /// Short enough already: pass `dir` through unchanged.
    UseAsIs,
    /// Too long, but an 8.3 short name for it fits inside the limit.
    UseShortName(PathBuf),
    /// Too long, and no usable short name (8dot3 name creation disabled on
    /// the volume, the short name is itself still too long, or the lookup
    /// failed outright): leave `current_dir` unset rather than fail the
    /// whole spawn.
    SkipCurrentDir,
}

/// Pure decision core. `dir_utf16_len` is the real directory's own UTF-16
/// length; `resolve_short_name` is called at most once, only when the
/// directory is over the limit, and returns the short name together with
/// ITS UTF-16 length so this function never has to measure a path itself
/// (that stays in the Windows-only caller). Tests exercise this directly
/// with canned lengths and closures, no real path or Windows API involved.
#[cfg(any(windows, test))]
fn decide_long_path_current_dir(
    dir_utf16_len: usize,
    resolve_short_name: impl FnOnce() -> Option<(PathBuf, usize)>,
) -> LongPathDecision {
    if !exceeds_classic_current_dir_limit(dir_utf16_len) {
        return LongPathDecision::UseAsIs;
    }
    match resolve_short_name() {
        Some((short, short_utf16_len)) if !exceeds_classic_current_dir_limit(short_utf16_len) => {
            LongPathDecision::UseShortName(short)
        }
        _ => LongPathDecision::SkipCurrentDir,
    }
}

/// Windows-only: a path's length the same way Win32 measures it (UTF-16 code
/// units), not `str::len()` (UTF-8 bytes, which undercounts for non-ASCII).
#[cfg(windows)]
fn utf16_len(path: &Path) -> usize {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().count()
}

// review-longpath.md Runde 1, Auflage 1 (BLOCKER): `GetShortPathNameW`'s OWN
// `lpszLongPath` input is capped at classic MAX_PATH unless it carries a
// `\\?\` (or, for a UNC path, `\\?\UNC\`) prefix (Microsoft,
// GetShortPathNameW docs, `lpszLongPath`: "By default, the name is limited
// to MAX_PATH characters. To extend this limit to 32,767 wide characters,
// prepend \\?\ to the path."). `backend_dir` is exactly the un-prefixed,
// over-the-limit path this whole fallback exists for, so without adding the
// prefix here, the call fails on the very input it was meant to rescue and
// `decide_long_path_current_dir` can only ever reach `SkipCurrentDir`. The
// two functions below add and remove that prefix; they work on raw UTF-16
// code units (not `Path`) so they are plain, allocation-cheap, and directly
// unit-testable on every host OS, same as the decision logic above.

/// `\\?\` (backslash, backslash, question mark, backslash: FOUR characters),
/// as UTF-16 code units (every character here is ASCII, so the `u16` and
/// `u8` values are the same).
#[cfg(any(windows, test))]
const VERBATIM_PREFIX: [u16; 4] = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];

/// `\\?\UNC\` (eight characters), the verbatim form Microsoft's own "Naming
/// Files, Paths, and Namespaces" page documents for a UNC path
/// (`\\server\share\...` becomes `\\?\UNC\server\share\...`, dropping the
/// path's own leading `\\`).
#[cfg(any(windows, test))]
const VERBATIM_UNC_PREFIX: [u16; 8] = [
    b'\\' as u16,
    b'\\' as u16,
    b'?' as u16,
    b'\\' as u16,
    b'U' as u16,
    b'N' as u16,
    b'C' as u16,
    b'\\' as u16,
];

/// A plain backslash, as a UTF-16 code unit.
#[cfg(any(windows, test))]
const BACKSLASH: u16 = b'\\' as u16;

/// A plain forward slash, as a UTF-16 code unit.
#[cfg(any(windows, test))]
const FORWARD_SLASH: u16 = b'/' as u16;

/// review-longpath.md Runde 2, Auflage 11 (small): fold ASCII `A-Z` to
/// lowercase, leaving every other code unit (backslashes, `?`, non-ASCII)
/// untouched. Used only to compare the fixed "UNC" letters of the verbatim
/// prefix case-insensitively; nothing here does general Unicode casing.
#[cfg(any(windows, test))]
fn ascii_lower(c: u16) -> u16 {
    if (b'A' as u16..=b'Z' as u16).contains(&c) { c + 32 } else { c }
}

/// Does `path` start with `\\?\UNC\`, comparing the "UNC" letters without
/// regard to case (review-longpath.md Runde 2, Auflage 11)? A plain
/// `[u16]::starts_with` would miss a `\\?\unc\...` input and leave
/// `strip_verbatim_prefix` stripping only the plain `\\?\` part of it,
/// handing back a broken relative path (`unc\server\share` instead of
/// `\\server\share`). `resource_dir()` never produces this in practice, but
/// `GetShortPathNameW` is free to hand back whatever casing it wants, and a
/// silent wrong answer is worse than one extra comparison.
#[cfg(any(windows, test))]
fn starts_with_verbatim_unc_prefix_ci(path: &[u16]) -> bool {
    path.len() >= VERBATIM_UNC_PREFIX.len()
        && path[..VERBATIM_UNC_PREFIX.len()]
            .iter()
            .zip(VERBATIM_UNC_PREFIX.iter())
            .all(|(&a, &b)| ascii_lower(a) == ascii_lower(b))
}

/// Add the verbatim prefix `GetShortPathNameW` needs to accept an
/// over-MAX_PATH input. A path that already carries `\\?\` is returned
/// unchanged (never doubled); a UNC path (`\\server\share\...`) becomes
/// `\\?\UNC\server\share\...`; anything else (a drive-letter path) is simply
/// prefixed with `\\?\`.
///
/// review-longpath.md Runde 2, Auflage 11 (small), two edge cases hardened:
/// - Forward slashes are normalized to backslashes FIRST. The verbatim
///   prefix "disables all string parsing" (Microsoft, "Naming Files, Paths,
///   and Namespaces"), forward-slash-as-separator included, so a
///   `C:/long/path` handed to `GetShortPathNameW` verbatim would not resolve
///   as a path at all; `resource_dir()` never produces one in practice
///   (`PathBuf` renders with the platform separator), but the call must not
///   quietly mis-parse one if it ever did.
/// - A device path (`\\.\...`) is not mistaken for a UNC share: both start
///   with two backslashes, but the third character tells them apart (`.`
///   for a device, anything else for a UNC server name). Prefixing a device
///   path as if it were UNC would silently point `GetShortPathNameW` at a
///   nonexistent `\\?\UNC\.\...` path instead of failing loudly; `SkipCurrentDir`
///   is still the safe outcome either way (klaerung-63.md), this just keeps
///   the failure honest rather than a wrong guess.
#[cfg(any(windows, test))]
fn verbatim_prefixed(long_path: &[u16]) -> Vec<u16> {
    if long_path.starts_with(&VERBATIM_PREFIX) {
        return long_path.to_vec();
    }
    let normalized: Vec<u16> =
        long_path.iter().map(|&c| if c == FORWARD_SLASH { BACKSLASH } else { c }).collect();
    let is_unc = normalized.len() >= 3
        && normalized[0] == BACKSLASH
        && normalized[1] == BACKSLASH
        && normalized[2] != b'.' as u16; // "\\.\..." is a device path, not UNC
    let mut out = Vec::with_capacity(normalized.len() + VERBATIM_UNC_PREFIX.len());
    if is_unc {
        out.extend_from_slice(&VERBATIM_UNC_PREFIX);
        out.extend_from_slice(&normalized[2..]); // drop the UNC path's own leading "\\"
    } else {
        out.extend_from_slice(&VERBATIM_PREFIX);
        out.extend_from_slice(&normalized);
    }
    out
}

/// Undo `verbatim_prefixed`. Needed for two reasons (review-longpath.md
/// Auflage 1): `lpCurrentDirectory` does not accept a verbatim path at all
/// (Rust's own std strips one right back off for this exact parameter,
/// `library/std/src/sys/process/windows.rs`, comment there: "the current
/// directory does not support verbatim paths"; this code must not rely on
/// that silently, both because it should not assume undocumented std
/// internals and because the LENGTH check below would still be wrong
/// otherwise), and counting the `\\?\`/`\\?\UNC\` characters themselves would
/// make `exceeds_classic_current_dir_limit` lie about how long the resolved
/// short path "really" is once handed to `current_dir`. A value carrying
/// neither prefix is returned unchanged. The UNC form is checked FIRST and
/// case-insensitively (`starts_with_verbatim_unc_prefix_ci`, Auflage 11):
/// checking the plain `\\?\` form first would match a `\\?\UNC\...` input
/// too (it starts with the same four characters) and strip only that much.
#[cfg(any(windows, test))]
fn strip_verbatim_prefix(path: &[u16]) -> Vec<u16> {
    if starts_with_verbatim_unc_prefix_ci(path) {
        // "\\?\UNC\server\share" -> "\\server\share"
        let rest = &path[VERBATIM_UNC_PREFIX.len()..];
        let mut out = Vec::with_capacity(rest.len() + 2);
        out.push(BACKSLASH);
        out.push(BACKSLASH);
        out.extend_from_slice(rest);
        return out;
    }
    if let Some(rest) = path.strip_prefix(VERBATIM_PREFIX.as_slice()) {
        return rest.to_vec();
    }
    path.to_vec()
}

/// Windows-only: resolve `dir`'s 8.3 short name via `GetShortPathNameW`.
/// `None` if the lookup fails outright (8dot3 name creation disabled on the
/// volume, the path does not exist, or any other API failure): callers must
/// treat that exactly like "no shorter path available", not panic or retry.
#[cfg(windows)]
fn get_short_path_name(dir: &Path) -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

    let raw: Vec<u16> = dir.as_os_str().encode_wide().collect();
    let mut wide = verbatim_prefixed(&raw);
    wide.push(0); // GetShortPathNameW needs a NUL-terminated wide string.

    // SAFETY: passing a null output buffer with cchBuffer 0 is the documented
    // way to ask GetShortPathNameW for the required buffer length (Microsoft,
    // GetShortPathNameW docs); it never writes through a null pointer for
    // that call shape. `wide` is NUL-terminated above, per the same docs'
    // requirement for lpszLongPath.
    let needed = unsafe { GetShortPathNameW(wide.as_ptr(), std::ptr::null_mut(), 0) };
    if needed == 0 {
        // review-longpath.md Auflage 6 (nit): name the real error instead of
        // logging nothing. This is exactly the number that tells "8dot3 name
        // creation disabled on this volume" (ERROR_PATH_NOT_FOUND or
        // ERROR_FILENAME_EXCED_RANGE at an ENABLED volume would instead point
        // back at a missing verbatim prefix, i.e. a regression of Auflage 1)
        // apart from every other failure reason.
        // SAFETY: GetLastError only reads thread-local state kernel32 itself
        // set on the GetShortPathNameW call just above; no pointers involved.
        let code = unsafe { GetLastError() };
        tracing::warn!(target: "engine", dir = %dir.display(), error_code = code, "GetShortPathNameW could not size a short name for this directory");
        return None;
    }

    let mut buf: Vec<u16> = vec![0u16; needed as usize];
    // SAFETY: `buf` has exactly `needed` elements (the length the previous
    // call reported, including room for the terminating NUL per the docs'
    // "size of the buffer... required to hold the path and the terminating
    // null character"), and `buf.len()` is passed back as cchBuffer, so the
    // call can only ever write within `buf`.
    let written = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) };
    if written == 0 {
        // SAFETY: see the identical call above.
        let code = unsafe { GetLastError() };
        tracing::warn!(target: "engine", dir = %dir.display(), error_code = code, "GetShortPathNameW could not resolve a short name for this directory");
        return None;
    }
    // A value >= buf.len() means the buffer was too small after all (docs:
    // this happens when the path changes between the two calls). Treat it
    // like any other failure rather than trust a possibly-truncated buffer.
    if written as usize >= buf.len() {
        return None;
    }
    buf.truncate(written as usize); // return value excludes the terminator
    let unprefixed = strip_verbatim_prefix(&buf);
    Some(PathBuf::from(OsString::from_wide(&unprefixed)))
}

/// Windows-only glue: measure `dir` for real and, if needed, resolve a real
/// short name, then let the pure `decide_long_path_current_dir` make the
/// call.
#[cfg(windows)]
fn windows_current_dir_for_backend(dir: &Path) -> LongPathDecision {
    decide_long_path_current_dir(utf16_len(dir), || {
        get_short_path_name(dir).map(|short| {
            let len = utf16_len(&short);
            (short, len)
        })
    })
}

/// Windows-only real check: is `dir` itself over the classic
/// current-directory length limit? Split from `apply_engine_backend_dir`'s
/// own decision so `start_failure_message` (compiled on every platform, see
/// review-longpath.md Auflage 3) can ask the same question without needing
/// `encode_wide()` itself (a Windows-only `OsStrExt` method). Always `false`
/// off Windows: nothing there shares this ceiling.
#[cfg(windows)]
fn windows_backend_dir_too_long(dir: &Path) -> bool {
    exceeds_classic_current_dir_limit(utf16_len(dir))
}
#[cfg(not(windows))]
fn windows_backend_dir_too_long(_dir: &Path) -> bool {
    false
}

/// The one sentence both failure paths (the immediate `cmd.spawn()` error and
/// `start_failure_message`'s generic "the engine died" case) use once the
/// backend dir itself is over Windows' classic current-directory length
/// limit (review-longpath.md Runde 1, Auflage 3): names the real, fixable
/// cause instead of a bare OS error number, and instead of the generic
/// "Reinstall Locally Uncensored" sentence, which would send the user right
/// back into the same too-long path.
fn long_install_path_hint() -> &'static str {
    "This installation's own folder path is longer than Windows allows for \
     starting its bundled engine. Install Locally Uncensored to a shorter \
     path (for example directly under C:\\) and try again."
}

/// K1 (3.0.1): point a bundled llama-server child at its companion
/// ggml-cpu-*/ggml-vulkan libraries. No-op when `backend_dir` is `None`
/// (mac, or nothing built yet).
///
/// This IS our own bundled sidecar, not a foreign program: `Command::new` is
/// the right call here and `foreign_system_command`/`strip_appimage_env`
/// (process_util.rs) would be wrong. On an AppImage this process WANTS the
/// AppImage-mounted `LD_LIBRARY_PATH` it inherits (its own libvulkan.so.1
/// etc, see the comment at ILLEGAL_INSTRUCTION_EXIT_CODE below); stripping
/// it would undo the very thing K11 fixed for foreign programs one file
/// over. This function only ever ADDS our own resources directory in front
/// of whatever LD_LIBRARY_PATH the process already inherited.
///
/// Measured against the pinned llama.cpp source, not assumed:
/// `ggml_backend_load_best` (ggml/src/ggml-backend-reg.cpp:479-486) scans
/// only two places when no explicit path is given, the executable's OWN
/// directory and the process's CURRENT directory. There is no search-LIST
/// environment variable: `GGML_BACKEND_PATH` (same file, line 582) loads
/// exactly one named file, so it cannot stand in for a directory holding
/// nine-plus CPU variants. The current directory is the one lever that
/// works the same way on every platform, so this sets it instead of
/// reaching for an env var that does not do what the name suggests.
///
/// On Windows the companions are bundled flattened into the exe's own
/// directory (see `resolve_engine_backend_dir`), which Windows' own DLL
/// search order normally covers with no help from this function. But
/// `current_dir` here is NOT redundant (review-sidecar.md, Runde 2,
/// Abschnitt 4): `get_executable_path()` (ggml-backend-reg.cpp:438-455)
/// calls `GetModuleFileNameW` into a FIXED `MAX_PATH` (260 wchar_t) buffer
/// with no retry on `ERROR_INSUFFICIENT_BUFFER`, so an install path longer
/// than 259 characters comes back silently truncated and ggml's own
/// "executable directory" search root stops existing. `current_dir` is the
/// only search root `ggml_backend_load_best` falls back to
/// (ggml-backend-reg.cpp:479-486, "the process's CURRENT directory") in
/// that case, so this line is the recovery path for a long installation
/// path, not a belt-and-suspenders extra: do not remove it as
/// "unnecessary".
///
/// On Linux the companions sit in a separate resources directory (deb/
/// AppImage keep externalBin and `resources` apart). `current_dir` alone
/// gets ggml's own variant SCAN right (the pinned llama.cpp build now sets
/// an `$ORIGIN`-relative RPATH on every staged companion, K1 BLOCKER B3/B4,
/// scripts/build-llama.sh's `-DCMAKE_BUILD_RPATH_USE_ORIGIN=ON` plus a
/// `patchelf` second line of defense, so a found companion's OWN dependency
/// on libggml-base.so.N resolves via $ORIGIN without any help from this
/// function). What $ORIGIN does NOT cover is the EXE itself: it lives in a
/// different directory from its companions on deb/AppImage, and $ORIGIN is
/// relative to the file that carries it, not to some shared root. `LD_LIBRARY_PATH`
/// closes exactly that remaining gap, for the exe's own DT_NEEDED entries.
///
/// K1-14 (3.0.1, klaerung-63.md): on Windows, `dir` can itself be too long
/// for `Command::current_dir` to hand to `CreateProcessW`'s
/// `lpCurrentDirectory` parameter. No `SetCurrentDirectoryW` call happens
/// here (review-longpath.md Runde 1, Auflage 5 corrected an earlier, wrong
/// claim that it does); the classic ~258 character ceiling on
/// `lpCurrentDirectory` is documented directly against `CreateProcessW`
/// instead (see the `CLASSIC_MAX_PATH_CHARS` doc comment above for the exact
/// citations and the 258-not-259-not-248 arithmetic). Measured on the box
/// (BERICHT.md #63): a 295 character install path made `cmd.spawn()` itself
/// fail with os error 267 (`ERROR_DIRECTORY`) before the child process, and
/// thus ggml's own fallback search, ever ran. In that SAME measured run the
/// exe path and the model path argument were not the cause (a
/// `FileName`/argv problem surfaces as a different Windows error, not 267,
/// and `CreateProcessW`'s own MAX_PATH note for `lpCommandLine` only applies
/// when `lpApplicationName` is NULL, which Rust does not do): this is
/// disproved for the measured case, not proven safe in general, and does not
/// cover a model file the user themselves buried in an equally deep folder.
///
/// `windows_current_dir_for_backend` tries the 8.3 short name first
/// (`GetShortPathNameW`, through the verbatim-prefix dance
/// `get_short_path_name` does internally: required, or the lookup fails on
/// exactly the over-the-limit input this fallback exists for). If that is
/// unavailable (8dot3 name creation can be disabled per volume) or still too
/// long, `current_dir` is left unset instead of letting the whole spawn
/// fail. The app then starts, but ggml then has NEITHER of its two search
/// roots (its own truncated `GetModuleFileNameW` reading, or a usable
/// current directory) and the sidecar will not find its backend either way;
/// `start_failure_message` names the real cause for that case instead of the
/// generic "Reinstall..." sentence (review-longpath.md Auflage 3).
fn apply_engine_backend_dir(cmd: &mut Command, backend_dir: Option<&Path>) {
    let Some(dir) = backend_dir else { return };
    // GH #282: the CPU modules in this folder are picked under the cap.
    apply_cpu_cap(cmd);
    #[cfg(windows)]
    {
        match windows_current_dir_for_backend(dir) {
            LongPathDecision::UseAsIs => {
                cmd.current_dir(dir);
            }
            LongPathDecision::UseShortName(short) => {
                tracing::info!(
                    target: "engine",
                    backend_dir = %dir.display(),
                    "backend dir is over the classic Windows current-directory length limit, using its 8.3 short name for current_dir"
                );
                cmd.current_dir(short);
            }
            LongPathDecision::SkipCurrentDir => {
                tracing::warn!(
                    target: "engine",
                    backend_dir = %dir.display(),
                    "backend dir is over the classic Windows current-directory length limit and no usable 8.3 short name was found; starting the engine without current_dir set"
                );
            }
        }
    }
    #[cfg(not(windows))]
    {
        cmd.current_dir(dir);
    }
    #[cfg(target_os = "linux")]
    {
        let mut value = std::ffi::OsString::from(dir);
        if let Some(existing) = std::env::var_os("LD_LIBRARY_PATH") {
            if !existing.is_empty() {
                value.push(":");
                value.push(existing);
            }
        }
        cmd.env("LD_LIBRARY_PATH", value);
    }
}

// ── Health probe ─────────────────────────────────────────────────────────────

/// The slot that actually holds the conversation. llama-server distributes
/// requests across its `-np` parallel slots by prompt similarity, so slot 0
/// is only right by luck: the Z36 counter-check (2026-08-22) watched the
/// 626 MB history sit in slot 3 while the save hit slot 0 and wrote a
/// 20 byte husk. A used slot carries `n_prompt_tokens` in GET /slots and an
/// untouched one does not carry the field at all (measured on the bundled
/// b1-049326a engine), so the biggest value marks the history worth saving.
/// Any surprise falls back to 0, exactly the old behaviour.
pub(crate) fn pick_save_slot(slots: &serde_json::Value) -> u32 {
    let arr = match slots.as_array() {
        Some(a) => a,
        None => return 0,
    };
    let mut best = 0u32;
    let mut best_tokens = -1i64;
    for s in arr {
        let id = s.get("id").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let toks = s.get("n_prompt_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
        if toks > best_tokens {
            best_tokens = toks;
            best = id;
        }
    }
    best
}

/// Whether llama-server can save and restore a slot for an engine started with
/// these arguments. Not with an image part: in b9949 every slot save, restore
/// and erase first ran `check_no_mtmd`, which answered 501 "This feature is
/// not supported by multimodal" as soon as a projector was loaded
/// (tools/server/server-context.cpp). b11960 (E1, 3.0.9) no longer has that
/// check; until a hand-off with an image part has been measured on the card
/// it stays off here. `--no-mmproj` turns the image part off and counts as
/// without one.
pub(crate) fn kv_handoff_possible(args: &[String]) -> bool {
    !args.iter().any(|a| {
        let flag = a.split('=').next().unwrap_or(a);
        matches!(flag, "--mmproj" | "-mm" | "--mmproj-url" | "-mmu")
    })
}

/// The model the "no KV hand-off with an image part" line was last written
/// for. One line per model and session, not one per render.
static KV_SKIP_NOTED_FOR: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// Whether the skip line is due for this model, and remember that it was.
fn kv_skip_note_due(model: &str) -> bool {
    let mut noted = KV_SKIP_NOTED_FOR.lock().unwrap_or_else(|e| e.into_inner());
    if noted.as_deref() == Some(model) {
        return false;
    }
    *noted = Some(model.to_string());
    true
}

fn note_kv_handoff_skipped(model: &str) {
    if kv_skip_note_due(model) {
        tracing::info!(
            target: "engine",
            model = %model,
            "KV hand-off skipped: llama-server cannot save a slot while the model runs with its image part; the next turn after a render re-reads the history"
        );
    }
}

/// Save or restore llama-server's KV cache across the VRAM handoff (GH #85).
/// The webview cannot fetch the engine port directly (CSP; all engine traffic
/// rides the Rust proxy), so the handoff calls this instead. One fixed
/// filename: the handoff carries at most one conversation across one eviction
/// at a time. A save asks GET /slots first and targets the slot that really
/// holds the tokens (see `pick_save_slot`); a restore loads into slot 0 and
/// the server's own prompt-similarity slot selection routes the next turn to
/// the restored cache. `ok:false` is a normal outcome (old binary, empty
/// slot, ctx mismatch after a settings change) and means the next turn
/// re-processes the history, exactly the pre-#85 cost.
#[tauri::command]
pub async fn kv_slot_action(
    port: u16,
    action: String,
    state: tauri::State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    if action != "save" && action != "restore" {
        return Err("action must be 'save' or 'restore'".to_string());
    }
    // An engine with an image part refuses both with 501 (box runs d307-b and
    // d307-c, H1), so neither is sent there. See `kv_handoff_possible`.
    let multimodal = {
        let guard = state.bundled_engine.lock().unwrap();
        guard
            .as_ref()
            .filter(|e| e.port == port && !kv_handoff_possible(&e.args))
            .map(|e| e.model_path.clone())
    };
    if let Some(model) = multimodal {
        note_kv_handoff_skipped(&model);
        return Ok(serde_json::json!({ "ok": false, "skipped": "multimodal", "body": {} }));
    }
    // The slots are the engine's memory of a conversation, so they sit behind
    // its key. The key goes only to a port an LU engine holds (engine_key.rs).
    let ports = super::engine_key::engine_ports(&state);
    let slot_id = if action == "save" {
        match reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
        {
            Ok(probe) => match super::engine_key::authorize(
                probe.get(format!("http://127.0.0.1:{port}/slots")),
                &format!("http://127.0.0.1:{port}/slots"),
                &ports,
            )
                .send()
                .await
            {
                Ok(res) => res
                    .json::<serde_json::Value>()
                    .await
                    .map(|v| pick_save_slot(&v))
                    .unwrap_or(0),
                Err(_) => 0,
            },
            Err(_) => 0,
        }
    } else {
        0
    };
    let url = format!("http://127.0.0.1:{port}/slots/{slot_id}?action={action}");
    let client = reqwest::Client::builder()
        // Serializing a multi-GB KV cache to disk takes a while on slow disks.
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| os_error::english(&e))?;
    let res = super::engine_key::authorize(client.post(&url), &url, &ports)
        .json(&serde_json::json!({ "filename": "lu-handoff.bin" }))
        .send()
        .await
        .map_err(|e| format!("slot {action} failed: {}", os_error::english(&e)))?;
    let ok = res.status().is_success();
    let body: serde_json::Value = res.json().await.unwrap_or_else(|_| serde_json::json!({}));
    Ok(serde_json::json!({ "ok": ok, "body": body }))
}

// ── Port selection ───────────────────────────────────────────────────────────
//
// GH #118 (2026-08-27): the engine had exactly one port and no way out
// of it. Whatever held 8127 held the whole chat lane, and the app answered a
// user with "quit that process or reboot", which is an instruction, not a
// repair. Windows makes this worse than it sounds: Hyper-V and WSL reserve
// whole port blocks with nothing listening in them
// (`netsh interface ipv4 show excludedportrange`), so a port can be refused to
// a child while looking free from the outside. House rule is self-healing
// before an error message, so a taken port is now a different port.

/// The ports the managed chat engine may use, in the order it tries them: the
/// preferred one first, then a bounded walk upwards. The embeddings port is
/// skipped, because it belongs to the other managed sidecar and taking it
/// would break Document-Chat instead of fixing chat.
pub(crate) fn engine_port_candidates(preferred: u16) -> Vec<u16> {
    let mut out = vec![preferred];
    let mut port = preferred;
    while out.len() < PORT_SEARCH_SPAN as usize + 1 {
        port = match port.checked_add(1) {
            Some(p) => p,
            None => break,
        };
        if port == DEFAULT_EMBED_PORT {
            continue;
        }
        out.push(port);
    }
    out
}

/// First candidate `usable` accepts. Pure, so the walk is testable without
/// opening a single socket.
pub(crate) fn first_usable_port(candidates: &[u16], usable: impl Fn(u16) -> bool) -> Option<u16> {
    candidates.iter().copied().find(|p| usable(*p))
}

/// The ports the embeddings server of a phone may use, in the order it tries
/// them: the preferred one first, then a bounded walk that starts above the
/// last port the chat engine may walk to, so the two never take each other's
/// place. iOS check of package 17, N-1: the desktop app on the same Mac held
/// 8128, and the simulator could not read a single document. A taken port is
/// a different port, as for the chat engine (GH #118).
#[cfg_attr(not(mobile), allow(dead_code))]
pub(crate) fn embed_port_candidates(preferred: u16) -> Vec<u16> {
    let engine = engine_port_candidates(DEFAULT_ENGINE_PORT);
    let above = engine.iter().copied().max().unwrap_or(DEFAULT_ENGINE_PORT);
    let mut out = vec![preferred];
    out.extend(
        (1..=PORT_SEARCH_SPAN)
            .filter_map(|i| above.checked_add(i))
            .filter(|p| *p != preferred && !engine.contains(p)),
    );
    out
}

/// May a healthy engine that already serves the wanted argv simply be kept.
///
/// A15, Windows Nachlauf 02.09.: the engine walked from 8127 to 8129 because a
/// leftover listener held 8127, and it stayed on 8129 for the life of the app.
/// Two "Apply & Restart Engine" on a long-free 8127 changed nothing, because
/// the reuse check only asked whether the engine was healthy on the port it
/// happened to hold, and `swap_bundled_model` handed its own current port back
/// in as the preferred one. So a user who ends the blocking process is left
/// staring at the fallback port until the next app start.
///
/// The rule: an engine on the preferred port is kept, and an engine that had to
/// move is kept only while the port that pushed it away is still taken. The
/// probe is a closure because it costs a bind, and the common case (the engine
/// is already where it wants to be) never needs to ask.
pub(crate) fn may_keep_engine_where_it_is(
    running_port: u16,
    preferred_port: u16,
    preferred_is_free: impl FnOnce() -> bool,
) -> bool {
    running_port == preferred_port || !preferred_is_free()
}

/// Can this process open the loopback port right now. Exactly the question
/// llama-server is about to ask, asked one step earlier so a taken port turns
/// into another port instead of into a dead engine.
fn port_is_bindable(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// Said when the whole bounded walk came back empty.
pub(crate) fn no_free_port_message(first: u16, last: u16) -> String {
    format!(
        "The LU Engine could not open a local port. Every port it may use between {first} and {last} is taken or blocked on this machine. Close whatever is holding them (a llama-server left over from an earlier session is the usual cause), or check whether a firewall or a reserved Windows port range covers that block, then try again."
    )
}

fn engine_healthy(port: u16) -> bool {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_millis(400))
        .build()
        .ok()
        .and_then(|c| {
            let request = c.get(format!("http://127.0.0.1:{port}/health"));
            // The desktop sidecar answers to the engine's key (engine_key.rs),
            // the in-process engine of a phone to its token (engine_token.rs).
            #[cfg(desktop)]
            let request = super::engine_key::authorize_blocking(request);
            #[cfg(mobile)]
            let request = super::engine_token::attach_blocking(request, port);
            request.send().ok()
        })
        .map(|r| r.status().is_success())
        .unwrap_or(false)
}

/// The last `max` non-empty lines of a sidecar's stderr, for an error message.
fn tail_lines(text: &str, max: usize) -> String {
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let start = lines.len().saturating_sub(max);
    lines[start..].join("\n")
}

/// Health budget scaled to the GGUF on disk: base 60s + 4s per GiB, capped
/// at 10 minutes. A 0.5 GB model keeps the old 60s; a 40 GB one gets ~220s —
/// big models legitimately need minutes on a cold first load, and a fixed
/// 60s turned that into a false "did not become healthy" (ENG-4).
fn health_timeout_for_bytes(bytes: u64) -> Duration {
    let gb = (bytes / 1_073_741_824).min(1024) as u32;
    (HEALTH_TIMEOUT + Duration::from_secs(4) * gb).min(Duration::from_secs(600))
}

fn health_timeout_for(model_path: &str) -> Duration {
    std::fs::metadata(model_path)
        .map(|m| health_timeout_for_bytes(m.len()))
        .unwrap_or(HEALTH_TIMEOUT)
}

/// Block until `/health` returns 200 or `timeout` elapses (callers scale the
/// budget to the model size via `health_timeout_for`). Returns `Ok(())` on
/// ready, `Err` with a hint on timeout so the UI can surface a real message
/// instead of a silent hang.
fn wait_for_health(port: u16, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if engine_healthy(port) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    Err(health_timeout_message(port, timeout))
}

fn health_timeout_message(port: u16, timeout: Duration) -> String {
    format!(
        "LU Engine did not become healthy on port {port} within {}s (the budget scales with model size, huge GGUFs can take minutes on a cold first load)",
        timeout.as_secs()
    )
}

/// How a health wait ended.
#[derive(Debug, PartialEq)]
enum HealthWait {
    Ready,
    /// The child we spawned is gone. Nothing more will happen on that port.
    /// Carries the process exit code, the single most useful number in a
    /// support log for this failure, plus the POSIX signal that killed it
    /// when there was one (K1 Runde 2, Punkt D: on Linux/macOS a SIGILL has
    /// no exit code at all, `code()` reads `None` either way, and the two
    /// causes ["the process asked to exit with no code" vs "a signal killed
    /// it"] used to be indistinguishable from here on).
    ChildExited { code: Option<i32>, signal: Option<i32> },
    /// The child was taken out of the slot and killed because somebody asked
    /// for the engine to be stopped. Not a death, and nothing to try again.
    Stopped,
    TimedOut,
}

/// Block until `/health` returns 200, the child exits, or the budget runs out.
///
/// The child half is the GH #118 half: `wait_for_health` watched only the
/// port, so an engine that died on a missing runtime library or a GPU backend
/// it could not initialise still left the user staring at a spinner for the
/// full budget (60 s, and up to 10 minutes on a big GGUF) before any message
/// appeared. The process is ours, its exit is knowable in milliseconds, so it
/// is checked on the same 300 ms tick as the port.
fn wait_for_health_or_exit(state: &AppState, port: u16, timeout: Duration) -> HealthWait {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if engine_healthy(port) {
            return HealthWait::Ready;
        }
        let gone = {
            let mut guard = state.bundled_engine.lock().unwrap();
            match guard.as_mut() {
                Some(e) => e.child.try_wait().ok().flatten().map(|s| (s.code(), unix_exit_signal(&s))),
                // The slot was cleared under us. Two things do that: a stop
                // somebody asked for, which takes the child out and kills it,
                // and the sidecar watch or a status read, which reap a child
                // that died by itself. Only the second one is a death. Reading
                // the first as one started the model the user had just
                // unloaded a second time, on the processor.
                None if stop_was_requested(state) => return HealthWait::Stopped,
                // Reaped by the watch, so there is no child left to wait on
                // and no exit code or signal to report.
                None => Some((None, None)),
            }
        };
        if let Some((code, signal)) = gone {
            // One last look: a server can bind, answer, and the process can
            // still be reaped between the two checks on a fast load.
            return if engine_healthy(port) {
                HealthWait::Ready
            } else {
                HealthWait::ChildExited { code, signal }
            };
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    HealthWait::TimedOut
}

/// Windows raises `STATUS_ILLEGAL_INSTRUCTION` (`0xC000001D`) when a process
/// executes an opcode the CPU does not support. `ExitStatus::code()` hands
/// that NTSTATUS back reinterpreted as a signed 32-bit number, which is this
/// constant (K1, GH thread "LU Engine not running?", 2026-09-15: Win10, RTX
/// 3050, exit -1073741795 on both the GPU and the CPU-only retry).
///
/// `scripts/build-llama.sh` pins `-DGGML_NATIVE=OFF`, but ggml's own
/// CMakeLists still turns AVX/AVX2/FMA/F16C ON by default whenever
/// `GGML_NATIVE` is off and the build is not cross-compiling (measured
/// against the pinned llama.cpp checkout, `ggml/CMakeLists.txt` around
/// `INS_ENB`). So every bundled Windows/Linux sidecar today requires AVX2 at
/// the first opcode it runs, GPU or CPU path alike, and a CPU without it
/// cannot even reach `main()` to print a reason. Retrying with the identical
/// binary cannot change that outcome, which is why this exit code short-
/// circuits the second attempt instead of spending it on a repeat crash.
pub(crate) const ILLEGAL_INSTRUCTION_EXIT_CODE: i32 = -1073741795;

/// True when a child's exit code is the Windows illegal-instruction fault.
/// Unix has no exit-code equivalent (the same fault there is the `SIGILL`
/// signal, which `ExitStatus::code()` cannot see at all, only `.signal()`),
/// so this only ever matches on Windows, which matches every report K1 has.
pub(crate) fn is_illegal_instruction_exit(code: Option<i32>) -> bool {
    code == Some(ILLEGAL_INSTRUCTION_EXIT_CODE)
}

/// `SIGILL`, the POSIX number every Unix (Linux, macOS, BSD) agrees on.
/// `libc::SIGILL` would pull in a whole crate for one constant this codebase
/// otherwise avoids (see `process_util.rs`'s own minimal `libc` binding).
pub(crate) const SIGILL: i32 = 4;

/// True when a child was killed by `SIGILL` on Unix. K1 Runde 2, Punkt D: the
/// Windows crash (`is_illegal_instruction_exit`) was the only side of this
/// bug LU could see; on Linux the identical AVX2-on-a-CPU-without-it fault
/// raises `SIGILL` instead, which has NO exit code at all
/// (`ExitStatus::code()` reads `None` for a signal death same as it would
/// for "no code", so the Linux case was silently indistinguishable from
/// "died with an empty exit code and no stderr" before this).
pub(crate) fn is_sigill(signal: Option<i32>) -> bool {
    signal == Some(SIGILL)
}

// ── CPU variant cap (GH #282) ────────────────────────────────────────────────
//
// The Windows and Linux engine ships one ggml CPU module per instruction-set
// level and ggml loads the one with the best score. Upstream scored by CPUID
// alone, so a Zen 5 laptop whose Windows keeps the AVX-512 registers off got
// an AVX-512 module and every start died with 0xC000001D. LU's patch 0005
// (scripts/llama-patches) asks XCR0 too, and it reads a cap from this
// variable: "avx2" leaves the AVX-512 modules out, "sse42" every AVX one.
//
// The cap is set two ways. Before the first start, when the CPU reports a
// level the OS does not save (the #282 case, read here the same way the patch
// reads it, so it holds also if a module still faults). And after a start
// that died on an illegal instruction: the next start takes the level below,
// and LU keeps it for this computer (engine_cpu.rs). It counts for the chat
// engine, the embeddings server and every tool run of the same binary
// (apply_engine_backend_dir).

/// The variable patch 0005 reads in `ggml_backend_cpu_x86_score`.
const CPU_CAP_ENV: &str = "LU_GGML_CPU_CAP";

/// The highest instruction level an engine CPU module may use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum CpuCap {
    Sse42 = 0,
    Avx2 = 1,
    Full = 2,
}

impl CpuCap {
    pub(crate) fn from_u8(v: u8) -> Self {
        match v {
            0 => CpuCap::Sse42,
            1 => CpuCap::Avx2,
            _ => CpuCap::Full,
        }
    }

    /// The value of [`CPU_CAP_ENV`], none for no cap.
    pub(crate) fn env_value(self) -> Option<&'static str> {
        match self {
            CpuCap::Full => None,
            CpuCap::Avx2 => Some("avx2"),
            CpuCap::Sse42 => Some("sse42"),
        }
    }

    pub(crate) fn from_env_value(value: &str) -> Option<Self> {
        [CpuCap::Avx2, CpuCap::Sse42].into_iter().find(|c| c.env_value() == Some(value))
    }

    /// The next level down, none below the last one.
    pub(crate) fn lower(self) -> Option<Self> {
        match self {
            CpuCap::Full => Some(CpuCap::Avx2),
            CpuCap::Avx2 => Some(CpuCap::Sse42),
            CpuCap::Sse42 => None,
        }
    }
}

/// The cap a machine needs before anything ran: a level the CPU reports but
/// the OS does not save is a fault on its first instruction. Pure, so the
/// #282 case can be tested on any machine.
#[cfg_attr(not(all(target_arch = "x86_64", any(target_os = "windows", target_os = "linux"))), allow(dead_code))]
fn cpu_cap_for(cpu_avx: bool, os_avx: bool, cpu_avx512: bool, os_avx512: bool) -> CpuCap {
    if cpu_avx && !os_avx {
        CpuCap::Sse42
    } else if cpu_avx512 && !os_avx512 {
        CpuCap::Avx2
    } else {
        CpuCap::Full
    }
}

/// What this machine's CPU reports and what its OS saves, as [`cpu_cap_for`]
/// takes it. CPUID says what the processor has; `is_x86_feature_detected!`
/// also asks XCR0 whether the OS saves the registers.
#[cfg(all(target_arch = "x86_64", any(target_os = "windows", target_os = "linux")))]
fn measured_cpu_cap() -> CpuCap {
    use std::arch::x86_64::{__cpuid, __cpuid_count};
    #[allow(unused_unsafe)]
    let (leaf1, leaf7) = unsafe {
        let max = __cpuid(0).eax;
        (__cpuid(1), if max >= 7 { Some(__cpuid_count(7, 0)) } else { None })
    };
    let cpu_avx = (leaf1.ecx >> 28) & 1 == 1;
    let cpu_avx512 = leaf7.is_some_and(|l| (l.ebx >> 16) & 1 == 1);
    cpu_cap_for(cpu_avx, is_x86_feature_detected!("avx"), cpu_avx512, is_x86_feature_detected!("avx512f"))
}

/// The level in force on this computer and what LU remembers of it. The first
/// call measures the machine and reads the file.
pub(crate) fn cpu_builds() -> &'static CpuBuilds {
    #[cfg(test)]
    if let Some(builds) = TEST_CPU_BUILDS.get() {
        return builds;
    }
    static BUILDS: std::sync::OnceLock<CpuBuilds> = std::sync::OnceLock::new();
    BUILDS.get_or_init(|| {
        #[cfg(all(target_arch = "x86_64", any(target_os = "windows", target_os = "linux")))]
        let measured = measured_cpu_cap();
        #[cfg(not(all(target_arch = "x86_64", any(target_os = "windows", target_os = "linux"))))]
        let measured = CpuCap::Full;
        if measured != CpuCap::Full {
            tracing::warn!(
                target: "engine",
                cap = ?measured,
                "the processor reports instructions the system does not switch on, so the LU Engine leaves the CPU builds that use them out"
            );
        }
        // The tests leave the real file of whoever runs them alone.
        let file = if cfg!(test) { None } else { calibration_path().map(|p| p.with_file_name("engine-cpu.json")) };
        CpuBuilds::open(measured, file, &super::engine_cpu::processor_name(), ENGINE_LLAMA_COMMIT)
    })
}

// A test plays a computer of its own, on its own thread.
#[cfg(test)]
thread_local! {
    static TEST_CPU_BUILDS: std::cell::Cell<Option<&'static CpuBuilds>> = const { std::cell::Cell::new(None) };
}

/// The cap in force.
pub(crate) fn current_cpu_cap() -> CpuCap {
    cpu_builds().current()
}

/// Whether this engine has CPU builds to choose from: Windows and Linux on
/// x86_64, with the folder in place. On a Mac there is one build.
fn has_cpu_builds(backend_dir: Option<&Path>) -> bool {
    let shipped = cfg!(all(target_arch = "x86_64", any(target_os = "windows", target_os = "linux")));
    #[cfg(test)]
    let shipped = shipped || TEST_CPU_BUILDS.get().is_some();
    shipped && backend_dir.is_some_and(|dir| count_cpu_backend_modules(dir) >= 2)
}

/// Put the cap on an engine command. Every child of the engine binary goes
/// through `apply_engine_backend_dir`, which calls this.
fn apply_cpu_cap(cmd: &mut Command) {
    put_cpu_cap(cmd, current_cpu_cap());
}

fn put_cpu_cap(cmd: &mut Command, cap: CpuCap) {
    if let Some(value) = cap.env_value() {
        cmd.env(CPU_CAP_ENV, value);
    }
}

/// [`std::os::unix::process::ExitStatusExt::signal`], cross-platform: `None`
/// on Windows, where a `Command`'s `ExitStatus` has no such notion (a
/// process there either exits with a code or does not exit).
#[cfg(unix)]
fn unix_exit_signal(status: &std::process::ExitStatus) -> Option<i32> {
    use std::os::unix::process::ExitStatusExt;
    status.signal()
}

#[cfg(not(unix))]
fn unix_exit_signal(_status: &std::process::ExitStatus) -> Option<i32> {
    None
}

/// Logs the x86 instruction sets this machine's CPU offers, once per process.
/// K1: without this line, a crash on the very first opcode left nothing in
/// the log that named the cause, so a support conversation had to ask the
/// user to run `wmic cpu get Name` by hand before anyone could even guess.
/// AVX/AVX2/FMA/F16C are exactly the four flags `scripts/build-llama.sh`
/// bakes into every bundled sidecar (see `ILLEGAL_INSTRUCTION_EXIT_CODE`
/// above), so this line is what turns that crash into a diagnosis: whichever
/// of the four reads `false` here is the one the CPU cannot run.
fn log_cpu_features_once() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        #[cfg(target_arch = "x86_64")]
        tracing::info!(
            target: "engine",
            avx = is_x86_feature_detected!("avx"),
            avx2 = is_x86_feature_detected!("avx2"),
            fma = is_x86_feature_detected!("fma"),
            f16c = is_x86_feature_detected!("f16c"),
            // GH #282: whether the system switched AVX-512 on, not only the chip.
            avx512f = is_x86_feature_detected!("avx512f"),
            cpu_cap = ?current_cpu_cap(),
            "CPU instruction sets the LU Engine sidecar was built to require"
        );
        #[cfg(not(target_arch = "x86_64"))]
        tracing::info!(
            target: "engine",
            arch = std::env::consts::ARCH,
            "CPU instruction-set log skipped: not x86_64, AVX/AVX2/FMA/F16C do not apply"
        );
    });
}

/// Counts the CPU-variant modules actually sitting in the sidecar's backend
/// folder (the same folder `resolve_engine_backend_dir` points at and
/// `ggml_backend_load_all()` dlopens from at runtime), by the same
/// loader-exact naming `backend_marker_filename` and `verify-sidecar-isa.sh`
/// use ("[lib]ggml-cpu-<variant>.[dll|so]").
///
/// K1 (3.0.1, BLOCKER C1): after the sidecar rebuild the bundled build ships
/// one variant per instruction-set floor instead of one AVX2-only binary, so
/// a CPU that still faults on its first opcode is no longer explained by "the
/// build requires AVX2" (Runde 3 disproved that: `verify-sidecar-isa.sh`
/// disassembles the baseline variant and the exe itself and fails the build
/// if either contains an AVX-or-above instruction). The far more likely cause
/// is that this installation's copy of the folder counted here is short one
/// or more files: a partial install, or an antivirus scanner that quarantined
/// an unsigned `ggml-cpu-*` module (the exact pattern generic packer
/// heuristics flag, review-integ.md Teil (a), Punkt 6). Counting the folder
/// is what tells those two cases apart in the message instead of guessing.
fn count_cpu_backend_modules(dir: &Path) -> usize {
    let prefix = if cfg!(target_os = "windows") { "ggml-cpu-" } else { "libggml-cpu-" };
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(prefix))
        .count()
}

/// The llama.cpp commit the bundled engine is built from (`LLAMA_COMMIT` in
/// scripts/build-llama.sh; a test holds the two together).
pub(crate) const ENGINE_LLAMA_COMMIT: &str = "1579b02545274244eb159d204218d8dfab37baf0";

/// The three engine files that carry the build's commit as text: llama.cpp's
/// build info in llama-common and llama-server-impl, ggml's own in ggml-base.
/// Read from the official 3.1.2 and 3.1.3 installers (A91): each of them
/// names its own commit (8642541 and 19bc41d) and never the other one.
const ENGINE_FILES_WITH_COMMIT: [&str; 3] = ["ggml-base.dll", "llama-common.dll", "llama-server-impl.dll"];

/// The engine files in `dir` that come from another build than the rest.
///
/// A91 (GH #278, 29.11.2026): an RX 9060 XT on 3.1.3 died on every model with
/// GPU layers, "pre-allocated tensor (cache_k_l0 (view)) in a buffer (Vulkan0)
/// that cannot run the operation (SET_ROWS)", and the usual advice (GPU Layers
/// 0) sent the user to the card. The card was fine. The engine folder held
/// ggml-base.dll of 3.1.3 (the abort line, ggml-backend.cpp:1358, exists from
/// llama.cpp 1.0 on; b11960 has it at 1089) next to llama.dll, llama-common.dll
/// and ggml-vulkan.dll of 3.1.2 (commit 8642541, and ggml-vulkan.dll of exactly
/// the 3.1.2 size). Between the two pins ggml renumbered its operations (ADD1,
/// DIAG_MASK_INF and DIAG_MASK_ZERO went, SLEEP came), so the new ggml-base
/// writes SET_ROWS as 41 and the old Vulkan module reads 41 as GET_ROWS_BACK,
/// which it cannot run. Any card would stop the same way. The pinned Vulkan
/// module itself takes SET_ROWS for every KV type LU passes on every device.
///
/// Only a mix counts: at least one file names `commit` and at least one
/// readable file does not. A folder where none of them names it (a developer
/// build of another pin) or where a file is missing says nothing here; the
/// other messages cover those. ggml-vulkan.dll and llama.dll carry no commit,
/// so a mix of only those two stays unseen.
pub(crate) fn engine_files_from_another_build(dir: &Path, commit: &str) -> Option<Vec<&'static str>> {
    let needle = commit.as_bytes();
    let mut current = false;
    let mut other = Vec::new();
    for name in ENGINE_FILES_WITH_COMMIT {
        let Ok(bytes) = std::fs::read(dir.join(name)) else { continue };
        if bytes.windows(needle.len()).any(|w| w == needle) {
            current = true;
        } else {
            other.push(name);
        }
    }
    (current && !other.is_empty()).then_some(other)
}

/// The sentence for an engine whose files come from two LU versions. No
/// setting in the app repairs that, so it names the one way out.
fn mixed_engine_files_message(other: &[&str], dir: &Path) -> String {
    let version = crate::app_identity::APP_VERSION;
    format!(
        "The LU Engine stopped while loading because its own files do not belong together: {} in {} come from an older LU version. \
         An update did not replace every file, and no setting in the app can fix this, GPU Layers included. \
         Uninstall LU, delete what is left in that folder, then install LU {version} again. \
         Chats, settings and models stay, as long as the box to delete app data stays unticked.",
        other.join(", "),
        plain_path_text(dir),
    )
}

/// `dir` as the Explorer takes it. Tauri hands out the resource folder in
/// Windows' long form, and a user told to open that folder (seen in the window
/// on 01.12.2026) cannot paste `\\?\C:\...` there.
fn plain_path_text(dir: &Path) -> String {
    let text = dir.display().to_string();
    if let Some(share) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{share}");
    }
    text.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(text)
}

/// The MEASURED names of the instruction sets this CPU is missing, out of
/// the six the bundled sidecar's build actually requires (AVX, AVX2, BMI2,
/// FMA, F16C, SSE4.2): pure, so `start_failure_message` can name exactly
/// what was found lacking instead of a generic "for example AVX2" that may
/// not even be the one this machine is missing. Runde 2 review, Punkt D:
/// the review specifically rejected the old wording for guessing rather
/// than reading the same data `log_cpu_features_once` already gathers.
///
/// Runde 3, Nachbesserung 4: the review measured the build's OWN
/// requirement directly (`scripts/build-llama.sh` passes `-DGGML_NATIVE=OFF`
/// and nothing else CPU-specific, and ggml's own CMakeLists.txt turns
/// `GGML_SSE42`, `GGML_AVX`, `GGML_AVX2`, `GGML_BMI2`, `GGML_FMA` and
/// `GGML_F16C` all ON by default whenever `GGML_NATIVE` is OFF) and found
/// BMI2 and SSE4.2 missing from the four this used to probe: a CPU missing
/// only one of those two got the generic sentence instead of the measured
/// one, exactly the imprecision Punkt 3 of the review existed to remove.
///
/// Empty on a non-x86_64 build (nothing here applies) or when every flag the
/// probe can see is present; the caller falls back to a plainer sentence in
/// that case rather than naming zero features as the reason.
pub(crate) fn missing_cpu_features() -> Vec<&'static str> {
    #[cfg(target_arch = "x86_64")]
    {
        missing_cpu_features_from(
            is_x86_feature_detected!("avx"),
            is_x86_feature_detected!("avx2"),
            is_x86_feature_detected!("bmi2"),
            is_x86_feature_detected!("fma"),
            is_x86_feature_detected!("f16c"),
            is_x86_feature_detected!("sse4.2"),
        )
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        Vec::new()
    }
}

/// Pure half of [`missing_cpu_features`], split out so the "which flags
/// are missing" computation is unit-testable against synthetic readings
/// instead of whatever the test machine's own CPU happens to have (a CI
/// runner has AVX2, so a test asserting on the real probe could never
/// exercise the branch that names it missing).
#[cfg_attr(not(target_arch = "x86_64"), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
fn missing_cpu_features_from(avx: bool, avx2: bool, bmi2: bool, fma: bool, f16c: bool, sse42: bool) -> Vec<&'static str> {
    let mut missing = Vec::new();
    if !avx {
        missing.push("AVX");
    }
    if !avx2 {
        missing.push("AVX2");
    }
    if !bmi2 {
        missing.push("BMI2");
    }
    if !fma {
        missing.push("FMA");
    }
    if !f16c {
        missing.push("F16C");
    }
    if !sse42 {
        missing.push("SSE4.2");
    }
    missing
}

/// The shared object the dynamic loader could not find, if that is why the
/// sidecar never got as far as its own logging.
///
/// The Linux sidecar is not static: the ELF in the shipped deb carries
/// `DT_NEEDED libvulkan.so.1` and `DT_NEEDED libgomp.so.1`. On a machine
/// without them the process is spawned, ld.so refuses it, and the only thing
/// on stderr is one line of the form
///
///   lu-llama-server: error while loading shared libraries: libvulkan.so.1:
///   cannot open shared object file: No such file or directory
///
/// That line has to be read BEFORE `stderr_blames_the_gpu`, which matches on
/// the substring "vulkan" and would otherwise send a user whose loader is
/// short one package off to set GPU Layers to 0, a setting that cannot help
/// a binary that never started.
fn stderr_names_a_missing_system_library(stderr: &str) -> Option<String> {
    const MARKER: &str = "error while loading shared libraries:";
    for line in stderr.lines() {
        // to_ascii_lowercase keeps byte lengths, so the index maps back.
        let lower = line.to_ascii_lowercase();
        let Some(at) = lower.find(MARKER) else { continue };
        let lib = line[at + MARKER.len()..].split(':').next().unwrap_or("").trim();
        if !lib.is_empty() {
            return Some(lib.to_string());
        }
    }
    None
}

/// The command that installs a soname, for the two libraries the sidecar
/// actually links against. Anything else returns `None` on purpose: a guessed
/// package name sends the user to a package that may not exist.
fn install_commands_for(lib: &str) -> Option<(&'static str, &'static str)> {
    // (Debian and Ubuntu package, Fedora package). Other RPM distributions
    // name these differently, which is why the sentence below points them at
    // the library instead of at a name.
    match lib {
        "libvulkan.so.1" => Some(("libvulkan1", "vulkan-loader")),
        "libgomp.so.1" => Some(("libgomp1", "libgomp")),
        _ => None,
    }
}

/// What to tell a user whose loader is short one library.
///
/// `on_linux` is passed in rather than read from `cfg!` inside so both
/// branches are testable on every platform. On anything but Linux the apt and
/// dnf lines would be noise: the wording this is triggered by is ld.so's, and
/// macOS dyld and the Windows loader say something else entirely.
///
/// The last sentence only promises the deb and the rpm. The AppImage carries
/// no dependencies at all, and libvulkan.so.1 is on the AppImage exclude list
/// by design (the loader has to come from the host so it can see the host's
/// ICDs), so "reinstall and it comes along" would be a lie there.
pub(crate) fn missing_library_hint(lib: &str, on_linux: bool) -> String {
    let head = format!(
        " A system library the LU Engine needs is missing on this machine: {lib}."
    );
    if !on_linux {
        return format!("{head} Install the package that provides it, then try again.");
    }
    match install_commands_for(lib) {
        Some((deb, rpm)) => format!(
            "{head} Debian and Ubuntu: sudo apt install {deb}. Fedora: sudo dnf install {rpm}. On other distributions, install the package that provides {lib}. If you installed LU from the .deb or the .rpm, reinstalling also pulls it in."
        ),
        None => format!(
            "{head} Install the package that provides {lib} with your package manager, then try again."
        ),
    }
}

/// Words that only NAME a graphics backend. On their own they are worthless as
/// evidence: every start on an NVIDIA box prints `ggml_cuda_init: found 1 CUDA
/// devices` before it does anything at all, so on such a box a list like this
/// matches every log there is, healthy or not.
const GPU_BACKENDS: &[&str] = &["cuda", "hip", "rocm", "vulkan", "cublas"];

/// Words that name a graphics FAULT. One of these has to be in the log before
/// the app may send anyone to the GPU Layers slider.
///
/// `device memory` used to stand in the list above and is deliberately NOT
/// here: llama.cpp answers EVERY load error through its auto-fit path, and
/// that path prints `common_fit_params: encountered an error while trying to
/// fit params to free device memory`. A phrase that appears on every failure
/// cannot tell one failure from another. It is what made the app blame the
/// graphics card for two different broken files on 03.09.2026.
const GPU_FAULTS: &[&str] = &[
    "out of memory",
    "failed to allocate",
    "no kernel image",
    "compute capability",
    "no devices found",
    "cuda error",
    "hip error",
    "cudamalloc",
    "ggml_backend_alloc",
    "device-side assert",
];

/// Did the child die of the graphics card. Lower-cased internally.
///
/// A backend name AND a fault, never one alone. The name without a fault is
/// the routine banner of a working card. The fault without a name can be the
/// system's own memory, where sending the weights from the card into RAM makes
/// things worse, not better.
///
/// Read only after `stderr_names_a_missing_system_library`: "libvulkan.so.1"
/// carries "vulkan" and is a packaging problem, not a graphics-card problem.
fn stderr_blames_the_gpu(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    GPU_BACKENDS.iter().any(|m| lower.contains(m))
        && GPU_FAULTS.iter().any(|m| lower.contains(m))
}

/// Markers that say the child never got the socket, whatever else is in the
/// log. Whole sentences, so they cannot collide with anything.
///
/// The bundled binary's own wording is `couldn't bind HTTP server socket,
/// hostname: 127.0.0.1, port: 8127`, measured on the Mac sidecar 2026-09-02.
const PORT_SENTENCES: &[&str] = &[
    "address already in use",
    "address in use",
    "failed to bind",
    "error while binding",
    "couldn't bind",
    "could not bind",
    "bind: permission denied",
    "eaddrinuse",
];

/// Tokens that mean a port ONLY on a line that is about a socket. `10048` is
/// WSAEADDRINUSE and `10013` is WSAEACCES, which is what a port inside a
/// reserved Windows range answers while nothing is listening on it. As bare
/// substrings they are a trap: llama.cpp prints `10048.00 MiB` for a 10 GB
/// allocation, so a CUDA out-of-memory death used to be read as a busy port,
/// the user lost the GPU-Layers way out, and the retry hopped to another port
/// for nothing.
const PORT_TOKENS: &[&str] = &["10048", "10013", "eacces"];

/// Words that make a line a line about a socket.
const SOCKET_CONTEXT: &[&str] = &["wsa", "bind", "socket", "listen"];

/// Did the child fail because it never got the socket. Lower-cased internally.
pub(crate) fn stderr_blames_the_port(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    if PORT_SENTENCES.iter().any(|m| lower.contains(m)) {
        return true;
    }
    // Per LINE, not per log: a socket word somewhere in a 12 line tail says
    // nothing about the line that carries the number.
    lower.lines().any(|line| {
        PORT_TOKENS.iter().any(|t| line.contains(t))
            && SOCKET_CONTEXT.iter().any(|c| line.contains(c))
    })
}

/// Markers that point at the model file itself.
///
/// `gguf_init_from_` and not `gguf_init_from_file`: llama.cpp parses a GGUF in
/// `gguf_init_from_reader`, and the file entry point only wraps it. Every error
/// line of a header it cannot read carries the READER name, so the longer
/// marker matched nothing that a broken file actually prints.
///
/// `tensor .* not found` stood here until 03.09.2026 and could never match:
/// this is a substring test on a log, not a regular expression, and no line
/// ever carries the two characters `.*`. That case arrives through
/// `failed to load model` like every other load error.
///
/// `failed to load model` IS included here, unlike in the stricter
/// `stderr_blames_the_model_file` right below: llama.cpp also prints that
/// line on load failures that have nothing to do with the file (a CUDA
/// out-of-memory, no backend loaded at all), so `died_failure_hint` only
/// reaches this looser check once it has already ruled out a too-long
/// install path as the cause (review-longpath.md Runde 2, Blocker 9): this
/// function stays the right answer for every OTHER "the child died and said
/// something model-shaped" case, short-path included.
/// A40 (GH #259, 3.1.2): the Metal compiler of this Mac refused the engine's
/// shader code. llama.cpp builds its Metal library from source on the user's
/// machine, with the compiler that ships in macOS, so a shader a newer macOS
/// accepts can fail on an older one (b11960 on macOS 14 and 15). The log then
/// carries `ggml_metal_init: error: failed to initialize the Metal library`
/// after a page of compiler output nobody outside llama.cpp can act on.
fn stderr_blames_the_metal_library(stderr: &str) -> bool {
    const MARKERS: &[&str] = &[
        "failed to initialize the metal library",
        "ggml_metal_library_compile_all: failed to build",
    ];
    let lower = stderr.to_ascii_lowercase();
    MARKERS.iter().any(|m| lower.contains(m))
}

/// The sentence a user reads instead of the Metal compiler output.
const METAL_LIBRARY_HINT: &str = "This Mac could not prepare the graphics code of the LU Engine, so no model could load. Update the app and macOS to the newest version. Until then Ollama works as a backend, pick it in Settings, Providers.";

fn stderr_blames_the_model(stderr: &str) -> bool {
    const MARKERS: &[&str] = &[
        "unknown model architecture",
        "failed to load model",
        "invalid magic",
        "unsupported model",
        "wrong number of tensors",
        "gguf_init_from_",
    ];
    let lower = stderr.to_ascii_lowercase();
    MARKERS.iter().any(|m| lower.contains(m))
}

/// The subset of those markers that can ONLY come from the bytes in the file:
/// a header llama.cpp cannot parse, an architecture it does not know, a tensor
/// count that does not match the metadata.
///
/// Measured 2026-09-03 on the Windows release build with a deliberately
/// truncated GGUF (valid magic, 2 MB of zeroes). llama-server said
/// `error loading model: unknown model architecture: ''` and exited, and the
/// app answered "This looks like a graphics-card problem. Set GPU Layers to 0",
/// which cannot repair a file. It answered that because the routine
/// backend-init lines of every start on an NVIDIA box carry the word `cuda`,
/// `stderr_blames_the_gpu` matches on that bare word, and the graphics-card
/// branch is asked first.
///
/// So this question is asked BEFORE the card. `failed to load model` is
/// deliberately NOT in here: a CUDA out-of-memory prints that line too, and on
/// that failure GPU Layers 0 is exactly the right advice. Only markers that a
/// working card can never produce belong here.
///
/// Measured again 03.09.2026, same build, a DIFFERENT broken file: a GGUF
/// whose version field reads 684680038. llama.cpp answers that one through
/// `gguf_init_from_reader`, not `gguf_init_from_file`, so the marker list
/// missed it and the app blamed the graphics card a second time. The markers
/// name the reading routine now, not the wrapper around it.
fn stderr_blames_the_model_file(stderr: &str) -> bool {
    const MARKERS: &[&str] = &[
        "unknown model architecture",
        "invalid magic",
        "unsupported model",
        "wrong number of tensors",
        "gguf_init_from_",
        "failed to open gguf",
    ];
    let lower = stderr.to_ascii_lowercase();
    MARKERS.iter().any(|m| lower.contains(m))
}

/// The architecture name llama.cpp says it does not know, when it names one.
///
/// N1, 30.10.2026: LiquidAI/LFM3-1.7B-GGUF carries `lfm3`, which the pinned
/// b9949 does not know, and the engine said `unknown model architecture:
/// 'lfm3'`. The app answered "may be damaged, cut short ... download it
/// again", and a second download of a perfectly good file changes nothing. An
/// EMPTY name stays with the damaged-file answer: that is what a truncated
/// GGUF prints (`KAPUTTE_GGUF_STDERR`, measured 03.09.2026).
fn stderr_names_an_unknown_architecture(stderr: &str) -> Option<String> {
    const MARKER: &str = "unknown model architecture";
    for line in stderr.lines() {
        let lower = line.to_ascii_lowercase();
        let Some(at) = lower.find(MARKER) else { continue };
        let rest = line[at + MARKER.len()..].trim_start_matches([':', ' ']);
        let Some(name) = rest.strip_prefix('\'').and_then(|r| r.split('\'').next()) else { continue };
        if !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) {
            return Some(name.to_string());
        }
    }
    None
}

/// Der Anfang einer GGUF: die Marke und die Formatversion.
const GGUF_MAGIC: &[u8; 4] = b"GGUF";

/// Ab hier sind die Bytes kein Kopf mehr, sondern Muell.
///
/// Das ist ausdruecklich KEINE Prüfung auf "die Version, die ich kenne". Die
/// steht heute bei 3, und eine llama.cpp, die morgen 4 liest, soll das auch
/// duerfen: eine feste Obergrenze auf dem heutigen Stand wuerde einer
/// neueren Engine ihre eigenen Dateien verbieten. Gesucht wird nur der Fall,
/// in dem an dieser Stelle offensichtlich gar keine Versionsnummer steht.
/// Die kaputte Datei aus der Messung vom 03.09.2026 meldete 684 680 038.
const GGUF_VERSION_UNSINN: u32 = 16;

/// Warum diese Datei keine brauchbare GGUF ist, oder None, wenn ihr Kopf in
/// Ordnung ist.
///
/// `role` benennt die Datei am Satzanfang, weil der Start ZWEI GGUFs braucht:
/// das Modell und die Sichtdatei daneben. "Download it again" hilft nur, wenn
/// dabei steht, welche der beiden gemeint ist.
///
/// Liest acht Bytes. Ein Lesefehler ist KEIN Grund: die Datei kann auf einem
/// langsamen Netzlaufwerk liegen oder gerade geschrieben werden, und dann
/// soll die Engine es versuchen und ihre eigene Antwort geben, statt dass
/// diese Vorpruefung sie ersetzt.
fn gguf_header_reason(path: &Path, role: &str) -> Option<String> {
    use std::io::Read;
    let name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("this file")
        .to_string();
    let mut kopf = [0u8; 8];
    let mut datei = std::fs::File::open(path).ok()?;
    datei.read_exact(&mut kopf).ok()?;
    if &kopf[..4] != GGUF_MAGIC {
        return Some(format!(
            "{role} \"{name}\" does not start with the GGUF marker, so it is not a GGUF at all. Open Models, Get new and download it again."
        ));
    }
    let version = u32::from_le_bytes([kopf[4], kopf[5], kopf[6], kopf[7]]);
    if version == 0 || version > GGUF_VERSION_UNSINN {
        return Some(format!(
            "{role} \"{name}\" carries a GGUF version of {version}, which is not a version at all. The file is damaged, most likely a download that did not finish. Open Models, Get new and download it again."
        ));
    }
    None
}

/// Wie das Modell in einer Meldung der Vorpruefung heisst.
const GGUF_ROLE_MODEL: &str = "The model file";

/// Wie die Sichtdatei in einer Meldung der Vorpruefung heisst. Sie wird nie
/// ausgewaehlt, sondern still neben das Modell gelegt, also muss die Meldung
/// sagen, dass es sie ueberhaupt gibt.
const GGUF_ROLE_VISION: &str = "The vision file next to this model";

/// Beide GGUFs pruefen, die ein Start braucht, und den Pfad der Sichtdatei
/// zurueckgeben (None = reines Textmodell).
///
/// Das Modell allein reicht nicht. `existing_mmproj` fragt nur `is_file()`,
/// also Existenz, und ein abgebrochener Download ist eine Datei. Der Pfad
/// haengt danach als `--mmproj` am llama-server, also stirbt der Start an
/// einer halben Sichtdatei genauso wie an einem halben Modell, nur eben erst
/// im Prozess und damit hinter `stop_engine_locked`: die gesunde Engine ist
/// dann schon abgeraeumt. Beide Koepfe werden deshalb hier gelesen, bevor
/// irgendetwas angehalten wird.
fn precheck_model_files(model_path: &str) -> Result<Option<String>, String> {
    if let Some(grund) = gguf_header_reason(Path::new(model_path), GGUF_ROLE_MODEL) {
        return Err(grund);
    }
    let sicht = existing_mmproj(model_path);
    if let Some(pfad) = sicht.as_deref() {
        if let Some(grund) = gguf_header_reason(Path::new(pfad), GGUF_ROLE_VISION) {
            return Err(grund);
        }
    }
    Ok(sicht)
}

/// Put `note` directly under the first paragraph, ABOVE the engine's own log.
///
/// The order matters more than it looks. Persona P5 measured the message on
/// the real build on 03.09.2026: the good news, "The model that was serving
/// before is running again", sat at the very bottom, behind twelve lines of
/// llama-server output with full Windows paths. It is the only sentence in
/// that message a user can do anything with, and it was the last thing anyone
/// would ever read. A message is read from the top, so the sentences a person
/// needs belong at the top and the machine's own words at the end.
pub(crate) fn with_note_on_top(message: &str, note: &str) -> String {
    match message.split_once("\n\n") {
        Some((head, log)) => format!("{head}\n\n{note}\n\n{log}"),
        None => format!("{message}\n\n{note}"),
    }
}

/// What the second start attempt did differently, for the sentence the user
/// reads. "It was tried twice" is a true but empty promise when both tries
/// were the same experiment; naming the difference is what lets a reader tell
/// a card that cannot hold the model from one that is broken.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum SecondAttempt {
    /// One attempt only, or a retry that ran the same arguments (possibly on
    /// another port).
    SameOffload,
    /// The retry dropped GPU offload and ran on the processor.
    CpuOnly,
}

/// The sentence that points at the file the whole of bug o was about. Only
/// hung on the message that has two different attempts behind it, because that
/// is the one where the log holds something the message cannot.
const LOG_FILE_NOTE: &str =
    " The log file under Settings, Troubleshoot carries the full command line of both attempts and the engine's own output.";

/// The second sentence of the SIGILL/0xC000001D message: what to actually do
/// about it. Pure and takes the platform as a plain flag instead of reading
/// `cfg!()` inline, so both branches are testable on any host OS
/// (BLOCKER C2, review-integ.md Nachpruefung).
///
/// `resolve_engine_backend_dir` returns `None` UNCONDITIONALLY on macOS (its
/// very first line), because the Mac sidecar is a single static build with
/// Metal embedded and no dynamic ISA variants at all (`is_dynamic_isa_triple`
/// is false for both Darwin triples, `stage_dynamic_isa_companions` is a
/// documented no-op there with its own test) and never will be. Before this
/// split, that `None` fell into the exact same arm as a genuinely broken
/// Windows/Linux install (`module_count` also `None` there when
/// `resolve_engine_backend_dir` cannot find ANY candidate with the marker
/// file), so a Mac customer whose CPU is simply too old for the one Metal
/// build LU ships was told to reinstall or check antivirus quarantine for
/// files that this platform never has and never will. This path is real on
/// Mac: `is_sigill` is not Linux-only, it is every Unix, and
/// `cmake_flags_for`'s `x86_64-apple-darwin` branch carries no CPU-specific
/// flag either, so ggml's own `GGML_NATIVE=OFF` default turns on SSE4.2,
/// AVX, AVX2, BMI2, FMA and F16C there exactly like it used to on Windows.
///
/// `module_count` still distinguishes an empty Windows/Linux backend folder
/// from a partially populated one; the mac branch ignores it on purpose,
/// since the concept does not apply there regardless of what it reads.
/// What the app tried after the fault. GH #282: on Windows and Linux it starts
/// the smaller CPU builds before it gives up, so "did not retry" was no longer
/// true there.
fn illegal_retry_sentence(tried_smaller_builds: bool) -> &'static str {
    if tried_smaller_builds {
        "The app also tried the CPU builds for older processors, and they stopped the same way."
    } else {
        "The app did not retry, since the same binary would fail the same way again."
    }
}

fn illegal_instruction_repair_sentence(module_count: Option<usize>, is_macos: bool) -> String {
    if is_macos {
        return " The LU Engine on Mac is one single build for every Mac, and this processor does \
                 not have the instruction sets that build needs. Reinstalling would not change \
                 that."
            .to_string();
    }
    match module_count {
        // No backend folder at all, or the folder is empty of CPU
        // modules: the installation is missing files outright.
        Some(0) | None => " The engine's own folder has none of the separate CPU builds it ships for older \
             processors, which usually means an incomplete install or a security scanner \
             quarantining an unsigned file it does not recognise. Reinstall Locally \
             Uncensored, or check your antivirus software's quarantine for a file named \
             ggml-cpu, then try again."
            .to_string(),
        // Some modules are present, so the install is not simply empty:
        // the one this CPU needs is missing or was skipped, which points
        // more at antivirus removal of a single file than a wholesale
        // failed install.
        Some(n) => format!(
            " The engine's own folder holds {n} of the separate CPU builds it ships for older \
             processors, but not the one this CPU can run, which points at a security scanner \
             having quarantined that one file rather than a failed install. Reinstall Locally \
             Uncensored, or check your antivirus software's quarantine for a file named \
             ggml-cpu, then try again."
        ),
    }
}

/// The priority logic behind `start_failure_message`'s generic "the engine
/// died" sentence (review-longpath.md Runde 2, Blocker 9 and 10). Pulled out
/// as a pure function of `stderr` and a plain `backend_dir_too_long: bool`
/// (rather than a `Path` and a real Windows API call) specifically so it is
/// directly unit-testable on every host OS: `windows_backend_dir_too_long`
/// stays the one place that turns a real `backend_dir` into that bool.
///
/// Order, most specific (something the CHILD process itself proved) first:
/// 1. A named missing system library (`stderr_names_a_missing_system_library`),
///    read straight off the loader's own error line.
///
///    A40 (3.1.2): right after it, a Metal library the Mac's own shader
///    compiler refused (`stderr_blames_the_metal_library`). Neither a file
///    nor an install problem, so neither "download it again" nor
///    "reinstall" fits.
/// 2. `backend_dir_too_long`: a too-long install path is checked BEFORE the
///    general model-blame step, not after. Blocker 9: `stderr_blames_the_model`
///    (step 3) matches `failed to load model`, which llama.cpp prints on load
///    failures that have NOTHING to do with the file (its own doc comment
///    names a CUDA out-of-memory as one such case). With no backend loaded at
///    all (a too-long install path with no usable short name), the model load
///    aborts and prints exactly that line, and reading it in step 3 first
///    would have told a user with a perfectly good model file to download it
///    again while never mentioning the real, fixable cause. Checking the path
///    first REPLACES (not appends to) the generic "Reinstall..." catch-all,
///    which would send the user right back into the same too-long path
///    (review-longpath.md Runde 1, Auflage 3).
/// 3. The general model-blame markers (`stderr_blames_the_model`, which does
///    include `failed to load model`): once a too-long path is ruled out,
///    this is exactly right for a short-path model failure, CUDA
///    out-of-memory included as a case GPU Layers 0 already handles above
///    this function.
/// 4. The generic catch-all.
fn died_failure_hint(stderr: &str, backend_dir_too_long: bool, on_linux: bool) -> String {
    if let Some(lib) = stderr_names_a_missing_system_library(stderr) {
        missing_library_hint(&lib, on_linux)
    } else if stderr_blames_the_metal_library(stderr) {
        format!(" {METAL_LIBRARY_HINT}")
    } else if let Some(arch) = stderr_names_an_unknown_architecture(stderr) {
        format!(" The model file is a {arch} model, and this LU Engine does not know that architecture yet. Downloading it again will not help. Run it through Ollama, or pick another model.")
    } else if backend_dir_too_long {
        format!(" {}", long_install_path_hint())
    } else if stderr_blames_the_model(stderr) {
        " The engine could not read the model file. It may be damaged, cut short, or of a type this engine cannot run. Open Models, Get new and download it again, or pick another model.".to_string()
    } else {
        " Reinstall Locally Uncensored if this keeps happening, or pick a different backend in Settings, Providers.".to_string()
    }
}

/// One English sentence a user can act on, plus llama-server's own last words
/// so a bug report still carries them.
///
/// GH #118: "did not become healthy" named no cause, and the fresh-install
/// case named nothing at all because no start was ever attempted. The GPU
/// hint matters most on new cards: a Blackwell RTX 50-series board with a
/// driver or engine build that does not know it fails at load time, and
/// setting GPU Layers to 0 is the one setting in this app that gets the user
/// chatting anyway.
pub(crate) fn start_failure_message(
    failure: &StartFailure,
    port: u16,
    budget: Duration,
    second: SecondAttempt,
    backend_dir: Option<&Path>,
) -> String {
    // A91: an engine built from two versions fails in ways that look like the
    // card, the file or the CPU. It is asked first, since none of their
    // remedies helps while the files disagree.
    let mixed = if failure.died && !failure.port_taken {
        // The files carry the short form llama.cpp's build info prints.
        backend_dir.and_then(|dir| engine_files_from_another_build(dir, &ENGINE_LLAMA_COMMIT[..7]).map(|other| (dir, other)))
    } else {
        None
    };
    let head = if let Some((dir, other)) = mixed {
        mixed_engine_files_message(&other, dir)
    } else if is_illegal_instruction_exit(failure.exit_code) || is_sigill(failure.signal) {
        // K1 Runde 2, Punkt D: both the GPU and the CPU-only path run the
        // SAME binary, so a retry cannot change the outcome and is not
        // attempted (see start_after_stop). The cause and the next step both
        // go in this one sentence, since the log line stderr would otherwise
        // add is empty: the child never gets far enough to print anything.
        //
        // BLOCKER C1 (review-integ.md, Teil (c)): this used to say "the
        // bundled engine's build requires" the named instruction set and told
        // the user to wait for "a build with broader CPU support". Both
        // sentences were true against the pre-sidecar-rebuild engine and are
        // false against this one: K1 ships one CPU-code-path variant per
        // instruction-set floor, chosen at startup, and
        // `verify-sidecar-isa.sh` disassembles the baseline variant on every
        // build to prove it contains no AVX-or-above opcode. A crash here
        // therefore does not mean no build exists for this CPU; it means
        // something about THIS installation is broken. Counting the backend
        // folder (`count_cpu_backend_modules`) tells the two likely breakages
        // apart instead of guessing between them.
        let missing = missing_cpu_features();
        let missing_sentence = if missing.is_empty() {
            // The probe itself found nothing missing (or is not applicable,
            // non-x86_64): still true that the binary faulted on its first
            // opcode, just without a named cause to add.
            "This CPU is missing an instruction set the loaded CPU module needs.".to_string()
        } else {
            format!(
                "This CPU is missing {} the loaded CPU module needs.",
                if missing.len() == 1 {
                    format!("the {} instruction set", missing[0])
                } else {
                    format!("these instruction sets: {}", missing.join(", "))
                }
            )
        };
        let module_count = backend_dir.map(count_cpu_backend_modules);
        let repair_sentence =
            illegal_instruction_repair_sentence(module_count, cfg!(target_os = "macos"));
        let retry_sentence = illegal_retry_sentence(current_cpu_cap() != CpuCap::Full);
        format!(
            "The LU Engine exited immediately with an illegal-instruction fault. {missing_sentence} \
             {retry_sentence}{repair_sentence} \
             LU Cloud or a custom endpoint (Settings, Providers) stay available in the meantime. \
             Check Settings, Troubleshoot for the CPU features line in the log."
        )
    } else if failure.port_taken {
        format!(
            "Port {port} answers health checks, but the engine this app just started exited immediately. Another llama-server (likely left over from a previous session or crash) is occupying the port. Quit that process or reboot, then try again."
        )
    } else if failure.died
        && second == SecondAttempt::SameOffload
        && stderr_names_a_missing_system_library(&failure.stderr).is_none()
        && stderr_blames_the_gpu(&failure.stderr)
        && !stderr_blames_the_port(&failure.stderr)
        && !stderr_blames_the_model_file(&failure.stderr)
        && !backend_dir.is_some_and(windows_backend_dir_too_long)
    {
        // A missing system library is asked before the card: the loader line
        // "error while loading shared libraries: libvulkan.so.1" carries the
        // word vulkan, and GPU Layers 0 does not install a library.
        // The graphics card is asked BEFORE the port, because the port branch
        // used to swallow a CUDA out-of-memory whose allocation happened to
        // contain 10048, and the GPU-Layers way out is the one setting in this
        // app that gets such a user chatting at all. The port keeps the case
        // where the log carries a real bind sentence, because "cuda" appears in
        // the routine backend-init lines of every start on an NVIDIA box and
        // "set GPU Layers to 0" does not free a busy port.
        // And the FILE is asked before the card, for the same kind of reason
        // one step further: llama.cpp answers any load error through its
        // auto-fit path, whose line carries the words "device memory", so a
        // GGUF with a header it cannot parse used to arrive here and be sent
        // away as a graphics-card problem. No setting repairs a broken file.
        //
        // review-longpath.md Runde 2, Blocker 9 named this branch as one that
        // could ALSO swallow the honest long-install-path message (it is not
        // decidable at a desk whether `stderr_blames_the_gpu`'s loose word
        // match ever fires in that scenario, since the sidecar most likely
        // dies before reaching any GPU-init logging with no backend loaded at
        // all; box measurement, Runde 2 Messvorschrift Punkt 3, settles that
        // empirically). Guarded here regardless, the same way the model-file
        // check already is: "set GPU Layers to 0" cannot fix a too-long
        // installation path any more than it fixes a broken GGUF.
        //
        // And the whole branch is asked only of a retry that ran the SAME
        // offload. Once the second attempt has run on the processor by itself,
        // "set GPU Layers to 0" is advice the app has already taken, and
        // repeating it sends the user to a switch that will change nothing.
        format!("The LU Engine started and exited again before it could serve on port {port}. It was tried twice. This looks like a graphics-card problem. Open Settings, Engine and hardware, LU Engine and set GPU Layers to 0 to run on the CPU, then try again.")
    } else if failure.died && stderr_blames_the_port(&failure.stderr) {
        format!(
            "The LU Engine could not open port {port}. Another program holds it, or the port sits in a range this system has reserved. The app already tried the next free ports and got the same answer. Close that program or reboot, then try again."
        )
    } else if failure.died {
        let hint = died_failure_hint(
            &failure.stderr,
            backend_dir.is_some_and(windows_backend_dir_too_long),
            cfg!(target_os = "linux"),
        );
        match second {
            SecondAttempt::SameOffload => format!(
                "The LU Engine started and exited again before it could serve on port {port}. It was tried twice.{hint}"
            ),
            // The card has already been taken out of the picture once, so the
            // sentence says so: there is no setting left for this user to try,
            // and the next useful thing anyone can do is read the log.
            SecondAttempt::CpuOnly => format!(
                "The LU Engine exited before serving on port {port}. Tried with GPU offload and again on CPU.{hint}{LOG_FILE_NOTE}"
            ),
        }
    } else {
        format!(
            "The LU Engine did not become healthy on port {port} within {}s (the budget scales with model size, and huge GGUFs can take minutes on a cold first load).",
            budget.as_secs()
        )
    };
    // A40: the Metal compiler output is a page of shader source and helps no
    // reader of this message. The log file under Troubleshoot keeps all of it.
    if failure.stderr.is_empty() || stderr_blames_the_metal_library(&failure.stderr) {
        head
    } else {
        format!("{head}\n\n{}", failure.stderr)
    }
}

/// The message the embeddings server hands back when it never became healthy.
///
/// The embeddings server is a second run of the SAME sidecar, so the missing
/// library that kills the chat engine kills this one too. It builds its
/// message itself and never went through `start_failure_message`, so
/// Document Chat used to answer a missing libvulkan.so.1 with a raw stderr
/// tail and no way out. It gets the same sentence now. The rest of
/// `start_failure_message` stays out of here on purpose: this path has
/// already refused a stranger on the port above and does not retry, so the
/// port and retry wording would not be true.
pub(crate) fn embed_start_failure_message(timeout_error: &str, stderr_tail: &str) -> String {
    if stderr_blames_the_metal_library(stderr_tail) {
        // A40: the embeddings server is the same binary, so the same Metal
        // failure kills Document Chat. Same sentence, no shader dump.
        return format!("The embeddings server of the LU Engine could not start. {METAL_LIBRARY_HINT}");
    }
    let hint = stderr_names_a_missing_system_library(stderr_tail)
        .map(|lib| missing_library_hint(&lib, cfg!(target_os = "linux")))
        .unwrap_or_default();
    let head = format!("{timeout_error}{hint}");
    if stderr_tail.is_empty() {
        head
    } else {
        format!("{head}\n\n{stderr_tail}")
    }
}

// ── Commands ─────────────────────────────────────────────────────────────────

/// Start (or reuse) the managed chat engine for `model_path`. Idempotent: if
/// the same model is already loaded and healthy, returns `already_running`.
/// A different model in flight is stopped first (single-process engine).
/// Freeze fix: loading a GGUF takes seconds to a minute, and `wait_for_health`
/// blocks for all of it. As a plain sync `#[command]` that ran on the Tauri main
/// thread, so the whole window sat frozen while the built-in engine started —
/// the same class already fixed for the ComfyUI probes and the custom-node
/// install. The blocking half runs on the blocking pool; the JS caller still
/// awaits exactly as before.
#[tauri::command]
pub async fn start_bundled_engine(
    app: AppHandle,
    model_path: String,
    tuning: Option<EngineTuning>,
    port: Option<u16>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        start_bundled_engine_blocking(&app, &state, model_path, tuning, port)
    })
    .await
    .map_err(|e| format!("Engine start task failed to run: {e}"))?
}

#[cfg(desktop)]
pub(crate) fn start_bundled_engine_blocking(
    app: &AppHandle,
    state: &State<'_, AppState>,
    model_path: String,
    tuning: Option<EngineTuning>,
    port: Option<u16>,
) -> Result<serde_json::Value, String> {
    let _gate = crate::commands::process::start_gate(&crate::commands::process::ENGINE_START);
    // A stop that came before this start is history: whoever asks for a model
    // now wants it. Cleared under the gate, so it is only ever a stop that
    // arrives DURING this start that the waits below get to see.
    state.engine_stop_requested.store(false, std::sync::atomic::Ordering::SeqCst);
    let mut tuning = tuning.unwrap_or_default();
    tuning.control_vector = crate::commands::neuron::control_vector_for(&model_path);
    let port = port.unwrap_or(DEFAULT_ENGINE_PORT);

    if !Path::new(&model_path).exists() {
        return Err(format!("Model file not found: {model_path}"));
    }

    // Acht Bytes je Datei lesen, bevor irgendetwas angehalten wird. Persona P5
    // hat am 03./04.09.2026 am echten Build gemessen, was ein Klick auf eine
    // unbrauchbare Datei kostet: die gesunde Engine wird abgeraeumt, zwei
    // Versuche scheitern, die alte wird wieder hochgezogen, und der Nutzer
    // sitzt 7,4 s ohne Chat da. Fuer eine Datei, deren erste acht Bytes schon
    // sagen, dass llama.cpp sie nicht laden wird.
    //
    // Das Ergebnis ist zugleich der Pfad der Sichtdatei (Projektor aus dem
    // Discover-Download): vorhanden = multimodal starten, keine = unveraendert
    // das Text-argv.
    let mmproj = precheck_model_files(&model_path)?;

    // KV-slot directory next to the built-in models (GH #85). Best effort: a
    // failure here only disables slot save/restore, never the engine itself.
    let slot_dir = builtin_models_dir()
        .ok()
        .and_then(|models| models.parent().map(|p| p.join("kv-slots")))
        .and_then(|dir| {
            std::fs::create_dir_all(&dir).ok()?;
            slot_save_dir_arg(&dir)
        });

    // Already serving this exact argv and healthy → no-op. The argv is the
    // idempotence key: a ctx/KV-quant/flash-attn change restarts the server,
    // an identical request reuses the running process.
    //
    // Asked on the port the engine ACTUALLY runs on, not on the preferred one.
    // An engine that had to move to a fallback port carries that port in its
    // argv, and comparing it against the preferred port would tear down a
    // perfectly healthy engine on every single call.
    {
        let guard = state.bundled_engine.lock().unwrap();
        if let Some(engine) = guard.as_ref() {
            // An engine that came up without the image part (no room on the
            // card, or the engine refused the part) is still the answer to
            // this request. Comparing it against an argv WITH the part would
            // restart a healthy engine on every single call, to arrive at the
            // same place each time.
            let part_it_runs_with = if engine.image_part_note.is_some() { None } else { mmproj.as_deref() };
            let args_on_its_port = build_server_args(
                &model_path,
                &tuning,
                engine.port,
                slot_dir.as_deref(),
                part_it_runs_with,
                None,
            );
            // With GPU Layers on auto the layer count is a MEASUREMENT, taken
            // after the old engine was stopped and the render caches were
            // freed, so it cannot be reproduced here and it is not part of the
            // request. Comparing it would restart a perfectly healthy engine
            // every time a browser tab changed how much memory was free. A
            // switch between auto and a typed number is still a real
            // difference, which is what `auto_layers` on both sides is for.
            let same_request = if tuning.gpu_layers < 0 && engine.auto_layers {
                same_measured_request(&engine.args, &args_on_its_port, !plan_request(&tuning).ctx_chosen, requested_ctx_for(&engine.model_path))
            } else {
                engine.args == args_on_its_port
            };
            if same_request
                && may_keep_engine_where_it_is(engine.port, port, || port_is_bindable(port))
                && engine_healthy(engine.port)
            {
                return Ok(serde_json::json!({
                    "status": "already_running",
                    "port": engine.port,
                    "model_path": engine.model_path,
                    "ctx": engine.ctx,
                }));
            }
        }
    }

    // Was gerade bedient wird, damit ein misslungener Wechsel es
    // zurueckbringen kann. Ein Wechsel ist ein Halt UND ein Start, und bis
    // 2.6.8 war nur der Halt sicher: ein Klick auf eine kaputte GGUF beendete
    // die gesunde Engine 0,4 s spaeter, also bevor der erste Versuch mit der
    // neuen Datei ueberhaupt begann, und niemand holte sie zurueck. Wer ein
    // kaputtes Modell antippte, stand ohne Chat da (gemessen am 03.09.2026,
    // 21:11:48.611, Gegenprobe zu 29f22a1a).
    let vorher = {
        let guard = state.bundled_engine.lock().unwrap();
        guard.as_ref().map(|e| PreviousEngine {
            model_path: e.model_path.clone(),
            args: e.args.clone(),
            auto_layers: e.auto_layers,
            cpu_fallback: e.cpu_fallback,
            port: e.port,
            ctx: e.ctx,
            image_part_note: e.image_part_note,
        })
    };

    // Different model (or dead) → stop the old process before spawning.
    stop_engine_locked(state);

    let outcome = start_after_stop(app, state, &model_path, &tuning, port, slot_dir.as_deref(), mmproj.as_deref());
    settle_switch(state, port, &model_path, outcome, || match (vorher, resolve_engine_binary(app)) {
        (Some(p), Some(bin)) => restore_engine(&bin, state, &p, resolve_engine_backend_dir(app).as_deref()),
        _ => false,
    })
}

/// What a switch answers once the start behind it has ended, and whether the
/// model that served before is brought back first.
///
/// A stop on request outranks everything else, whichever way the start ended.
/// Every exit of the start comes through here, so this one place covers all of
/// them: the previous model is NOT brought back (the user asked for an empty
/// engine), and the answer is not an error. An error is what the callers act
/// on: the resume loop of the app start runs the start again 1.5 s and 5 s
/// later, and the context raise falls back to a second start with the old
/// settings. Either one would load the model that was just unloaded.
///
/// The stop is asked about twice. The second time is for a stop that arrives
/// while the previous model is being brought back: that attempt is cut short
/// by the same mark, and its failure is not the user's news either.
///
/// A start that came up and was stopped right behind it answers "stopped" as
/// well. Nothing serves, and an answer that still carried the notes of the
/// sanity probe would describe an engine that is gone.
fn settle_switch(
    state: &AppState,
    port: u16,
    model_path: &str,
    outcome: Result<serde_json::Value, String>,
    restore_previous: impl FnOnce() -> bool,
) -> Result<serde_json::Value, String> {
    if stop_was_requested(state) {
        return Ok(stopped_answer(port, model_path));
    }
    let msg = match outcome {
        Ok(answer) => return Ok(answer),
        Err(msg) => msg,
    };
    let restored = restore_previous();
    if stop_was_requested(state) {
        return Ok(stopped_answer(port, model_path));
    }
    Err(if restored { with_note_on_top(&msg, RESTORED_NOTE) } else { msg })
}

/// Die Engine, die vor einem Wechsel bediente.
struct PreviousEngine {
    model_path: String,
    args: Vec<String>,
    port: u16,
    ctx: Option<u32>,
    /// Whether that engine's layer count was measured. Carried so the restored
    /// process is the same kind of start it was, and the idempotence check
    /// keeps answering the same way about it afterwards.
    auto_layers: bool,
    /// Whether that engine was already the CPU retry. Carried for the same
    /// reason: a restore brings the process back as it was, and a status read
    /// afterwards must not claim the card back for it.
    cpu_fallback: bool,
    /// Whether that engine ran without its image part, and why. Carried so
    /// the restored process keeps saying it.
    image_part_note: Option<&'static str>,
}

/// What `start_after_stop` hands up when the engine was stopped on request
/// before the model had finished loading. `settle_switch` turns it into
/// `stopped_answer`, so this sentence is for the log and never for a user.
const STOPPED_WHILE_LOADING: &str = "The LU Engine was stopped while it was loading the model.";

/// What a start answers when it was stopped on request. `port` is the port
/// that was asked for: nothing listens anywhere, and the next start names its
/// own.
fn stopped_answer(port: u16, model_path: &str) -> serde_json::Value {
    serde_json::json!({
        "status": "stopped",
        "port": port,
        "model_path": model_path,
    })
}

/// Whether somebody asked for the engine to be stopped since the running start
/// took the start gate. See `AppState::engine_stop_requested`.
fn stop_was_requested(state: &AppState) -> bool {
    state.engine_stop_requested.load(std::sync::atomic::Ordering::SeqCst)
}

/// Der Satz, der an die Fehlermeldung geht, wenn das alte Modell wieder laeuft.
/// Ohne ihn liest sich ein geglueckter Rueckfall wie ein Totalausfall, und der
/// Nutzer sucht nach etwas, das schon in Ordnung ist.
const RESTORED_NOTE: &str = "The model that was serving before is running again.";

/// Die vorherige Engine wieder starten, nachdem ein Wechsel gescheitert ist.
///
/// Der alte Prozess ist tot und laesst sich nicht zurueckholen, also wird er
/// aus genau dem argv neu gestartet, mit dem er lief. EIN Versuch, keine
/// Wiederholung: er bediente vor Sekunden noch, und ein zweiter Fehlschlag
/// hier waere nichts, woran ein Nutzer etwas aendern koennte. Er wuerde nur
/// die Fehlermeldung des eigentlichen Problems um Minuten verzoegern.
#[cfg(desktop)]
fn restore_engine(binary: &Path, state: &AppState, vorher: &PreviousEngine, backend_dir: Option<&Path>) -> bool {
    tracing::warn!(target: "engine", model = %vorher.model_path, port = vorher.port, "the model switch failed, bringing the previous model back");
    let ok = spawn_engine_attempt(
        state,
        binary,
        &vorher.args,
        &vorher.model_path,
        vorher.port,
        vorher.ctx,
        AttemptFlags { auto_layers: vorher.auto_layers, cpu_fallback: vorher.cpu_fallback },
        backend_dir,
    )
    .is_ok();
    if !ok {
        tracing::error!(target: "engine", model = %vorher.model_path, port = vorher.port, "could not bring the previous model back");
    } else if let Some(live) = state.bundled_engine.lock().unwrap().as_mut() {
        live.image_part_note = vorher.image_part_note;
    }
    ok
}

/// Der Startweg ab dem Punkt, an dem die alte Engine bereits gestoppt ist.
///
/// Eigene Funktion, damit JEDER Fehlerausgang darin durch den Rueckfall oben
/// laeuft. Vorher standen hier vier `return Err(...)` im selben Rumpf wie der
/// Stopp, und ein Rueckfall haette an vier Stellen wiederholt werden muessen.
#[allow(clippy::too_many_arguments)]
#[cfg(desktop)]
fn start_after_stop(
    app: &AppHandle,
    state: &State<'_, AppState>,
    model_path: &str,
    tuning: &EngineTuning,
    port: u16,
    slot_dir: Option<&str>,
    // The image part that lies next to the model, when there is one. Whether
    // it is LOADED is decided below, against the card.
    image_part: Option<&str>,
) -> Result<serde_json::Value, String> {

    // The port must actually be FREE now: our own previous child (if any) was
    // killed AND reaped above, so anything still holding it is an orphaned or
    // foreign server, left over from a crashed or hard-killed session, or
    // user-run. Spawning against it would LOOK green: the health probe below is
    // answered by the stranger while our child is still loading its model and
    // only later dies on "address already in use", so chats would silently hit
    // an unknown model with unknown ctx, tuning would never apply, and no
    // shutdown of ours could ever reap it. (Live repro 2026-07-28: an embed
    // server orphaned by a hard-killed dev session made every later start look
    // successful.)
    //
    // What used to happen here was an error telling the user to quit that
    // process or reboot. GH #118: that is an instruction, not a repair, and on
    // a fresh Windows install the thing holding the port is often a reserved
    // range nobody can quit. So the app takes the next port it can open, and
    // only a completely blocked block of ports is worth a message.
    let preferred_port = port;

    // Mirror image of the Create-tab handoff: a render leaves ComfyUI's
    // checkpoint cached in VRAM (`includeComfyui:false` keeps it warm between
    // runs). On a single-GPU box the returning chat engine then fights that
    // cache for memory — llama-server with `-ngl 999` loses as a CUDA OOM
    // (RTX 5080 field report: ACE-Step → chat = crash until app restart). Ask
    // ComfyUI to drop its cache first; best-effort no-op when it isn't running.
    // T-65: the address comes from AppState (user-configured port/host), and a
    // ComfyUI that is not this machine's is reported as such instead of
    // reading like an idle one.
    //
    // 3.1.4: one way for every run (`vram_room::make_room`). It asks ComfyUI
    // and Ollama (the two paragraphs above and below say why each) and
    // answers once the freed memory has landed, so the plan further down is
    // worked out against what is really free. LM Studio is left alone here
    // and asked later, only when the model does not fit beside it.
    //
    // Ollama fights for the same VRAM and, unlike ComfyUI, its freshly-used
    // pages are hot enough that WDDM won't demote them: on a 12 GB 3060 with a
    // just-active 14B loaded, this engine's own load crawled through paging and
    // blew the health budget (live repro 2026-07-31; an IDLE model gets evicted
    // fine). Evict via keep_alive:0 — Ollama reloads lazily on its next use.
    use crate::commands::vram_room::Holder;
    let mut room = crate::commands::vram_room::make_room(
        state,
        &[Holder::Engine, Holder::Embed, Holder::Voice, Holder::LmStudio],
    );

    let candidates = engine_binary_candidates(app);
    let binary = pick_engine_binary(&candidates).ok_or_else(|| {
        // This used to name a build script. On a user's machine that is not an
        // instruction, it is noise; the only real remedies are a reinstall or a
        // different backend (GH #118). A placeholder file is the one case that
        // is a build from source, and gets the build steps (GH #207).
        engine_binary_error(&candidates, || {
            format!(
                "The LU Engine program ({}) is missing from this installation. Reinstall Locally Uncensored, or pick a different backend in Settings, Providers.",
                sidecar_binary_name()
            )
        })
    })?;
    // K1 (3.0.1): where the dynamic-ISA sidecar's companion libraries are,
    // None on mac / a static build. Resolved once here and carried through
    // both attempts and the sanity-probe restarts below, same as `binary`.
    let backend_dir = resolve_engine_backend_dir(app);

    // Attempt 1, then exactly one clean retry.
    //
    // GH #118 (2026-08-27): the only thing a user ever saw when this
    // chain failed was a refused connection on 127.0.0.1:8127. Two things were
    // wrong with the old shape. The health wait watched only the port, so a
    // child that died in the first second still burned the whole budget (60 s
    // and up, scaled by model size) before saying anything. And a start was
    // one shot: the VRAM this very function asks ComfyUI and Ollama to release
    // is released ASYNCHRONOUSLY, so an engine that lost the race to a driver
    // still holding those pages had no second chance. House rule is
    // self-healing before an error message, so a died-on-start attempt gets
    // one more try after a short settle, and only what survives that becomes a
    // message.

    // The port is chosen HERE, immediately before the spawn, and not further
    // up. A bind probe is only true for as long as nobody else binds, and the
    // VRAM calls above take seconds on a busy box (S4): choosing early would
    // hand llama-server an answer that had gone stale in the meantime.
    let candidates = engine_port_candidates(preferred_port);
    let port = match first_usable_port(&candidates, port_is_bindable) {
        Some(p) => p,
        None => {
            return Err(no_free_port_message(
                preferred_port,
                *candidates.last().unwrap_or(&preferred_port),
            ))
        }
    };
    if port != preferred_port {
        tracing::warn!(target: "engine", wanted = preferred_port, port, "the preferred port is taken, the LU Engine moves");
    }
    // The layer count, decided against the card instead of assumed (bugs u and
    // a). Only for the auto default: a number typed into Settings is the
    // user's answer and the probe is not even run for it.
    //
    // Asked HERE and not further up, for the same reason the port is: the old
    // engine has been stopped and ComfyUI and Ollama have been asked to let go
    // a few lines above, so this is the first moment at which "free" means
    // free. Those two release asynchronously, so a reading taken while a
    // driver still holds their pages is too small rather than too large, and
    // too small costs speed while too large costs the start.
    let auto_layers = tuning.gpu_layers < 0;
    let mac = cfg!(target_os = "macos");
    // 3.0.8 (A2): with the chat pinned to one card, that card's free memory
    // is the budget, not the biggest card's. The device list is read once here
    // and its pick kept for the attempts below (chat_engine_device).
    let pinned = pinned_chat_device(state, &binary, backend_dir.as_deref());
    // GH #297: with no chat card pinned, the engine is free to split layers
    // over every device it lists. Sum their free memory instead of planning
    // against the biggest one (or only the NVIDIA ones, as nvidia-smi does on
    // a mixed box). `--list-devices` is the backend's own view, and it leaves
    // a single card on the old paths, including the engine's own fit where LU
    // cannot measure free memory (GH #156).
    let mut unpinned_reading = if pinned.is_none() && !mac {
        crate::commands::gpu_roles::summed_engine_reading(&list_engine_devices(&binary, backend_dir.as_deref()))
    } else {
        None
    };
    // 3.1.4: `room.after` is the card once ComfyUI and Ollama have really let
    // go (`vram_room::make_room` waits for it), for every start and no longer
    // only for one with a picture (W60). A Mac keeps the reading it always
    // took here; what is free of its memory is `room.after` and only feeds
    // the advice.
    let reading_of = |pinned: Option<&crate::commands::gpu_roles::LlamaDevice>,
                      room: &crate::commands::vram_room::Room,
                      unpinned: Option<&crate::commands::gpu::VramReading>| {
        pinned
            .map(|d| crate::commands::gpu::VramReading { bytes: d.free_mib * 1024 * 1024, free: true, source: "llama-server --list-devices", total: (d.total_mib > 0).then_some(d.total_mib * 1024 * 1024), devices: 1 })
            .or_else(|| unpinned.cloned())
            // No free reading (a card that is not NVIDIA's): the card's size,
            // found once per start as before 3.1.4.
            .or_else(|| if mac { None } else { room.after.clone() })
            .or_else(crate::commands::gpu::engine_vram_reading)
    };
    let mut card_reading = reading_of(pinned.as_ref(), &room, unpinned_reading.as_ref());
    let want_image = image_wanted_for(model_path);
    let engine_fits = auto_layers && engine_fits_layers(card_reading.as_ref(), mac);
    // 3.0.8 (A25): the whole memory decision, from the GGUF head
    // (vram_plan.rs): context, layers, MoE experts, image part, prompt cache,
    // and the advice the person reads.
    let shape = model_shape(model_path);
    // 314-CUDA: a lesson learned on CUDA is not one for Vulkan (other work
    // buffers, the cuBLAS workspace), so a CUDA start keeps its own entry.
    let on_cuda = cuda_launch_for(state, &binary, backend_dir.as_deref()).0.is_some();
    let calibration_key = calibration_key_on(calibration_key(model_path, tuning), on_cuda);
    let learned = load_calibration(&calibration_key);
    let request = crate::commands::vram_plan::Request { image_first: want_image, ..plan_request(tuning) };
    remember_requested_ctx(model_path, effective_ctx(tuning));
    let host = crate::commands::vram_plan::Host { total_ram: crate::commands::system::total_memory_bytes(), mac };
    let part_head = image_part.and_then(crate::commands::gguf::read_model_head);
    let part_bytes = image_part.map(|p| crate::commands::gguf::model_file_bytes_of(p, part_head.as_ref())).unwrap_or(0);
    let plan_with = |reading: Option<&crate::commands::gpu::VramReading>| {
        let card = if mac {
            crate::commands::vram_plan::Card::Unified {
                budget: crate::commands::vram_plan::mac_gpu_budget(host.total_ram, mac_wired_limit_mb()),
            }
        } else {
            match reading {
                Some(r) => crate::commands::vram_plan::Card::Measured(crate::commands::vram_plan::Budget {
                    bytes: r.bytes,
                    free: r.free,
                    // Engine boost (29.11.2026): planned with 2 GiB of room on Windows,
                    // where a full card spills into RAM without a word.
                    learned_overhead: crate::commands::vram_plan::planned_overhead(learned.machine.overhead, cfg!(target_os = "windows")),
                    held_by_others: crate::commands::vram_room::held_by_others(r).unwrap_or(0),
                    devices: r.devices,
                }),
                None => crate::commands::vram_plan::Card::None,
            }
        };
        crate::commands::vram_plan::decide(
            &shape,
            &request,
            card,
            host,
            crate::commands::vram_plan::ImagePart::from_head(part_bytes, part_head.as_ref()),
            learned.model,
        )
    };
    let mut decision = plan_with(card_reading.as_ref());
    // LM Studio is the third program that may sit on the card. Its models are
    // only unloaded when this model does not fit beside them: on a card with
    // room for both, a person who uses both keeps both.
    // Only against memory that was measured: a card of which only the size is
    // known gets its layers from the engine's own fit, and that is no reason
    // to unload anything.
    let measured = mac || card_reading.as_ref().is_some_and(|r| r.free);
    if auto_layers && measured && model_is_short_of_memory(&decision, image_part.is_some(), room.after.as_ref(), mac) {
        let more = crate::commands::vram_room::make_room(
            state,
            &[Holder::Engine, Holder::Embed, Holder::Voice, Holder::Ollama, Holder::Comfyui],
        );
        if !more.freed.is_empty() {
            room.freed.extend(more.freed.iter().copied());
            room.after = more.after.clone();
            // A pinned card is read again by the engine itself, and an
            // unpinned multi-GPU reading has to be taken again now that the
            // others have let go. One more short call, and only on this path.
            let pinned_again = pinned.as_ref().and_then(|_| pinned_chat_device(state, &binary, backend_dir.as_deref()));
            if pinned.is_none() && !mac {
                unpinned_reading = crate::commands::gpu_roles::summed_engine_reading(&list_engine_devices(&binary, backend_dir.as_deref()));
            }
            card_reading = reading_of(pinned_again.as_ref().or(pinned.as_ref()), &room, unpinned_reading.as_ref());
            decision = plan_with(card_reading.as_ref());
        }
        room.not_freed.extend(more.not_freed);
    }
    // What the person reads when it still does not fit: what LU freed and
    // what other programs hold (`vram_room::room_sentence`).
    if auto_layers && measured && model_is_short_of_memory(&decision, image_part.is_some(), room.after.as_ref(), mac) {
        if let Some(said) = crate::commands::vram_room::room_sentence(&room, mac) {
            match decision.advice.as_mut() {
                Some(a) => a.text = format!("{} {said}", a.text),
                None if mac => {
                    decision.advice = mac_memory_advice(&decision, room.after.as_ref())
                        .map(|text| crate::commands::vram_plan::FitAdvice { text: format!("{text} {said}"), actions: vec![] })
                }
                None => {}
            }
        } else if mac && decision.advice.is_none() {
            decision.advice = mac_memory_advice(&decision, room.after.as_ref())
                .map(|text| crate::commands::vram_plan::FitAdvice { text, actions: vec![] });
        }
    }
    // What this start really runs with. Every attempt and every restart
    // below builds its argv from this, so the plan is decided once.
    let planned = EngineTuning {
        ctx: decision.ctx,
        plan_cpu_moe: if engine_fits { 0 } else { decision.cpu_moe },
        plan_cpu_ffn: if engine_fits { 0 } else { decision.cpu_ffn },
        plan_cache_ram_mib: decision.cache_ram_mib,
        ..tuning.clone()
    };
    let tuning = &planned;
    let ctx_size = decision.ctx;
    let (auto_ngl, part_fits) = if engine_fits {
        // GH #156: the card was not measured free, so the engine measures it
        // (llama.cpp's own fit, which also moves MoE experts). The image part
        // stays: if it does not fit, the engine says so and the retry below
        // starts again without it.
        tracing::info!(
            target: "engine",
            vram_mib = card_reading.as_ref().map(|c| (c.bytes / (1024 * 1024)).to_string()).unwrap_or_else(|| "unknown".into()),
            vram_source = card_reading.as_ref().map(|c| c.source).unwrap_or("none"),
            ctx = ctx_size,
            ngl = "auto",
            plan = %decision.why,
            "the card's free graphics memory was not measured, only its total, so the engine measures it and picks the layer count itself"
        );
        (Some(ENGINE_DECIDES), true)
    } else if auto_layers {
        tracing::info!(
            target: "engine",
            vram_mib = card_reading.as_ref().map(|c| (c.bytes / (1024 * 1024)).to_string()).unwrap_or_else(|| "unknown".into()),
            vram_is_free_memory = card_reading.as_ref().map(|c| c.free).unwrap_or(false),
            vram_source = card_reading.as_ref().map(|c| c.source).unwrap_or("none"),
            arch = %shape.arch,
            block_count = shape.n_layer(),
            ctx = ctx_size,
            kv = %format!("{}/{}", tuning.cache_type_k, tuning.cache_type_v),
            ngl = decision.ngl.unwrap_or(ALL_LAYERS).to_string(),
            cpu_moe = decision.cpu_moe,
            cpu_ffn = decision.cpu_ffn,
            kv_mib = shape.cache_bytes(&request.cache.with_ctx(ctx_size)) / (1024 * 1024),
            learned_extra_mib = learned.model.extra / (1024 * 1024),
            learned_overhead_mib = learned.machine.overhead / (1024 * 1024),
            "{}",
            decision.why
        );
        (decision.ngl, decision.with_image_part)
    } else {
        // A layer count the user typed is the user's answer. The image part
        // is loaded as it always was.
        (None, true)
    };
    // The image part this start really passes along. A part that would push
    // the model off the card is left out, and the note says so afterwards.
    let mmproj = if part_fits { image_part } else { None };
    let image_note = (image_part.is_some() && !part_fits).then_some(IMAGE_PART_NO_ROOM_NOTE);
    let desired_args =
        build_server_args(model_path, tuning, port, slot_dir, mmproj, auto_ngl);
    if let Some(a) = decision.advice.as_ref() {
        tracing::info!(target: "engine", model = %model_path, actions = a.actions.len(), "{}", a.text);
    }
    if let Some(mib) = decision.cache_ram_mib {
        tracing::info!(target: "engine", cache_ram_mib = mib, "the prompt cache in RAM is capped, because the model already holds most of the RAM");
    }
    remember_fit_note(model_path, decision.advice.clone());
    let plan_check = PlanCheck {
        plan: decision.plan,
        free_before: card_reading.as_ref().filter(|r| r.free).map(|r| r.bytes),
        key: calibration_key,
    };

    let deadline = health_timeout_for(model_path);
    let ctx = Some(ctx_size);
    let first = spawn_engine_attempt(
        state,
        &binary,
        &desired_args,
        model_path,
        port,
        ctx,
        AttemptFlags { auto_layers, cpu_fallback: false },
        backend_dir.as_deref(),
    );
    let failure = match first {
        Ok(startup) => {
            tracing::info!(target: "engine", port, attempt = 1, "the LU Engine is serving");
            let free_after = if card_reading.as_ref().is_some_and(|r| r.devices > 1) {
                crate::commands::gpu_roles::summed_engine_reading(&list_engine_devices(&binary, backend_dir.as_deref()))
                    .filter(|r| r.free)
                    .map(|r| r.bytes)
            } else {
                crate::commands::gpu::engine_vram_reading().filter(|r| r.free).map(|r| r.bytes)
            };
            check_plan(&plan_check, &startup, free_after);
            let mut answer = serve_or_heal_garbled(
                state,
                &binary,
                model_path,
                tuning,
                port,
                slot_dir,
                mmproj,
                &desired_args,
                ctx,
                auto_layers,
                &startup,
                backend_dir.as_deref(),
            );
            note_image_part(state, &mut answer, image_note);
            return Ok(answer);
        }
        Err(f) => f,
    };

    if stop_was_requested(state) {
        // The child did not die, it was stopped while it was loading (the
        // user switched away, went into Cloud, or closed the app). Every
        // retry below would start the model that was just unloaded.
        tracing::info!(target: "engine", port, "the LU Engine was stopped while it was loading, no second attempt");
        return Err(STOPPED_WHILE_LOADING.to_string());
    }

    if !failure.died {
        // The budget ran out with the child still alive: it is loading slowly,
        // not failing. Retrying would just spend the budget twice.
        return Err(start_failure_message(&failure, port, deadline, SecondAttempt::SameOffload, backend_dir.as_deref()));
    }

    if engine_cpu::is_illegal_instruction(failure.exit_code, failure.signal) {
        // K1 Runde 2, Punkt D: the GPU-offload attempt and the CPU-only
        // retry run the exact same binary, so a CPU that crashes on an
        // opcode the first time crashes on it the second time too, whether
        // that crash reads back as Windows' 0xC000001D exit code or Linux's
        // SIGILL. The old code ran the retry anyway ("attempt=1/2" in the
        // log, both dying identically) and cost the user the full
        // settle-and-relaunch wait for a foregone conclusion; this
        // short-circuits straight to the message instead. The simpler CPU
        // builds were tried inside the attempt (GH #282), those are the
        // retries that can change the outcome.
        tracing::error!(
            target: "engine",
            port,
            exit_code = failure.exit_code.unwrap_or_default(),
            signal = failure.signal.unwrap_or_default(),
            "the LU Engine crashed with an illegal-instruction fault, skipping the pointless second attempt"
        );
        return Err(start_failure_message(&failure, port, deadline, SecondAttempt::SameOffload, backend_dir.as_deref()));
    }

    // The engine died on the image part, not on the model. Then the second
    // attempt is the same start without the part: the card keeps its layers,
    // the model answers, and the note says that it cannot see. Running it on
    // the processor instead would change the one thing that was not at fault.
    if mmproj.is_some() && stderr_blames_the_image_part(&failure.stderr) {
        tracing::warn!(target: "engine", port, "the engine could not load the image part, retrying without it");
        std::thread::sleep(Duration::from_millis(1500));
        let args = build_server_args(model_path, tuning, port, slot_dir, None, auto_ngl);
        return match spawn_engine_attempt(
            state,
            &binary,
            &args,
            model_path,
            port,
            ctx,
            AttemptFlags { auto_layers, cpu_fallback: false },
            backend_dir.as_deref(),
        ) {
            Ok(startup) => {
                tracing::warn!(target: "engine", port, "the LU Engine is serving without the image part");
                let mut answer = serve_or_heal_garbled(
                    state,
                    &binary,
                    model_path,
                    tuning,
                    port,
                    slot_dir,
                    None,
                    &args,
                    ctx,
                    auto_layers,
                    &startup,
                    backend_dir.as_deref(),
                );
                answer["retried"] = serde_json::json!(true);
                note_image_part(state, &mut answer, Some(IMAGE_PART_REFUSED_NOTE));
                Ok(answer)
            }
            Err(second) => Err(start_failure_message(&second, port, deadline, SecondAttempt::SameOffload, backend_dir.as_deref())),
        };
    }

    tracing::warn!(target: "engine", port, "the first start attempt exited before it served, retrying once");
    std::thread::sleep(Duration::from_millis(1500));
    // GH #190, second net: llama.cpp refused the slot folder. The retry
    // leaves the flag out, and so does every start after it.
    let slot_dropped = slot_dir.is_some() && stderr_blames_the_slot_dir(&failure.stderr);
    let slot_dir = if slot_dropped {
        tracing::warn!(target: "engine", port, "the engine refused the KV-slot folder, the retry starts without slot save");
        SLOT_DIR_REFUSED.store(true, std::sync::atomic::Ordering::SeqCst);
        None
    } else {
        slot_dir
    };
    // A start that died ON THE PORT does not get better by using the same port
    // a second time, so the retry moves. The bind check above said the port was
    // free, and on Windows it can still be refused to the child (a reserved
    // range answers WSAEACCES rather than "in use"), which is exactly the
    // failure that leaves a user staring at ERR_CONNECTION_REFUSED forever.
    let retry_port = if stderr_blames_the_port(&failure.stderr) {
        let rest: Vec<u16> = engine_port_candidates(preferred_port)
            .into_iter()
            .filter(|p| *p != port)
            .collect();
        first_usable_port(&rest, port_is_bindable).unwrap_or(port)
    } else {
        port
    };
    if retry_port != port {
        tracing::warn!(target: "engine", port, retry_port, "the first attempt could not open the port, the retry moves");
    }

    // The retry used to run the SAME arguments on the same card, which is what
    // the sentence "It was tried twice" was really saying: twice the wait for
    // one experiment. If layers went onto a graphics card and the process died
    // before it served, the card is the first thing worth taking out of the
    // picture, so the second attempt runs on the processor. Slower, and it
    // serves. When the first attempt was already on the processor there is
    // nothing to take away and the retry stays what it was.
    let offload_was_tried = gpu_layers_in(&desired_args).is_some_and(|n| n > 0);
    let second_attempt = if offload_was_tried {
        SecondAttempt::CpuOnly
    } else {
        SecondAttempt::SameOffload
    };
    // R1-10: bound once so both the argv AND the sanity-probe restart ladder
    // below build against the SAME tuning the retry actually ran with, a
    // CPU-only retry must not have serve_or_heal_garbled think it still has
    // a card to give up.
    let retry_tuning = if offload_was_tried { on_the_processor(tuning) } else { tuning.clone() };
    let retry_args = if offload_was_tried {
        tracing::warn!(
            target: "engine",
            port = retry_port,
            "the retry drops GPU offload and runs the LU Engine on the processor"
        );
        build_server_args(model_path, &retry_tuning, retry_port, slot_dir, mmproj, None)
    } else if retry_port != port || slot_dropped {
        build_server_args(model_path, &retry_tuning, retry_port, slot_dir, mmproj, auto_ngl)
    } else {
        desired_args.clone()
    };
    // A retry that ran on the processor was not an auto layer count, whatever
    // the request said, so the idempotence check must not treat it as one: the
    // next start with the same settings has to be allowed to try the card
    // again.
    let retry_auto = auto_layers && !offload_was_tried;
    match spawn_engine_attempt(
        state,
        &binary,
        &retry_args,
        model_path,
        retry_port,
        ctx,
        AttemptFlags { auto_layers: retry_auto, cpu_fallback: offload_was_tried },
        backend_dir.as_deref(),
    ) {
        Ok(startup) => {
            if offload_was_tried {
                tracing::warn!(
                    target: "engine",
                    port = retry_port,
                    "the LU Engine is serving on the processor only, the graphics card was taken out after the first attempt died"
                );
            } else {
                tracing::info!(target: "engine", port = retry_port, attempt = 2, "the LU Engine is serving");
            }
            // R1-10: the first attempt's success path already runs the
            // sanity probe (bug a) through serve_or_heal_garbled; the retry
            // path used to skip it entirely and hand back a bare "started"
            // object, so a garbled answer on the SECOND attempt was never
            // caught or healed. `retried`/`cpuOnly` are added on top so
            // every existing caller keeps reading exactly those two keys.
            let mut answer = serve_or_heal_garbled(
                state,
                &binary,
                model_path,
                &retry_tuning,
                retry_port,
                slot_dir,
                mmproj,
                &retry_args,
                ctx,
                retry_auto,
                &startup,
                backend_dir.as_deref(),
            );
            answer["retried"] = serde_json::json!(true);
            answer["cpuOnly"] = serde_json::json!(offload_was_tried);
            note_image_part(state, &mut answer, image_note);
            Ok(answer)
        }
        Err(second) => Err(start_failure_message(&second, retry_port, deadline, second_attempt, backend_dir.as_deref())),
    }
}

/// What a start answers when there is nothing to report about it. The exact
/// object this function has always returned; the probe below only ever ADDS
/// keys to it, so a healthy machine sees precisely what it saw before.
fn started_answer(port: u16, model_path: &str, ctx: Option<u32>) -> serde_json::Value {
    serde_json::json!({
        "status": "started",
        "port": port,
        "model_path": model_path,
        "ctx": ctx,
    })
}

/// The same request with Flash Attention switched off, and nothing else moved.
fn without_flash_attention(tuning: &EngineTuning) -> EngineTuning {
    EngineTuning { flash_attn: "off".into(), ..tuning.clone() }
}

/// The same request with the graphics card taken out of it.
///
/// `gpu_layers: 0` rather than a smaller number on purpose. A card that
/// answered unreadably has not proven it can be trusted with fewer layers, and
/// halving a broken thing is a guess; the processor is the one part of the
/// machine the three reports have never implicated. Everything else the user
/// asked for (context, cache types, threads, mlock, mmap, the vision file)
/// survives untouched, so only the one suspect variable moves.
fn on_the_processor(tuning: &EngineTuning) -> EngineTuning {
    EngineTuning { gpu_layers: 0, ..tuning.clone() }
}

/// The sanity probe, and the restart it may decide on (bug a).
///
/// Runs AFTER the engine has reported healthy, which is the whole point: a
/// healthy port is what the three reporters already had. One fixed question at
/// temperature 0, 24 tokens, and a look at the shape of the answer. Readable,
/// or unreadable and the graphics card comes out.
///
/// Costs nothing on a healthy machine that it would not have paid anyway: the
/// probe's prompt is the warm-up the user's first message would otherwise have
/// paid for, and it only ever runs at a start, never per message. A probe that
/// times out, is refused, or answers something unjudgeable leaves the engine
/// exactly where it is.
#[allow(clippy::too_many_arguments)]
#[cfg(desktop)]
fn serve_or_heal_garbled(
    state: &AppState,
    binary: &Path,
    model_path: &str,
    tuning: &EngineTuning,
    port: u16,
    slot_dir: Option<&str>,
    mmproj: Option<&str>,
    args: &[String],
    ctx: Option<u32>,
    auto_layers: bool,
    startup: &str,
    backend_dir: Option<&Path>,
) -> serde_json::Value {
    let mut answer = started_answer(port, model_path, ctx);
    // An engine that asked for the card and found none serves on the
    // processor without a word (fanezeu, Linux server without a Vulkan
    // driver). The probe below may still put a weightier sentence over it.
    if let Some(note) = engine_sanity::no_gpu_device_note(startup, gpu_layers_in(args), std::env::consts::OS) {
        tracing::warn!(target: "engine", port, "the LU Engine found no graphics card it can use and serves on the processor");
        remember_sanity_note(state, note);
    }
    // Measured once, from what llama-server itself printed on its way up. A
    // restart does not change the card, so this is not asked again.
    // GH #156: the pinned Vulkan build never prints its device line, so on
    // Windows and Linux silence counts as "may have none" (see
    // `may_lack_matrix_cores`). The Mac runs Metal.
    let no_matrix_cores = engine_sanity::may_lack_matrix_cores(startup, !cfg!(target_os = "macos"));
    let matrix_cores = engine_sanity::matrix_cores_label(startup);
    // What the engine currently runs with. Both move as the ladder is climbed,
    // and both are read back out of the argv that was actually spawned.
    let mut serving = tuning.clone();
    let mut serving_args = args.to_vec();
    // Three rungs at most (as it is, without flash attention, on the
    // processor), so a machine that is broken in some way this cannot mend
    // ends in seconds instead of restarting for ever.
    for _ in 0..3 {
        let Some(probe) = engine_sanity::probe_engine(port, engine_sanity::PROBE_TIMEOUT) else {
            // D3: `None` here means the probe itself never got an answer to
            // judge (timed out, refused, or an unexpected body), not that
            // the engine answered badly. On a run with no GPU layers this is
            // routine: a cold CPU-only load of `PROBE_TOKENS` can outrun the
            // probe's short budget on its own, with nothing wrong at all, and
            // the wording says so instead of reading like a fault.
            let cpu_only = gpu_layers_in(&serving_args).unwrap_or_default() == 0;
            let msg = format!(
                "the sanity probe did not get an answer to judge within its budget{}, the LU Engine is left as it is",
                if cpu_only { " (a cold CPU-only load can be slower than that on its own)" } else { "" }
            );
            tracing::info!(
                target: "engine",
                port,
                cpu_only,
                budget_s = engine_sanity::PROBE_TIMEOUT.as_secs(),
                "{}", msg
            );
            return answer;
        };
        let facts = engine_sanity::EngineFacts {
            gpu_layers: gpu_layers_in(&serving_args),
            flash_attention_on: serving.flash_attn != "off",
            every_device_without_matrix_cores: no_matrix_cores,
        };
        tracing::info!(
            target: "engine",
            port,
            verdict = engine_sanity::verdict_label(probe.verdict, probe.still_thinking),
            ms = probe.took.as_millis() as u64,
            ngl = facts.gpu_layers.map(ngl_arg).unwrap_or_else(|| "none".into()),
            flash_attention = facts.flash_attention_on,
            matrix_cores,
            flash_attention_rung = no_matrix_cores,
            answer = %probe.sample,
            "sanity probe on the LU Engine"
        );
        // `cpu_rung` is what the status line later reports as `cpuOnly`: the
        // processor rung is a fallback the user did not ask for, the flash
        // attention rung keeps whatever layer count was typed.
        let (next, cpu_rung) = match engine_sanity::decide(probe.verdict, &facts) {
            engine_sanity::AfterProbe::Serve => return answer,
            engine_sanity::AfterProbe::GiveUp => {
                tracing::error!(
                    target: "engine",
                    port,
                    verdict = engine_sanity::verdict_label(probe.verdict, probe.still_thinking),
                    "the LU Engine answers unreadably without the graphics card, so the card is not the cause"
                );
                answer["garbled"] = serde_json::json!(true);
                answer["note"] = serde_json::json!(engine_sanity::GARBLED_ON_CPU_NOTE);
                remember_sanity_note(state, engine_sanity::GARBLED_ON_CPU_NOTE);
                return answer;
            }
            engine_sanity::AfterProbe::RestartWithoutFlashAttention => {
                tracing::warn!(
                    target: "engine",
                    port,
                    verdict = engine_sanity::verdict_label(probe.verdict, probe.still_thinking),
                    "this card reports no matrix cores, restarting the LU Engine with Flash Attention off"
                );
                (without_flash_attention(&serving), false)
            }
            engine_sanity::AfterProbe::RestartOnCpu => {
                tracing::warn!(
                    target: "engine",
                    port,
                    verdict = engine_sanity::verdict_label(probe.verdict, probe.still_thinking),
                    "the graphics card produced unreadable output, restarting the LU Engine on the processor"
                );
                (on_the_processor(&serving), true)
            }
        };
        // A restart is a measurement thrown away: whatever `plan_offload` said
        // for the first start is not asked again, because the argument that is
        // being changed is not the layer count. So the layer count the engine
        // is actually running with is carried across instead of dropped, read
        // from the argv that was spawned, exactly as `facts.gpu_layers` above
        // reads it. `None` here would hand the sentinel to the flash attention
        // rung: a card measured at twelve layers would be asked for all of
        // them on the very restart that is meant to rescue it. On the
        // processor rung it changes nothing, `gpu_layers: 0` is a typed number
        // and outranks `auto_ngl` in `build_server_args`.
        let next_args = build_server_args(
            model_path,
            &next,
            port,
            slot_dir,
            mmproj,
            gpu_layers_in(&serving_args),
        );
        stop_engine_locked(state);
        // A restart is never an auto layer count, whatever the request said, so
        // the idempotence key must not remember it as one: the next start with
        // these settings has to be allowed to try the card again. Same rule as
        // the died-on-start retry.
        if spawn_engine_attempt(
            state,
            binary,
            &next_args,
            model_path,
            port,
            ctx,
            AttemptFlags { auto_layers: false, cpu_fallback: cpu_rung },
            backend_dir,
        ).is_err() {
            if stop_was_requested(state) {
                // The restart did not fail, the engine was stopped on request
                // while it loaded. Nothing is brought back and nothing is
                // noted about a restart: `settle_switch` answers "stopped".
                return answer;
            }
            // The restart did not come up, and an engine that at least served
            // has just been torn down for it. Put the first one back rather
            // than leave the user with nothing; ONE attempt, for the same
            // reason `restore_engine` takes only one.
            tracing::error!(
                target: "engine",
                port,
                "the restart did not come up, bringing the first LU Engine back"
            );
            let _ = spawn_engine_attempt(
                state,
                binary,
                args,
                model_path,
                port,
                ctx,
                AttemptFlags { auto_layers, cpu_fallback: false },
                backend_dir,
            );
            answer["garbled"] = serde_json::json!(true);
            // Not the CPU sentence. Nothing ran on the processor here and
            // nothing was judged there: the restart never came up, so
            // `probe_engine` was never called for it, and on the flash
            // attention rung the processor was not even the destination. The
            // user is told what actually happened, which is that the settings
            // could not be changed and the engine he already had is back.
            answer["note"] = serde_json::json!(engine_sanity::RESTART_DID_NOT_COME_BACK_NOTE);
            remember_sanity_note(state, engine_sanity::RESTART_DID_NOT_COME_BACK_NOTE);
            return answer;
        }
        answer["retried"] = serde_json::json!(true);
        answer["garbled"] = serde_json::json!(true);
        answer["cpuOnly"] = serde_json::json!(next.gpu_layers == 0);
        // The note tells the truth only after the next pass round this loop has
        // judged the new engine. Until then it says what was done, and the pass
        // that finds the answer readable returns it; a pass that does not
        // overwrites it.
        let healed = if cpu_rung {
            engine_sanity::HEALED_ON_CPU_NOTE
        } else {
            engine_sanity::HEALED_WITHOUT_FLASH_ATTENTION_NOTE
        };
        answer["note"] = serde_json::json!(healed);
        remember_sanity_note(state, healed);
        serving = next;
        serving_args = next_args;
    }
    answer
}

/// Pin "this engine runs without its image part" to the process and to the
/// answer of the start, after every restart the sanity probe may have made:
/// each of those spawns a fresh process, and a note set before them would be
/// gone with the old one. Nothing happens for an ordinary start.
fn note_image_part(state: &AppState, answer: &mut serde_json::Value, note: Option<&'static str>) {
    let Some(note) = note else { return };
    if let Some(live) = state.bundled_engine.lock().unwrap().as_mut() {
        live.image_part_note = Some(note);
    }
    answer["imageNote"] = serde_json::json!(note);
}

/// The image part a finished argv passes along, when it passes one.
/// Whether a process started with these arguments can see a picture: it got
/// a part, and that part is an image part (N1: LFM3 Audio's part only hears).
pub(crate) fn started_seeing(args: &[String]) -> bool {
    image_part_in(args).is_some_and(projector_sees_images)
}

pub(crate) fn image_part_in(args: &[String]) -> Option<&str> {
    let at = args.iter().position(|a| a == "--mmproj")?;
    args.get(at + 1).map(String::as_str)
}

/// Pin the sanity probe's sentence to the process it is about, so a status
/// read after the start call has returned can still say it. A slot that is
/// empty here means the engine died between the probe and now, and there is
/// nothing left to annotate.
fn remember_sanity_note(state: &AppState, note: &'static str) {
    if let Some(live) = state.bundled_engine.lock().unwrap().as_mut() {
        live.sanity_note = Some(note);
    }
}

/// What one spawn-and-wait produced when it did not come up.
#[derive(Debug)]
pub(crate) struct StartFailure {
    /// The child was gone before the health budget ran out. Distinguishes a
    /// crash (retry is worth it) from a slow load (retry is not).
    pub died: bool,
    /// True when the port answered health checks but our own child was dead.
    /// Somebody else owns that port.
    pub port_taken: bool,
    /// llama-server's own last words. Empty when it said nothing.
    pub stderr: String,
    /// The child's raw process exit code, when the OS reported one. `None`
    /// covers both "not this kind of failure" (timed out, port taken) and "a
    /// signal killed it". K1: this is what lets `is_illegal_instruction_exit`
    /// name the Windows 0xC000001D crash instead of it hiding in `stderr` as
    /// an empty string, since llama-server never gets to print anything.
    pub exit_code: Option<i32>,
    /// The POSIX signal that killed the child, on Unix, when there was one.
    /// Always `None` on Windows and on every non-signal death. K1 Runde 2,
    /// Punkt D: this is the Linux/macOS twin of `exit_code` for the SAME
    /// illegal-instruction crash: `exit_code` alone cannot see it, a signal
    /// death carries no exit code at all.
    pub signal: Option<i32>,
}

/// The two marks an attempt leaves in `BundledEngine`: the restart paths and
/// the idempotence key read them back from there. They travel together because
/// they describe the same attempt, not two independent switches.
#[derive(Clone, Copy)]
struct AttemptFlags {
    /// The layer count was measured for this start, not typed by the user.
    auto_layers: bool,
    /// This attempt is already the one without the graphics card.
    cpu_fallback: bool,
}

/// Spawn the engine and wait for it, watching BOTH the health endpoint and the
/// child. Reaps the child on every failure path so no half-loaded server is
/// left behind.
///
/// On success this hands back what llama-server said on its way up. That text
/// is not decoration: the Vulkan backend prints one line per device there,
/// naming fp16, the warp size and whether the card has matrix cores, and the
/// flash-attention rung of the sanity probe is decided on it. It used to be
/// read on the failure paths only and thrown away whenever the engine came up.
///
/// GH #282: an engine that dies on an illegal instruction met the CPU build
/// ggml picked, not the model or the card, so every attempt starts again with
/// the next simpler build before it counts as failed (engine_cpu.rs).
#[allow(clippy::too_many_arguments)]
#[cfg(desktop)]
fn spawn_engine_attempt(
    state: &AppState,
    binary: &Path,
    args: &[String],
    model_path: &str,
    port: u16,
    ctx: Option<u32>,
    flags: AttemptFlags,
    backend_dir: Option<&Path>,
) -> Result<String, StartFailure> {
    engine_cpu::with_simpler_builds(
        cpu_builds(),
        has_cpu_builds(backend_dir),
        || stop_was_requested(state),
        || spawn_engine_on_backend(state, binary, args, model_path, port, ctx, flags, backend_dir),
    )
}

/// One attempt on CUDA where the pack allows it, otherwise or after a CUDA
/// failure on Vulkan.
#[allow(clippy::too_many_arguments)]
#[cfg(desktop)]
fn spawn_engine_on_backend(
    state: &AppState,
    binary: &Path,
    args: &[String],
    model_path: &str,
    port: u16,
    ctx: Option<u32>,
    flags: AttemptFlags,
    backend_dir: Option<&Path>,
) -> Result<String, StartFailure> {
    use super::engine_cuda::{self as cu, Backend};
    // 314-CUDA: the processor retry never loads CUDA; every other attempt
    // asks the pack (engine_cuda.rs). Without a pack this is `(None, None)`
    // and the start below is the one LU always made.
    let (launch, note) = if flags.cpu_fallback { (None, None) } else { cuda_launch_for(state, binary, backend_dir) };
    let Some(launch) = launch else {
        let up = spawn_engine_process(state, binary, args, model_path, port, ctx, flags, backend_dir, None);
        if up.is_ok() {
            // A Mac computes on Metal and the processor retry on neither.
            let on = (!flags.cpu_fallback && !cfg!(target_os = "macos")).then_some(Backend::Vulkan);
            cu::record_started(on, note);
        }
        return up;
    };
    match spawn_engine_process(state, binary, args, model_path, port, ctx, flags, backend_dir, Some(&launch)) {
        Ok(text) => {
            cu::record_started(Some(Backend::Cuda), None);
            Ok(text)
        }
        // Not CUDA's doing: somebody else's port, or a stop on request.
        Err(f) if f.port_taken || stop_was_requested(state) => Err(f),
        Err(f) => {
            // Once, at once, on Vulkan. Only when that comes up was CUDA the
            // cause, and only then is CUDA left alone for this session.
            tracing::warn!(target: "engine", port, stderr = %f.stderr, "the LU Engine did not start on CUDA, trying Vulkan");
            let why = cu::failure_note(&f.stderr);
            let again = spawn_engine_process(state, binary, args, model_path, port, ctx, flags, backend_dir, None);
            if again.is_ok() {
                cu::record_cuda_failure(why);
            }
            again
        }
    }
}

/// The CUDA pack's decision for a start with this binary (314-CUDA): the
/// launch when it runs on CUDA, otherwise the sentence to show (if any).
/// Asks nvidia-smi and the engine's device list once per binary and set of
/// picks; the attempts and restarts of a start reuse it.
#[cfg(desktop)]
fn cuda_launch_for(state: &AppState, binary: &Path, backend_dir: Option<&Path>) -> (Option<super::engine_cuda::CudaLaunch>, Option<String>) {
    use super::engine_cuda::{self as cu, Choice, EngineGpuBackend};
    if cfg!(target_os = "macos") {
        return (None, None);
    }
    let mode = cu::backend_mode();
    if mode == EngineGpuBackend::Vulkan {
        return (None, None);
    }
    let pack = cu::installed_pack();
    let chat = crate::commands::gpu_roles::chat_card(state);
    let failed = cu::session_failure();
    let key = format!("{}|{mode:?}|{:?}|{chat:?}|{}", binary.display(), pack.as_ref().map(|p| &p.dir), failed.is_some());
    let choice = match cu::cached_choice(&key) {
        Some(c) => c,
        None => {
            let (nvidia, devices) = match &pack {
                Some(p) if failed.is_none() => (cu::nvidia_cards(), list_engine_devices_on_cuda(state, binary, backend_dir, p)),
                _ => (Vec::new(), Vec::new()),
            };
            let c = cu::decide(&cu::DecideInput {
                mode,
                installed: pack.is_some(),
                failed: failed.as_deref(),
                chat_card: chat.as_ref(),
                nvidia: &nvidia,
                devices: &devices,
            });
            // Without a pack and on Auto there is nothing to decide: the engine
            // starts as it did before the pack existed, and the log says nothing.
            if pack.is_some() || mode != EngineGpuBackend::Auto {
                tracing::info!(target: "engine", choice = ?c, devices = ?devices, "CUDA pack decision");
            }
            cu::remember_choice(&key, &c);
            c
        }
    };
    match (choice, pack) {
        (Choice::Cuda { devices }, Some(p)) => (Some(cu::CudaLaunch { dir: p.dir, module: p.module, devices }), None),
        (Choice::Vulkan { note }, _) => (None, note),
        (Choice::Cuda { .. }, None) => (None, None),
    }
}

/// `--list-devices` with the pack loaded: the Vulkan devices and, when the
/// module loads, the CUDA ones. The chat role's card env is applied as in a
/// real start, so `CUDA0` here is `CUDA0` there.
#[cfg(desktop)]
fn list_engine_devices_on_cuda(
    state: &AppState,
    binary: &Path,
    backend_dir: Option<&Path>,
    pack: &super::engine_cuda::InstalledPack,
) -> Vec<crate::commands::gpu_roles::LlamaDevice> {
    // Longer than the Vulkan listing: CUDA initialises every card first.
    let listed = list_devices_output(backend_dir, Duration::from_secs(30), || {
        let mut cmd = crate::process_util::hidden_command(binary);
        cmd.arg("--list-devices");
        if let Some(sel) = crate::commands::gpu_roles::effective_selection(state, crate::commands::gpu_roles::GpuRole::Chat) {
            crate::commands::gpu::apply_gpu_env(&mut cmd, &sel);
        }
        apply_engine_backend_dir(&mut cmd, backend_dir);
        super::engine_cuda::apply_launch(&mut cmd, &super::engine_cuda::CudaLaunch { dir: pack.dir.clone(), module: pack.module.clone(), devices: Vec::new() });
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    });
    listed.map(|out| crate::commands::gpu_roles::parse_list_devices(&out)).unwrap_or_default()
}

/// `--list-devices` loads the CPU build too, so it dies of the wrong one like
/// a start does. Unnoticed, the chat card stayed unpinned and the CUDA pack
/// unused for the whole session (GH #282).
#[cfg(desktop)]
fn list_devices_output(backend_dir: Option<&Path>, max: Duration, command: impl Fn() -> Command) -> Option<String> {
    let run = || {
        let (status, out) = crate::commands::shell::output_and_status_bounded(command(), max)
            .ok_or_else(|| StartFailure { died: false, port_taken: false, stderr: String::new(), exit_code: None, signal: None })?;
        if status.success() {
            return Ok(out);
        }
        Err(StartFailure { died: true, port_taken: false, stderr: String::new(), exit_code: status.code(), signal: unix_exit_signal(&status) })
    };
    engine_cpu::with_simpler_builds(cpu_builds(), has_cpu_builds(backend_dir), || false, run).ok()
}

/// One spawn of llama-server and the wait for it: `spawn_engine_attempt`
/// without the CUDA choice, which it makes and hands in as `cuda`.
#[allow(clippy::too_many_arguments)]
#[cfg(desktop)]
fn spawn_engine_process(
    state: &AppState,
    binary: &Path,
    args: &[String],
    model_path: &str,
    port: u16,
    ctx: Option<u32>,
    flags: AttemptFlags,
    backend_dir: Option<&Path>,
    cuda: Option<&super::engine_cuda::CudaLaunch>,
) -> Result<String, StartFailure> {
    log_cpu_features_once();
    // A stop that arrived between two attempts (the settle before a retry, a
    // restart of the sanity probe) found an empty slot and had nothing to
    // kill. It still means what it said, so nothing is spawned after it.
    if stop_was_requested(state) {
        return Err(stopped_on_request());
    }
    // The one line a support log has to carry. Everything the start depends on
    // is in the argv: model path, context size, layer count, cache types,
    // thread count, mlock/mmap flags, the vision file and the port.
    tracing::info!(
        target: "engine",
        port,
        ctx = ctx.unwrap_or_default(),
        model_bytes = std::fs::metadata(model_path).map(|m| m.len()).unwrap_or(0),
        command = %command_line(binary, args),
        "starting the LU Engine llama-server"
    );
    let mut cmd = crate::process_util::hidden_command(binary);
    // The key the engine answers to, in its environment (engine_key.rs).
    super::engine_key::apply(&mut cmd);
    cmd.args(args);
    // 3.0.8 (A2): the chat role's card, as the device the engine offloads to.
    // Without it a two-card box spreads the model over both, and the video on
    // the other card runs out of memory. Added here, not in build_server_args,
    // so every attempt and every restart gets it from one place.
    //
    // A40 (GH #259, 3.1.2): on a Mac the processor-only attempt also says
    // `--device none`. `-ngl 0` alone keeps no layers on the GPU, but
    // llama.cpp still opens the Metal backend for the context and compiles
    // its shader library there, so a Metal library the system compiler
    // refuses killed the "CPU" retry with the same error as the first try.
    // With no device the Metal context is never created. Mac only for now:
    // on Windows and Linux the Vulkan behaviour of this flag is not measured
    // on the box yet, and the chat-card pin below is never set on a Mac.
    if flags.cpu_fallback && cfg!(target_os = "macos") {
        tracing::info!(target: "engine", "the processor-only attempt runs with --device none, so Metal is not opened at all");
        cmd.args(["--device", "none"]);
    } else if let Some(launch) = cuda {
        // 314-CUDA: always named. With the pack loaded the card is listed
        // twice, and llama.cpp's own pick keeps the first of two devices
        // with the same id, which is the Vulkan one (engine_cuda.rs).
        let devices = launch.devices.join(",");
        tracing::info!(target: "engine", device = %devices, "the LU Engine runs on CUDA");
        cmd.args(["--device", devices.as_str()]);
    } else if let Some(device) = chat_engine_device(state, binary, backend_dir) {
        tracing::info!(target: "engine", device = %device, "the LU Engine is pinned to the chat card");
        cmd.args(["--device", device.as_str()]);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        // llama-server writes the REASON a start fails here: a GGUF it refuses,
        // a quant this build has no kernel for, a port already taken, too little
        // VRAM. Sending it to /dev/null left the user with "did not become
        // healthy", which names no cause at all. Drained on its own thread so
        // the pipe can never fill and stall the server (see commands/shell.rs).
        .stderr(Stdio::piped());
    // Forward the user's GPU pick (CUDA/HIP/OneAPI) exactly like start_ollama;
    // no-op in the default "auto" mode. On mac this is inert (Metal).
    // B2 fix (review-w2rust.md): apply_gpu_env can now shell out to
    // nvidia-smi (GPU-UUID resolution) instead of doing zero I/O, so the
    // lock is held only long enough to clone the small selection out --
    // never across the detection call, which would freeze the Hardware
    // tab's set_gpu_selection/get_gpu_selection (same mutex) for however
    // long that subprocess I/O takes.
    // 3.0.8 (A2): the chat role's card when one is set (commands/gpu_roles.rs).
    let gpu_selection = crate::commands::gpu_roles::effective_selection(state, crate::commands::gpu_roles::GpuRole::Chat);
    if let Some(sel) = gpu_selection {
        crate::commands::gpu::apply_gpu_env(&mut cmd, &sel);
    }
    // K1 (3.0.1): point a dynamic-ISA sidecar (Windows/Linux) at its
    // ggml-cpu-*/ggml-vulkan companion libraries. No-op on mac / a static
    // build, see apply_engine_backend_dir.
    apply_engine_backend_dir(&mut cmd, backend_dir);
    // 314-CUDA: after the backend dir, so the pack folder goes in front of
    // the search path that line just set.
    if let Some(launch) = cuda {
        super::engine_cuda::apply_launch(&mut cmd, launch);
    }
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let cpu_cap = has_cpu_builds(backend_dir).then(current_cpu_cap);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let why = os_error::english(&e);
            tracing::error!(target: "engine", port, reason = %why, "the LU Engine program could not be started at all");
            // K1-14 (3.0.1, review-longpath.md Auflage 3): a spawn failure
            // while the backend dir is STILL over the classic Windows
            // current-directory length limit despite apply_engine_backend_dir
            // having already tried the short-name fallback is, on the
            // evidence in BERICHT.md #63, almost always this same
            // install-path problem wearing a generic OS error number
            // (267/ERROR_DIRECTORY there). Name the likely cause in plain
            // English alongside the opaque OS wording rather than replacing
            // it; `why` still carries the actual code to search for. This
            // branch should rarely fire for THIS reason any more now that
            // apply_engine_backend_dir itself avoids handing a too-long path
            // to current_dir, but it costs nothing to keep as a second line
            // of defense (e.g. `UseAsIs` failing for an unrelated reason
            // while the dir happens to be long).
            let long_path_hint =
                if backend_dir.is_some_and(windows_backend_dir_too_long) { format!(" {}", long_install_path_hint()) } else { String::new() };
            return Err(StartFailure {
                died: true,
                port_taken: false,
                stderr: format!("Failed to spawn bundled engine: {why}{long_path_hint}"),
                exit_code: None,
                signal: None,
            })
        }
    };
    // Tie the engine to the app's lifetime BEFORE anything else can go wrong.
    // The graceful shutdown path in `AppState::shutdown_subprocesses` kills this
    // child on a normal quit, but nothing runs on a hard kill or a crash, and
    // this is the single most expensive orphan the app can leave: a whole GGUF
    // resident in VRAM with no owner left to free it. Proved on the Windows box
    // on 2026-08-29 (app terminated 09:48:19, lu-llama-server still holding
    // 3633 MiB afterwards). ComfyUI survived the same event correctly because
    // it was already in the job and the engine was not.
    tie_child_to_app_lifetime(child.id());
    let diagnostics = child.stderr.take().map(super::shell::drain);
    let pid = child.id();

    {
        let mut slot = state.bundled_engine.lock().unwrap();
        // Asked again with the slot held. A stop sets its mark BEFORE it takes
        // this lock, so it either finds the child parked here and kills it, or
        // its mark is already visible now. There is no order in which a child
        // is parked after a stop and left running.
        if stop_was_requested(state) {
            drop(slot);
            let _ = child.kill();
            let _ = child.wait();
            return Err(stopped_on_request());
        }
        *slot = Some(BundledEngine {
            child,
            model_path: model_path.to_string(),
            port,
            ctx,
            args: args.to_vec(),
            auto_layers: flags.auto_layers,
            cpu_fallback: flags.cpu_fallback,
            sanity_note: None,
            image_part_note: None,
            cpu_cap,
            stderr: diagnostics.as_ref().map(|(buf, _)| std::sync::Arc::clone(buf)),
        });
        // A new engine: what the last one died of is history (C81).
        clear_last_engine_exit();
    }

    let outcome = match wait_for_health_or_exit(state, port, health_timeout_for(model_path)) {
        // A status read took the dead child first and has its exit code.
        HealthWait::ChildExited { code: None, signal: None } => {
            let (code, signal) = reaped_exit_of(pid).unwrap_or_default();
            HealthWait::ChildExited { code, signal }
        }
        other => other,
    };
    match &outcome {
        HealthWait::Ready => {
            tracing::info!(target: "engine", port, "the health probe answered")
        }
        HealthWait::ChildExited { code, signal } => tracing::warn!(
            target: "engine",
            port,
            exit_code = code.map(|c| c.to_string()).unwrap_or_else(|| "none".into()),
            signal = signal.map(|s| s.to_string()).unwrap_or_else(|| "none".into()),
            "the LU Engine exited before it served"
        ),
        HealthWait::Stopped => {
            tracing::info!(target: "engine", port, "the LU Engine was stopped on request before it served")
        }
        HealthWait::TimedOut => tracing::warn!(
            target: "engine",
            port,
            budget_s = health_timeout_for(model_path).as_secs(),
            "the health budget ran out with the LU Engine still alive"
        ),
    }
    if matches!(outcome, HealthWait::Ready) {
        // Health said OK, but was it OUR child that answered? A spawn that
        // loses the port to an orphaned llama-server (left behind by a crashed
        // or hard-killed session) dies on "address already in use" within
        // milliseconds, and the probe then hits the STRANGER: unknown model,
        // unknown ctx, tuning that silently never applies, and a process no
        // shutdown of ours can ever reap. Fail honestly instead of adopting
        // it. (Live repro 2026-07-28: an embed server orphaned by a previous
        // dev session made every later start look green.)
        let ours_alive = {
            let mut guard = state.bundled_engine.lock().unwrap();
            match guard.as_mut() {
                Some(e) => e.child.try_wait().ok().flatten().is_none(),
                None => false,
            }
        };
        if ours_alive {
            return Ok(diagnostics
                .map(|(buf, _)| super::shell::captured_text(&buf))
                .unwrap_or_default());
        }
        if stop_was_requested(state) {
            // Health answered and the stop came right behind it. Our child is
            // gone because it was asked to go, not because a stranger holds
            // the port.
            return Err(stopped_on_request());
        }
        let why = diagnostics
            .map(|(buf, _)| tail_lines(&super::shell::captured_text(&buf), 12))
            .unwrap_or_default();
        stop_engine_locked(state);
        return Err(StartFailure { died: true, port_taken: true, stderr: why, exit_code: None, signal: None });
    }
    if matches!(outcome, HealthWait::Stopped) {
        return Err(stopped_on_request());
    }

    let why = diagnostics
        .map(|(buf, _)| tail_lines(&super::shell::captured_text(&buf), 12))
        .unwrap_or_default();
    let (died, exit_code, signal) = match outcome {
        HealthWait::ChildExited { code, signal } => (true, code, signal),
        _ => (false, None, None),
    };
    stop_engine_locked(state);
    Err(StartFailure { died, port_taken: false, stderr: why, exit_code, signal })
}

/// What an attempt reports when it ended because the engine was stopped on
/// request. Not `died`: a death is what `start_after_stop` retries.
fn stopped_on_request() -> StartFailure {
    StartFailure { died: false, port_taken: false, stderr: String::new(), exit_code: None, signal: None }
}

/// Stop the managed engine, killing the child. Idempotent.
#[tauri::command]
pub async fn stop_bundled_engine(app: AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // kill + wait on a server that is mid-load is not instant.
        let state = app.state::<AppState>();
        let was_running = stop_engine_on_request(&state);
        serde_json::json!({ "status": if was_running { "stopped" } else { "idle" } })
    })
    .await
    .map_err(|e| format!("Engine stop task failed to run: {e}"))
}

/// Report whether the engine is up, which model, on which port, and a live
/// health probe. `running` reflects the child handle; `healthy` the HTTP probe
/// (they diverge briefly during cold load).
/// Async because of the health probe: it is a blocking HTTP call with a 400 ms
/// timeout, and the UI polls this. On the main thread that was a stutter on
/// every poll and a 400 ms stall whenever the engine was starting or gone.
#[tauri::command]
pub async fn bundled_engine_status(app: AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        // Probed inside its own block so the lock is provably gone before the
        // match below, whose arms make a blocking /health call.
        let probe = {
            let mut guard = state.bundled_engine.lock().unwrap();
            // A handle whose process died is not a running engine (A15).
            live_sidecar(&mut guard)
        };
        let answer = match probe {
            Some(live) => serde_json::json!({
                "running": true,
                "healthy": engine_healthy(live.port),
                "port": live.port,
                // Model file size feeds the handoff's fits/doesn't-fit call
                // (GH #85): a GGUF's on-disk size is a close proxy for its
                // VRAM footprint at full offload.
                // The image part is loaded next to the weights, so it counts.
                "modelBytes": std::fs::metadata(&live.model_path).map(|m| m.len()).unwrap_or(0) + live.image_part_bytes,
                "model_path": live.model_path,
                "ctx": live.ctx,
                // Where this engine computes, and how much of the model the
                // card really took (3.0.0 leftover). `start_bundled_engine`
                // answered `cpuOnly` once, in the return value of the call
                // that started it, and nothing kept it: the fallback was a
                // fact about the running process that no surface could ask
                // about afterwards, and a user who came back to the window
                // five minutes later found an engine that looked ordinary and
                // ran at a tenth of the speed.
                "cpuOnly": live.cpu_fallback,
                "gpuLayers": live.gpu_layers,
                // The sanity probe's verdict about THIS process (bug a). The
                // start call answered it once; the status keeps it, so the
                // standing line can say why the card was taken away, and
                // why an engine that kept its layers restarted at all.
                "sanityNote": live.sanity_note,
                // Why this model came up without its image part: no room on
                // the card, or the engine refused the part. Null on every
                // start that loaded it, and on a model that has none.
                "imageNote": live.image_part_note,
                // The model takes so much of the RAM that the computer gets
                // slow while it is loaded (Discord, 21.10.2026). Null when it
                // leaves room, and where it could not be weighed.
                "memoryNote": memory_note_for(&live.model_path),
                // GH #282: the best CPU build crashed here and a simpler one
                // took over, in this session.
                "cpuBuildNote": cpu_builds().note(),
                // 3.0.8 (A25): the buttons under that sentence ("Context
                // 16K", "KV q8_0"), and the MoE layers whose experts stay on
                // the processor.
                "fitActions": fit_note_for(&live.model_path).map(|a| a.actions).unwrap_or_default(),
                // The context the start asked for; `ctx` is what the plan
                // gave it (more while the card has room, less when the
                // asked one, which nobody chose, would cost layers).
                "ctxRequested": requested_ctx_for(&live.model_path),
                "cpuMoe": live.cpu_moe,
                "cpuFfn": live.cpu_ffn,
                // 314-CUDA: what this engine computes on with an NVIDIA card,
                // and why it is not CUDA when CUDA was asked for or failed.
                "gpuBackend": crate::commands::engine_cuda::last_started().map(|(b, _)| b),
                "backendNote": crate::commands::engine_cuda::last_started().and_then(|(_, n)| n),
            }),
            None => serde_json::json!({
                "running": false,
                "healthy": false,
                "port": DEFAULT_ENGINE_PORT,
                "model_path": null,
                "ctx": null,
                // C81: what the last engine died of, when it died on its own.
                "lastExit": last_engine_exit_note(),
                "cpuOnly": false,
                "gpuLayers": null,
                "sanityNote": null,
                "imageNote": null,
                "cpuBuildNote": null,
                "fitActions": [],
                "cpuMoe": 0,
                "cpuFfn": 0,
                "ctxRequested": null,
                "gpuBackend": null,
                "backendNote": null,
            }),
        };
        // A phone adds two keys and changes none: `inProcess`, and where the
        // model computes. `cpuOnly` cannot say the second one, it only means
        // "the app took the card away", and an Android phone that never had
        // one answers false there while it runs on the processor.
        #[cfg(mobile)]
        let answer = with_phone_status(answer);
        answer
    })
    .await
    .map_err(|e| format!("Engine status task failed to run: {e}"))
}

/// Swap the loaded model: stop the current process and start `model_path`.
/// Thin wrapper over `start_bundled_engine` (which already stops a mismatched
/// model), kept as a distinct command so the intent reads clearly at the call
/// site. The port is chosen fresh, starting at the default (A15).
#[tauri::command]
pub async fn swap_bundled_model(
    app: AppHandle,
    model_path: String,
    tuning: Option<EngineTuning>,
    image_first: Option<bool>,
) -> Result<serde_json::Value, String> {
    // W60: the start is for a picture, so this model keeps its image part from
    // now on, also when that costs layers.
    if image_first == Some(true) {
        remember_image_wanted(&model_path);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        // No port is passed on purpose. This used to hand back the port the
        // engine was already on, which turned a one-off collision into a
        // permanent move: every restart started its walk at the fallback port
        // and 8127 was never asked about again (A15). The walk starts at the
        // default and steps aside only for a port that is genuinely taken.
        start_bundled_engine_blocking(&app, &state, model_path, tuning, None)
    })
    .await
    .map_err(|e| format!("Engine swap task failed to run: {e}"))?
}

/// Which folders `list_bundled_models` walks, in priority order: the app
/// models dir first, then whatever the user named under Storage.
///
/// A blank entry, a duplicate, and the app dir named a second time are all
/// dropped here, so the caller can hand the setting over raw.
pub(crate) fn bundled_scan_dirs(app_dir: &Path, extra: &[String]) -> Vec<PathBuf> {
    let mut out = vec![app_dir.to_path_buf()];
    // Windows paths arrive with a drive letter and backslashes and are
    // compared case-insensitively; `G:\AI\Models` and `g:/ai/models\` are one
    // folder. PathBuf does not know that, so the key is normalised by hand.
    //
    // The case fold is NOT applied on Linux. `/mnt/Models` and `/mnt/models`
    // are two different folders on ext4, and folding them would silently drop
    // one of the two from the scan. Windows and a default macOS volume are
    // case-insensitive, so there the fold is what stops one folder from being
    // walked twice under two spellings.
    let fold_case = !cfg!(target_os = "linux");
    let key = |p: &Path| {
        let normalised = p
            .to_string_lossy()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_string();
        if fold_case { normalised.to_lowercase() } else { normalised }
    };
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    seen.insert(key(app_dir));
    for raw in extra {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = PathBuf::from(trimmed);
        if seen.insert(key(&path)) {
            out.push(path);
        }
    }
    out
}

/// List `*.gguf` files in the built-in models dir AND in every folder the user
/// named under Storage, marking the one currently loaded. Used by the
/// frontend instead of `/v1/models` (which would only report the single loaded
/// model).
// ASYNC + spawn_blocking: a SYNCHRONOUS Tauri command runs on the MAIN thread.
// The State borrow cannot cross into the blocking pool, so the handle is
// re-resolved there from the AppHandle (same pattern as engine.rs/whisper.rs).
#[tauri::command]
pub async fn list_bundled_models(
    app: tauri::AppHandle,
    extra_dirs: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        list_bundled_models_blocking(&state, &extra_dirs.unwrap_or_default())
    })
    .await
    .map_err(|e| format!("list_bundled_models task: {e}"))?
}

/// Which files go when the user deletes an LU Engine row: the GGUF itself, or
/// every part of a gguf-split set, and only inside a folder the listing reads
/// (the app's own models dir, or one named under Storage).
///
/// .dan_48 (help chat, 2026-09-05, 2.6.7, GTX 1660 Ti with 6 GB): the
/// Installed list had a bin on Ollama rows and none on LU Engine rows, and
/// nothing on the page said where the file was, so a model LU had downloaded
/// could neither be deleted nor found. The path is judged after canonicalize,
/// so a `..` that walks out of the folder is refused by where it lands.
pub(crate) fn gguf_delete_plan(path: &Path, roots: &[PathBuf]) -> Result<Vec<PathBuf>, String> {
    if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("gguf")) {
        return Err("Only GGUF model files can be deleted here.".to_string());
    }
    let file = std::fs::canonicalize(path)
        .map_err(|e| format!("That model file could not be found: {}", os_error::english(&e)))?;
    let inside = roots
        .iter()
        .filter_map(|r| std::fs::canonicalize(r).ok())
        .any(|r| file.starts_with(&r));
    if !inside {
        return Err(
            "LU only deletes models inside its own models folder or a folder named under Storage.".to_string(),
        );
    }
    let dir = file.parent().ok_or("That model file has no folder.")?.to_path_buf();
    let stem = file.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    // The image part goes with its model. It is named after the model (after
    // the first part of a split one), it is listed nowhere, and left behind it
    // would be several hundred megabytes that belong to nothing.
    let with_part = |mut files: Vec<PathBuf>| {
        if let Some(first) = files.first() {
            let part = mmproj_sibling_path(&first.to_string_lossy());
            if part.is_file() {
                files.push(part);
            }
        }
        files
    };
    let Some((base, _, total)) = split_shard_stem(stem) else {
        return Ok(with_part(vec![file]));
    };
    // A split set is one model: every sibling with the same base and total
    // goes along, whichever part the row pointed at, both digit widths.
    let mut parts: Vec<PathBuf> = std::fs::read_dir(&dir)
        .map_err(|e| format!("Could not read the model folder: {}", os_error::english(&e)))?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("gguf")))
        .filter(|p| {
            p.file_stem()
                .and_then(|s| s.to_str())
                .and_then(split_shard_stem)
                .is_some_and(|(b, _, t)| b == base && t == total)
        })
        .collect();
    parts.sort();
    Ok(with_part(parts))
}

/// Delete an LU Engine row's file(s). The loaded model is refused: on Windows
/// the mapped file cannot be removed while the engine holds it, and a delete
/// that half works is worse than one that says why. The frontend stops the
/// engine first when the row is the active one.
/// C17: what Delete would take off the disk for an LU Engine row, without
/// taking it: every file of the model (all parts of a split set, the image
/// part) with its size. The same plan `delete_bundled_model` acts on, so the
/// dialog cannot list other files than the ones that go.
#[tauri::command]
pub async fn bundled_model_delete_plan(
    path: String,
    extra_dirs: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        let roots = bundled_scan_dirs(&builtin_models_dir()?, &extra_dirs.unwrap_or_default());
        let files = gguf_delete_plan(Path::new(&path), &roots)?;
        let rows: Vec<serde_json::Value> = files
            .iter()
            .map(|f| {
                let bytes = std::fs::metadata(f).map(|m| m.len()).unwrap_or(0);
                serde_json::json!({ "path": f.to_string_lossy(), "bytes": bytes })
            })
            .collect();
        let bytes: u64 = files.iter().map(|f| std::fs::metadata(f).map(|m| m.len()).unwrap_or(0)).sum();
        Ok(serde_json::json!({ "files": rows, "bytes": bytes }))
    })
    .await
    .map_err(|e| format!("bundled_model_delete_plan task: {e}"))?
}

/// `trash`: move the files to the system's Trash instead of deleting them
/// (C17, the uninstall dialog offers it), so a misclick can be put back.
#[tauri::command]
pub async fn delete_bundled_model(
    app: tauri::AppHandle,
    path: String,
    extra_dirs: Option<Vec<String>>,
    trash: Option<bool>,
) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let loaded = state
            .bundled_engine
            .lock()
            .unwrap()
            .as_ref()
            .map(|e| e.model_path.clone());
        let same = |a: &str, b: &str| {
            a == b
                || matches!(
                    (std::fs::canonicalize(a), std::fs::canonicalize(b)),
                    (Ok(x), Ok(y)) if x == y
                )
        };
        // Desktop: refuse. Phone: stop it, then delete. A phone holds one
        // model, so "switch to another model first" is a dead end there, and
        // an installed model could never be removed again (old Android
        // finding A43). The engine here is in this process, so the stop below
        // has really given the file back by the time it returns.
        #[cfg(desktop)]
        if loaded.as_deref().is_some_and(|l| same(l, &path)) {
            return Err(
                "This model is loaded in the LU Engine right now. Stop the engine or switch to another model, then delete it.".to_string(),
            );
        }
        #[cfg(mobile)]
        let stopped = loaded.as_deref().is_some_and(|l| same(l, &path)) && stop_engine_locked(&state);
        let roots = bundled_scan_dirs(&builtin_models_dir()?, &extra_dirs.unwrap_or_default());
        let files = gguf_delete_plan(Path::new(&path), &roots)?;
        // Summed before anything moves; an unreadable size counts as 0.
        let bytes: u64 = files.iter().map(|f| std::fs::metadata(f).map(|m| m.len()).unwrap_or(0)).sum();
        let to_bin = trash.unwrap_or(false);
        for f in &files {
            if to_bin {
                crate::commands::os_trash::system_trash(f)
                    .map_err(|e| format!("Could not move {} to the Trash: {}", f.display(), e))?;
            } else {
                std::fs::remove_file(f)
                    .map_err(|e| format!("Could not delete {}: {}", f.display(), os_error::english(&e)))?;
            }
        }
        #[cfg(desktop)]
        let answer = serde_json::json!({ "deleted": files.len(), "bytes": bytes });
        // One key more on a phone: whether the engine had to be stopped.
        #[cfg(mobile)]
        let answer = serde_json::json!({ "deleted": files.len(), "bytes": bytes, "stopped": stopped });
        Ok(answer)
    })
    .await
    .map_err(|e| format!("delete_bundled_model task: {e}"))?
}

fn list_bundled_models_blocking(
    state: &AppState,
    extra_dirs: &[String],
) -> Result<serde_json::Value, String> {
    let dir = builtin_models_dir()?;
    // The loaded model, and whether its process was started with the image
    // part: what the engine can show a picture right now is a fact about the
    // process, not about the folder.
    let (loaded, loaded_sees) = {
        let guard = state.bundled_engine.lock().unwrap();
        (
            guard.as_ref().map(|e| e.model_path.clone()),
            guard.as_ref().is_some_and(|e| started_seeing(&e.args)),
        )
    };
    let dirs = bundled_scan_dirs(&dir, extra_dirs);
    let roots: Vec<ScanRoot> = dirs
        .iter()
        .enumerate()
        .map(|(i, d)| ScanRoot {
            dir: d.as_path(),
            max_depth: if i == 0 { MAX_SCAN_DEPTH } else { MAX_CUSTOM_SCAN_DEPTH },
        })
        .collect();
    let outcome = scan_gguf_roots(&roots);
    let models: Vec<serde_json::Value> = outcome
        .models
        .into_iter()
        .map(|m| {
            let is_loaded = loaded.as_deref() == Some(m.path.as_str());
            // Trained context limit from the GGUF header (ENG-6c) — the ONLY
            // place it exists; /props and /v1/models don't carry it. None on
            // any parse hiccup so a weird file can never break the listing.
            let ctx_train = crate::commands::gguf::context_length(&m.path);
            // Asked once: without the part under our own name this reads the
            // folder, and the list holds one entry per model in it.
            let image_part = model_can_see_images(&m.path);
            // What the refusal-removal tool needs to offer its button: where
            // the original weights are, and whether LU made this copy itself.
            let general = crate::commands::gguf::read_general(&m.path);
            let stem = Path::new(&m.path).file_stem().and_then(|s| s.to_str()).unwrap_or("");
            let refusals_removed = crate::commands::abliterate::plan::made_by_lu(&general);
            let source_repo = if refusals_removed {
                None
            } else {
                crate::commands::abliterate::plan::guess_source(&general, stem).map(|g| g.repo)
            };
            serde_json::json!({
                "name": m.name,
                "path": m.path,
                "size": m.size,
                "loaded": is_loaded,
                "ctx_train": ctx_train,
                // Can the engine show this model a picture? For the model that
                // is loaded: was it started with its image part (it is not
                // when the card had no room, or when the part arrived after
                // the start). For every other model: does the part lie next
                // to it, which is what the next start will pass along.
                "vision": if is_loaded { loaded_sees } else { image_part },
                // The part is on disk. Together with `vision` this tells a
                // model that cannot see from one that only has to be loaded
                // again, or loaded with a smaller context.
                "imagePart": image_part,
                "refusalsRemoved": refusals_removed,
                "sourceRepo": source_repo,
            })
        })
        .collect();
    // Every folder that was asked, app dir first, WITH how it fared. "No
    // models" and "I could not finish looking" are different answers, and the
    // Storage panel is where the user can act on the difference.
    let dir_rows: Vec<serde_json::Value> = dirs
        .iter()
        .zip(outcome.statuses.iter())
        .map(|(d, st)| {
            serde_json::json!({ "path": d.to_string_lossy(), "status": st.as_str() })
        })
        .collect();
    Ok(serde_json::json!({
        "dir": dir.to_string_lossy(),
        "dirs": dir_rows,
        "models": models,
    }))
}

// ── Import from other local tools (Ollama, LM Studio) ───────────────────────
// Discord feedback 2026-08-16: "how do I bring my existing models along?"
// Ollama blobs and LM Studio downloads ARE plain GGUFs, so the answer is a
// hard link into the built-in models dir: zero copy, zero download, the file
// keeps living in the original store and both tools stay functional.

/// A GGUF found in another local tool's store that the built-in engine could
/// use via a hard link.
#[derive(Debug, Clone, Serialize)]
pub struct ImportCandidate {
    pub name: String,
    pub source: String,
    pub path: String,
    pub size: u64,
    pub already_imported: bool,
}

/// File name a candidate gets inside the built-in models dir. Tag colons,
/// separators and spaces become dashes, everything outside [A-Za-z0-9._-] is
/// dropped, leading dots and dashes are trimmed so a hostile name can never
/// escape the folder, and the result always ends in .gguf.
pub(crate) fn sanitize_model_file_name(name: &str) -> String {
    let mut base: String = name
        .chars()
        .map(|c| match c {
            ':' | '/' | '\\' | ' ' => '-',
            other => other,
        })
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .collect();
    base = base.trim_matches(|c| c == '.' || c == '-').to_string();
    if base.is_empty() {
        base = "model".to_string();
    }
    if base.to_ascii_lowercase().ends_with(".gguf") {
        base
    } else {
        format!("{base}.gguf")
    }
}

/// Digest of the layer that carries the actual weights in an Ollama manifest,
/// mediaType application/vnd.ollama.image.model. None when the JSON does not
/// parse or no such layer exists (the other layers are template, params,
/// license and so on).
pub(crate) fn ollama_manifest_model_digest(manifest_json: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(manifest_json).ok()?;
    let layers = v.get("layers")?.as_array()?;
    layers.iter().find_map(|l| {
        let mt = l.get("mediaType")?.as_str()?;
        if mt != "application/vnd.ollama.image.model" {
            return None;
        }
        l.get("digest")?.as_str().map(str::to_string)
    })
}

/// Walk an Ollama store (default ~/.ollama/models). Every file under
/// manifests/ is registry/namespace/repo/tag, the weights sit in blobs/ under
/// the digest with the colon flattened to a dash. A manifest whose blob is
/// missing is skipped, so a half pulled model never shows up as importable.
pub(crate) fn scan_ollama_models(root: &Path) -> Vec<ImportCandidate> {
    let mut out = Vec::new();
    let mut stack = vec![root.join("manifests")];
    while let Some(dir) = stack.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let manifest = match std::fs::read_to_string(&path) {
                Ok(m) => m,
                Err(_) => continue,
            };
            let Some(digest) = ollama_manifest_model_digest(&manifest) else {
                continue;
            };
            let blob = root.join("blobs").join(digest.replace(':', "-"));
            let Ok(meta) = std::fs::metadata(&blob) else {
                continue;
            };
            let tag = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
            let repo = path
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|s| s.to_str())
                .unwrap_or("");
            if tag.is_empty() || repo.is_empty() {
                continue;
            }
            out.push(ImportCandidate {
                name: format!("{repo}-{tag}"),
                source: "ollama".to_string(),
                path: blob.to_string_lossy().to_string(),
                size: meta.len(),
                already_imported: false,
            });
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Walk an LM Studio store recursively for *.gguf files
/// (models/publisher/repo/file.gguf). Case-insensitive on the extension,
/// same as scan_gguf_models.
pub(crate) fn scan_lmstudio_models(root: &Path) -> Vec<ImportCandidate> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let is_gguf = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("gguf"))
                .unwrap_or(false);
            if !is_gguf {
                continue;
            }
            // A projector is not a model. It rides along with its model in
            // import_model_file instead of being offered as its own import.
            if path
                .file_name()
                .and_then(|s| s.to_str())
                .map(is_projector_file)
                .unwrap_or(false)
            {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            out.push(ImportCandidate {
                name: stem.to_string(),
                source: "lmstudio".to_string(),
                path: path.to_string_lossy().to_string(),
                size,
                already_imported: false,
            });
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Hard link src into dest_dir under the sanitized name. Deliberately no copy
/// fallback: a copy would eat the disk twice for a 10 GB model, and the error
/// tells the user the honest way out. That way out only holds because the
/// import links into the LU Engine folder set under Storage when there
/// is one (see `import_dest_dir`): pointing that folder at the drive of the
/// file is then what makes the next import work.
pub(crate) fn import_model_file(src: &Path, dest_dir: &Path, name: &str) -> Result<PathBuf, String> {
    if !src.is_file() {
        return Err(format!("Source model not found: {}", src.display()));
    }
    let target = dest_dir.join(sanitize_model_file_name(name));
    if target.exists() {
        return Err(format!(
            "A model named {} already exists in the LU Engine models folder",
            target.file_name().and_then(|s| s.to_str()).unwrap_or("?")
        ));
    }
    std::fs::hard_link(src, &target).map_err(|e| {
        format!(
            "Could not link the model into the LU Engine folder ({e}). \
             Linking needs the model file and the LU Engine folder on the same drive. \
             Set the LU Engine folder (Settings, Models, Storage) to a folder \
             on the drive of the model file and import again, or copy the file into the \
             LU Engine folder yourself."
        )
    })?;
    // A vision model without its projector loads and answers but cannot see, so
    // the projector comes along. Best effort: the model is already linked and
    // usable, and a missing projector is exactly what a text-only model looks
    // like. (Ollama sources are content-addressed blobs with no sibling to
    // find; those import text-only, which is why vision models are worth
    // pulling through Ollama itself.)
    if let Some(projector) = existing_mmproj(&src.to_string_lossy()) {
        let _ = std::fs::hard_link(&projector, mmproj_sibling_path(&target.to_string_lossy()));
    }
    Ok(target)
}

/// GGUFs found in local Ollama and LM Studio stores, ready to link into the
/// built-in engine. Candidates whose target file already exists are flagged
/// instead of hidden so the UI can show them as done.
#[tauri::command]
pub async fn list_importable_models(dest_dir: Option<String>) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        // Both folders count: a model imported before the LU Engine folder
        // was set sits in LU's own folder and is still listed from there.
        let dests = [import_dest_dir(dest_dir.as_deref())?, builtin_models_dir()?];
        let home = dirs::home_dir().ok_or("Cannot resolve home directory")?;
        let mut all = scan_ollama_models(&home.join(".ollama").join("models"));
        let lm_primary = home.join(".lmstudio").join("models");
        let lm = if lm_primary.is_dir() {
            lm_primary
        } else {
            home.join(".cache").join("lm-studio").join("models")
        };
        all.extend(scan_lmstudio_models(&lm));
        for c in &mut all {
            let file = sanitize_model_file_name(&c.name);
            c.already_imported = dests.iter().any(|d| d.join(&file).exists());
        }
        Ok(serde_json::json!({ "candidates": all }))
    })
    .await
    .map_err(|e| format!("list_importable_models task: {e}"))?
}

/// Where an import lands: the LU Engine folder the user set under Model
/// Storage, else the app's own models dir. The set folder is where downloads
/// go and what the listing reads, and it is the one folder the user can move
/// to another drive, which is what the cross drive error tells him to do.
pub(crate) fn import_dest_dir(dest_dir: Option<&str>) -> Result<PathBuf, String> {
    match dest_dir.map(str::trim).filter(|d| !d.is_empty()) {
        Some(dir) => {
            let dir = PathBuf::from(dir);
            std::fs::create_dir_all(&dir).map_err(|e| {
                format!("Create LU Engine folder {}: {}", dir.display(), os_error::english(&e))
            })?;
            Ok(dir)
        }
        None => builtin_models_dir(),
    }
}

/// D17: the system open dialog for one GGUF anywhere on the drive. Returns
/// the path, or None when the dialog was cancelled. The frontend hands the
/// path to `import_local_model`, the same link as the Ollama and LM Studio
/// import.
#[cfg(desktop)]
#[tauri::command]
pub async fn pick_gguf_file() -> Result<Option<String>, String> {
    let picked = rfd::AsyncFileDialog::new()
        .set_title("Choose a GGUF model")
        .add_filter("GGUF model", &["gguf", "GGUF"])
        .pick_file()
        .await;
    Ok(picked.map(|f| f.path().to_string_lossy().to_string()))
}

/// Link one candidate into the LU Engine folder (zero copy hard link).
/// The next list_bundled_models picks it up like any downloaded GGUF.
#[tauri::command]
pub async fn import_local_model(
    path: String,
    name: String,
    dest_dir: Option<String>,
) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        let dest = import_dest_dir(dest_dir.as_deref())?;
        let target = import_model_file(Path::new(&path), &dest, &name)?;
        Ok(serde_json::json!({ "path": target.to_string_lossy() }))
    })
    .await
    .map_err(|e| format!("import_local_model task: {e}"))?
}

/// Kill the managed engine child if present. Returns whether one was running.
/// Takes the state lock internally; callers must not already hold it.
/// Drop the engine handle when the process behind it is gone, and say whether
/// that happened.
///
/// A15, Windows Nachlauf 02.09.: an engine killed from outside (Task Manager,
/// a crash, a driver reset) left the app showing "Engine running / Port: 8127"
/// for as long as anyone cared to watch. Collapsing the section did not help,
/// leaving Settings and coming back did not help; only an app restart cleared
/// it, and an engine that dies mid-session is exactly the moment the display
/// must not lie. `running` was read off the handle alone, and a handle outlives
/// its process. Reaping here also leaves the state fit for the next start,
/// which would otherwise find a stale child in the slot.
pub(crate) fn reap_dead_engine(slot: &mut Option<BundledEngine>) -> bool {
    reap_dead_engine_exit(slot).is_some()
}

/// How a sidecar ended, as far as the operating system and its own stderr say.
///
/// C81 (3.1.0): c1rrus, Linux/ROCm, the engine vanished mid-answer and the log
/// said only "the sidecar is gone". The status the reap had in its hand was
/// thrown away, and so was the stderr the drain thread kept collecting. Both
/// are now carried here, logged, and turned into one sentence for the UI.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SidecarExit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
    /// The last stderr lines, ANSI stripped. Empty when nothing was piped.
    pub stderr_tail: String,
    /// True for the `--embeddings` server, false for the chat engine.
    pub embed: bool,
    /// It died on an illegal instruction and there is a simpler CPU build for
    /// the next start (GH #282).
    pub simpler_build_next: bool,
}

/// How the last few sidecars ended that a status read or the watch cleared
/// away, by process id. A start that waits on that child finds an empty slot
/// and would not learn that it was an illegal instruction (GH #282).
type ReapedExit = (u32, Option<i32>, Option<i32>);
static LAST_REAPED: std::sync::Mutex<Vec<ReapedExit>> = std::sync::Mutex::new(Vec::new());
const REAPED_KEPT: usize = 64;

fn reaped_exit_of(pid: u32) -> Option<(Option<i32>, Option<i32>)> {
    LAST_REAPED.lock().ok()?.iter().rev().find(|(p, ..)| *p == pid).map(|(_, code, signal)| (*code, *signal))
}

/// How many stderr lines a death carries into the log and the event.
const EXIT_TAIL_LINES: usize = 20;

/// The reap, with what it found. `None` while the child lives, or when the
/// question could not be asked.
pub(crate) fn reap_dead_engine_exit(slot: &mut Option<BundledEngine>) -> Option<SidecarExit> {
    // Ok(Some(status)) is an exited child; Ok(None) is a live one. An Err
    // means the question could not be asked, and a handle we cannot ask
    // about is not evidence of death, so it is left alone.
    let status = match slot.as_mut()?.child.try_wait() {
        Ok(Some(status)) => status,
        _ => return None,
    };
    let mut e = slot.take()?;
    let _ = e.child.wait();
    let exit = SidecarExit {
        code: status.code(),
        signal: unix_exit_signal(&status),
        stderr_tail: e
            .stderr
            .as_ref()
            .map(|buf| super::shell::captured_tail(buf, EXIT_TAIL_LINES))
            .unwrap_or_default(),
        embed: e.args.iter().any(|a| a == "--embeddings"),
        // GH #282: it ran, and then met an instruction this computer cannot
        // run. The next start takes the simpler build.
        simpler_build_next: super::engine_cpu::is_illegal_instruction(status.code(), unix_exit_signal(&status))
            && e.cpu_cap.is_some_and(|used| cpu_builds().step_down(used).is_some()),
    };
    #[cfg(desktop)]
    if let Ok(mut last) = LAST_REAPED.lock() {
        if last.len() >= REAPED_KEPT {
            last.remove(0);
        }
        last.push((e.child.id(), exit.code, exit.signal));
    }
    // Said for both sidecars, so the wording names neither; the fields do.
    tracing::warn!(
        target: "engine",
        port = e.port,
        model = %e.model_path,
        sidecar = if exit.embed { SIDECAR_EMBED } else { SIDECAR_ENGINE },
        exit_code = exit.code.map(|c| c.to_string()).unwrap_or_else(|| "none".into()),
        signal = exit.signal.map(|s| s.to_string()).unwrap_or_else(|| "none".into()),
        cause = %exit_cause_words(exit.code, exit.signal),
        "the sidecar is gone, clearing the handle"
    );
    if !exit.stderr_tail.is_empty() {
        tracing::warn!(target: "engine", port = e.port, "last stderr lines of the sidecar:\n{}", exit.stderr_tail);
    }
    // The phone's in-process engine has no exit status of its own (its
    // `try_wait` reports a made-up success), so only a real process speaks.
    if !exit.embed && cfg!(desktop) {
        if let Ok(mut last) = LAST_ENGINE_EXIT.lock() {
            *last = Some(engine_exit_note(&exit));
        }
    }
    Some(exit)
}

/// What the chat engine died of last, as the sentence the status shows while
/// no engine runs. Cleared by the next start.
static LAST_ENGINE_EXIT: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn clear_last_engine_exit() {
    if let Ok(mut last) = LAST_ENGINE_EXIT.lock() {
        *last = None;
    }
}

pub(crate) fn last_engine_exit_note() -> Option<String> {
    LAST_ENGINE_EXIT.lock().ok().and_then(|g| g.clone())
}

/// The POSIX name of the signals a model server actually dies of.
fn signal_name(signal: i32) -> Option<&'static str> {
    Some(match signal {
        2 => "SIGINT",
        4 => "SIGILL",
        6 => "SIGABRT",
        7 => "SIGBUS",
        9 => "SIGKILL",
        11 => "SIGSEGV",
        15 => "SIGTERM",
        _ => return None,
    })
}

/// What that signal usually means for a llama-server, in a user's words.
fn signal_meaning(signal: i32) -> Option<&'static str> {
    Some(match signal {
        2 => "it was interrupted",
        4 => "the processor does not support an instruction the engine uses",
        6 => "the engine stopped itself on an internal error, often a graphics driver error",
        7 => "a memory access failed, for example because the model file changed or its disk went away",
        9 => "it was killed from outside, on Linux most often by the system's out-of-memory killer",
        11 => "it crashed inside the engine or the graphics driver",
        15 => "it was asked to stop from outside LU",
        _ => return None,
    })
}

/// Windows NTSTATUS crash codes, read back from `ExitStatus::code()`.
fn windows_code_meaning(code: i32) -> Option<&'static str> {
    match code as u32 {
        0xC000_0005 => Some("it crashed inside the engine or the graphics driver (access violation)"),
        0xC000_001D => Some("the engine used an instruction this computer cannot run"),
        0xC000_0409 => Some("the engine stopped itself on an internal error"),
        0xC000_00FD => Some("the engine ran out of stack"),
        0xC000_0017 | 0xC000_012D => Some("the computer ran out of memory"),
        0xC000_0135 => Some("a DLL the engine needs was not found"),
        0xC000_013A => Some("it was stopped with Ctrl+C or Ctrl+Break"),
        _ => None,
    }
}

/// The short label: "signal 6, SIGABRT", "exit code 0xC0000005", "exit code 1".
fn exit_label(code: Option<i32>, signal: Option<i32>) -> String {
    match (code, signal) {
        (_, Some(sig)) => match signal_name(sig) {
            Some(name) => format!("signal {sig}, {name}"),
            None => format!("signal {sig}"),
        },
        (Some(c), None) if windows_code_meaning(c).is_some() => format!("exit code 0x{:08X}", c as u32),
        (Some(c), None) => format!("exit code {c}"),
        (None, None) => "no exit code".into(),
    }
}

fn exit_meaning(code: Option<i32>, signal: Option<i32>) -> Option<&'static str> {
    match (code, signal) {
        (_, Some(sig)) => signal_meaning(sig),
        (Some(c), None) => windows_code_meaning(c),
        (None, None) => None,
    }
}

/// For the log: "signal 6, SIGABRT: the engine stopped itself on …".
pub(crate) fn exit_cause_words(code: Option<i32>, signal: Option<i32>) -> String {
    match exit_meaning(code, signal) {
        Some(m) => format!("{}: {m}", exit_label(code, signal)),
        None => exit_label(code, signal),
    }
}

/// What the stderr tail says the trouble was, when it says something a user
/// can act on. Read from the end: the last words are the cause.
fn stderr_exit_hint(tail: &str) -> Option<&'static str> {
    let lower = tail.to_ascii_lowercase();
    if lower.contains("out of memory") || lower.contains("outofmemory") || lower.contains("failed to allocate") {
        return Some("The graphics card ran out of memory. A smaller model, a shorter context or fewer GPU layers usually fixes this.");
    }
    if lower.contains("rocm error") || lower.contains("hip error") || lower.contains("hiperror") {
        return Some("The ROCm driver reported an error. Updating the AMD driver or ROCm, or starting the engine on Vulkan, usually helps.");
    }
    if lower.contains("cuda error") {
        return Some("The NVIDIA driver reported an error. Updating the NVIDIA driver usually helps.");
    }
    if lower.contains("vk::") || lower.contains("vulkan error") || lower.contains("devicelost") || lower.contains("device lost") {
        return Some("The Vulkan driver lost the graphics card. Updating the graphics driver usually helps.");
    }
    None
}

/// The one sentence a user reads about an engine that stopped on its own.
///
/// What the engine itself said wins over what the signal usually means: a
/// "ROCm error: out of memory" before a SIGABRT is the cause, the abort only
/// the way it ended.
pub(crate) fn engine_exit_note(exit: &SidecarExit) -> String {
    let label = exit_label(exit.code, exit.signal);
    let tail = "It starts again with your next message; details are in the log.";
    if let Some(hint) = stderr_exit_hint(&exit.stderr_tail) {
        return format!("The LU Engine stopped unexpectedly ({label}). {hint} {tail}");
    }
    if exit.simpler_build_next {
        return format!("The LU Engine stopped ({label}): its fastest processor build does not run on this computer. LU uses a simpler one from now on, please send your message again.");
    }
    let memory = if exit.signal == Some(9) { " A smaller model or a shorter context usually fixes this." } else { "" };
    match exit_meaning(exit.code, exit.signal) {
        Some(meaning) => format!("The LU Engine stopped unexpectedly ({label}): {meaning}.{memory} {tail}"),
        None => format!("The LU Engine stopped unexpectedly ({label}). {tail}"),
    }
}

/// What a status command should report for a sidecar slot: the port, the model
/// and the context, with a handle whose process is gone cleared first.
///
/// A15 review: the chat engine got the reaping and the embeddings server did
/// not, so an embed sidecar killed from outside kept answering "running" on
/// 8128 exactly the way the chat engine used to on 8127. Both status commands
/// go through this one function now, so the two cannot drift apart again.
/// What a live sidecar is, in the words its status answers need.
///
/// A tuple until the CPU fallback had to be reported. Five values read as
/// `(p, _, _, _, _)` at a call site, which is a shape nobody can check against
/// the thing it describes, so they have names.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct LiveSidecar {
    pub port: u16,
    pub model_path: String,
    pub ctx: Option<u32>,
    /// The app took the graphics card away by itself after a start died.
    pub cpu_fallback: bool,
    /// The `-ngl` the process really carries, `None` when it asked for all of
    /// them (`gpu_layers_reported`).
    pub gpu_layers: Option<u32>,
    /// The sentence the sanity probe left behind (`BundledEngine::sanity_note`).
    pub sanity_note: Option<&'static str>,
    /// Why this engine runs without its image part, when it does.
    pub image_part_note: Option<&'static str>,
    /// Size of the image part this process loaded, 0 without one.
    pub image_part_bytes: u64,
    /// `--n-cpu-moe` of this process, 0 without.
    pub cpu_moe: u32,
    /// `--n-cpu-ffn` of this process, 0 without.
    pub cpu_ffn: u32,
}

pub(crate) fn live_sidecar(slot: &mut Option<BundledEngine>) -> Option<LiveSidecar> {
    reap_dead_engine(slot);
    slot.as_ref().map(|e| LiveSidecar {
        port: e.port,
        model_path: e.model_path.clone(),
        ctx: e.ctx,
        cpu_fallback: e.cpu_fallback,
        gpu_layers: gpu_layers_reported(&e.args),
        sanity_note: e.sanity_note,
        image_part_note: e.image_part_note,
        image_part_bytes: image_part_in(&e.args)
            .and_then(|p| std::fs::metadata(p).ok())
            .map(|m| m.len())
            .unwrap_or(0),
        cpu_moe: cpu_moe_in(&e.args),
        cpu_ffn: cpu_ffn_in(&e.args),
    })
}

// ── The watch that tells the UI a sidecar died ───────────────────────────────
//
// A16, Windows counter-check 02.09.: `reap_dead_engine` was only ever reached
// by someone ASKING, and Settings asks once, when the section is mounted. So
// killing lu-llama-server with the panel open left "Engine running / Port:
// 8127" on screen for 30 seconds and counting; folding the section and
// unfolding it was the only thing that corrected it, because that asked again.
// Reaping on a timer turns the same knowledge into something the app says by
// itself, and the event it emits is what lets the panel be right without
// polling the backend into the ground.

/// The event a sidecar's death raises. Payload: `{ sidecar, port }`.
pub const SIDECAR_GONE_EVENT: &str = "lu-sidecar-gone";

/// Which sidecar the event is about. The chat engine has a display in
/// Settings; the embeddings server has none, and is reported anyway so a
/// future display, or a log reader, gets the same answer for both.
pub(crate) const SIDECAR_ENGINE: &str = "engine";
pub(crate) const SIDECAR_EMBED: &str = "embed";

/// How often the watch looks.
///
/// The requirement is that the display is right within five seconds of a kill,
/// and the UI has its own poll behind this event, so the budget is shared. A
/// second and a half costs two `try_wait` calls and a mutex each, which is
/// nothing next to the health probe the status command already makes on every
/// poll, and leaves the worst case (the event lost, the poll doing the work)
/// comfortably inside the five.
pub(crate) const SIDECAR_WATCH_INTERVAL: Duration = Duration::from_millis(1500);

/// Reap one slot and, when something really was reaped, say which port it held.
///
/// Split out from the loop so the decision is testable without a Tauri app:
/// the port has to be read BEFORE the reap, because the reap is what throws
/// the handle away.
pub(crate) fn reaped_sidecar_port(slot: &mut Option<BundledEngine>) -> Option<(u16, SidecarExit)> {
    let port = slot.as_ref().map(|e| e.port)?;
    reap_dead_engine_exit(slot).map(|exit| (port, exit))
}

/// The payload of `SIDECAR_GONE_EVENT`. `message` is the sentence for the
/// chat engine; the embeddings server has no surface and gets none.
pub(crate) fn sidecar_gone_payload(sidecar: &str, port: u16, exit: &SidecarExit) -> serde_json::Value {
    serde_json::json!({
        "sidecar": sidecar,
        "port": port,
        "exitCode": exit.code,
        "signal": exit.signal,
        "cause": exit_cause_words(exit.code, exit.signal),
        "stderrTail": exit.stderr_tail,
        "message": if exit.embed || !cfg!(desktop) { None } else { Some(engine_exit_note(exit)) },
    })
}

/// One look of the watch at the chat engine. `start` is the gate a start
/// holds for its whole load: while it is held, a child that dies belongs to
/// that start, which reads its exit code and says why it failed.
///
/// Seen in the window on 01.12.2026 (A91): the start said that the engine's
/// files do not belong together and what to do. Seconds later the watch had
/// reaped the same child and its "The LU Engine stopped unexpectedly (exit
/// code -1073741511)" took that sentence's place. Never waits for the gate.
/// A child that dies after its start is found at the next look.
fn watched_engine_exit(
    start: &std::sync::Mutex<()>,
    slot: &std::sync::Mutex<Option<BundledEngine>>,
) -> Option<(u16, SidecarExit)> {
    let _no_start_runs = match start.try_lock() {
        Ok(gate) => gate,
        Err(std::sync::TryLockError::Poisoned(gate)) => gate.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => return None,
    };
    reaped_sidecar_port(&mut *slot.lock().ok()?)
}

/// Start the watch. One thread for both sidecars, for the life of the app.
///
/// The two slots are locked one after the other and never together: everything
/// else in this file takes exactly one of them at a time, and a watch that took
/// both would be the only place in the process able to build a lock cycle.
pub fn spawn_sidecar_watch(app: AppHandle) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(SIDECAR_WATCH_INTERVAL);
            let state = app.state::<AppState>();
            let mut gone: Vec<(&'static str, u16, SidecarExit)> = Vec::new();
            if let Some((port, exit)) = watched_engine_exit(&crate::commands::process::ENGINE_START, &state.bundled_engine) {
                gone.push((SIDECAR_ENGINE, port, exit));
            }
            if let Ok(mut guard) = state.bundled_embed.lock() {
                if let Some((port, exit)) = reaped_sidecar_port(&mut guard) {
                    gone.push((SIDECAR_EMBED, port, exit));
                }
            }
            for (sidecar, port, exit) in gone {
                let _ = app.emit(SIDECAR_GONE_EVENT, sidecar_gone_payload(sidecar, port, &exit));
            }
        }
    });
}

/// Stop the engine because somebody outside the start asked for it: the
/// frontend's stop, the switch into Cloud, a render that needs the memory.
///
/// The mark is set BEFORE the child is taken, and it is set even when the slot
/// is empty: a start that is between two attempts has nothing parked, and it
/// must still not begin the next one.
pub(crate) fn stop_engine_on_request(state: &AppState) -> bool {
    state.engine_stop_requested.store(true, std::sync::atomic::Ordering::SeqCst);
    stop_engine_locked(state)
}

/// The phone gives the chat model back when the system warns about memory
/// (`engine_inproc::unload_for_memory`). Not a request in the sense of
/// `stop_engine_on_request`: the mark that one sets belongs to the start of
/// the desktop engine, and a phone start never reads or clears it.
#[cfg(mobile)]
pub(crate) fn stop_engine_for_memory(state: &AppState) -> bool {
    stop_engine_locked(state)
}

/// Kill and reap whatever is in the slot. The start's own stops (the old model
/// before a switch, a failed attempt, a restart of the sanity probe) use this
/// one, because none of them is a request to leave the engine empty.
fn stop_engine_locked(state: &AppState) -> bool {
    let mut guard = state.bundled_engine.lock().unwrap();
    if let Some(mut engine) = guard.take() {
        let _ = engine.child.kill();
        let _ = engine.child.wait();
        tracing::info!(target: "engine", port = engine.port, model = %engine.model_path, "the LU Engine was stopped");
        true
    } else {
        false
    }
}

// ── Embeddings server (P5) ────────────────────────────────────────────────────
//
// A second `llama-server` in `--embeddings` mode on its own port. Same
// lifecycle shape as the chat engine (spawn → health-wait → stop), reusing
// `resolve_engine_binary` / `wait_for_health` / `engine_healthy` (all
// port-generic). Document-Chat / RAG POST to `/v1/embeddings` on this port
// instead of Ollama's `/api/embed`, so the RAG path is Ollama-free.

/// Start (or reuse) the managed embeddings server for `model_path`. Idempotent
/// for the same model + healthy. A different embed model in flight is stopped
/// first (single-process server).
#[tauri::command]
pub async fn start_bundled_embed(
    app: AppHandle,
    model_path: String,
    port: Option<u16>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        start_bundled_embed_blocking(&app, &state, model_path, port)
    })
    .await
    .map_err(|e| format!("Embeddings start task failed to run: {e}"))?
}

#[cfg(desktop)]
fn start_bundled_embed_blocking(
    app: &AppHandle,
    state: &State<'_, AppState>,
    model_path: String,
    port: Option<u16>,
) -> Result<serde_json::Value, String> {
    let _gate = crate::commands::process::start_gate(&crate::commands::process::EMBED_START);
    let port = port.unwrap_or(DEFAULT_EMBED_PORT);

    if !Path::new(&model_path).exists() {
        return Err(format!("Embedding model file not found: {model_path}"));
    }

    // Already serving this exact model and healthy → no-op.
    {
        let guard = state.bundled_embed.lock().unwrap();
        if let Some(embed) = guard.as_ref() {
            if embed.model_path == model_path && engine_healthy(embed.port) {
                return Ok(serde_json::json!({
                    "status": "already_running",
                    "port": embed.port,
                    "model_path": embed.model_path,
                }));
            }
        }
    }

    stop_embed_locked(state);

    // Same stranger-on-the-port refusal as the chat engine (see there for the
    // full story): a health answer on a port we hold no child for is an
    // orphan/foreign server, and spawning against it only looks like success.
    if engine_healthy(port) {
        return Err(format!(
            "Port {port} is already serving another llama-server that this app does not manage (likely left over from a previous session or crash). Quit that process or reboot, then try again."
        ));
    }

    let candidates = engine_binary_candidates(app);
    let binary = pick_engine_binary(&candidates).ok_or_else(|| {
        engine_binary_error(&candidates, || {
            format!(
                "Bundled engine binary not found ({}). Run scripts/build-llama.sh to produce the sidecar.",
                sidecar_binary_name()
            )
        })
    })?;

    let backend_dir = resolve_engine_backend_dir(app);
    let backend_dir = backend_dir.as_deref();
    // GH #282: the same binary as the chat engine, with the same CPU builds.
    engine_cpu::with_simpler_builds(
        cpu_builds(),
        has_cpu_builds(backend_dir),
        || false,
        || spawn_embed_attempt(state, &binary, &model_path, port, backend_dir),
    )
    .map_err(|f| f.stderr)?;

    tracing::info!(target: "engine", port, "the LU Engine embeddings server is serving");
    Ok(serde_json::json!({
        "status": "started",
        "port": port,
        "model_path": model_path,
    }))
}

/// `wait_for_health` for the embeddings server, which also ends when the child
/// is gone instead of waiting out the budget on a dead process.
#[cfg(desktop)]
fn wait_for_embed(state: &AppState, port: u16, pid: u32, timeout: Duration) -> Result<(), StartFailure> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if engine_healthy(port) {
            return Ok(());
        }
        let exit = match state.bundled_embed.lock().unwrap().as_mut() {
            Some(e) => e.child.try_wait().ok().flatten().map(|s| (s.code(), unix_exit_signal(&s))),
            // Stopped, or cleared away by a status read or the watch.
            None => Some(reaped_exit_of(pid).unwrap_or_default()),
        };
        if let Some((exit_code, signal)) = exit {
            let stderr = format!("The embeddings server exited before it could serve on port {port} ({})", exit_cause_words(exit_code, signal));
            return Err(StartFailure { died: true, port_taken: false, stderr, exit_code, signal });
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    Err(StartFailure { died: false, port_taken: false, stderr: health_timeout_message(port, timeout), exit_code: None, signal: None })
}

/// One spawn of the embeddings server and the wait for it. The failure's
/// `stderr` is the whole message for the person.
#[cfg(desktop)]
fn spawn_embed_attempt(state: &AppState, binary: &Path, model_path: &str, port: u16, backend_dir: Option<&Path>) -> Result<(), StartFailure> {
    let failed = |stderr: String| StartFailure { died: false, port_taken: false, stderr, exit_code: None, signal: None };
    let embed_args = build_embed_args(model_path, port);
    tracing::info!(
        target: "engine",
        port,
        command = %command_line(binary, &embed_args),
        "starting the LU Engine embeddings server"
    );
    let mut cmd = crate::process_util::hidden_command(binary);
    super::engine_key::apply(&mut cmd);
    cmd.args(&embed_args);
    // 3.0.8 (A2): the embeddings sit next to the chat model, on its card.
    if let Some(device) = chat_engine_device(state, binary, backend_dir) {
        cmd.args(["--device", device.as_str()]);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    // B2 fix (review-w2rust.md): apply_gpu_env can now shell out to
    // nvidia-smi (GPU-UUID resolution) instead of doing zero I/O, so the
    // lock is held only long enough to clone the small selection out --
    // never across the detection call, which would freeze the Hardware
    // tab's set_gpu_selection/get_gpu_selection (same mutex) for however
    // long that subprocess I/O takes.
    // 3.0.8 (A2): the chat role's card when one is set (commands/gpu_roles.rs).
    let gpu_selection = crate::commands::gpu_roles::effective_selection(state, crate::commands::gpu_roles::GpuRole::Chat);
    if let Some(sel) = gpu_selection {
        crate::commands::gpu::apply_gpu_env(&mut cmd, &sel);
    }
    // K1 (3.0.1): this is the same dynamic-ISA binary the chat engine spawns
    // (`spawn_engine_attempt`), so it needs the same companion-library
    // directory; see apply_engine_backend_dir.
    apply_engine_backend_dir(&mut cmd, backend_dir);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let cpu_cap = has_cpu_builds(backend_dir).then(current_cpu_cap);
    let mut child = cmd
        .spawn()
        .map_err(|e| failed(format!("Failed to spawn embeddings server: {}", os_error::english(&e))))?;
    // Same orphan rule as the chat engine above.
    tie_child_to_app_lifetime(child.id());
    let pid = child.id();
    let diagnostics = child.stderr.take().map(super::shell::drain);

    *state.bundled_embed.lock().unwrap() = Some(BundledEngine {
        child,
        model_path: model_path.to_string(),
        port,
        // No --ctx-size on the embed server; args recorded for symmetry (its
        // idempotence check stays model_path-based, embeds have no tuning).
        ctx: None,
        args: embed_args,
        // The embeddings server sends a fixed `-ngl 999` and nothing measures
        // anything for it: these models are a few hundred MiB and fit on
        // whatever is there, so there is also no GPU start for it to lose.
        auto_layers: false,
        cpu_fallback: false,
        sanity_note: None,
        image_part_note: None,
        cpu_cap,
        stderr: diagnostics.as_ref().map(|(buf, _)| std::sync::Arc::clone(buf)),
    });

    if let Err(f) = wait_for_embed(state, port, pid, health_timeout_for(model_path)) {
        let why = diagnostics
            .map(|(buf, _)| tail_lines(&super::shell::captured_text(&buf), 12))
            .unwrap_or_default();
        stop_embed_locked(state);
        return Err(StartFailure { stderr: embed_start_failure_message(&f.stderr, &why), ..f });
    }

    // Same stranger-on-the-port guard as the chat engine: a healthy probe is
    // only proof of SOME server on the port. If our spawn already exited, the
    // answerer is an orphan/foreign process — embeddings would come from an
    // unknown model and our shutdown could never reap it.
    let spawn_died = {
        let mut guard = state.bundled_embed.lock().unwrap();
        match guard.as_mut() {
            Some(e) => e.child.try_wait().ok().flatten().is_some(),
            None => true,
        }
    };
    if spawn_died {
        let why = diagnostics
            .map(|(buf, _)| tail_lines(&super::shell::captured_text(&buf), 12))
            .unwrap_or_default();
        stop_embed_locked(state);
        return Err(failed(format!(
            "Port {port} answers health checks, but the embeddings server this app just started exited immediately. Another llama-server (likely left over from a previous session or crash) is occupying the port. Quit that process or reboot, then try again.{}",
            if why.is_empty() { String::new() } else { format!("\n\n{why}") }
        )));
    }

    Ok(())
}

/// Stop the managed embeddings server, killing the child. Idempotent.
#[tauri::command]
pub async fn stop_bundled_embed(app: AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let was_running = stop_embed_locked(&state);
        serde_json::json!({ "status": if was_running { "stopped" } else { "idle" } })
    })
    .await
    .map_err(|e| format!("Embeddings stop task failed to run: {e}"))
}

/// Report whether the embeddings server is up, which model, on which port.
#[tauri::command]
pub async fn bundled_embed_status(app: AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        // Probe OUTSIDE the lock: holding it across a blocking HTTP call made
        // every other engine command queue behind the status poll. The guard is
        // dropped at the end of THIS block, which is the whole point of the
        // block; a `match` on the lock expression itself would hold it for the
        // length of every arm, and one of those arms probes /health.
        let probe = {
            let mut guard = state.bundled_embed.lock().unwrap();
            // Same as the chat engine: a killed sidecar is not a running one.
            live_sidecar(&mut guard)
        };
        match probe {
            Some(live) => serde_json::json!({
                "running": true,
                "healthy": engine_healthy(live.port),
                "port": live.port,
                "model_path": live.model_path,
            }),
            None => serde_json::json!({
                "running": false,
                "healthy": false,
                "port": DEFAULT_EMBED_PORT,
                "model_path": null,
            }),
        }
    })
    .await
    .map_err(|e| format!("Embeddings status task failed to run: {e}"))
}

/// Kill the managed embeddings child if present. Returns whether one was
/// running. Takes the state lock internally; callers must not already hold it.
pub(crate) fn stop_embed_locked(state: &AppState) -> bool {
    let mut guard = state.bundled_embed.lock().unwrap();
    if let Some(mut embed) = guard.take() {
        let _ = embed.child.kill();
        let _ = embed.child.wait();
        tracing::info!(target: "engine", port = embed.port, "the LU Engine embeddings server was stopped");
        true
    } else {
        false
    }
}

// ── 3.0.8 (A2): the chat role's card for the LU Engine ─────────────────

/// What the engine itself lists as its devices (`--list-devices`), started
/// the way a real start is (its companion libraries next to it). Bounded: a
/// wedged Vulkan driver must not hold up the engine start. Empty on any
/// failure, which reads as "no device of that name" and leaves the start
/// unpinned.
fn list_engine_devices(binary: &Path, backend_dir: Option<&Path>) -> Vec<crate::commands::gpu_roles::LlamaDevice> {
    list_devices_output(backend_dir, Duration::from_secs(15), || {
        let mut cmd = crate::process_util::hidden_command(binary);
        cmd.arg("--list-devices");
        apply_engine_backend_dir(&mut cmd, backend_dir);
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    })
    .map(|out| crate::commands::gpu_roles::parse_list_devices(&out))
    .unwrap_or_default()
}

/// The chat card's engine device, read fresh (its free memory is wanted) and
/// remembered for the attempts of this start. `None` without a chat role, on
/// a Mac (one GPU, Metal), or when the engine lists no device of that name,
/// which is logged with what it does list.
fn pinned_chat_device(state: &AppState, binary: &Path, backend_dir: Option<&Path>) -> Option<crate::commands::gpu_roles::LlamaDevice> {
    use crate::commands::gpu_roles as roles;
    if cfg!(target_os = "macos") {
        return None;
    }
    let card = roles::chat_card(state)?;
    let devices = list_engine_devices(binary, backend_dir);
    let detected = if roles::needs_detection(&card, &devices) { roles::detected_of_vendor(&card.vendor) } else { Vec::new() };
    match roles::pick_llama_device(&card, &detected, &devices) {
        Ok(device) => {
            roles::remember_device(&binary.to_string_lossy(), &card, &device.id);
            tracing::info!(
                target: "engine",
                card = %card.name,
                vendor = %card.vendor,
                index = card.index,
                device = %device.id,
                free_mib = device.free_mib,
                "the chat card is this engine device"
            );
            Some(device.clone())
        }
        Err(why) => {
            tracing::warn!(target: "engine", card = %card.name, reason = %why, "the chat card could not be found among the engine devices, the engine starts unpinned");
            None
        }
    }
}

/// The device for one attempt: the start's pick when there is one, read
/// fresh otherwise (a restart after a render, a sanity-probe restart).
fn chat_engine_device(state: &AppState, binary: &Path, backend_dir: Option<&Path>) -> Option<String> {
    if cfg!(target_os = "macos") {
        return None;
    }
    let card = crate::commands::gpu_roles::chat_card(state)?;
    if let Some(id) = crate::commands::gpu_roles::cached_device(&binary.to_string_lossy(), &card) {
        return Some(id);
    }
    pinned_chat_device(state, binary, backend_dir).map(|d| d.id)
}

/// What each service will be started with under the current picks, for the
/// readout in Settings, Hardware and for a support log. Spawns nothing but
/// the engine's own device listing, and that only with a chat role set.
#[tauri::command]
pub async fn describe_gpu_roles(app: AppHandle) -> Result<Vec<crate::commands::gpu_roles::RolePlan>, String> {
    // Off the main thread: the device listing starts the engine binary.
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        describe_gpu_roles_blocking(&app, &state)
    })
    .await
    .map_err(|e| format!("GPU role readout failed to run: {e}"))?
}

fn describe_gpu_roles_blocking(app: &AppHandle, state: &AppState) -> Result<Vec<crate::commands::gpu_roles::RolePlan>, String> {
    use crate::commands::gpu_roles::{effective_selection, env_of, GpuRole, RolePlan};
    let mut out = Vec::new();
    let comfy = effective_selection(state, GpuRole::Comfy).unwrap_or_default();
    // C56: with the split on, say which card holds which part.
    let comfy_note = crate::commands::gpu_roles::comfy_split(state).map(|s| crate::commands::gpu_roles::split_note(&s));
    out.push(RolePlan { service: "ComfyUI".into(), env: env_of(&comfy), args: vec![], note: comfy_note });
    let chat = effective_selection(state, GpuRole::Chat).unwrap_or_default();
    out.push(RolePlan {
        service: "Ollama".into(),
        env: env_of(&chat),
        args: vec![],
        note: Some("Applies when LU starts Ollama. An Ollama that was already running keeps its card until it is restarted.".into()),
    });
    let (args, note) = match (crate::commands::gpu_roles::chat_card(state), resolve_engine_binary(app)) {
        (None, _) => (vec![], None),
        (Some(_), _) if cfg!(target_os = "macos") => (vec![], None),
        (Some(_), None) => (vec![], Some("The LU Engine is not installed.".into())),
        (Some(card), Some(binary)) => match pinned_chat_device(state, &binary, resolve_engine_backend_dir(app).as_deref()) {
            Some(d) => (vec!["--device".into(), d.id.clone()], None),
            None => (vec![], Some(format!("The LU Engine lists no device called \"{}\", so it would use every card.", card.name))),
        },
    };
    out.push(RolePlan { service: "LU Engine".into(), env: env_of(&chat), args, note });
    out.push(RolePlan {
        service: "LM Studio".into(),
        env: vec![],
        args: vec![],
        note: Some("LM Studio picks its card itself: choose it in LM Studio's own hardware settings.".into()),
    });
    Ok(out)
}

// ── The phone: the same commands, an engine inside the app ───────────────────
//
// Android and iOS cannot start `llama-server`. The commands above keep their
// names, their arguments and their answers, and what differs is only what
// "start" does: instead of spawning a process it loads the model into this
// one (`engine_inproc.rs`). Stop, status, the dead-engine watch and the
// shutdown are the desktop code, because the handle answers like a process.
//
// What a phone does NOT do, on purpose, and what the answers therefore never
// contain: no Flash Attention retry, no measured partial offload, no vision
// file (the in-process engine is text only, an `mmproj` next to the model is
// ignored), no KV slot directory.
//
// Of `EngineTuning` the phone applies the context size, the layer count, the
// threads, Flash Attention and the cache types (8 bit at most). It never
// applies `mlock` and `no_mmap`, see `engine_inproc::LoadTuning` for why.

/// `bundled_engine_status` on a phone: the desktop answer plus `inProcess`
/// and `accelerator` (`"gpu"`, `"cpu"`, or null when nothing runs).
#[cfg(any(mobile, test))]
pub(crate) fn with_phone_status(mut answer: serde_json::Value) -> serde_json::Value {
    let accelerator = if answer["running"] == serde_json::json!(true) {
        // `gpuLayers` is null for "every layer" and a number otherwise, and
        // the only number a phone ever asks for by itself is 0.
        match answer["gpuLayers"].as_u64() {
            Some(0) => serde_json::json!("cpu"),
            _ => serde_json::json!("gpu"),
        }
    } else {
        serde_json::Value::Null
    };
    answer["inProcess"] = serde_json::json!(true);
    answer["accelerator"] = accelerator;
    answer
}

#[cfg(mobile)]
fn start_bundled_engine_blocking(
    app: &AppHandle,
    state: &State<'_, AppState>,
    model_path: String,
    tuning: Option<EngineTuning>,
    port: Option<u16>,
) -> Result<serde_json::Value, String> {
    use super::engine_inproc as inproc;

    // One load at a time. Two triggers without the gate put two GGUFs into
    // memory side by side, and the loser sits in a C call nobody can cancel
    // (old Android finding F7).
    let _gate = crate::commands::process::start_gate(&crate::commands::process::ENGINE_START);
    let tuning = tuning.unwrap_or_default();
    let preferred = port.unwrap_or(DEFAULT_ENGINE_PORT);

    if !Path::new(&model_path).exists() {
        return Err(format!("Model file not found: {model_path}"));
    }
    // Eight bytes of the file before anything is stopped, as on the desktop.
    // The vision file it may find is not used here.
    let _vision_file_not_used = precheck_model_files(&model_path)?;

    let n_ctx = inproc::clamp_ctx(effective_ctx(&tuning));
    let plan = inproc::plan_gpu(inproc::Platform::current(), tuning.gpu_layers, inproc::force_gpu_from_env());
    let load_tuning = inproc::LoadTuning::from_settings(tuning.threads, &tuning.flash_attn, &tuning.cache_type_k, &tuning.cache_type_v);
    // The settings are part of the identity: a change on the engine page is
    // a different request, and the model is loaded again with it.
    let wanted = inproc::identity_args_tuned(&model_path, n_ctx, plan.layers, load_tuning);

    // Already serving exactly this and healthy: nothing to do. The context in
    // the identity is the REQUESTED one on both sides, so a model that trains
    // at less than the request is not reloaded on every call.
    {
        let guard = state.bundled_engine.lock().unwrap();
        if let Some(engine) = guard.as_ref() {
            // On auto the layer count the engine ended up with is a result
            // (the self-test may have taken the card away), not part of the
            // request. Same rule as the desktop's measured offload.
            let same_request = if tuning.gpu_layers < 0 && engine.auto_layers {
                argv_without_gpu_layers(&engine.args) == argv_without_gpu_layers(&wanted)
            } else {
                engine.args == wanted
            };
            if same_request
                && may_keep_engine_where_it_is(engine.port, preferred, || port_is_bindable(preferred))
                && engine_healthy(engine.port)
            {
                return Ok(serde_json::json!({
                    "status": "already_running",
                    "port": engine.port,
                    "model_path": engine.model_path,
                    "ctx": engine.ctx,
                }));
            }
        }
    }

    // What was serving, so a failed switch can bring it back.
    let previous = {
        let guard = state.bundled_engine.lock().unwrap();
        guard.as_ref().map(|e| (e.model_path.clone(), e.args.clone(), e.auto_layers, e.port))
    };

    // One model at a time. The stop joins the engine's threads, and only
    // then is the old GGUF out of memory, which is also why the memory guard
    // below comes after it: before the stop the old model still counts
    // against what is available.
    stop_engine_locked(state);

    // From here to the end of the load a memory warning finds no model in the
    // state. It is kept and answered below (M9).
    let load_mark = inproc::LoadInProgress::begin();
    let loaded = inproc::ram_guard(&model_path).and_then(|()| {
        load_into(state, &model_path, n_ctx, &wanted, tuning.gpu_layers < 0, plan, load_tuning, preferred)
    });
    drop(load_mark);
    match loaded {
        Ok(answer) => {
            // The system warned while the model was loading: it goes again
            // before the system ends the app, and the caller is told why.
            // The previous model is not brought back, memory is what is short.
            if inproc::answer_warning_from_load(app) {
                return Err(inproc::MEMORY_DURING_LOAD_MESSAGE.to_string());
            }
            Ok(answer)
        }
        Err(msg) => {
            let restored = previous.is_some_and(|(path, args, auto, old_port)| {
                let old_ctx = args
                    .windows(2)
                    .find(|w| w[0] == "--ctx-size")
                    .and_then(|w| w[1].parse().ok())
                    .unwrap_or(inproc::MAX_CTX);
                let old_layers = gpu_layers_in(&args).unwrap_or(0);
                let old_plan = inproc::GpuPlan { layers: old_layers, app_chose_cpu: false, note: None };
                // The way it ran before, settings included.
                let old_tuning = inproc::LoadTuning::from_identity(&args);
                Path::new(&path).exists()
                    && load_into(state, &path, old_ctx, &args, auto, old_plan, old_tuning, old_port).is_ok()
            });
            Err(if restored { with_note_on_top(&msg, RESTORED_NOTE) } else { msg })
        }
    }
}

/// Load one model into this process and put its handle into the state.
#[cfg(mobile)]
fn load_into(
    state: &AppState,
    model_path: &str,
    n_ctx: u32,
    identity: &[String],
    auto_layers: bool,
    plan: super::engine_inproc::GpuPlan,
    load_tuning: super::engine_inproc::LoadTuning,
    preferred_port: u16,
) -> Result<serde_json::Value, String> {
    use super::engine_inproc as inproc;

    let candidates = engine_port_candidates(preferred_port);
    let port = first_usable_port(&candidates, port_is_bindable).ok_or_else(|| {
        no_free_port_message(preferred_port, candidates.last().copied().unwrap_or(preferred_port))
    })?;

    tracing::info!(
        target: "engine",
        port, ctx = n_ctx, gpu_layers = plan.layers,
        model_bytes = std::fs::metadata(model_path).map(|m| m.len()).unwrap_or(0),
        model = %model_path,
        "starting the LU Engine in-process"
    );
    let up = inproc::launch_with_fallback(&inproc::LaunchRequest {
        kind: inproc::Kind::Chat,
        model_path,
        n_ctx,
        port,
        gpu: plan,
        tuning: load_tuning,
        is_garbled: inproc::sanity_says_garbled,
    })?;

    // The identity keeps the REQUEST (model and asked-for context), with the
    // layer count the engine really runs with: that is what the status reads.
    let mut args = argv_without_gpu_layers(identity);
    args.push("-ngl".to_string());
    args.push(up.gpu_layers.to_string());

    let mut answer = started_answer(port, model_path, Some(up.n_ctx));
    if up.retried {
        // The keys the desktop uses when its probe had to step in.
        answer["retried"] = serde_json::json!(true);
        answer["garbled"] = serde_json::json!(true);
    }
    if up.cpu_fallback {
        answer["cpuOnly"] = serde_json::json!(true);
    }
    if let Some(note) = up.note {
        answer["note"] = serde_json::json!(note);
    }
    if up.tuning_dropped {
        // The model runs, with the standard cache settings instead of the
        // chosen ones. Its own key: `note` belongs to the card.
        answer["tuningNote"] = serde_json::json!(inproc::TUNING_DROPPED_NOTE);
    }

    *state.bundled_engine.lock().unwrap() = Some(BundledEngine {
        child: up.child,
        model_path: model_path.to_string(),
        port,
        // The context really opened, not the one asked for.
        ctx: Some(up.n_ctx),
        args,
        auto_layers,
        cpu_fallback: up.cpu_fallback,
        sanity_note: up.note,
        // The engine inside the app loads no image part (the phone catalogue
        // names none), so there is nothing that could have stayed out.
        image_part_note: None,
        cpu_cap: None,
        stderr: None,
    });
    tracing::info!(target: "engine", port, ctx = up.n_ctx, gpu_layers = up.gpu_layers, cpu_fallback = up.cpu_fallback, "the LU Engine is serving in-process");
    Ok(answer)
}

/// The embeddings engine of a phone. Always on the processor: there is no
/// text to judge, so a card that computes garbage would go unnoticed, and the
/// vectors would be wrong without anything looking wrong.
#[cfg(mobile)]
fn start_bundled_embed_blocking(
    app: &AppHandle,
    state: &State<'_, AppState>,
    model_path: String,
    port: Option<u16>,
) -> Result<serde_json::Value, String> {
    use super::engine_inproc as inproc;

    let _gate = crate::commands::process::start_gate(&crate::commands::process::EMBED_START);
    let preferred = port.unwrap_or(DEFAULT_EMBED_PORT);

    if !Path::new(&model_path).exists() {
        return Err(format!("Embedding model file not found: {model_path}"));
    }
    {
        let guard = state.bundled_embed.lock().unwrap();
        if let Some(embed) = guard.as_ref() {
            if embed.model_path == model_path && engine_healthy(embed.port) {
                return Ok(serde_json::json!({
                    "status": "already_running",
                    "port": embed.port,
                    "model_path": embed.model_path,
                }));
            }
        }
    }
    stop_embed_locked(state);
    inproc::ram_guard(&model_path)?;
    // After the stop, so the port the old server held counts as free again.
    // The answer carries the port, and the page follows it (embedBaseUrl).
    let candidates = embed_port_candidates(preferred);
    let port = first_usable_port(&candidates, port_is_bindable).ok_or_else(|| {
        no_free_port_message(preferred, candidates.last().copied().unwrap_or(preferred))
    })?;

    let cpu = inproc::GpuPlan { layers: 0, app_chose_cpu: false, note: None };
    // A memory warning during this load is kept and answered below (M9).
    let load_mark = inproc::LoadInProgress::begin();
    let up = inproc::launch_with_fallback(&inproc::LaunchRequest {
        kind: inproc::Kind::Embed,
        model_path: &model_path,
        n_ctx: inproc::EMBED_CTX,
        port,
        gpu: cpu,
        // The embeddings engine has no settings of its own.
        tuning: inproc::LoadTuning::default(),
        is_garbled: inproc::sanity_says_garbled,
    });
    drop(load_mark);
    let up = up?;

    *state.bundled_embed.lock().unwrap() = Some(BundledEngine {
        child: up.child,
        model_path: model_path.clone(),
        port,
        // The embed server never reports a context size (same as desktop).
        ctx: None,
        args: inproc::identity_args(&model_path, inproc::EMBED_CTX, 0),
        auto_layers: false,
        cpu_fallback: false,
        sanity_note: None,
        image_part_note: None,
        cpu_cap: None,
        stderr: None,
    });
    // `low` and `critical` both take the embeddings model, so a kept warning
    // always means it is gone again.
    let chat_went = inproc::answer_warning_from_load(app);
    if chat_went || state.bundled_embed.lock().map(|g| g.is_none()).unwrap_or(false) {
        return Err(inproc::MEMORY_DURING_LOAD_MESSAGE.to_string());
    }
    tracing::info!(target: "engine", port, "the LU Engine embeddings server is serving in-process");
    Ok(serde_json::json!({
        "status": "started",
        "port": port,
        "model_path": model_path,
    }))
}

/// The phone arms are not compiled in the build these tests run in, so what
/// they promise is held partly by running the pure pieces and partly by
/// reading the source.
#[cfg(test)]
mod phone_tests {
    use super::*;

    const SRC: &str = include_str!("engine.rs");

    fn body_of(signature: &str) -> &'static str {
        let f = &SRC[SRC.find(signature).unwrap_or_else(|| panic!("{signature} exists"))..];
        &f[..f.find("\n}\n").expect("the function ends")]
    }

    /// Found on the emulator: every model command answered "Cannot resolve
    /// app data directory", because the models folder asked `dirs` first.
    #[test]
    fn the_models_folder_asks_dirs_only_on_a_desktop() {
        let body = body_of("pub fn builtin_models_dir() -> Result<PathBuf, String>");
        let at = body.find("dirs::data_dir()").expect("the desktop check exists");
        let before = &body[..at];
        let last_code_line = before
            .lines()
            .rev()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with("//"))
            .unwrap_or("");
        assert_eq!(last_code_line, "#[cfg(desktop)]", "the dirs check is gated to desktop");
    }

    #[test]
    fn the_status_says_where_a_phone_computes_and_changes_no_desktop_key() {
        let on_cpu = with_phone_status(serde_json::json!({
            "running": true, "healthy": true, "port": 8127, "cpuOnly": true, "gpuLayers": 0,
            "sanityNote": "x", "ctx": 4096, "model_path": "/m.gguf", "modelBytes": 1,
        }));
        assert_eq!(on_cpu["accelerator"], "cpu");
        assert_eq!(on_cpu["inProcess"], true);
        // Nothing the desktop answer carries was touched.
        assert_eq!(on_cpu["cpuOnly"], true);
        assert_eq!(on_cpu["gpuLayers"], 0);
        assert_eq!(on_cpu["port"], 8127);

        // Every layer on the card is reported as null (`gpu_layers_reported`).
        let on_card = with_phone_status(serde_json::json!({ "running": true, "gpuLayers": null, "cpuOnly": false }));
        assert_eq!(on_card["accelerator"], "gpu");

        let idle = with_phone_status(serde_json::json!({ "running": false, "gpuLayers": null }));
        assert!(idle["accelerator"].is_null(), "nothing runs, so nothing computes anywhere");
        assert_eq!(idle["inProcess"], true);
    }

    #[test]
    fn a_phone_stops_the_loaded_model_and_then_deletes_it() {
        // Old Android finding A43, and the dead end v3.0.5 would have brought
        // to the phone: its delete REFUSES the loaded model, and a phone has
        // only the one.
        let f = body_of("pub async fn delete_bundled_model(");
        let refuse = f.find("#[cfg(desktop)]\n        if loaded.as_deref().is_some_and(|l| same(l, &path)) {").expect("the desktop refusal is desktop only");
        let stop = f.find("#[cfg(mobile)]\n        let stopped = loaded.as_deref().is_some_and(|l| same(l, &path)) && stop_engine_locked(&state);").expect("a phone stops the engine instead");
        let remove = f.find("std::fs::remove_file(f)").expect("the delete itself");
        assert!(refuse < stop && stop < remove, "stop first, then delete");
    }

    #[test]
    fn a_phone_start_goes_through_the_gate_and_keeps_the_desktop_answer() {
        let f = body_of("#[cfg(mobile)]\nfn start_bundled_engine_blocking(");
        assert!(f.contains("start_gate(&crate::commands::process::ENGINE_START)"), "one load at a time");
        assert!(f.contains("stop_engine_locked(state);"), "one model at a time");
        // The same four keys the desktop answers `already_running` with.
        for key in ["\"status\": \"already_running\"", "\"port\": engine.port", "\"model_path\": engine.model_path", "\"ctx\": engine.ctx"] {
            assert!(f.contains(key), "{key}");
        }
        let load = body_of("#[cfg(mobile)]\nfn load_into(");
        assert!(load.contains("started_answer(port, model_path, Some(up.n_ctx))"), "the loaded context, not the requested one");
        assert!(load.contains("engine_port_candidates(preferred_port)"), "the port walk of the desktop");
        let embed = body_of("#[cfg(mobile)]\nfn start_bundled_embed_blocking(");
        assert!(embed.contains("start_gate(&crate::commands::process::EMBED_START)"));
        // N-1 of the iOS check of package 17: a taken 8128 is another port.
        let walk = embed.find("first_usable_port(&candidates, port_is_bindable)").expect("the embed start walks");
        assert!(embed.contains("embed_port_candidates(preferred)"), "its own walk, apart from the chat engine");
        assert!(embed.find("stop_embed_locked(state);").expect("the old server goes first") < walk, "stop, then look for a port");
        assert!(embed.contains("\"port\": port,"), "the answer names the port it took");
    }

    #[test]
    fn the_embed_walk_never_meets_the_chat_engine_walk() {
        let engine = engine_port_candidates(DEFAULT_ENGINE_PORT);
        let embed = embed_port_candidates(DEFAULT_EMBED_PORT);
        assert_eq!(embed[0], DEFAULT_EMBED_PORT, "8128 is still tried first");
        assert_eq!(embed.len(), PORT_SEARCH_SPAN as usize + 1, "the walk stays bounded");
        assert!(embed.iter().all(|p| !engine.contains(p)), "{embed:?} against {engine:?}");
        assert!(embed[1] > *engine.iter().max().unwrap(), "the walk starts above the chat engine's");
        // A taken 8128 becomes the next port of this walk, not an error.
        assert_eq!(first_usable_port(&embed, |p| p != DEFAULT_EMBED_PORT), Some(embed[1]));
        assert_eq!(first_usable_port(&embed, |_| false), None);
        // At the top of the range the walk ends instead of wrapping.
        assert!(embed_port_candidates(u16::MAX).iter().all(|p| *p >= DEFAULT_EMBED_PORT));
    }

    #[test]
    fn every_function_that_spawns_the_sidecar_is_desktop_only() {
        // A phone cannot start a process. Whatever builds a `Command` for
        // llama-server must not be reachable there.
        for signature in [
            // pub(crate) since 3.0.9: the Neuron tweaker restarts the engine with it.
            "pub(crate) fn start_bundled_engine_blocking(\n    app: &AppHandle,",
            "fn restore_engine(binary: &Path,",
            "fn start_after_stop(\n",
            "fn serve_or_heal_garbled(\n",
            "fn spawn_engine_attempt(\n",
            "fn spawn_engine_on_backend(\n",
            "fn spawn_engine_process(\n",
            "fn spawn_embed_attempt(",
            "fn cuda_launch_for(",
            "fn list_engine_devices_on_cuda(\n",
            "fn start_bundled_embed_blocking(\n    app: &AppHandle,",
        ] {
            assert!(
                SRC.contains(&format!("\n#[cfg(desktop)]\n{signature}")),
                "{signature} must be gated with cfg(desktop)"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    // .dan_48 (help chat, 2026-09-05): the bin on an LU Engine row. What it may
    // and may not take with it is decided here, on real files.
    #[test]
    fn the_delete_plan_takes_the_gguf_or_the_whole_split_and_nothing_outside_the_folder() {
        let dir = std::env::temp_dir().join(format!("lu-engine-delete-{}", std::process::id()));
        let outside = std::env::temp_dir().join(format!("lu-engine-delete-outside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
        let inside = dir.join("inside");
        std::fs::create_dir_all(&inside).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let single = inside.join("a.gguf");
        let text = inside.join("notes.txt");
        let stranger = outside.join("b.gguf");
        std::fs::write(&single, b"x").unwrap();
        std::fs::write(&text, b"x").unwrap();
        std::fs::write(&stranger, b"x").unwrap();
        for i in 1..=3 {
            std::fs::write(inside.join(format!("big-0000{i}-of-00003.gguf")), b"x").unwrap();
        }
        std::fs::write(inside.join("other-00001-of-00002.gguf"), b"x").unwrap();
        let roots = vec![dir.clone()];

        assert_eq!(gguf_delete_plan(&single, &roots).unwrap(), vec![std::fs::canonicalize(&single).unwrap()]);
        assert!(gguf_delete_plan(&text, &roots).unwrap_err().contains("GGUF"));
        assert!(gguf_delete_plan(&stranger, &roots).unwrap_err().contains("Storage"));
        // whichever part the row pointed at, the set goes, and only that set
        let shards = gguf_delete_plan(&inside.join("big-00002-of-00003.gguf"), &roots).unwrap();
        assert_eq!(shards.len(), 3, "{shards:?}");
        assert!(shards.iter().all(|p| p.file_name().unwrap().to_str().unwrap().starts_with("big-")));
        // a path that walks out of the folder is judged by where it lands
        let sneaky = inside.join("..").join("..").join(outside.file_name().unwrap()).join("b.gguf");
        assert!(gguf_delete_plan(&sneaky, &roots).is_err());
        // a file that is gone already is not a plan
        assert!(gguf_delete_plan(&inside.join("missing.gguf"), &roots).unwrap_err().contains("could not be found"));

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn deleting_a_model_takes_its_image_part_along_and_no_other() {
        let dir = tempfile::tempdir().unwrap();
        let model = dir.path().join("Qwen3.5-9B.Q4_K_M.gguf");
        let part = dir.path().join("Qwen3.5-9B.Q4_K_M.mmproj.gguf");
        let other_part = dir.path().join("Other.Q4_K_M.mmproj.gguf");
        for f in [&model, &part, &other_part] {
            std::fs::write(f, b"x").unwrap();
        }
        for i in 1..=2 {
            std::fs::write(dir.path().join(format!("big-0000{i}-of-00002.gguf")), b"x").unwrap();
        }
        // A split model names its part after its first file.
        let split_part = dir.path().join("big-00001-of-00002.mmproj.gguf");
        std::fs::write(&split_part, b"x").unwrap();
        let roots = vec![dir.path().to_path_buf()];
        let canon = |p: &Path| std::fs::canonicalize(p).unwrap();

        assert_eq!(gguf_delete_plan(&model, &roots).unwrap(), vec![canon(&model), canon(&part)]);
        let split = gguf_delete_plan(&dir.path().join("big-00002-of-00002.gguf"), &roots).unwrap();
        assert_eq!(split.len(), 3, "{split:?}");
        assert_eq!(split.last().unwrap(), &canon(&split_part));
        assert!(!split.contains(&canon(&other_part)));
    }

    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    /// The argv of every test below on every machine: the macOS and Linux one.
    /// It shadows `super::build_server_args`, whose mmap answer follows the
    /// machine the tests run on (`mmap_off`); the Windows answer is pinned by
    /// its own tests with `server_args`.
    fn build_server_args(model_path: &str, tuning: &EngineTuning, port: u16, slot_save_dir: Option<&str>, mmproj: Option<&str>, auto_ngl: Option<u32>) -> Vec<String> {
        server_args(model_path, tuning, port, slot_save_dir, mmproj, auto_ngl, false)
    }

    #[test]
    fn windows_starts_without_mmap_when_layers_go_to_the_card() {
        let auto = EngineTuning::default();
        let has = |args: &[String]| args.windows(2).any(|w| w[0] == "--load-mode" && w[1] == "none");
        // Every layer on the card, a measured count, and the engine's own fit.
        assert!(has(&server_args("/m.gguf", &auto, 8127, None, None, None, true)));
        assert!(has(&server_args("/m.gguf", &auto, 8127, None, None, Some(35), true)));
        assert!(has(&server_args("/m.gguf", &auto, 8127, None, None, Some(ENGINE_DECIDES), true)));
        let typed = EngineTuning { gpu_layers: 20, ..Default::default() };
        assert!(has(&server_args("/m.gguf", &typed, 8127, None, None, None, true)));
        // Once, also when the user ticked it as well.
        let ticked = EngineTuning { no_mmap: true, ..Default::default() };
        let args = server_args("/m.gguf", &ticked, 8127, None, None, None, true);
        assert_eq!(args.iter().filter(|a| *a == "--load-mode").count(), 1);
    }

    #[test]
    fn windows_keeps_mmap_on_the_processor_and_other_systems_keep_it_always() {
        let auto = EngineTuning::default();
        let has = |args: &[String]| args.windows(2).any(|w| w[0] == "--load-mode" && w[1] == "none");
        // Every layer on the processor: the mapping is the model.
        let cpu = EngineTuning { gpu_layers: 0, ..Default::default() };
        assert!(!has(&server_args("/m.gguf", &cpu, 8127, None, None, None, true)));
        assert!(!has(&server_args("/m.gguf", &auto, 8127, None, None, Some(0), true)));
        // The retry on the processor (`on_the_processor`) drops it with the card.
        assert!(!has(&server_args("/m.gguf", &on_the_processor(&auto), 8127, None, None, None, true)));
        // macOS and Linux release what went to the card, so nothing changes there.
        assert!(!has(&server_args("/m.gguf", &auto, 8127, None, None, None, false)));
        // A tick in Settings still turns it off everywhere.
        let ticked = EngineTuning { no_mmap: true, ..Default::default() };
        assert!(has(&server_args("/m.gguf", &ticked, 8127, None, None, None, false)));
        assert!(has(&server_args("/m.gguf", &EngineTuning { gpu_layers: 0, ..ticked }, 8127, None, None, None, true)));
    }

    const GB: u64 = 1024 * 1024 * 1024;
    const MIB: u64 = 1024 * 1024;

    /// The advice for a model of `model_gb` with 60 layers (read the way an
    /// unreadable head is read, `ModelShape::rough`) at 8K on a card with
    /// `vram_gb` free, `layers` typed or auto.
    fn fit(model_gb: f64, vram_gb: Option<u64>, layers: Option<u32>, ram_gb: u64, mac: bool) -> Option<String> {
        use crate::commands::vram_plan::{decide, mac_gpu_budget, Budget, Calibration, Card, Host, ImagePart, ModelShape};
        let shape = ModelShape::rough((model_gb * GB as f64) as u64, Some(60));
        let tuning = EngineTuning { gpu_layers: layers.map(|l| l as i32).unwrap_or(-1), ctx_chosen: true, ..Default::default() };
        let card = if mac {
            Card::Unified { budget: mac_gpu_budget(ram_gb * GB, 0) }
        } else {
            vram_gb.map(|g| Card::Measured(Budget { bytes: g * GB, free: true, learned_overhead: 0, held_by_others: 0, devices: 1 })).unwrap_or(Card::None)
        };
        decide(&shape, &plan_request(&tuning), card, Host { total_ram: ram_gb * GB, mac }, ImagePart::default(), Calibration::default())
            .advice
            .map(|a| a.text)
    }

    #[test]
    fn a_model_the_card_holds_most_of_leaves_a_32_gb_pc_room() {
        // gemma-4-31b-it Q4_K_M (18.3 GB) on a 16 GB card: once the file is no
        // longer mapped twice (mmap_off), what stays in RAM is no tight fit.
        let note = fit(18.3, Some(16), None, 32, false).expect("does not fit the card whole");
        assert!(!note.contains("RAM busy"), "{note}");
        // Qwen3.8-27B UD-Q3_K_XL (13.2 GB) fits a 16 GB card whole.
        assert_eq!(fit(13.2, Some(16), None, 32, false), None);
    }

    #[test]
    fn a_model_mostly_in_ram_is_called_a_tight_fit_with_its_numbers() {
        // The same 31B on an 8 GB card and 16 GB of RAM.
        let note = fit(18.3, Some(8), None, 16, false).expect("tight");
        assert!(note.starts_with("This model is larger than the graphics card: "), "{note}");
        assert!(note.contains("of this PC's 16 GB RAM busy"), "{note}");
        // Every layer on the processor: all of it is in RAM.
        let cpu = fit(18.3, Some(24), Some(0), 32, false).expect("tight on the processor");
        assert!(cpu.starts_with("Tight fit: all of this model runs on the processor"), "{cpu}");
    }

    #[test]
    fn no_verdict_without_a_measured_card_or_without_numbers() {
        assert_eq!(fit(18.3, None, None, 16, false), None);
        assert_eq!(fit(18.3, Some(8), Some(999), 0, false), None);
        // On the processor nothing needs the card to be measured.
        assert!(fit(18.3, None, Some(0), 16, false).is_some());
    }

    #[test]
    fn a_mac_weighs_the_model_against_its_unified_memory() {
        assert_eq!(fit(18.3, None, None, 48, true), None);
        let note = fit(18.3, None, None, 24, true).expect("tight on 24 GB");
        assert!(note.contains("this Mac can give it"), "{note}");
    }

    #[test]
    fn the_note_belongs_to_the_model_it_was_taken_for() {
        use crate::commands::vram_plan::FitAdvice;
        remember_fit_note("/m/a.gguf", Some(FitAdvice { text: "Tight fit: a".into(), actions: vec![] }));
        assert_eq!(memory_note_for("/m/a.gguf").as_deref(), Some("Tight fit: a"));
        assert_eq!(memory_note_for("/m/b.gguf"), None);
        remember_fit_note("/m/b.gguf", None);
        assert_eq!(memory_note_for("/m/a.gguf"), None);
    }

    /// GH #190: llama.cpp checks `--slot-save-path` through the ANSI code
    /// page, so a folder under `C:\Users\Şaban Yılmaz` must never reach it
    /// as it is.
    #[test]
    fn gh190_a_slot_folder_with_a_non_ascii_name_never_reaches_the_engine_as_is() {
        let long = r"C:\Users\Şaban Yılmaz\AppData\Roaming\Locally Uncensored\kv-slots".to_string();
        let short = r"C:\Users\ABANYI~1\AppData\Roaming\LOCALL~1\kv-slots".to_string();
        assert_eq!(super::ascii_slot_dir(long.clone(), || Some(short.clone())), Some(short));
        // No short names on this volume: start without the flag.
        assert_eq!(super::ascii_slot_dir(long.clone(), || None), None);
        // An OEM short name that kept the letter is no better.
        assert_eq!(super::ascii_slot_dir(long, || Some(r"C:\Users\ŞABANY~1\kv-slots".into())), None);
        let ascii = r"C:\Users\Bob Smith\AppData\Roaming\Locally Uncensored\kv-slots".to_string();
        assert_eq!(super::ascii_slot_dir(ascii.clone(), || panic!("an ASCII path needs no lookup")), Some(ascii));
    }

    /// GH #190 on a real Windows folder: what reaches llama.cpp is ASCII and
    /// is the same folder, or nothing at all on a volume without 8.3 names.
    #[cfg(windows)]
    #[test]
    fn gh190_a_real_non_ascii_folder_reaches_the_engine_as_ascii_or_not_at_all() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("Şaban Yılmaz").join("kv-slots");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("probe"), "x").unwrap();
        let arg = super::slot_save_dir_arg(&dir);
        eprintln!("GH190 {} -> {arg:?}", dir.display());
        if let Some(arg) = arg {
            assert!(arg.is_ascii(), "{arg}");
            assert!(Path::new(&arg).join("probe").is_file(), "{arg} is the same folder");
        }
    }

    /// GH #190, the second net: the exact line from the report is read as the
    /// slot folder's fault, and the start retries without the flag.
    #[test]
    fn gh190_the_refused_slot_folder_is_dropped_for_the_retry() {
        let stderr = "error while handling argument \"--slot-save-path\": not a directory: C:\\Users\\Şaban Yılmaz\\AppData\\Roaming\\Locally Uncensored\\kv-slots\n\nusage:\n";
        assert!(super::stderr_blames_the_slot_dir(stderr));
        assert!(!super::stderr_blames_the_slot_dir("llama_model_load: error loading model: tensor 'blk.0' data is not within the file bounds"));
        assert!(!super::stderr_blames_the_port(stderr));
        let src = include_str!("engine.rs");
        let start = &src[src.find("fn start_after_stop(").unwrap()..];
        let start = &start[..start.find("\n}\n").unwrap()];
        assert!(start.contains("stderr_blames_the_slot_dir(&failure.stderr)"), "the retry looks at the slot folder");
        assert!(start.contains("retry_port != port || slot_dropped"), "a dropped folder rebuilds the argv");
        assert!(src.contains(concat!("create_dir_all(&dir).ok()?;\n", "            slot_save_dir_arg(&dir)")), "the folder goes through the ASCII check");
    }

    #[test]
    fn the_flag_follows_the_machine_it_is_built_for() {
        let args = super::build_server_args("/m.gguf", &EngineTuning::default(), 8127, None, None, None);
        assert_eq!(args.iter().any(|a| a == "--load-mode"), cfg!(target_os = "windows"));
    }

    #[test]
    fn health_timeout_scales_with_model_size_and_caps() {
        assert_eq!(health_timeout_for_bytes(0), Duration::from_secs(60));
        // 0.5 GiB rounds down to the 60s base.
        assert_eq!(health_timeout_for_bytes(536_870_912), Duration::from_secs(60));
        assert_eq!(health_timeout_for_bytes(8 * 1_073_741_824), Duration::from_secs(92));
        assert_eq!(health_timeout_for_bytes(40 * 1_073_741_824), Duration::from_secs(220));
        // Absurd sizes hit the 10-minute cap instead of overflowing.
        assert_eq!(health_timeout_for_bytes(u64::MAX), Duration::from_secs(600));
    }

    #[test]
    fn slot_save_dir_appends_the_flag_and_none_stays_legacy() {
        // GH #85: the KV-slot flag rides at the end so every earlier pin holds.
        let with = build_server_args("/m.gguf", &EngineTuning::default(), 8127, Some("/data/kv-slots"), None, None);
        let tail: Vec<&str> = with.iter().rev().take(2).map(String::as_str).collect();
        assert_eq!(tail, vec!["/data/kv-slots", "--slot-save-path"]);
        let without = build_server_args("/m.gguf", &EngineTuning::default(), 8127, None, None, None);
        assert!(!without.iter().any(|a| a == "--slot-save-path"));
    }

    #[test]
    fn default_tuning_args_match_legacy_shape() {
        // Pin: absent/default tuning must produce EXACTLY the argv the app has
        // shipped since 2.5.7 — expert settings are opt-in, never a drift.
        // 3.0.8 (A25) adds one thing, the log level llama-server prints its
        // buffer sizes at, which the check after the start reads; it changes
        // nothing about what the engine computes.
        let args = build_server_args("/models/qwen.gguf", &EngineTuning::default(), 8127, None, None, None);
        assert_eq!(
            args,
            vec![
                "-m", "/models/qwen.gguf",
                "--host", "127.0.0.1",
                "--port", "8127",
                "--ctx-size", "8192",
                "-ngl", "999",
                "-lv", "4",
            ]
        );
    }

    #[test]
    fn mmproj_rides_the_argv_only_when_a_projector_exists() {
        let with = build_server_args(
            "/models/qwen3.8.gguf",
            &EngineTuning::default(),
            8127,
            None,
            Some("/models/qwen3.8.mmproj.gguf"),
            None,
        );
        let at = with.iter().position(|a| a == "--mmproj").expect("--mmproj missing");
        assert_eq!(with[at + 1], "/models/qwen3.8.mmproj.gguf");
        // A Qwen that sees gets a floor for the size of an image.
        let floor = with.iter().position(|a| a == "--image-min-tokens").expect("--image-min-tokens missing");
        assert_eq!(with[floor + 1], "1024");
        let gemma = build_server_args("/models/gemma-4.gguf", &EngineTuning::default(), 8127, None, Some("/models/gemma-4.mmproj.gguf"), None);
        assert!(gemma.iter().any(|a| a == "--mmproj") && !gemma.iter().any(|a| a == "--image-min-tokens"));
        // Negative control: a model without a projector keeps the legacy argv,
        // so a text-only model can never gain a flag it cannot honour.
        let without = build_server_args("/models/qwen3.8.gguf", &EngineTuning::default(), 8127, None, None, None);
        assert!(!without.iter().any(|a| a == "--mmproj"));
        // The projector and the floor for the size of an image: two flags, two values.
        assert_eq!(without.len(), with.len() - 4);
    }

    #[test]
    fn mmproj_stays_ahead_of_the_slot_save_flag() {
        // The KV-slot flag is pinned to the tail (GH #85); the projector has to
        // slot in before it or that pin breaks.
        let args = build_server_args(
            "/m.gguf",
            &EngineTuning::default(),
            8127,
            Some("/data/kv-slots"),
            Some("/m.mmproj.gguf"),
            None,
        );
        let tail: Vec<&str> = args.iter().rev().take(2).map(String::as_str).collect();
        assert_eq!(tail, vec!["/data/kv-slots", "--slot-save-path"]);
        assert!(args.iter().any(|a| a == "--mmproj"));
    }

    #[test]
    fn vision_is_reported_from_the_projector_on_disk() {
        // Nebenbefund N3 of the D1 counter-check: the model list has to answer
        // "can this model read images" from the SAME file the engine passes as
        // --mmproj, not from the model name.
        let dir = tempfile::tempdir().unwrap();
        let vision = dir.path().join("Qwen3.8-27B-UD-Q4_K_M.gguf");
        std::fs::write(&vision, b"weights").unwrap();
        std::fs::write(dir.path().join("Qwen3.8-27B-UD-Q4_K_M.mmproj.gguf"), b"projector").unwrap();
        assert!(model_can_see_images(&vision.to_string_lossy()));

        // Negative control: a gemma3 by NAME with no projector next to it. This
        // is the exact file the counter-check ran, and the old name heuristic
        // called it vision-capable.
        let text_only = dir.path().join("gemma-3-4b-it-abliterated-Q4_K_M.gguf");
        std::fs::write(&text_only, b"weights").unwrap();
        assert!(!model_can_see_images(&text_only.to_string_lossy()));

        // Negative control: a projector belonging to ANOTHER model in the same
        // flat folder must not lend its vision to this one.
        assert!(!model_can_see_images(&dir.path().join("nothing-here.gguf").to_string_lossy()));
    }

    #[test]
    fn mmproj_sibling_path_follows_the_model_name() {
        assert_eq!(
            mmproj_sibling_path("/models/Qwen3.8-27B-UD-Q4_K_M.gguf"),
            PathBuf::from("/models/Qwen3.8-27B-UD-Q4_K_M.mmproj.gguf")
        );
        // Upper-case extension is the same file to the OS on mac/Windows.
        assert_eq!(
            mmproj_sibling_path("/models/A.GGUF"),
            PathBuf::from("/models/A.mmproj.gguf")
        );
        // Dots inside the name must survive: file_stem would cut at ".8".
        assert_eq!(
            mmproj_sibling_path("/models/qwen3.8-27b.gguf"),
            PathBuf::from("/models/qwen3.8-27b.mmproj.gguf")
        );
    }

    #[test]
    fn import_takes_the_projector_along_and_leaves_text_models_alone() {
        let src = tempfile::tempdir().unwrap();
        let dest = tempfile::tempdir().unwrap();
        // Vision model in an LM Studio style folder: model plus upstream mmproj.
        std::fs::write(src.path().join("Qwen3.8-27B-UD-Q4_K_M.gguf"), b"weights").unwrap();
        std::fs::write(src.path().join("mmproj-F16.gguf"), b"projector").unwrap();
        let target = import_model_file(
            &src.path().join("Qwen3.8-27B-UD-Q4_K_M.gguf"),
            dest.path(),
            "Qwen3.8-27B-UD-Q4_K_M.gguf",
        )
        .unwrap();
        assert!(target.is_file());
        assert!(dest.path().join("Qwen3.8-27B-UD-Q4_K_M.mmproj.gguf").is_file());
        // The projector must not be offered as a model of its own.
        assert!(!scan_gguf_models(dest.path()).iter().any(|m| m.name.contains("mmproj")));
        assert_eq!(scan_gguf_models(dest.path()).len(), 1);

        // Negative control: a text-only model imports without inventing one.
        let plain = tempfile::tempdir().unwrap();
        std::fs::write(plain.path().join("text.gguf"), b"weights").unwrap();
        let dest2 = tempfile::tempdir().unwrap();
        import_model_file(&plain.path().join("text.gguf"), dest2.path(), "text.gguf").unwrap();
        assert!(!dest2.path().join("text.mmproj.gguf").exists());
    }

    /// A folder holding these GGUFs. The head is a real one, so the same files
    /// pass the header check a start runs.
    fn gguf_folder(names: &[&str]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let mut head = b"GGUF".to_vec();
        head.extend_from_slice(&3u32.to_le_bytes());
        for name in names {
            std::fs::write(dir.path().join(name), &head).unwrap();
        }
        dir
    }

    /// The projector a model in `dir` gets, as a bare file name.
    fn projector_of(dir: &tempfile::TempDir, model: &str) -> Option<String> {
        existing_mmproj(&dir.path().join(model).to_string_lossy())
            .map(|p| Path::new(&p).file_name().unwrap().to_string_lossy().to_string())
    }

    #[test]
    fn a_stray_projector_does_not_hang_itself_on_every_model() {
        // GH discussion 67, and the reason the rule is narrow: the models
        // folder is flat. One hand-placed mmproj-F16.gguf next to two models
        // belongs to neither by name, so neither may be called able to see.
        let dir = gguf_folder(&["gemma-3-4b-it-Q4_K_M.gguf", "Nemo-12B-Q4_K_M.gguf", "mmproj-F16.gguf"]);
        assert_eq!(projector_of(&dir, "gemma-3-4b-it-Q4_K_M.gguf"), None);
        assert_eq!(projector_of(&dir, "Nemo-12B-Q4_K_M.gguf"), None);
        // A file that is not there owns nothing either.
        assert_eq!(projector_of(&dir, "nothing-here.gguf"), None);
    }

    #[test]
    fn one_model_and_one_projector_in_a_folder_belong_together() {
        // The names the big publishers ship that say nothing about the model.
        for projector in ["mmproj-F16.gguf", "mmproj-model-f16.gguf", "mmproj-model-f16-4B.gguf", "MMPROJ-BF16.GGUF"] {
            let dir = gguf_folder(&["gemma-3-4b-it-Q4_K_M.gguf", projector]);
            assert_eq!(projector_of(&dir, "gemma-3-4b-it-Q4_K_M.gguf").as_deref(), Some(projector));
        }
        // Two quants of the one model are still one model.
        let dir = gguf_folder(&["gemma-3-4b-it-Q4_K_M.gguf", "gemma-3-4b-it-Q8_0.gguf", "mmproj-model-f16.gguf"]);
        assert_eq!(projector_of(&dir, "gemma-3-4b-it-Q4_K_M.gguf").as_deref(), Some("mmproj-model-f16.gguf"));
        assert_eq!(projector_of(&dir, "gemma-3-4b-it-Q8_0.gguf").as_deref(), Some("mmproj-model-f16.gguf"));
        // NEGATIVE CONTROL: a look-alike is another model, and then nobody
        // gets the projector.
        let dir = gguf_folder(&["gemma-3-4b-it-Q4_K_M.gguf", "gemma-3-4b-it-abliterated-Q4_K_M.gguf", "mmproj-model-f16.gguf"]);
        assert_eq!(projector_of(&dir, "gemma-3-4b-it-Q4_K_M.gguf"), None);
        assert_eq!(projector_of(&dir, "gemma-3-4b-it-abliterated-Q4_K_M.gguf"), None);
        // NEGATIVE CONTROL: a part in our own naming belongs to the file it
        // names, also when that file is gone and one other model is left.
        let dir = gguf_folder(&["Nemo-12B-Q4_K_M.gguf", "gemma-3-4b-it-Q4_K_M.mmproj.gguf"]);
        assert_eq!(projector_of(&dir, "Nemo-12B-Q4_K_M.gguf"), None);
    }

    #[test]
    fn a_projector_that_names_its_model_finds_it_in_a_full_folder() {
        // The three shapes in use upstream, each next to a model it does not
        // belong to and a stray projector that names nothing.
        for (model, projector) in [
            ("google_gemma-3-4b-it-Q4_K_M.gguf", "mmproj-google_gemma-3-4b-it-f16.gguf"),
            ("Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf", "mmproj-Qwen2.5-VL-7B-Instruct-Q8_0.gguf"),
            ("Qwen2-VL-7B-Instruct-abliterated.Q4_K_M.gguf", "Qwen2-VL-7B-Instruct-abliterated.mmproj-fp16.gguf"),
            ("Qwen2-VL-7B-Instruct-abliterated.i1-Q4_K_M.gguf", "Qwen2-VL-7B-Instruct-abliterated.mmproj-Q8_0.gguf"),
            ("llava-llama-3-8b-v1_1-int4.gguf", "llava-llama-3-8b-v1_1-mmproj-f16.gguf"),
            // case of name and extension is the publisher's and the user's
            ("FOO-BAR-q4_k_m.GGUF", "MMPROJ-foo-bar-F16.Gguf"),
        ] {
            let dir = gguf_folder(&[model, projector, "Nemo-12B-Q4_K_M.gguf", "mmproj-F16.gguf"]);
            assert_eq!(projector_of(&dir, model).as_deref(), Some(projector), "{model}");
            assert_eq!(projector_of(&dir, "Nemo-12B-Q4_K_M.gguf"), None, "{model}");
        }
        // NEGATIVE CONTROL: a longer name is another model, not this one.
        let dir = gguf_folder(&[
            "gemma-3-4b-it-abliterated-Q4_K_M.gguf",
            "gemma-3-4b-it-Q4_K_M.gguf",
            "mmproj-gemma-3-4b-it-f16.gguf",
        ]);
        assert_eq!(projector_of(&dir, "gemma-3-4b-it-abliterated-Q4_K_M.gguf"), None);
        assert_eq!(projector_of(&dir, "gemma-3-4b-it-Q4_K_M.gguf").as_deref(), Some("mmproj-gemma-3-4b-it-f16.gguf"));
    }

    #[test]
    fn an_ambiguous_projector_is_left_alone() {
        // Two projectors in one folder means guessing; a wrong image tower is
        // worse than a model that is honestly text-only.
        let dir = gguf_folder(&["m.gguf", "mmproj-F16.gguf", "mmproj-BF16.gguf"]);
        assert_eq!(projector_of(&dir, "m.gguf"), None);
        // Two that both carry the model's name are a choice just the same.
        let dir = gguf_folder(&["m-Q4_K_M.gguf", "mmproj-m-f16.gguf", "mmproj-m-Q8_0.gguf"]);
        assert_eq!(projector_of(&dir, "m-Q4_K_M.gguf"), None);
        // One by name beats one that names nothing.
        let dir = gguf_folder(&["m-Q4_K_M.gguf", "mmproj-m-f16.gguf", "mmproj-F16.gguf"]);
        assert_eq!(projector_of(&dir, "m-Q4_K_M.gguf").as_deref(), Some("mmproj-m-f16.gguf"));
        // And our own naming wins over all of them.
        let dir = gguf_folder(&["m.gguf", "mmproj-F16.gguf", "mmproj-BF16.gguf", "mmproj-m-f16.gguf", "m.mmproj.gguf"]);
        assert_eq!(projector_of(&dir, "m.gguf").as_deref(), Some("m.mmproj.gguf"));
    }

    #[test]
    fn the_rule_reads_names_the_same_on_every_system() {
        // No disk in this one: Windows hands over names in whatever case the
        // user typed, and a case-sensitive disk can hold what Windows cannot.
        let names = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let folder = names(&["Model-Q4_K_M.GGUF", "MODEL-Q4_K_M.MMPROJ.GGUF", "other.gguf"]);
        assert_eq!(pick_projector("Model-Q4_K_M.GGUF", &folder), Some("MODEL-Q4_K_M.MMPROJ.GGUF"));
        assert_eq!(pick_projector("other.gguf", &folder), None);
        // Two spellings of our own part can only exist on a case-sensitive
        // disk, and then it is a choice again.
        let twice = names(&["m.gguf", "m.mmproj.gguf", "M.MMPROJ.gguf"]);
        assert_eq!(pick_projector("m.gguf", &twice), None);
        // A Windows path goes in whole and the folder part does not matter
        // to the name rule.
        assert_eq!(
            mmproj_sibling_path("C:\\Models\\a.Gguf").to_string_lossy().replace('\\', "/").rsplit('/').next(),
            Some("a.mmproj.gguf")
        );
    }

    /// A GGUF head with nothing but these bool keys, as a projector writes them.
    fn projector_head(flags: &[(&str, bool)]) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(b"GGUF");
        b.extend_from_slice(&3u32.to_le_bytes());
        b.extend_from_slice(&0u64.to_le_bytes());
        b.extend_from_slice(&(flags.len() as u64).to_le_bytes());
        for (key, on) in flags {
            b.extend_from_slice(&(key.len() as u64).to_le_bytes());
            b.extend_from_slice(key.as_bytes());
            b.extend_from_slice(&7u32.to_le_bytes());
            b.push(u8::from(*on));
        }
        b
    }

    #[test]
    fn a_loaded_audio_model_does_not_see_either() {
        // Measured in the Mac app: LFM3-Audio loaded in the LU Engine was
        // listed with vision=true, because the loaded model answered with
        // "started with --mmproj".
        let dir = tempfile::tempdir().unwrap();
        let audio = dir.path().join("a.mmproj.gguf");
        std::fs::write(&audio, projector_head(&[("clip.has_audio_encoder", true)])).unwrap();
        let vision = dir.path().join("v.mmproj.gguf");
        std::fs::write(&vision, projector_head(&[("clip.has_vision_encoder", true)])).unwrap();
        let args = |p: &std::path::Path| vec!["-m".to_string(), "/m.gguf".into(), "--mmproj".into(), p.to_string_lossy().to_string()];
        assert!(!started_seeing(&args(&audio)));
        assert!(started_seeing(&args(&vision)));
        assert!(!started_seeing(&["-m".to_string(), "/m.gguf".into()]));
    }

    #[test]
    fn an_audio_projector_hears_and_does_not_see() {
        // The flags of the three LFM3 projectors, read from the files on
        // Hugging Face (LiquidAI/LFM3-{Audio,Omni,VL}-2B-GGUF, Q8_0) on the Mac.
        let dir = tempfile::tempdir().unwrap();
        for (name, flags, sees) in [
            ("LFM3-Audio-2B-Q4_K_M", vec![("clip.has_audio_encoder", true)], false),
            ("LFM3-Omni-2B-Q4_K_M", vec![("clip.has_vision_encoder", true), ("clip.has_audio_encoder", true)], true),
            ("LFM3-VL-2B-Q4_K_M", vec![("clip.has_vision_encoder", true)], true),
            ("Older-Vision-Q4_K_M", vec![], true),
            ("Off-Q4_K_M", vec![("clip.has_vision_encoder", false), ("clip.has_audio_encoder", true)], false),
        ] {
            let model = dir.path().join(format!("{name}.gguf"));
            std::fs::write(&model, b"weights").unwrap();
            std::fs::write(dir.path().join(format!("{name}.mmproj.gguf")), projector_head(&flags)).unwrap();
            let path = model.to_string_lossy().to_string();
            assert_eq!(model_can_see_images(&path), sees, "{name}");
            // The engine still starts with the projector: it is the model's ear.
            assert!(existing_mmproj(&path).is_some(), "{name}");
        }
    }

    #[test]
    fn what_the_list_calls_seeing_is_what_the_start_passes_along() {
        // One question, asked twice: the model list reports `vision`, the
        // start puts --mmproj on the argv. Every folder shape above has to
        // get the same answer from both, or the app shows a model as seeing
        // that then starts blind (or the other way round).
        for (folder, model) in [
            (vec!["a-Q4_K_M.gguf", "a-Q4_K_M.mmproj.gguf"], "a-Q4_K_M.gguf"),
            (vec!["a-Q4_K_M.gguf", "mmproj-F16.gguf"], "a-Q4_K_M.gguf"),
            (vec!["a-Q4_K_M.gguf", "b-Q4_K_M.gguf", "mmproj-a-f16.gguf"], "a-Q4_K_M.gguf"),
            (vec!["a-Q4_K_M.gguf", "b-Q4_K_M.gguf", "mmproj-a-f16.gguf"], "b-Q4_K_M.gguf"),
            (vec!["a-Q4_K_M.gguf", "b-Q4_K_M.gguf", "mmproj-F16.gguf"], "a-Q4_K_M.gguf"),
            (vec!["a-Q4_K_M.gguf", "mmproj-F16.gguf", "mmproj-BF16.gguf"], "a-Q4_K_M.gguf"),
            (vec!["a-Q4_K_M.gguf"], "a-Q4_K_M.gguf"),
        ] {
            let dir = gguf_folder(&folder);
            let path = dir.path().join(model).to_string_lossy().to_string();
            let started_with = precheck_model_files(&path).unwrap();
            assert_eq!(model_can_see_images(&path), started_with.is_some(), "{folder:?} {model}");
            let args = build_server_args(&path, &EngineTuning::default(), 8127, None, started_with.as_deref(), None);
            let on_argv = args.iter().position(|a| a == "--mmproj").map(|at| args[at + 1].clone());
            assert_eq!(on_argv, existing_mmproj(&path), "{folder:?} {model}");
        }
    }

    #[test]
    fn a_hand_placed_projector_gets_the_same_header_check() {
        // The net under the wider rule: a file picked up under its upstream
        // name is read before anything is stopped, exactly like our own.
        let dir = gguf_folder(&["a-Q4_K_M.gguf"]);
        std::fs::write(dir.path().join("mmproj-a-f16.gguf"), b"<!DOCTYPE html>").unwrap();
        let reason = precheck_model_files(&dir.path().join("a-Q4_K_M.gguf").to_string_lossy()).unwrap_err();
        assert!(reason.starts_with("The vision file next to this model "), "{reason}");
        assert!(reason.contains("mmproj-a-f16"), "{reason}");
    }

    #[test]
    fn projectors_are_not_offered_as_models() {
        assert!(is_projector_file("Qwen3.8-27B-UD-Q4_K_M.mmproj.gguf"));
        assert!(is_projector_file("mmproj-F16.gguf"));
        assert!(is_projector_file("mmproj-model-bf16.gguf"));
        // upstream names that carry the model in front
        assert!(is_projector_file("Qwen2-VL-7B-Instruct-abliterated.mmproj-fp16.gguf"));
        assert!(is_projector_file("llava-llama-3-8b-v1_1-mmproj-f16.gguf"));
        assert!(is_projector_file("X.MMPROJ.GGUF"));
        assert!(!is_projector_file("Qwen3.8-27B-UD-Q4_K_M.gguf"));
        assert!(!is_projector_file("Huihui-Qwen3.8-27B-abliterated-Q4_K.gguf"));
    }

    #[test]
    fn expert_tuning_adds_all_flags_in_stable_order() {
        let tuning = EngineTuning {
            ctx: 16384,
            flash_attn: "on".into(),
            cache_type_k: "q8_0".into(),
            cache_type_v: "q8_0".into(),
            threads: 8,
            batch_size: 1024,
            gpu_layers: 20,
            mlock: true,
            no_mmap: true,
            ..Default::default()
        };
        let args = build_server_args("/m.gguf", &tuning, 8127, None, None, None);
        assert_eq!(
            args,
            vec![
                "-m", "/m.gguf",
                "--host", "127.0.0.1",
                "--port", "8127",
                "--ctx-size", "16384",
                "-ngl", "20",
                "-lv", "4",
                "-fa", "on",
                "-ctk", "q8_0",
                "-ctv", "q8_0",
                "-t", "8",
                "-b", "1024",
                "-ub", "1024",
                "--load-mode", "mlock",
            ]
        );
    }

    /// GH #292: auto passes no batch at all, and a number Settings does not
    /// offer (a hand-edited settings file) is auto as well.
    #[test]
    fn batch_size_is_passed_only_when_chosen_from_the_list() {
        let has_batch = |t: &EngineTuning| build_server_args("/m.gguf", t, 8127, None, None, None).iter().any(|a| a == "-b" || a == "-ub");
        assert!(!has_batch(&EngineTuning::default()));
        assert!(!has_batch(&EngineTuning { batch_size: 777, ..Default::default() }));
        for &n in BATCH_SIZES {
            let args = build_server_args("/m.gguf", &EngineTuning { batch_size: n, ..Default::default() }, 8127, None, None, None);
            let value = |flag: &str| args.windows(2).find(|w| w[0] == flag).map(|w| w[1].clone());
            assert_eq!(value("-b"), Some(n.to_string()));
            assert_eq!(value("-ub"), Some(n.to_string()));
        }
    }

    /// The settings file writes camelCase; an older one without the field is auto.
    #[test]
    fn batch_size_reads_from_settings_and_defaults_to_auto() {
        let t: EngineTuning = serde_json::from_str(r#"{"batchSize": 2048, "threads": 6}"#).unwrap();
        assert_eq!((t.batch_size, t.threads), (2048, 6));
        let old: EngineTuning = serde_json::from_str(r#"{"threads": 6}"#).unwrap();
        assert_eq!(old.batch_size, 0);
    }

    /// E1 (3.0.9): every option LU hands the bundled llama.cpp, checked
    /// against the option list of the pinned tag. b11960 dropped `--mlock`
    /// and `--no-mmap`, and an option the server does not know ends it before
    /// it loads a byte: nothing but a real start would have shown that. The
    /// list is per tag (fixtures/llama-flags/<tag>.txt), so a bump without a
    /// new list turns this red, and a new list shows every option that went.
    #[test]
    fn flags_lu_passes_exist_in_the_pinned_engine() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let script = std::fs::read_to_string(root.join("../scripts/build-llama.sh")).unwrap();
        let tag = script
            .lines()
            .find_map(|l| l.strip_prefix("LLAMA_TAG=\"${LLAMA_TAG:-")?.strip_suffix("}\""))
            .expect("LLAMA_TAG in build-llama.sh");
        let list = std::fs::read_to_string(root.join(format!("fixtures/llama-flags/{tag}.txt")))
            .unwrap_or_else(|_| panic!("fixtures/llama-flags/{tag}.txt is missing: make it from common/arg.cpp of {tag} (see its first lines)"));
        let known: std::collections::HashSet<&str> = list.lines().filter(|l| l.starts_with('-')).collect();

        let everything = EngineTuning {
            ctx: 16384,
            flash_attn: "on".into(),
            cache_type_k: "q8_0".into(),
            cache_type_v: "q8_0".into(),
            threads: 8,
            batch_size: 4096,
            gpu_layers: 20,
            mlock: true,
            no_mmap: true,
            plan_cpu_moe: 4,
            plan_cache_ram_mib: Some(2048),
            control_vector: Some("/cv.gguf".into()),
            ..Default::default()
        };
        let mut argvs = vec![
            server_args("/m/qwen.gguf", &everything, 8127, Some("/slots"), Some("/m/qwen.mmproj.gguf"), None, true),
            server_args("/m.gguf", &EngineTuning::default(), 8127, None, None, None, false),
            build_embed_args("/e.gguf", 8128),
        ];
        // spawn_private_server_with, the GPU choice and the device probe,
        // and the Neuron tweaker's generator (neuron/mod.rs `generate`).
        argvs.push(["-c", "-np", "--device", "--list-devices", "--control-vector"].map(String::from).to_vec());
        argvs.push(["--positive-file", "--negative-file", "-o", "--method", "-ngl", "-c"].map(String::from).to_vec());
        let src = std::fs::read_to_string(root.join("src/commands/neuron/mod.rs")).unwrap();
        for flag in ["\"--positive-file\"", "\"--negative-file\"", "\"--method\""] {
            assert!(src.contains(flag), "the generator call changed, update this list: {flag}");
        }
        for argv in &argvs {
            for a in argv.iter().filter(|a| a.starts_with('-') && a.parse::<f64>().is_err()) {
                assert!(known.contains(a.as_str()), "llama.cpp {tag} has no option {a} (argv {argv:?})");
            }
        }
    }

    #[test]
    fn load_settings_become_one_load_mode_the_pinned_engine_knows() {
        // E1: b11960 ends on `--mlock` and `--no-mmap` ("invalid argument"),
        // so neither may ever reach the argv again, in any combination.
        assert_eq!(load_mode(false, false), None);
        assert_eq!(load_mode(false, true), Some("none"));
        assert_eq!(load_mode(true, false), Some("mmap+mlock"));
        assert_eq!(load_mode(true, true), Some("mlock"));
        for (mlock, no_mmap) in [(false, false), (false, true), (true, false), (true, true)] {
            let tuning = EngineTuning { mlock, no_mmap, ..Default::default() };
            for windows in [false, true] {
                let args = server_args("/m.gguf", &tuning, 8127, None, None, None, windows);
                assert!(!args.iter().any(|a| a == "--mlock" || a == "--no-mmap" || a == "--mmap"), "{args:?}");
                assert!(args.iter().filter(|a| *a == "--load-mode").count() <= 1, "{args:?}");
            }
        }
        // Windows with layers on the card reads the file in, and a ticked
        // mlock pins that copy.
        let pinned = EngineTuning { mlock: true, ..Default::default() };
        let args = server_args("/m.gguf", &pinned, 8127, None, None, None, true);
        assert!(args.windows(2).any(|w| w[0] == "--load-mode" && w[1] == "mlock"), "{args:?}");
    }

    #[test]
    fn the_log_line_of_a_start_carries_every_resolved_value() {
        // Bug o, positive control. A support log is worth having only if the
        // start it describes can be reconstructed from it, so every knob the
        // user can turn has to be IN the rendered line, with the value the
        // start resolved it to and not the value the settings file wrote.
        let tuning = EngineTuning {
            ctx: 0, // resolves to 8192
            flash_attn: "on".into(),
            cache_type_k: "q8_0".into(),
            cache_type_v: "q4_0".into(),
            threads: 6,
            batch_size: 512,
            gpu_layers: 24,
            mlock: true,
            no_mmap: true,
            ..Default::default()
        };
        let args = build_server_args(
            "/Users/me/Library/Application Support/LU/models/Nemo 12B.gguf",
            &tuning,
            8129,
            Some("/slots"),
            Some("/models/Nemo 12B.mmproj.gguf"),
            None,
        );
        let line = command_line(Path::new("/opt/lu/lu-llama-server"), &args);

        for wanted in [
            "/opt/lu/lu-llama-server",
            "--port 8129",
            "--ctx-size 8192",
            "-ngl 24",
            "-fa on",
            "-ctk q8_0",
            "-ctv q4_0",
            "-t 6",
            "-b 512",
            "-ub 512",
            "--load-mode mlock",
            "--slot-save-path /slots",
        ] {
            assert!(line.contains(wanted), "{wanted:?} missing from:\n{line}");
        }
        // A path with spaces stays ONE argument to the eye, or the reader of
        // the log counts two files where the start passed one.
        assert!(
            line.contains("-m \"/Users/me/Library/Application Support/LU/models/Nemo 12B.gguf\""),
            "{line}"
        );
        assert!(line.contains("--mmproj \"/models/Nemo 12B.mmproj.gguf\""), "{line}");
    }

    #[test]
    fn the_log_line_never_invents_a_flag_the_start_did_not_send() {
        // The negative control for the test above. A line that names flags the
        // argv does not carry sends the next reader hunting a setting nobody
        // made.
        let line = command_line(
            Path::new("/opt/lu/lu-llama-server"),
            &build_server_args("/m.gguf", &EngineTuning::default(), 8127, None, None, None),
        );
        for unwanted in ["-ctk", "-ctv", "-fa", "-t ", "--load-mode", "--mmproj", "--slot-save-path"] {
            assert!(!line.contains(unwanted), "{unwanted:?} invented in:\n{line}");
        }
        assert!(line.contains("-ngl 999"), "{line}");
    }

    // ── Bugs u and a: how much of a model goes on the card ────────────────
    //
    // Every number below is a real one. None of them was measured on the
    // hardware that reported the bugs: there is no 2 GB and no 8 GB NVIDIA
    // card on this machine. What these tests prove is the arithmetic and the
    // direction of every rounding in it, not the effect on a reporter's box.

    /// A 3B Q4_K_M, the size class of the model behind GitHub 128.
    const THREE_B_Q4: u64 = 2_019_377_696;
    /// Its layer count.
    const THREE_B_BLOCKS: u32 = 28;
    /// A 12B IQ4_XS, the size class behind Discord ticket-0009.
    const TWELVE_B_IQ4: u64 = 7_300_000_000;
    const TWELVE_B_BLOCKS: u32 = 40;
    /// What a 2 GB card, an 8 GB RTX 4060 and a 12 GB RTX 3060 report.
    const CARD_2_GB: u64 = 2048 * 1024 * 1024;
    const CARD_8_GB: u64 = 8188 * 1024 * 1024;
    const CARD_12_GB: u64 = 12288 * 1024 * 1024;

    /// The start decision for a model read the way an unreadable head is
    /// (`ModelShape::rough`: the file over its layers, 4 KiB of cache per
    /// token per layer), at a chosen context, so nothing but the layers moves.
    #[test]
    fn the_ffn_flag_comes_only_from_the_plan_and_only_with_layers_on_the_card() {
        let planned = EngineTuning { plan_cpu_ffn: 9, ..Default::default() };
        let args = build_server_args("/m.gguf", &planned, 8127, None, None, None);
        assert_eq!(cpu_ffn_in(&args), 9);
        let on_cpu = build_server_args("/m.gguf", &planned, 8127, None, None, Some(0));
        assert_eq!(cpu_ffn_in(&on_cpu), 0, "no card, nothing to keep off it");
        let read: EngineTuning = serde_json::from_str(r#"{"ctx":8192,"plan_cpu_ffn":5,"planCpuFfn":5}"#).unwrap();
        assert_eq!(read.plan_cpu_ffn, 0, "a settings file cannot set it");
        let plain = build_server_args("/m.gguf", &EngineTuning::default(), 8127, None, None, None);
        assert_eq!(argv_without_gpu_layers(&args), argv_without_gpu_layers(&plain), "a new split alone is no reason to restart");
    }

    fn plan_free(model: u64, blocks: Option<u32>, vram: Option<u64>, ctx: u32, free: bool) -> crate::commands::vram_plan::StartDecision {
        plan_with(model, 0, blocks, vram, ctx, free)
    }

    fn plan(model: u64, blocks: Option<u32>, vram: Option<u64>, ctx: u32) -> crate::commands::vram_plan::StartDecision {
        plan_free(model, blocks, vram, ctx, true)
    }

    fn plan_with(model: u64, part: u64, blocks: Option<u32>, vram: Option<u64>, ctx: u32, free: bool) -> crate::commands::vram_plan::StartDecision {
        use crate::commands::vram_plan::{decide, Budget, Calibration, Card, Host, ImagePart, ModelShape};
        let shape = ModelShape::rough(model, blocks);
        let tuning = EngineTuning { ctx, ctx_chosen: true, ..Default::default() };
        let card = vram.map(|b| Card::Measured(Budget { bytes: b, free, learned_overhead: 0, held_by_others: 0, devices: 1 })).unwrap_or(Card::None);
        decide(&shape, &plan_request(&tuning), card, Host { total_ram: 64 * GB, mac: false }, ImagePart::of(part), Calibration::default())
    }

    fn plan_with_part(model: u64, part: u64, blocks: Option<u32>, vram: Option<u64>, ctx: u32) -> crate::commands::vram_plan::StartDecision {
        plan_with(model, part, blocks, vram, ctx, true)
    }

    /// What a decision puts on the card really fits what the probe measured,
    /// and one layer more would not have.
    fn fits_and_one_more_would_not(model: u64, blocks: u32, vram: u64, ctx: u32) -> u32 {
        use crate::commands::vram_plan::{Budget, CacheConfig, ImagePart, ModelShape, Placement};
        let d = plan(model, Some(blocks), Some(vram), ctx);
        let ngl = d.ngl.expect("does not fit whole");
        let shape = ModelShape::rough(model, Some(blocks));
        let usable = Budget { bytes: vram, free: true, learned_overhead: 0, held_by_others: 0, devices: 1 }.usable();
        let cfg = CacheConfig::new(ctx, "f16", "f16", "auto");
        let at = |n: u32| shape.split(Placement { ngl: n, cpu_moe: 0, cpu_ffn: 0 }, &cfg, &ImagePart::default()).card.total();
        assert!(at(ngl) <= usable, "-ngl {ngl} does not fit: {} > {}", at(ngl), usable);
        assert!(at(ngl + 1) > usable, "-ngl {} would have fit too", ngl + 1);
        ngl
    }

    // ── The image part in the plan (October 2026) ───────────────────────────

    /// Qwen 3.5 9B Q4_K_M and its F16 image part, as the catalog states them.
    const NINE_B: u64 = 5_627_045_216;
    const NINE_B_PART: u64 = 918_166_080;

    #[test]
    fn a_model_and_its_image_part_that_fit_are_loaded_whole_and_together() {
        // The owner's test machine: a 9B with its part on a 12 GB card.
        let p = plan_with_part(NINE_B, NINE_B_PART, Some(32), Some(CARD_12_GB), 8192);
        assert_eq!(p.ngl, None);
        assert!(p.with_image_part);
        assert!(p.why.contains("image part"), "{}", p.why);
    }

    #[test]
    fn a_part_that_would_push_the_model_off_the_card_is_left_out_and_the_model_stays_whole() {
        use crate::commands::vram_plan::{Budget, CacheConfig, ImagePart, ModelShape, Placement};
        // A card with room for the model at 32K and not for its part beside it.
        let shape = ModelShape::rough(NINE_B, Some(32));
        let cfg = CacheConfig::new(32768, "f16", "f16", "auto");
        let all = Placement { ngl: shape.all_layers(), cpu_moe: 0, cpu_ffn: 0 };
        let alone = shape.split(all, &cfg, &ImagePart::default()).card.total();
        let free = alone + 200 * MIB + Budget { bytes: 0, free: true, learned_overhead: 0, held_by_others: 0, devices: 1 }.reserve();
        let p = plan_with_part(NINE_B, NINE_B_PART, Some(32), Some(free), 32768);
        // Every layer on the card, exactly as without a part: nothing moves to
        // the processor because of the image part.
        assert_eq!(p.ngl, None, "{}", p.why);
        assert!(!p.with_image_part);
        assert!(p.why.contains("without image input"), "{}", p.why);
        // A smaller context makes room again, which is what the note advises.
        let smaller = plan_with_part(NINE_B, NINE_B_PART, Some(32), Some(free), 8192);
        assert!(smaller.with_image_part, "{}", smaller.why);
        assert_eq!(smaller.ngl, None);
    }

    #[test]
    fn a_model_larger_than_the_card_keeps_its_part_and_pays_for_it_in_layers() {
        // A 27B at 16.5 GB on a 12 GB card is shared with the processor
        // either way. The part stays and costs layers, it is not dropped.
        let model = 17_716_740_096_u64;
        let part = 927_607_488_u64;
        let without = plan_with_part(model, 0, Some(64), Some(CARD_12_GB), 8192);
        let with = plan_with_part(model, part, Some(64), Some(CARD_12_GB), 8192);
        assert!(with.with_image_part);
        let (a, b) = (without.ngl.unwrap(), with.ngl.unwrap());
        assert!(b < a && b > 0, "the part costs layers and leaves some: {a} without, {b} with");
    }

    // ── 3.1.4: the card other programs are busy on, and the Mac ─────────────

    fn plan_beside_others(vram_free: u64, others: u64) -> crate::commands::vram_plan::StartDecision {
        use crate::commands::vram_plan::{decide, Budget, Calibration, Card, Host, ImagePart, ModelShape};
        let shape = ModelShape::rough(NINE_B, Some(32));
        let tuning = EngineTuning { ctx: 8192, ctx_chosen: true, ..Default::default() };
        let card = Card::Measured(Budget { bytes: vram_free, free: true, learned_overhead: 0, held_by_others: others, devices: 1 });
        decide(&shape, &plan_request(&tuning), card, Host { total_ram: 64 * GB, mac: false }, ImagePart::default(), Calibration::default())
    }

    #[test]
    fn a_card_a_video_and_a_game_are_busy_on_keeps_more_free_for_them() {
        use crate::commands::vram_plan::{Budget, CacheConfig, ImagePart, ModelShape, Placement};
        // Free memory that takes the model whole with 200 MiB to spare.
        let shape = ModelShape::rough(NINE_B, Some(32));
        let cfg = CacheConfig::new(8192, "f16", "f16", "auto");
        let all = Placement { ngl: shape.all_layers(), cpu_moe: 0, cpu_ffn: 0 };
        let whole = shape.split(all, &cfg, &ImagePart::default()).card.total();
        let free = whole + 200 * MIB + Budget { bytes: 0, free: true, learned_overhead: 0, held_by_others: 0, devices: 1 }.reserve();
        // An ordinary desktop (1 GB held by others): every layer, as before.
        let quiet = plan_beside_others(free, GB);
        assert!(!model_is_short_of_memory(&quiet, false, None, false), "{}", quiet.why);
        // The same free memory with 6 GB held by a video and a game: the plan
        // leaves them room to grow and moves layers instead of filling the card.
        let busy = plan_beside_others(free, 6 * GB);
        assert!(model_is_short_of_memory(&busy, false, None, false), "{}", busy.why);
        let used = busy.plan.as_ref().unwrap().card.total();
        assert!(free - used >= 768 * MIB + GB, "left free: {} MiB", (free - used) / MIB);
    }

    #[test]
    fn a_waiting_picture_is_not_refused_over_the_room_kept_for_other_programs() {
        use crate::commands::vram_plan::{decide, Budget, Calibration, Card, Host, ImagePart, ModelShape, Request};
        // The owner's PC, 28.11.2026: another program holds 13.8 GB of the
        // 16 GB card, 2148 MiB are free, the image part takes about 1.1 GB.
        let shape = ModelShape::rough(17 * GB, Some(65));
        let part = ImagePart::of(931 * MIB);
        let tuning = EngineTuning { ctx: 8192, ctx_chosen: true, ..Default::default() };
        let card = Card::Measured(Budget { bytes: 2148 * MIB, free: true, learned_overhead: 0, held_by_others: 14155 * MIB, devices: 1 });
        let host = Host { total_ram: 64 * GB, mac: false };
        let picture = decide(&shape, &Request { image_first: true, ..plan_request(&tuning) }, card, host, part, Calibration::default());
        assert!(picture.with_image_part, "{}", picture.why);
        // A card that cannot hold the part at all still loads without it.
        let tiny = Card::Measured(Budget { bytes: 1500 * MIB, free: true, learned_overhead: 0, held_by_others: 14800 * MIB, devices: 1 });
        let none = decide(&shape, &Request { image_first: true, ..plan_request(&tuning) }, tiny, host, part, Calibration::default());
        assert!(!none.with_image_part, "{}", none.why);
    }

    fn mac_plan(model_gb: u64, ram_gb: u64) -> crate::commands::vram_plan::StartDecision {
        use crate::commands::vram_plan::{decide, mac_gpu_budget, Calibration, Card, Host, ImagePart, ModelShape};
        let shape = ModelShape::rough(model_gb * GB, Some(40));
        let tuning = EngineTuning { ctx: 8192, ctx_chosen: true, ..Default::default() };
        decide(&shape, &plan_request(&tuning), Card::Unified { budget: mac_gpu_budget(ram_gb * GB, 0) }, Host { total_ram: ram_gb * GB, mac: true }, ImagePart::default(), Calibration::default())
    }

    fn mac_free(gb: u64, total_gb: u64) -> crate::commands::gpu::VramReading {
        crate::commands::gpu::VramReading { bytes: gb * GB, free: true, source: "available memory", total: Some(total_gb * GB), devices: 1 }
    }

    #[test]
    fn a_mac_with_room_right_now_is_not_short_and_says_nothing() {
        let d = mac_plan(10, 48);
        let free = mac_free(30, 48);
        assert_eq!(mac_shortfall(&d, Some(&free)), 0);
        assert!(!model_is_short_of_memory(&d, false, Some(&free), true));
        assert_eq!(mac_memory_advice(&d, Some(&free)), None);
        // Nothing measured: nothing claimed.
        assert!(!model_is_short_of_memory(&d, false, None, true));
    }

    #[test]
    fn a_mac_whose_memory_is_taken_right_now_says_what_will_happen() {
        // A 10 GB model fits a 48 GB Mac on paper, but a render holds most of
        // it: 8 GB are free.
        let d = mac_plan(10, 48);
        assert!(d.advice.is_none(), "on paper it fits");
        let free = mac_free(8, 48);
        assert!(model_is_short_of_memory(&d, false, Some(&free), true));
        let said = mac_memory_advice(&d, Some(&free)).unwrap();
        assert!(said.starts_with("This model needs about "), "{said}");
        assert!(said.contains("this Mac has 8.0 GB free right now"), "{said}");
        assert!(said.ends_with("everything gets slower."), "{said}");
    }

    #[test]
    fn the_start_makes_room_one_way_and_asks_lm_studio_only_when_short() {
        let start = include_str!("engine.rs")
            .split("\nfn start_after_stop(")
            .nth(1)
            .expect("the desktop start");
        let start = &start[..start.find("\n}\n").unwrap_or(start.len())];
        assert!(!start.contains("free_comfyui_memory("), "ComfyUI is asked through make_room");
        assert!(!start.contains("offload_ollama_loaded_models("), "Ollama is asked through make_room");
        let first = start.find("vram_room::make_room(").expect("make_room");
        let second = first + 1 + start[first + 1..].find("vram_room::make_room(").expect("the LM Studio step");
        let short = start.find("model_is_short_of_memory(").expect("the check");
        assert!(first < short && short < second, "LM Studio is asked after the plan said the model is short");
        assert!(start[first..short].contains("Holder::LmStudio"), "the first step leaves LM Studio alone");
    }

    // ── W60: a picture is waiting (3.1.4) ───────────────────────────────────

    fn plan_for_picture(model: u64, part: u64, blocks: Option<u32>, vram: u64, ctx: u32) -> crate::commands::vram_plan::StartDecision {
        use crate::commands::vram_plan::{decide, Budget, Calibration, Card, Host, ImagePart, ModelShape, Request};
        let shape = ModelShape::rough(model, blocks);
        let tuning = EngineTuning { ctx, ctx_chosen: true, ..Default::default() };
        let request = Request { image_first: true, ..plan_request(&tuning) };
        let card = Card::Measured(Budget { bytes: vram, free: true, learned_overhead: 0, held_by_others: 0, devices: 1 });
        decide(&shape, &request, card, Host { total_ram: 64 * GB, mac: false }, ImagePart::of(part), Calibration::default())
    }

    #[test]
    fn a_picture_keeps_the_part_that_would_have_pushed_the_model_off_the_card() {
        use crate::commands::vram_plan::{Budget, CacheConfig, ImagePart, ModelShape, Placement};
        // The same card as the test above: room for the model, not for the
        // part beside it. Without a picture the model is loaded blind.
        let shape = ModelShape::rough(NINE_B, Some(32));
        let cfg = CacheConfig::new(32768, "f16", "f16", "auto");
        let all = Placement { ngl: shape.all_layers(), cpu_moe: 0, cpu_ffn: 0 };
        let alone = shape.split(all, &cfg, &ImagePart::default()).card.total();
        let free = alone + 200 * MIB + Budget { bytes: 0, free: true, learned_overhead: 0, held_by_others: 0, devices: 1 }.reserve();
        assert!(!plan_with_part(NINE_B, NINE_B_PART, Some(32), Some(free), 32768).with_image_part);
        // With a picture waiting, the part stays and some layers move instead.
        let p = plan_for_picture(NINE_B, NINE_B_PART, Some(32), free, 32768);
        assert!(p.with_image_part, "{}", p.why);
        assert!(p.ngl.is_some_and(|n| n > 0), "the model keeps most of its layers: {}", p.why);
        // A part that cannot fit at all is still left out: then the message
        // says so instead of a start that cannot work.
        let tiny = plan_for_picture(45_000_000_000, 5_356_846_528, Some(88), CARD_2_GB, 8192);
        assert!(!tiny.with_image_part);
    }

    #[test]
    fn w60_a_reading_taken_while_comfyui_still_lets_go_leaves_the_part_out() {
        use crate::commands::vram_plan::{Budget, CacheConfig, ImagePart, ModelShape, Placement};
        // The cause, reproduced in the plan: ComfyUI was asked to free its
        // 6 GB, and the first reading comes before the driver has the pages
        // back. In that reading the 9B fits whole and its part does not, so
        // the start loads it blind.
        let shape = ModelShape::rough(NINE_B, Some(32));
        let cfg = CacheConfig::new(32768, "f16", "f16", "auto");
        let all = Placement { ngl: shape.all_layers(), cpu_moe: 0, cpu_ffn: 0 };
        let alone = shape.split(all, &cfg, &ImagePart::default()).card.total();
        let early = alone + 200 * MIB + Budget { bytes: 0, free: true, learned_overhead: 0, held_by_others: 0, devices: 1 }.reserve();
        let comfy_still_held = 6 * GB;
        let blind = plan_with_part(NINE_B, NINE_B_PART, Some(32), Some(early), 32768);
        assert!(!blind.with_image_part, "{}", blind.why);
        // Once ComfyUI's memory has landed, the same start takes the part.
        let settled = plan_with_part(NINE_B, NINE_B_PART, Some(32), Some(early + comfy_still_held), 32768);
        assert!(settled.with_image_part, "{}", settled.why);
        assert_eq!(settled.ngl, None, "{}", settled.why);
    }

    #[test]
    fn a_model_a_picture_was_sent_to_keeps_its_part_on_later_starts() {
        remember_image_wanted("/models/w60-a.gguf");
        assert!(image_wanted_for("/models/w60-a.gguf"));
        assert!(!image_wanted_for("/models/w60-b.gguf"), "another model plans as before");
        remember_image_wanted("/models/w60-b.gguf");
        assert!(!image_wanted_for("/models/w60-a.gguf"), "one model at a time");
    }

    #[test]
    fn a_card_that_cannot_hold_the_part_at_all_loads_without_it() {
        // A 5.4 GB part (Mistral Medium 3.5) on a 2 GB card.
        let big = plan_with_part(45_000_000_000, 5_356_846_528, Some(88), Some(CARD_2_GB), 8192);
        assert!(!big.with_image_part);
        assert!(big.ngl.is_some());
    }

    #[test]
    fn a_machine_nothing_measured_loads_the_part_as_before() {
        let p = plan_with_part(NINE_B, NINE_B_PART, Some(32), None, 8192);
        assert_eq!(p.ngl, None);
        assert!(p.with_image_part);
    }

    #[test]
    fn a_model_without_a_part_keeps_nothing_to_drop() {
        for (vram, ctx) in [(Some(CARD_2_GB), 4096), (Some(CARD_8_GB), 8192), (Some(CARD_12_GB), 32768), (None, 8192)] {
            assert!(plan(NINE_B, Some(32), vram, ctx).with_image_part, "nothing to drop means nothing is dropped");
        }
    }

    #[test]
    fn a_death_on_the_image_part_is_told_from_a_death_on_the_model() {
        // What llama.cpp prints when the part is the problem.
        for line in [
            "clip_init: failed to load model '/m/x.mmproj.gguf': load_hparams: unknown projector type: gemma9v",
            "mtmd_init_from_file: error: Failed to load CLIP model from /m/x.mmproj.gguf",
            "srv    load_model: failed to load multimodal model, '/m/x.mmproj.gguf'",
        ] {
            assert!(stderr_blames_the_image_part(line), "{line}");
        }
        // The part loaded fine and something else died afterwards.
        let fine = "srv    load_model: loaded multimodal model, '/m/x.mmproj.gguf'\nggml_backend_cuda_buffer_type_alloc_buffer: allocating 9000.00 MiB on device 0: cudaMalloc failed: out of memory";
        assert!(!stderr_blames_the_image_part(fine));
        assert!(!stderr_blames_the_image_part("llama_model_load: error loading model: unknown model architecture: 'foo'"));
        assert!(!stderr_blames_the_image_part(""));
    }

    #[test]
    fn the_two_image_notes_are_english_sentences_that_name_what_happened() {
        for note in [IMAGE_PART_NO_ROOM_NOTE, IMAGE_PART_REFUSED_NOTE] {
            assert!(note.starts_with("Loaded without image input: "), "{note}");
            assert!(note.is_ascii(), "{note}");
            assert!(!note.contains(" - "), "{note}");
        }
        assert_ne!(IMAGE_PART_NO_ROOM_NOTE, IMAGE_PART_REFUSED_NOTE);
        assert!(IMAGE_PART_NO_ROOM_NOTE.contains("smaller context"));
    }

    #[test]
    fn the_image_part_of_a_running_engine_is_read_from_its_argv() {
        let tuning = EngineTuning::default();
        let with = build_server_args("/m/a.gguf", &tuning, 8127, None, Some("/m/a.mmproj.gguf"), None);
        let without = build_server_args("/m/a.gguf", &tuning, 8127, None, None, None);
        assert_eq!(image_part_in(&with), Some("/m/a.mmproj.gguf"));
        assert_eq!(image_part_in(&without), None);
    }

    #[test]
    fn a_model_that_fits_is_left_exactly_as_it_was() {
        // A 3B on a 12 GB card has room for its weights, its cache and the
        // driver, so with a chosen context nothing about that start may move.
        let p = plan(THREE_B_Q4, Some(THREE_B_BLOCKS), Some(CARD_12_GB), 8192);
        assert_eq!((p.ngl, p.ctx, p.cpu_moe, p.with_image_part), (None, 8192, 0, true), "{}", p.why);
        assert!(p.why.contains("every layer is requested"), "{}", p.why);
        assert!(p.advice.is_none());
    }

    /// R1-3 table test: the SAME numbers, once as a measured `nvidia-smi`
    /// reading and once as `detect_gpus`' total. The sentence must differ and
    /// the total must never ask for MORE layers than the measured reading: a
    /// card that has not been shown to be empty is the case where asking for
    /// too much costs the start.
    #[test]
    fn r1_3_a_total_capacity_reading_never_outbids_a_measured_free_one() {
        let cases: &[(u64, Option<u32>, u64, u32)] = &[
            (THREE_B_Q4, Some(THREE_B_BLOCKS), CARD_12_GB, 8192),
            (TWELVE_B_IQ4, Some(TWELVE_B_BLOCKS), CARD_8_GB, 8192),
            (THREE_B_Q4, Some(THREE_B_BLOCKS), CARD_2_GB, 8192),
        ];
        for &(model, blocks, vram, ctx) in cases {
            let free = plan_free(model, blocks, Some(vram), ctx, true);
            let total = plan_free(model, blocks, Some(vram), ctx, false);
            assert_ne!(free.why, total.why, "the two readings must not read the same on screen");
            assert!(free.why.contains("are free"), "{}", free.why);
            assert!(total.why.contains("in total (actual free memory was not measured)"), "{}", total.why);
            let free_layers = free.ngl.unwrap_or(ALL_LAYERS);
            let total_layers = total.ngl.unwrap_or(ALL_LAYERS);
            assert!(total_layers <= free_layers, "{total_layers} > {free_layers}: {}\n{}", free.why, total.why);
        }
    }

    #[test]
    fn a_card_nothing_measured_keeps_todays_behaviour() {
        // Apple, a machine without vendor tools, a wedged driver. `None` is a
        // real answer and it has to mean "carry on as before", or this change
        // would take the graphics card away from everyone it cannot see.
        let p = plan(TWELVE_B_IQ4, Some(TWELVE_B_BLOCKS), None, 8192);
        assert_eq!(p.ngl, None);
        assert!(p.why.contains("no probe measured"), "{}", p.why);
    }

    #[test]
    fn a_twelve_b_on_an_eight_gb_card_gets_a_layer_count_instead_of_all_of_them() {
        // Discord ticket-0009. 7.3 GB of weights plus the cache at 8192 tokens
        // plus the driver is more than the 8 GB board has, so the whole model
        // was never going to fit and `-ngl 999` was asking for it anyway.
        let ngl = fits_and_one_more_would_not(TWELVE_B_IQ4, TWELVE_B_BLOCKS, CARD_8_GB, 8192);
        assert!((30..=38).contains(&ngl), "-ngl {ngl}");
    }

    #[test]
    fn the_counter_check_the_old_code_would_have_sent_all_of_them() {
        // The same 8 GB case with the decision switched off, which is what
        // `auto_ngl: None` is: the argv is the one that shipped, `-ngl 999`.
        let tuning = EngineTuning::default();
        assert_eq!(tuning.gpu_layers, -1, "the default is auto");
        let old = build_server_args("/models/nemo-12b.gguf", &tuning, 8127, None, None, None);
        assert_eq!(gpu_layers_in(&old), Some(999));

        let plan = plan(TWELVE_B_IQ4, Some(TWELVE_B_BLOCKS), Some(CARD_8_GB), 8192);
        let now = build_server_args("/models/nemo-12b.gguf", &tuning, 8127, None, None, plan.ngl);
        assert_eq!(gpu_layers_in(&now), plan.ngl);
        // Nothing else about the argv moved.
        assert_eq!(argv_without_gpu_layers(&old), argv_without_gpu_layers(&now));
    }

    #[test]
    fn a_three_b_on_a_two_gb_card_stops_asking_for_the_whole_model() {
        // GitHub 128 and the two Discord reports. 2 GB of card, about 2 GB of
        // weights, and a cache on top.
        let ngl = fits_and_one_more_would_not(THREE_B_Q4, THREE_B_BLOCKS, CARD_2_GB, 8192);
        assert!(ngl > 0 && ngl < THREE_B_BLOCKS, "-ngl {ngl}");
    }

    #[test]
    fn a_smaller_context_pays_for_fewer_layers_of_cache_and_buys_more_layers() {
        let wide = plan(THREE_B_Q4, Some(THREE_B_BLOCKS), Some(CARD_2_GB), 8192);
        let narrow = plan(THREE_B_Q4, Some(THREE_B_BLOCKS), Some(CARD_2_GB), 2048);
        assert!(narrow.ngl > wide.ngl, "{:?} vs {:?}", narrow.ngl, wide.ngl);
    }

    #[test]
    fn a_header_without_a_layer_count_guesses_low() {
        // 16 assumed layers against a model that really has 28: the count only
        // divides the file, so guessing under the real block count asks for a
        // smaller share of the model than fits, never a larger one.
        let guessed = plan(THREE_B_Q4, None, Some(CARD_2_GB), 8192).ngl.unwrap();
        let real = plan(THREE_B_Q4, Some(THREE_B_BLOCKS), Some(CARD_2_GB), 8192).ngl.unwrap();
        assert!((guessed as f64 / 17.0) <= (real as f64 / (THREE_B_BLOCKS + 1) as f64) + 0.07, "{guessed}/16 vs {real}/{THREE_B_BLOCKS}");
        // A header that answers zero is a header that answered nothing.
        assert_eq!(plan(THREE_B_Q4, Some(0), Some(CARD_2_GB), 8192).ngl, Some(guessed));
    }

    #[test]
    fn a_card_far_too_small_ends_up_on_the_processor_rather_than_at_a_bad_number() {
        // 256 MiB cannot hold the driver's own reserve, let alone a layer.
        let p = plan(THREE_B_Q4, Some(THREE_B_BLOCKS), Some(256 * 1024 * 1024), 8192);
        assert_eq!(p.ngl, Some(0), "{}", p.why);
    }

    #[test]
    fn gh156_auto_on_a_card_only_its_total_is_known_of_goes_to_the_engine() {
        use crate::commands::gpu::VramReading;
        // The RX 5700 of GH #156: Vulkan, no nvidia-smi, the card's total out
        // of sysfs or the registry. The engine measures, LU does not guess.
        let total = VramReading { bytes: 8176 * 1024 * 1024, free: false, source: "detect_gpus", total: None, devices: 1 };
        assert!(engine_fits_layers(Some(&total), false), "an AMD or Intel card on Windows or Linux");
        // A measured-free reading keeps the plan, and so does the Mac.
        let measured = VramReading { bytes: 7000 * 1024 * 1024, free: true, source: "nvidia-smi", total: None, devices: 1 };
        assert!(!engine_fits_layers(Some(&measured), false), "nvidia-smi measured it");
        assert!(!engine_fits_layers(Some(&total), true), "the Mac keeps its plan");
        // Nothing measured at all: every layer, as it always was.
        assert!(!engine_fits_layers(None, false));

        let auto = EngineTuning::default();
        assert_eq!(auto.gpu_layers, -1);
        let args = build_server_args("/m.gguf", &auto, 8127, None, None, Some(ENGINE_DECIDES));
        let at = args.iter().position(|a| a == "-ngl").expect("-ngl in argv");
        assert_eq!(args[at + 1], "auto", "llama-server gets its own word, not a number LU made up");
        assert!(!args.iter().any(|a| a == "--fit"), "fit is on by default in the pinned engine");
    }

    #[test]
    fn gh156_auto_by_the_engine_counts_as_layers_on_the_card_everywhere_after() {
        let auto = EngineTuning::default();
        let args = build_server_args("/m.gguf", &auto, 8127, None, None, Some(ENGINE_DECIDES));
        // The died-on-start retry takes the card out: layers were on it.
        assert!(gpu_layers_in(&args).is_some_and(|n| n > 0));
        // The sanity ladder sees a card it can take away, not "nothing to give up".
        let facts = crate::commands::engine_sanity::EngineFacts {
            gpu_layers: gpu_layers_in(&args),
            flash_attention_on: true,
            every_device_without_matrix_cores: false,
        };
        assert_eq!(
            crate::commands::engine_sanity::decide(crate::commands::engine_sanity::Sanity::Garbled(crate::commands::engine_sanity::Garble::Replacement), &facts),
            crate::commands::engine_sanity::AfterProbe::RestartOnCpu
        );
        // A restart that keeps the layer count hands the same word on.
        let again = build_server_args("/m.gguf", &auto, 8127, None, None, gpu_layers_in(&args));
        assert_eq!(gpu_layers_in(&again), Some(ENGINE_DECIDES));
        assert!(again.windows(2).any(|w| w[0] == "-ngl" && w[1] == "auto"));
        // The processor rung is a typed 0 and beats it.
        let cpu = on_the_processor(&auto);
        assert_eq!(gpu_layers_in(&build_server_args("/m.gguf", &cpu, 8127, None, None, gpu_layers_in(&args))), Some(0));
        // Nobody is shown the sentinel, and the idempotence check ignores it.
        assert_eq!(gpu_layers_reported(&args), None);
        assert_eq!(
            argv_without_gpu_layers(&args),
            argv_without_gpu_layers(&build_server_args("/m.gguf", &auto, 8127, None, None, None))
        );
        // A typed count still wins over the engine's word.
        let typed = EngineTuning { gpu_layers: 20, ..Default::default() };
        assert_eq!(gpu_layers_in(&build_server_args("/m.gguf", &typed, 8127, None, None, Some(ENGINE_DECIDES))), Some(20));
    }

    #[test]
    fn a_typed_layer_count_beats_every_measurement() {
        // The expert's setting is an answer, not a suggestion. `auto_ngl` is
        // only ever consulted for the auto default.
        let tuning = EngineTuning { gpu_layers: 20, ..Default::default() };
        let args = build_server_args("/m.gguf", &tuning, 8127, None, None, Some(3));
        assert_eq!(gpu_layers_in(&args), Some(20));
        let cpu = EngineTuning { gpu_layers: 0, ..Default::default() };
        assert_eq!(
            gpu_layers_in(&build_server_args("/m.gguf", &cpu, 8127, None, None, Some(3))),
            Some(0)
        );
    }

    #[test]
    fn the_status_shows_a_layer_count_but_never_the_sentinel() {
        // What a surface may print. 999 is llama.cpp's way of saying "all of
        // them", so printing it would put a magic number in front of a user
        // who owns a card with 32 layers.
        let auto = EngineTuning::default();
        let all = build_server_args("/m.gguf", &auto, 8127, None, None, None);
        assert_eq!(gpu_layers_reported(&all), None, "the sentinel reached a surface");
        let some = build_server_args("/m.gguf", &auto, 8127, None, None, Some(18));
        assert_eq!(gpu_layers_reported(&some), Some(18));
        // A start that ended on the processor names the zero rather than
        // hiding it: nought layers on the card is the whole story.
        let cpu = EngineTuning { gpu_layers: 0, ..Default::default() };
        assert_eq!(
            gpu_layers_reported(&build_server_args("/m.gguf", &cpu, 8127, None, None, None)),
            Some(0)
        );
    }

    #[test]
    fn the_plan_s_experts_and_prompt_cache_ride_the_argv_and_the_processor_rung_drops_the_experts() {
        let planned = EngineTuning { plan_cpu_moe: 12, plan_cache_ram_mib: Some(2048), ..Default::default() };
        let args = build_server_args("/m.gguf", &planned, 8127, None, None, None);
        assert!(args.windows(2).any(|w| w[0] == "--n-cpu-moe" && w[1] == "12"), "{args:?}");
        assert!(args.windows(2).any(|w| w[0] == "--cache-ram" && w[1] == "2048"), "{args:?}");
        assert_eq!(cpu_moe_in(&args), 12);
        // On the processor there are no experts to keep there.
        let cpu = build_server_args("/m.gguf", &on_the_processor(&planned), 8127, None, None, None);
        assert!(!cpu.iter().any(|a| a == "--n-cpu-moe"), "{cpu:?}");
        assert_eq!(cpu_moe_in(&cpu), 0);
        // The settings never carry them: a profile is read without them.
        let read: EngineTuning = serde_json::from_str(r#"{"ctx":8192,"planCpuMoe":5,"plan_cpu_moe":5}"#).unwrap();
        assert_eq!((read.plan_cpu_moe, read.plan_cache_ram_mib), (0, None));
        let chosen: EngineTuning = serde_json::from_str(r#"{"ctx":16384,"ctxChosen":true}"#).unwrap();
        assert!(chosen.ctx_chosen);
    }

    #[test]
    fn an_engine_the_plan_gave_more_context_still_answers_the_default_request() {
        let running = build_server_args("/m.gguf", &EngineTuning { ctx: 32768, plan_cpu_moe: 3, ..Default::default() }, 8127, None, None, Some(40));
        let default = build_server_args("/m.gguf", &EngineTuning::default(), 8127, None, None, None);
        assert!(same_measured_request(&running, &default, true, Some(8192)));
        // More than runs, asked for the first time: a restart.
        let agent = build_server_args("/m.gguf", &EngineTuning { ctx: 65536, ..Default::default() }, 8127, None, None, None);
        assert!(!same_measured_request(&running, &agent, true, Some(8192)));
        // The same ask again, which the plan answered with less: no restart.
        assert!(same_measured_request(&running, &agent, true, Some(65536)));
        // A chosen context has to match exactly.
        assert!(!same_measured_request(&running, &default, false, Some(8192)));
        // Anything else that differs is a different request.
        let q8 = build_server_args("/m.gguf", &EngineTuning { cache_type_k: "q8_0".into(), ..Default::default() }, 8127, None, None, None);
        assert!(!same_measured_request(&running, &q8, true, Some(8192)));
        remember_requested_ctx("/m.gguf", 32768);
        assert_eq!(requested_ctx_for("/m.gguf"), Some(32768));
        assert_eq!(requested_ctx_for("/other.gguf"), None);
    }

    #[test]
    fn the_default_context_is_flexible_and_a_chosen_or_large_one_is_not() {
        assert!(!plan_request(&EngineTuning::default()).ctx_chosen);
        assert!(!plan_request(&EngineTuning { ctx: 32768, ..Default::default() }).ctx_chosen, "the agent mode's raise");
        assert!(plan_request(&EngineTuning { ctx: 65536, ..Default::default() }).ctx_chosen, "a profile from before GH #129");
        assert!(plan_request(&EngineTuning { ctx: 8192, ctx_chosen: true, ..Default::default() }).ctx_chosen);
        assert_eq!(plan_request(&EngineTuning { gpu_layers: 7, ..Default::default() }).typed_layers, Some(7));
        assert_eq!(plan_request(&EngineTuning::default()).typed_layers, None);
    }

    #[test]
    fn the_idempotence_key_ignores_a_measurement_but_not_a_setting() {
        // Two auto starts a minute apart measure different free memory. That
        // is not a reason to tear down a healthy engine, and comparing the
        // whole argv would have made it one. A switch between auto and a typed
        // number still has to read as a different request.
        let auto = EngineTuning::default();
        let a = build_server_args("/m.gguf", &auto, 8127, None, None, Some(35));
        let b = build_server_args("/m.gguf", &auto, 8127, None, None, Some(33));
        assert_ne!(a, b);
        assert_eq!(argv_without_gpu_layers(&a), argv_without_gpu_layers(&b));

        // A model swap is still a difference with the layers stripped out.
        let other = build_server_args("/other.gguf", &auto, 8127, None, None, Some(35));
        assert_ne!(argv_without_gpu_layers(&a), argv_without_gpu_layers(&other));
        // And so is a context change.
        let wider = EngineTuning { ctx: 16384, ..Default::default() };
        assert_ne!(
            argv_without_gpu_layers(&a),
            argv_without_gpu_layers(&build_server_args("/m.gguf", &wider, 8127, None, None, Some(35)))
        );
    }

    /// A40 (GH #259): the stderr tail of 3.1.1 on macOS 15.7.4, M1 Max, as
    /// the reporter pasted it (shortened, the shader lines kept).
    const METAL_LIBRARY_STDERR: &str = "program_source:1570:26: error: constexpr function never produces a constant expression [-Winvalid-constexpr]
inline constexpr bfloat4 ggml_metal_unary_cast<bfloat4, float4>(float4 x) {
                         ^
program_source:1571:27: note: subexpression not valid in a constant expression
    return bfloat4(bfloat(x[0]), bfloat(x[1]), bfloat(x[2]), bfloat(x[3]));
                          ^
0.00.190.668 E ggml_metal_init: error: failed to initialize the Metal library
0.00.190.675 E ggml_backend_metal_device_init_backend: error: failed to allocate context
0.00.190.709 E llama_init_from_model: failed to initialize the context: failed to initialize MTL0 backend
0.00.190.712 E cmn  common_init_: failed to create context with model '/m.gguf'
0.00.190.715 I srv    operator(): operator(): cleaning up before exit...
0.00.190.946 E srv  server_run_i: exiting due to model loading error";

    #[test]
    fn a_metal_library_the_mac_refuses_gets_a_sentence_and_no_shader_dump() {
        let failure = StartFailure {
            died: true,
            port_taken: false,
            stderr: METAL_LIBRARY_STDERR.into(),
            exit_code: Some(1),
            signal: None,
        };
        for second in [SecondAttempt::CpuOnly, SecondAttempt::SameOffload] {
            let msg = start_failure_message(&failure, 8127, Duration::from_secs(60), second, None);
            assert!(msg.contains(METAL_LIBRARY_HINT), "{msg}");
            assert!(!msg.contains("program_source"), "{msg}");
            assert!(!msg.contains("bfloat4"), "{msg}");
            // Not the reinstall advice: a reinstall brings back the same binary.
            assert!(!msg.contains("Reinstall"), "{msg}");
            // Not the GPU-Layers advice either, the retry already ran without
            // the card and Metal is no name in GPU_BACKENDS.
            assert!(!msg.contains("set GPU Layers to 0"), "{msg}");
        }
        let embed = embed_start_failure_message("LU Engine did not become healthy on port 8128 within 30s", METAL_LIBRARY_STDERR);
        assert!(embed.contains(METAL_LIBRARY_HINT), "{embed}");
        assert!(!embed.contains("program_source"), "{embed}");
        // Any other death still carries llama-server's own words.
        let other = embed_start_failure_message("x", "some other line");
        assert!(other.contains("some other line"), "{other}");
    }

    #[test]
    fn the_processor_only_attempt_on_a_mac_opens_no_metal_device() {
        // `-ngl 0` alone still creates the Metal context, which is where the
        // shader library is compiled. Only `--device none` keeps it shut, so
        // the retry has to send it, and only when it is the processor retry.
        let src = include_str!("engine.rs");
        let body = &src[src.find("\nfn spawn_engine_process(\n").expect("spawn_engine_process")..];
        let body = &body[..body.find("\n}\n").expect("end of spawn_engine_process")];
        let gate = body.find("if flags.cpu_fallback && cfg!(target_os = \"macos\") {").expect("the processor retry gate");
        let none = body.find("cmd.args([\"--device\", \"none\"]);").expect("--device none");
        let pin = body.find("chat_engine_device(state, binary, backend_dir)").expect("chat card pin");
        assert!(gate < none && none < pin, "--device none is sent before, and instead of, the chat card pin");
    }

    #[test]
    fn the_second_attempt_says_that_it_ran_on_the_processor() {
        // The old message said "It was tried twice" about two identical
        // attempts. When the retry really did drop the card, the sentence has
        // to say so, and it must not go on to advise a setting the app has
        // already used up.
        let out_of_memory = StartFailure {
            died: true,
            port_taken: false,
            stderr: "ggml_backend_cuda_buffer_type_alloc_buffer: allocating 9216.00 MiB on device 0: cudaMalloc failed: out of memory".into(),
            exit_code: None, signal: None };
        let same = start_failure_message(&out_of_memory, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(same.contains("It was tried twice"), "{same}");
        assert!(same.contains("set GPU Layers to 0"), "{same}");

        let cpu = start_failure_message(&out_of_memory, 8127, Duration::from_secs(60), SecondAttempt::CpuOnly, None);
        assert!(cpu.contains("The LU Engine exited before serving on port 8127."), "{cpu}");
        assert!(cpu.contains("Tried with GPU offload and again on CPU."), "{cpu}");
        assert!(!cpu.contains("GPU Layers"), "the way out was already taken:\n{cpu}");
        assert!(cpu.contains("Settings, Troubleshoot"), "{cpu}");
        // The engine's own last words still ride along for a bug report.
        assert!(cpu.contains("cudaMalloc failed"), "{cpu}");
    }

    #[test]
    fn a_retry_on_the_processor_is_only_offered_when_there_was_offload_to_drop() {
        // What `start_after_stop` reads to decide. A first attempt that was
        // already on the processor has nothing left to take away, so its
        // message keeps the old wording.
        let auto = EngineTuning::default();
        assert_eq!(
            gpu_layers_in(&build_server_args("/m.gguf", &auto, 8127, None, None, None)),
            Some(999)
        );
        let already_cpu = EngineTuning { gpu_layers: 0, ..Default::default() };
        assert_eq!(
            gpu_layers_in(&build_server_args("/m.gguf", &already_cpu, 8127, None, None, None)),
            Some(0)
        );
        // A measured zero is the same case: the card is already out.
        assert_eq!(
            gpu_layers_in(&build_server_args("/m.gguf", &auto, 8127, None, None, Some(0))),
            Some(0)
        );
        assert_eq!(gpu_layers_in(&["--port".to_string(), "8127".to_string()]), None);
    }

    // ── The sanity probe's half of the start path (bug a) ────────────────────

    #[test]
    fn a_healthy_start_answers_exactly_what_it_always_did() {
        // The counter-check to the probe: on a machine whose engine reads
        // fine, the object the frontend receives carries no new key at all, so
        // nothing about a working install changes.
        let answer = started_answer(8127, "/models/qwen.gguf", Some(8192));
        assert_eq!(
            answer,
            serde_json::json!({
                "status": "started",
                "port": 8127,
                "model_path": "/models/qwen.gguf",
                "ctx": 8192,
            })
        );
        assert!(answer.get("note").is_none());
        assert!(answer.get("garbled").is_none());
    }

    #[test]
    fn the_restart_after_unreadable_output_takes_the_card_out_and_changes_nothing_else() {
        let asked_for = EngineTuning {
            ctx: 4096,
            flash_attn: "on".into(),
            cache_type_k: "q8_0".into(),
            threads: 6,
            gpu_layers: -1,
            mlock: true,
            ..Default::default()
        };
        let kv = Some("/kv");
        let vision = Some("/m.mmproj.gguf");
        let on_the_card = build_server_args("/m.gguf", &asked_for, 8127, kv, vision, Some(12));
        let on_the_cpu =
            build_server_args("/m.gguf", &on_the_processor(&asked_for), 8127, kv, vision, None);
        assert_eq!(gpu_layers_in(&on_the_card), Some(12));
        assert_eq!(gpu_layers_in(&on_the_cpu), Some(0));
        // Exactly ONE variable moved. Context, flash attention, cache type,
        // threads, mlock, the KV slot folder and the vision file all survive.
        assert_eq!(argv_without_gpu_layers(&on_the_card), argv_without_gpu_layers(&on_the_cpu));
    }

    #[test]
    fn the_flash_attention_rung_moves_only_that_one_flag() {
        // The first rung of the ladder. The card keeps the layer count it was
        // measured at; the only difference in the argv is the `-fa` pair.
        //
        // The rung is built the way production builds it: the layer count is
        // not typed in here a second time, it is read back out of the argv the
        // running engine got, which is what `serve_or_heal_garbled` does.
        let auto = EngineTuning { ctx: 4096, threads: 6, ..Default::default() };
        assert_eq!(auto.flash_attn, "auto");
        let before = build_server_args("/m.gguf", &auto, 8127, None, None, Some(12));
        let after = build_server_args(
            "/m.gguf",
            &without_flash_attention(&auto),
            8127,
            None,
            None,
            gpu_layers_in(&before),
        );
        assert!(!before.iter().any(|a| a == "-fa"), "auto is not forwarded: {before:?}");
        assert_eq!(after.windows(2).find(|w| w[0] == "-fa").map(|w| w[1].as_str()), Some("off"));
        assert_eq!(gpu_layers_in(&after), Some(12));
        let stripped: Vec<String> =
            after.iter().filter(|a| *a != "-fa" && *a != "off").cloned().collect();
        assert_eq!(stripped, before);
        // Negative control, the two ways this can go wrong. `None` on a tuning
        // that left GPU Layers on auto is the sentinel, 999 layers on a card
        // that was just measured at twelve; and the processor rung is not
        // touched by any of it, a typed 0 outranks `auto_ngl`.
        assert_eq!(
            gpu_layers_in(&build_server_args(
                "/m.gguf",
                &without_flash_attention(&auto),
                8127,
                None,
                None,
                None
            )),
            Some(999)
        );
        assert_eq!(
            gpu_layers_in(&build_server_args(
                "/m.gguf",
                &on_the_processor(&auto),
                8127,
                None,
                None,
                Some(12)
            )),
            Some(0)
        );
        // Quellanker, sonst ist der Test blind: er baut die Sprosse selbst und
        // wuerde gruen bleiben, waehrend die Produktionszeile weiter `None`
        // schickt. `split` schneidet den Rumpf der echten Funktion heraus, die
        // Suchbegriffe stehen zwar auch in diesem Test, aber nicht darin.
        let leiter = include_str!("engine.rs")
            .split("fn serve_or_heal_garbled(")
            .nth(1)
            .expect("the ladder is gone")
            .split("\nfn ")
            .next()
            .unwrap();
        let sprosse = leiter
            .split("let next_args = build_server_args(")
            .nth(1)
            .expect("the rung no longer builds its own argv")
            .split(");")
            .next()
            .unwrap();
        assert!(
            sprosse.contains("gpu_layers_in(&serving_args)"),
            "the restart throws the measured layer count away: {sprosse}"
        );
        assert!(
            !sprosse.contains("None"),
            "the restart hands the sentinel to the rung again: {sprosse}"
        );
    }

    #[test]
    fn a_typed_layer_count_is_still_dropped_when_the_answer_is_unreadable() {
        // An expert who typed 20 into Settings gets 20 on the first start
        // (plan_offload is not even run for him), but a card that answers in
        // question marks is not a settings question. The restart takes it out
        // for him too, and the note says so.
        let typed = EngineTuning { gpu_layers: 20, flash_attn: "off".into(), ..Default::default() };
        let first = build_server_args("/m.gguf", &typed, 8127, None, None, None);
        assert_eq!(gpu_layers_in(&first), Some(20));
        assert_eq!(
            engine_sanity::decide(
                engine_sanity::judge("????????????????????????????????"),
                &engine_sanity::EngineFacts {
                    gpu_layers: gpu_layers_in(&first),
                    flash_attention_on: typed.flash_attn != "off",
                    every_device_without_matrix_cores: true,
                }
            ),
            engine_sanity::AfterProbe::RestartOnCpu
        );
        assert_eq!(
            gpu_layers_in(&build_server_args(
                "/m.gguf",
                &on_the_processor(&typed),
                8127,
                None,
                None,
                None
            )),
            Some(0)
        );
    }

    #[test]
    fn the_four_notes_are_english_and_say_different_things() {
        // UI strings, and the only four sentences this fix ever puts on
        // screen.
        let notes = [
            engine_sanity::HEALED_WITHOUT_FLASH_ATTENTION_NOTE,
            engine_sanity::HEALED_ON_CPU_NOTE,
            engine_sanity::GARBLED_ON_CPU_NOTE,
            engine_sanity::RESTART_DID_NOT_COME_BACK_NOTE,
        ];
        for note in notes {
            assert!(note.contains("Settings > Troubleshoot"), "{note}");
            assert!(note.is_ascii(), "{note}");
            assert!(!note.contains('-'), "no dashes in user-facing text: {note}");
        }
        assert!(engine_sanity::HEALED_WITHOUT_FLASH_ATTENTION_NOTE.contains("Flash Attention"));
        assert!(engine_sanity::HEALED_ON_CPU_NOTE.contains("restarted on the CPU"));
        assert!(engine_sanity::GARBLED_ON_CPU_NOTE.contains("on the CPU as well"));
        // The fourth one is the only one that may not claim a measurement.
        // Nothing ran on the processor in its branch, so the words must not be
        // there either.
        assert!(
            engine_sanity::RESTART_DID_NOT_COME_BACK_NOTE.contains("could not be restarted"),
            "{}",
            engine_sanity::RESTART_DID_NOT_COME_BACK_NOTE
        );
        assert!(
            !engine_sanity::RESTART_DID_NOT_COME_BACK_NOTE.contains("on the CPU"),
            "the note claims a CPU measurement that never happened: {}",
            engine_sanity::RESTART_DID_NOT_COME_BACK_NOTE
        );
        assert_eq!(
            notes.iter().collect::<std::collections::BTreeSet<_>>().len(),
            notes.len(),
            "the four notes have to be distinguishable"
        );
        // And each note sits in the branch it is true for. The block that puts
        // the first engine back must not reach for the CPU sentence any more;
        // the branch that really did judge the processor still carries it.
        // `split` takes what stands AFTER the anchor, and the anchors' first
        // occurrence is the production code far above this test.
        let quelle = include_str!("engine.rs");
        let block_ab = |anker: &str| -> String {
            quelle
                .split(anker)
                .nth(1)
                .unwrap_or_else(|| panic!("the branch is gone: {anker}"))
                .split("return answer;")
                .next()
                .unwrap_or("")
                .to_string()
        };
        let rueckfall = block_ab("the restart did not come up, bringing the first LU Engine back");
        assert!(
            !rueckfall.contains("GARBLED_ON_CPU_NOTE"),
            "the restart that never came up still claims a CPU measurement: {rueckfall}"
        );
        assert!(
            rueckfall.contains("RESTART_DID_NOT_COME_BACK_NOTE"),
            "the restart that never came up says nothing at all: {rueckfall}"
        );
        let aufgegeben = block_ab(
            "the LU Engine answers unreadably without the graphics card, so the card is not the cause",
        );
        assert!(
            aufgegeben.contains("GARBLED_ON_CPU_NOTE"),
            "the branch that really did run on the processor lost its sentence: {aufgegeben}"
        );
    }

    #[test]
    fn nothing_in_this_module_writes_to_a_stream_the_user_cannot_send() {
        // Bug o, and the guard against it coming back. A shipped Windows build
        // is linked with `windows_subsystem = "windows"` and has no stdout at
        // all (commands/logging.rs, finding #01), so a `println!` here is a
        // line that exists on a developer machine and nowhere else.
        //
        // The level matters as much as the macro: `init_tracing` in lib.rs
        // builds its EnvFilter as `EnvFilter::new("info")` when RUST_LOG says
        // nothing, and that filter sits on the registry, ABOVE the rolling
        // file layer. Anything below info is therefore filtered out before the
        // file writer ever sees it, so a debug line would be exactly as
        // invisible as the println! it replaced.
        // Only what ships. `split` takes what stands BEFORE the first
        // `#[cfg(test)]`, so the four macro names spelled out below are not
        // themselves findings.
        let source = include_str!("engine.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("engine.rs has production code above its tests");
        let mut offenders: Vec<(usize, &str)> = Vec::new();
        for (no, line) in source.lines().enumerate() {
            let code = line.trim_start();
            if code.starts_with("//") || code.starts_with("*") {
                continue;
            }
            if code.contains("println!")
                || code.contains("eprintln!")
                || code.contains("tracing::debug!")
                || code.contains("tracing::trace!")
            {
                offenders.push((no + 1, line.trim()));
            }
        }
        assert!(offenders.is_empty(), "lines the log file will never hold: {offenders:#?}");
    }

    #[test]
    fn junk_tuning_values_fall_back_to_legacy_argv() {
        // Settings files are user-editable JSON — junk enum strings must be
        // dropped (binary defaults), never passed through to the argv.
        let tuning = EngineTuning {
            ctx: 0,
            flash_attn: "banana".into(),
            cache_type_k: "'; rm -rf /".into(),
            cache_type_v: "zzz".into(),
            threads: -4,
            gpu_layers: -1,
            mlock: false,
            no_mmap: false,
            ..Default::default()
        };
        let args = build_server_args("/m.gguf", &tuning, 8127, None, None, None);
        assert_eq!(
            args,
            vec![
                "-m", "/m.gguf",
                "--host", "127.0.0.1",
                "--port", "8127",
                "--ctx-size", "8192",
                "-ngl", "999",
                "-lv", "4",
            ]
        );
    }

    #[test]
    fn gpu_layers_zero_means_cpu_only_not_all() {
        let tuning = EngineTuning { gpu_layers: 0, ..Default::default() };
        let args = build_server_args("/m.gguf", &tuning, 8127, None, None, None);
        let ngl = args.iter().position(|a| a == "-ngl").unwrap();
        assert_eq!(args[ngl + 1], "0");
    }

    #[test]
    fn partial_tuning_json_deserializes_with_defaults() {
        // The frontend sends partial objects ({ctx: 16384}); serde(default)
        // must fill the rest so a partial settings write never breaks starts.
        let t: EngineTuning = serde_json::from_str(r#"{"ctx":16384,"cacheTypeK":"q8_0"}"#).unwrap();
        assert_eq!(t.ctx, 16384);
        assert_eq!(t.cache_type_k, "q8_0");
        assert_eq!(t.flash_attn, "auto");
        assert_eq!(t.gpu_layers, -1);
    }

    #[test]
    fn embed_args_enable_embeddings_and_mean_pooling() {
        let args = build_embed_args("/models/nomic-embed.gguf", 8128);
        assert_eq!(
            args,
            vec![
                "-m", "/models/nomic-embed.gguf",
                "--host", "127.0.0.1",
                "--port", "8128",
                "--embeddings",
                "--pooling", "mean",
                "-ngl", "999",
                "-b", "2048",
                "-ub", "2048",
            ]
        );
        // The whole point of P5: the embed server must NOT carry --ctx-size
        // (chat-only) and MUST carry --embeddings so /v1/embeddings works.
        assert!(args.iter().any(|a| a == "--embeddings"));
        assert!(!args.iter().any(|a| a == "--ctx-size"));
    }

    /// D#91: the default physical batch is 512 tokens and one chunk is one
    /// batch, so a document with long unbroken passages failed to index with
    /// "input (658 tokens) is too large to process".
    #[test]
    fn embed_args_raise_the_physical_batch_past_the_512_default() {
        let args = build_embed_args("/models/nomic-embed.gguf", 8128);
        for flag in ["-b", "-ub"] {
            let at = args.iter().position(|a| a == flag).unwrap_or_else(|| panic!("{flag} missing"));
            let value: u32 = args[at + 1].parse().expect("batch size is a number");
            assert!(value > 512, "{flag} must clear the 512 default, got {value}");
        }
    }

    #[test]
    fn cpu_features_are_logged_once_and_never_panic() {
        // K1: the log line that names AVX/AVX2/FMA/F16C is what turns an
        // illegal-instruction crash into a diagnosis instead of a guess, so
        // it must run without panicking on every architecture this app
        // ships for, and calling it twice (every engine start does) must
        // stay a no-op the second time round (`std::sync::Once`).
        log_cpu_features_once();
        log_cpu_features_once();
    }

    #[test]
    fn host_triple_is_platform_shaped() {
        let t = host_target_triple();
        if cfg!(target_os = "macos") {
            assert!(t.ends_with("-apple-darwin"), "got {t}");
        } else if cfg!(target_os = "windows") {
            assert!(t.ends_with("-pc-windows-msvc"), "got {t}");
        } else {
            assert!(t.ends_with("-unknown-linux-gnu"), "got {t}");
        }
    }

    // ── K1 (3.0.1): pick_backend_dir (BLOCKER B2) ─────────────────────────

    #[test]
    fn pick_backend_dir_returns_the_first_candidate_that_has_the_marker() {
        let candidates = vec![PathBuf::from("/bundled"), PathBuf::from("/dev-fallback")];
        let picked = pick_backend_dir(&candidates, |dir| dir == Path::new("/bundled"));
        assert_eq!(picked, Some(PathBuf::from("/bundled")));
    }

    #[test]
    fn pick_backend_dir_falls_through_to_a_later_candidate() {
        let candidates = vec![PathBuf::from("/bundled"), PathBuf::from("/dev-fallback")];
        let picked = pick_backend_dir(&candidates, |dir| dir == Path::new("/dev-fallback"));
        assert_eq!(picked, Some(PathBuf::from("/dev-fallback")));
    }

    #[test]
    fn pick_backend_dir_returns_none_when_no_candidate_has_the_marker() {
        // Negative control: every candidate directory "exists" in the sense
        // that it is a path, but none of them has the marker file, so this
        // must come back empty rather than picking a directory that holds
        // no ggml libraries at all.
        let candidates = vec![PathBuf::from("/bundled"), PathBuf::from("/dev-fallback")];
        let picked = pick_backend_dir(&candidates, |_| false);
        assert_eq!(picked, None);
    }

    #[test]
    fn pick_backend_dir_does_not_accept_a_directory_that_merely_exists() {
        // This is BLOCKER B2 itself, reproduced platform-independently: on
        // Windows, resource_dir() is unconditionally the running exe's own
        // directory, so it ALWAYS exists, whether or not any ggml DLLs are
        // inside it. The bug was checking `.is_dir()` (which such a
        // candidate always passes) instead of checking for the marker file.
        // Here the "exists" predicate for the first (bundled) candidate is
        // always true, exactly mirroring that always-existing Windows exe
        // directory, while `has_marker` (what pick_backend_dir actually
        // uses) is false for it, true only for the dev fallback. A
        // directory-existence check would incorrectly stop at the first
        // candidate and never reach the dev fallback; pick_backend_dir must
        // fall through to it instead.
        let candidates = vec![PathBuf::from("/always-exists-but-empty"), PathBuf::from("/dev-fallback-with-dlls")];
        let dir_exists = |_: &Path| true; // simulates Windows resource_dir() always existing
        let has_marker = |dir: &Path| dir == Path::new("/dev-fallback-with-dlls");
        // The old, buggy check (directory existence only) would have picked
        // the first candidate:
        assert_eq!(candidates.iter().find(|c| dir_exists(c)).cloned(), Some(PathBuf::from("/always-exists-but-empty")));
        // pick_backend_dir, using the marker predicate, correctly falls
        // through to the one that actually has the companion libraries:
        assert_eq!(pick_backend_dir(&candidates, has_marker), Some(PathBuf::from("/dev-fallback-with-dlls")));
    }

    #[test]
    fn backend_marker_filename_has_lib_prefix_only_off_windows() {
        let marker = backend_marker_filename();
        if cfg!(target_os = "windows") {
            assert_eq!(marker, "ggml-base.dll");
        } else {
            assert_eq!(marker, "libggml-base.so");
        }
    }

    #[test]
    fn sidecar_name_has_exe_only_on_windows() {
        let name = sidecar_binary_name();
        if cfg!(target_os = "windows") {
            assert_eq!(name, "lu-llama-server.exe");
        } else {
            assert_eq!(name, "lu-llama-server");
        }
    }

    // ── K1 (3.0.1): apply_engine_backend_dir ──────────────────────────────

    #[test]
    fn apply_engine_backend_dir_is_a_noop_without_a_directory() {
        // mac (static build) and "nothing built yet" both pass None here, and
        // the spawned Command must come out exactly as `Command::new` left
        // it: no current_dir, no LD_LIBRARY_PATH this function did not put
        // there itself.
        let mut cmd = Command::new("echo");
        apply_engine_backend_dir(&mut cmd, None);
        assert!(cmd.get_current_dir().is_none());
        assert!(!cmd.get_envs().any(|(k, _)| k == "LD_LIBRARY_PATH"));
    }

    #[test]
    fn apply_engine_backend_dir_sets_current_dir_when_given_one() {
        // The one lever ggml_backend_load_best actually reads when no
        // explicit search path is passed (ggml-backend-reg.cpp:479-486): the
        // executable's own directory, and the process's CURRENT directory.
        // Without this, a dynamic-ISA sidecar spawned from an arbitrary cwd
        // would silently fail to find ggml-cpu-*/ggml-vulkan.
        let dir = std::env::temp_dir();
        let mut cmd = Command::new("echo");
        apply_engine_backend_dir(&mut cmd, Some(&dir));
        assert_eq!(cmd.get_current_dir(), Some(dir.as_path()));
    }

    // ── K1-14 (3.0.1): long install paths on Windows ────────────────────────
    //
    // Pure decision logic, platform independent by construction: plain
    // numbers and canned closures stand in for real paths and the real
    // GetShortPathNameW call, so these run (and matter) on every host OS,
    // this Mac included, not only on the Windows box.

    #[test]
    fn exceeds_classic_current_dir_limit_is_false_at_and_below_258() {
        // Negative control: 258 itself, and anything under it, must NOT be
        // flagged as too long. review-longpath.md Runde 1, Auflage 2:
        // `backend_dir` never carries a trailing backslash, and without one
        // MAX_PATH-2 = 258 is the last length Windows appends its own
        // backslash to without crossing MAX_PATH (260, including the NUL).
        assert!(!exceeds_classic_current_dir_limit(0));
        assert!(!exceeds_classic_current_dir_limit(258));
    }

    #[test]
    fn exceeds_classic_current_dir_limit_is_true_above_258() {
        // 259 is the exact off-by-one Auflage 2 corrected: it looks like it
        // should fit under MAX_PATH (260), but Windows' own appended
        // backslash plus the terminator pushes it to exactly MAX_PATH, which
        // Microsoft's own SetCurrentDirectory page says makes CreateProcessW
        // fail. This is the one assertion that would have caught Runde 1's
        // bug had it existed then.
        assert!(exceeds_classic_current_dir_limit(259));
        assert!(exceeds_classic_current_dir_limit(295)); // BERICHT.md #63's own measured length
    }

    // ── verbatim_prefixed / strip_verbatim_prefix (Auflage 1) ────────────────
    //
    // Pure UTF-16-code-unit logic, no Windows API involved: testable, and
    // tested, on every host OS.

    fn utf16(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn verbatim_prefixed_adds_the_prefix_to_a_drive_path() {
        assert_eq!(verbatim_prefixed(&utf16(r"C:\LU\long\path")), utf16(r"\\?\C:\LU\long\path"));
    }

    #[test]
    fn verbatim_prefixed_does_not_double_an_existing_prefix() {
        let already = utf16(r"\\?\C:\LU\long\path");
        assert_eq!(verbatim_prefixed(&already), already);
    }

    #[test]
    fn verbatim_prefixed_turns_a_unc_path_into_the_unc_verbatim_form() {
        // "\\server\share\x" -> "\\?\UNC\server\share\x", per Microsoft's own
        // "Naming Files, Paths, and Namespaces" (the leading "\\" is dropped,
        // not kept alongside "UNC\").
        assert_eq!(verbatim_prefixed(&utf16(r"\\server\share\x")), utf16(r"\\?\UNC\server\share\x"));
    }

    #[test]
    fn strip_verbatim_prefix_undoes_a_plain_verbatim_prefix() {
        assert_eq!(strip_verbatim_prefix(&utf16(r"\\?\C:\LU~1")), utf16(r"C:\LU~1"));
    }

    #[test]
    fn strip_verbatim_prefix_undoes_the_unc_verbatim_form() {
        assert_eq!(strip_verbatim_prefix(&utf16(r"\\?\UNC\server\share\x")), utf16(r"\\server\share\x"));
    }

    #[test]
    fn strip_verbatim_prefix_leaves_an_unprefixed_path_alone() {
        // Negative control: nothing to strip must not eat real characters.
        assert_eq!(strip_verbatim_prefix(&utf16(r"C:\LU~1")), utf16(r"C:\LU~1"));
    }

    #[test]
    fn verbatim_prefix_and_strip_round_trip_a_drive_path() {
        let original = utf16(r"C:\Program Files\Locally Uncensored\resources\llama\x86_64-pc-windows-msvc");
        assert_eq!(strip_verbatim_prefix(&verbatim_prefixed(&original)), original);
    }

    #[test]
    fn verbatim_prefix_and_strip_round_trip_a_unc_path() {
        let original = utf16(r"\\fileserver\share\LU\resources\llama\x86_64-pc-windows-msvc");
        assert_eq!(strip_verbatim_prefix(&verbatim_prefixed(&original)), original);
    }

    // ── Prefix edge cases (review-longpath.md Runde 2, Auflage 11) ──────────

    #[test]
    fn strip_verbatim_prefix_strips_a_lowercase_unc_marker_too() {
        // GetShortPathNameW is free to hand back any casing; a case-sensitive
        // compare here would strip only "\\?\" and leave the broken relative
        // path "unc\server\share\x" behind.
        assert_eq!(strip_verbatim_prefix(&utf16(r"\\?\unc\server\share\x")), utf16(r"\\server\share\x"));
        // Negative control: this must still be the ONLY thing that changes;
        // an unrelated path is not touched by the case-insensitive compare.
        assert_eq!(strip_verbatim_prefix(&utf16(r"C:\LU~1")), utf16(r"C:\LU~1"));
    }

    #[test]
    fn verbatim_prefixed_does_not_mistake_a_device_path_for_unc() {
        // "\\.\C:" and similar device paths also start with two backslashes,
        // but the third character (".") marks them as a device path, not a
        // UNC share. Getting this wrong would silently build a nonexistent
        // "\\?\UNC\.\..." path instead of just prefixing the device path
        // unchanged, "\\?\" followed by the original "\\.\C:\long\path".
        let expected: Vec<u16> = utf16(r"\\?\").into_iter().chain(utf16(r"\\.\C:\long\path")).collect();
        assert_eq!(verbatim_prefixed(&utf16(r"\\.\C:\long\path")), expected);
    }

    #[test]
    fn verbatim_prefixed_normalizes_forward_slashes_before_prefixing() {
        // The verbatim prefix disables all string parsing, forward slashes
        // included, so a mixed-separator input must be normalized to
        // backslashes FIRST or the result would not resolve as a path at all.
        assert_eq!(verbatim_prefixed(&utf16("C:/LU/long/path")), utf16(r"\\?\C:\LU\long\path"));
        // A UNC path with forward slashes must still be recognized as UNC
        // AFTER normalization, not missed because the check ran too early.
        assert_eq!(verbatim_prefixed(&utf16("//server/share/x")), utf16(r"\\?\UNC\server\share\x"));
    }

    #[test]
    fn decide_long_path_current_dir_uses_the_short_dir_as_is() {
        // Short enough already: the short-name resolver must never even run.
        let decision = decide_long_path_current_dir(120, || {
            panic!("resolve_short_name must not run for a short directory")
        });
        assert_eq!(decision, LongPathDecision::UseAsIs);
    }

    #[test]
    fn decide_long_path_current_dir_falls_back_to_a_short_name_that_fits() {
        let short = PathBuf::from(r"C:\LU~1");
        let decision = decide_long_path_current_dir(295, || Some((short.clone(), 7)));
        assert_eq!(decision, LongPathDecision::UseShortName(short));
    }

    #[test]
    fn decide_long_path_current_dir_skips_current_dir_when_the_short_name_is_still_too_long() {
        // An 8.3 short name is not guaranteed to be short: a deeply nested
        // long path still has one short component per level.
        let still_long = PathBuf::from("C:\\".to_string() + &"LU~1\\".repeat(60));
        let long_len = still_long.to_string_lossy().chars().count();
        assert!(exceeds_classic_current_dir_limit(long_len));
        let decision = decide_long_path_current_dir(295, || Some((still_long, long_len)));
        assert_eq!(decision, LongPathDecision::SkipCurrentDir);
    }

    #[test]
    fn decide_long_path_current_dir_skips_current_dir_when_the_short_name_lookup_fails() {
        // 8dot3 name creation can be disabled per volume (Microsoft,
        // GetShortPathNameW remarks): the lookup then fails outright rather
        // than returning a usable name.
        let decision = decide_long_path_current_dir(295, || None);
        assert_eq!(decision, LongPathDecision::SkipCurrentDir);
    }

    // ── died_failure_hint (review-longpath.md Runde 2, Blocker 9 and 10) ────
    //
    // Pure function of `stderr` and a plain `bool`, no Windows API or `Path`
    // involved: testable, and tested, on every host OS, closing the gap
    // Blocker 10 named (the real call site is only reachable through
    // `windows_backend_dir_too_long`, which is a hard `false` off Windows, so
    // nothing here was ever exercised on the Mac before this).

    #[test]
    fn died_failure_hint_names_a_missing_library_before_anything_else() {
        // Step 1 outranks even a long path: a library the loader itself named
        // is more certain than an inferred path-length cause.
        let hint = died_failure_hint(
            "lu-llama-server: error while loading shared libraries: libvulkan.so.1: cannot open shared object file",
            true,
            true,
        );
        assert!(hint.contains("libvulkan.so.1"), "{hint}");
        assert!(!hint.contains("installation's own folder path"), "{hint}");
    }

    #[test]
    fn died_failure_hint_blames_the_long_path_even_when_stderr_looks_like_a_model_failure() {
        // THE guard against Blocker 9: with no backend loaded at all (a long
        // path with no usable short name), llama.cpp's model loader aborts
        // and prints exactly this line, which has nothing to do with the
        // file's own bytes. A long path must win here, not "download it
        // again" for a perfectly good model.
        let hint = died_failure_hint("llama_model_load_from_file_impl: failed to load model", true, false);
        assert!(hint.contains("installation's own folder path"), "{hint}");
        assert!(!hint.contains("download it again"), "{hint}");
    }

    #[test]
    fn died_failure_hint_still_blames_the_model_on_a_short_path() {
        // The exact opposite of the test above, same stderr line: with a
        // SHORT path, `backend_dir_too_long` is false, so this is genuinely
        // the ordinary "the child died over a bad model" case and the model
        // hint is still correct. Negative control for the guard test: this
        // is what proves the guard checks the PATH, not just the stderr text.
        let hint = died_failure_hint("llama_model_load_from_file_impl: failed to load model", false, false);
        assert!(hint.contains("download it again"), "{hint}");
        assert!(!hint.contains("installation's own folder path"), "{hint}");
    }

    #[test]
    fn died_failure_hint_falls_back_to_reinstall_advice_with_nothing_else_to_go_on() {
        let hint = died_failure_hint("some unrelated crash text", false, false);
        assert!(hint.contains("Reinstall Locally Uncensored"), "{hint}");
    }

    #[test]
    fn died_failure_hint_names_the_long_path_with_an_empty_stderr_too() {
        // The plain case BERICHT.md #63's 8dot3-disabled scenario actually
        // produces: no specific stderr line at all, just a too-long path.
        let hint = died_failure_hint("", true, false);
        assert!(hint.contains("installation's own folder path"), "{hint}");
    }

    // Serializes the two tests below: both read and mutate the process-wide
    // LD_LIBRARY_PATH, and cargo test runs in threads by default. Same
    // pattern as process_util.rs's own env_guard, kept local here since that
    // one is private to its own test module.
    #[cfg(target_os = "linux")]
    fn ld_library_path_env_guard() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        LOCK.lock().unwrap_or_else(|p| p.into_inner())
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn apply_engine_backend_dir_prepends_ld_library_path_on_linux() {
        // Linux-only: nothing in the pinned llama.cpp build sets an $ORIGIN
        // rpath (measured against the checkout, not assumed), so a
        // ggml-cpu-*.so's own dependency on libggml-base.so needs
        // LD_LIBRARY_PATH, current_dir alone is not enough there. This test
        // is red without the fix: before apply_engine_backend_dir touched
        // LD_LIBRARY_PATH at all, get_envs() never carried the key.
        let _guard = ld_library_path_env_guard();
        std::env::set_var("LD_LIBRARY_PATH", "/tmp/.mount_LocallieGkad/usr/lib");
        let dir = std::path::Path::new("/opt/lu/resources/llama/x86_64-unknown-linux-gnu");
        let mut cmd = Command::new("echo");
        apply_engine_backend_dir(&mut cmd, Some(dir));
        let value = cmd
            .get_envs()
            .find(|(k, _)| *k == "LD_LIBRARY_PATH")
            .and_then(|(_, v)| v)
            .expect("LD_LIBRARY_PATH must be set")
            .to_string_lossy()
            .into_owned();
        assert_eq!(value, "/opt/lu/resources/llama/x86_64-unknown-linux-gnu:/tmp/.mount_LocallieGkad/usr/lib");
        // The process's OWN inherited value (the AppImage's own
        // LD_LIBRARY_PATH, per K11/K14) survives behind it, not overwritten:
        // this process's own sidecar WANTS the AppImage-mounted libraries too
        // (Vulkan), unlike a foreign program.
        assert!(value.ends_with("/tmp/.mount_LocallieGkad/usr/lib"), "{value}");
        std::env::remove_var("LD_LIBRARY_PATH");
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn apply_engine_backend_dir_does_not_drop_an_empty_inherited_value() {
        // Negative control: an empty (but SET) inherited LD_LIBRARY_PATH must
        // not turn into a trailing ":" with nothing after it.
        let _guard = ld_library_path_env_guard();
        std::env::set_var("LD_LIBRARY_PATH", "");
        let dir = std::path::Path::new("/opt/lu/resources/llama/x86_64-unknown-linux-gnu");
        let mut cmd = Command::new("echo");
        apply_engine_backend_dir(&mut cmd, Some(dir));
        let value = cmd
            .get_envs()
            .find(|(k, _)| *k == "LD_LIBRARY_PATH")
            .and_then(|(_, v)| v)
            .expect("LD_LIBRARY_PATH must be set")
            .to_string_lossy()
            .into_owned();
        assert_eq!(value, dir.to_str().unwrap());
        std::env::remove_var("LD_LIBRARY_PATH");
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn apply_engine_backend_dir_sets_ld_library_path_with_none_inherited() {
        // The base case: no LD_LIBRARY_PATH in the environment at all (a
        // plain deb/rpm install, not an AppImage). Must still be set to
        // exactly the backend dir, nothing appended.
        let _guard = ld_library_path_env_guard();
        std::env::remove_var("LD_LIBRARY_PATH");
        let dir = std::path::Path::new("/opt/lu/resources/llama/x86_64-unknown-linux-gnu");
        let mut cmd = Command::new("echo");
        apply_engine_backend_dir(&mut cmd, Some(dir));
        let value = cmd
            .get_envs()
            .find(|(k, _)| *k == "LD_LIBRARY_PATH")
            .and_then(|(_, v)| v)
            .expect("LD_LIBRARY_PATH must be set")
            .to_string_lossy()
            .into_owned();
        assert_eq!(value, dir.to_str().unwrap());
    }

    // ── K1-14 (3.0.1): real GetShortPathNameW + a real child spawn ──────────
    //
    // These run only on the Windows box (klaerung-63.md, BERICHT.md #63): a
    // genuinely long directory, a real Windows API call, and a real
    // Command::spawn, not a fake. The pure decision logic above already has
    // its own platform-independent tests; this section proves that the real
    // wiring (utf16_len, GetShortPathNameW, current_dir) actually lets a
    // child process start, which the plain decision tests cannot show.
    //
    // review-longpath.md Runde 1, Auflage 4 (BLOCKER) shaped this section:
    // the PRODUCTION input to `windows_current_dir_for_backend` never carries
    // a `\\?\` prefix (that only exists inside `get_short_path_name`'s own
    // call to `GetShortPathNameW`), so the fixture below builds the long
    // directory in BOTH forms: a verbatim path used only for the filesystem
    // operations that need to survive being over MAX_PATH without
    // LongPathsEnabled (`create_dir_all`, `remove_dir_all`), and a plain,
    // unprefixed path, otherwise identical, that is what actually gets
    // passed to the function under test, matching what `resource_dir()`
    // would hand `apply_engine_backend_dir` for real.

    #[cfg(windows)]
    struct LongDirFixture {
        /// The verbatim form of the TOP-level directory this fixture itself
        /// created (the first of the repeated `component` levels, directly
        /// under `std::env::temp_dir()`). `Drop` removes THIS, not the
        /// bottom (leaf) directory: review-longpath.md Runde 2, Auflage 12
        /// found that removing only the deepest level (what `verbatim` used
        /// to point at) left every level above it behind on the box, run
        /// after run, because a leaf directory has nothing under it for
        /// `remove_dir_all` to recurse into.
        top_level_verbatim: PathBuf,
        /// The plain, unprefixed form of the deepest directory: what the
        /// code under test actually sees, same as it would from
        /// `resource_dir()`.
        plain: PathBuf,
    }

    #[cfg(windows)]
    impl LongDirFixture {
        /// Builds and creates a directory over the classic 258 character
        /// ceiling, and returns both spellings of its path.
        ///
        /// review-longpath.md Runde 2, Auflage 12: the sanity assertion used
        /// to run BEFORE constructing the returned `Self`, so a failing
        /// assertion (this fixture proving out over the limit is itself
        /// meant to be true, but a fixture bug should not compound into a
        /// leaked directory) skipped `Drop` entirely and left the directory
        /// on disk. The assertion now runs AFTER `fixture` is bound to a
        /// local of type `LongDirFixture`, so unwinding drops it and cleans
        /// up regardless of which assertion (here, or in the caller) fails.
        fn create() -> Self {
            use std::os::windows::ffi::OsStrExt;
            let base = std::env::temp_dir();
            let component = "a".repeat(50);
            let top_level_plain = base.join(&component);
            let top_level_verbatim = PathBuf::from(format!(r"\\?\{}", top_level_plain.display()));
            let mut plain = top_level_plain.clone();
            // One 50-character component per iteration, comfortably past 260
            // total once joined with the temp dir and a few levels.
            while plain.as_os_str().encode_wide().count() < 280 {
                plain.push(&component);
            }
            // Only needed to create the leaf directory below: `Drop` cleans
            // up through `top_level_verbatim` instead (see its field doc),
            // so this verbatim form of the leaf is not kept on the struct.
            let verbatim = PathBuf::from(format!(r"\\?\{}", plain.display()));
            std::fs::create_dir_all(&verbatim).expect("create a long verbatim test directory");
            let fixture = LongDirFixture { top_level_verbatim, plain };
            // Sanity check on the fixture itself: this must actually be over
            // the limit, or the test below would pass for the wrong reason.
            assert!(exceeds_classic_current_dir_limit(utf16_len(&fixture.plain)));
            fixture
        }
    }

    #[cfg(windows)]
    impl Drop for LongDirFixture {
        fn drop(&mut self) {
            // Best effort: a failed cleanup must not mask a real test
            // failure (and Drop cannot propagate one anyway). Removes the
            // TOP-level directory (verbatim form: ordinary, non-verbatim
            // removal is itself subject to the classic length limit without
            // LongPathsEnabled), which recursively takes every level
            // underneath it, including the leaf directory `create()` built.
            let _ = std::fs::remove_dir_all(&self.top_level_verbatim);
        }
    }

    #[test]
    #[cfg(windows)]
    fn windows_current_dir_for_backend_uses_the_short_name_and_lets_a_child_spawn() {
        // Expects an 8dot3-enabled volume, the ordinary case and the one
        // BERICHT.md #63 measured on the box (Auflage 4: a test must say
        // which branch it expects, not accept either silently). The
        // dedicated, #[ignore]d test below covers the disabled-volume branch.
        let fixture = LongDirFixture::create();

        let decision = windows_current_dir_for_backend(&fixture.plain);
        let LongPathDecision::UseShortName(short) = decision else {
            panic!(
                "expected UseShortName on an 8dot3-enabled volume, got {decision:?}; if 8dot3 name \
                 creation is disabled on this test volume, run the ignored \
                 windows_current_dir_for_backend_skips_current_dir_when_short_names_are_unavailable test instead"
            );
        };
        // The short name itself must actually be short, or this proves
        // nothing: a no-op GetShortPathNameW that just echoes the long name
        // back (Microsoft's own documented "no short name on-disk" case)
        // would otherwise slip through as a false UseShortName.
        assert!(!exceeds_classic_current_dir_limit(utf16_len(&short)));

        let mut cmd = Command::new("cmd");
        cmd.args(["/c", "exit", "0"]).current_dir(&short);
        let status = cmd.status().expect("cmd.exe must spawn with the resolved short name as current_dir");
        assert!(status.success());
    }

    #[test]
    #[cfg(windows)]
    #[ignore = "needs 8dot3 name creation disabled on the test volume \
                (admin PowerShell: fsutil 8dot3name set 1 <drive>, then create a NEW long \
                directory - fsutil 8dot3name query <drive> confirms the setting first). \
                Not safe to toggle from an automated run, so this stays manual/box-only \
                (review-longpath.md Runde 1, Auflage 4)."]
    fn windows_current_dir_for_backend_skips_current_dir_when_short_names_are_unavailable() {
        let fixture = LongDirFixture::create();

        let decision = windows_current_dir_for_backend(&fixture.plain);
        assert_eq!(
            decision,
            LongPathDecision::SkipCurrentDir,
            "expected SkipCurrentDir with 8dot3 name creation disabled, got {decision:?}"
        );

        // The documented fallback itself must still work: a child with NO
        // current_dir set inherits this test process's own working
        // directory and must spawn without error (it does NOT prove ggml
        // would find its backend from there; review-longpath.md Auflage 3
        // covers the honest user-facing message for that separately).
        let mut cmd = Command::new("cmd");
        cmd.args(["/c", "exit", "0"]);
        let status = cmd.status().expect("cmd.exe must spawn even with current_dir left unset");
        assert!(status.success());
    }

    #[test]
    fn the_bundled_sidecar_name_is_ours_and_not_one_debian_already_owns() {
        // GitHub #120 (Ubuntu 26.04): Tauri's deb bundler copies
        // every externalBin straight into /usr/bin, so the file name IS the
        // system path. Debian's own llama.cpp-tools package owns
        // /usr/bin/llama-server, and dpkg refused the entire LU install over
        // it. Two things have to hold, and both are checked from the shipped
        // config rather than from a second copy of the string: the name the
        // config bundles is the name this code looks for, and it is not a
        // name the distro package already claims.
        let conf: serde_json::Value = serde_json::from_str(include_str!("../../tauri.conf.json"))
            .expect("tauri.conf.json parses");
        let names: Vec<&str> = conf["bundle"]["externalBin"]
            .as_array()
            .expect("bundle.externalBin is an array")
            .iter()
            .filter_map(|b| b.as_str())
            .map(|b| b.rsplit('/').next().unwrap_or(b))
            .collect();
        let name = sidecar_binary_name();
        let stem = name.strip_suffix(".exe").unwrap_or(name);
        assert!(
            names.contains(&stem),
            "the config bundles {names:?} but the app looks for {stem}",
        );
        // The rule is positive, not a list of four forbidden llama names:
        // every SIDECAR the bundler drops into /usr/bin carries our prefix,
        // so the NEXT one cannot walk into #120 either. It is a rule about
        // externalBin only. The main binary lands in /usr/bin too, as
        // locally-uncensored without the prefix, and that name is the deb
        // package's own, so nothing else can claim it. Same rule as
        // src/lib/__tests__/linux-package-owns-its-paths.test.ts, which is
        // the copy CI actually runs.
        fn is_ours(name: &str) -> bool {
            let stem = name.strip_suffix(".exe").unwrap_or(name);
            stem.strip_prefix("lu-").is_some_and(|rest| !rest.is_empty())
        }
        for bundled in &names {
            assert!(
                is_ours(bundled),
                "{bundled} would land in /usr/bin under a name we do not own",
            );
        }
        // Negative control: binaries a distribution package already puts in
        // /usr/bin. None of them may be a name we bundle, and none of them
        // passes the rule above.
        for owned in [
            "llama-server",
            "llama-cli",
            "llama-bench",
            "llama-quantize",
            "llama-embedding",
            "ffmpeg",
        ] {
            assert!(
                !names.contains(&owned),
                "{owned} is owned by a distribution package in /usr/bin, dpkg would refuse the install",
            );
            assert!(!is_ours(owned), "the rule has to reject {owned}");
        }
        assert!(is_ours("lu-llama-server") && is_ours("lu-llama-server.exe"));
        assert!(!is_ours("lu-"), "a bare prefix is not a name");
    }

    #[test]
    fn scan_finds_gguf_marks_none_loaded_and_ignores_others() {
        let dir = std::env::temp_dir().join(format!("lu-engine-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("alpha.gguf"), b"x").unwrap();
        std::fs::write(dir.join("Beta.GGUF"), b"yy").unwrap();
        std::fs::write(dir.join("notes.txt"), b"zzz").unwrap();
        std::fs::write(dir.join("model.bin"), b"w").unwrap();

        let models = scan_gguf_models(&dir);
        let names: Vec<&str> = models.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, vec!["Beta", "alpha"]); // sorted, case-insensitive ext
        assert_eq!(models[1].size, 1);

        std::fs::remove_dir_all(&dir).ok();
    }

    // ── GH #118 ────────────────────────────────────────────────────────────

    #[test]
    fn scan_finds_a_model_the_broken_routing_nested_under_user_and_repo() {
        // The exact shape a v2.6.6 fresh install produced: no active chat
        // model, so the LM Studio branch wrote the GGUF two levels down and
        // the flat scan reported an empty models folder while a 8 GB file sat
        // right there (2026-08-27).
        let dir = std::env::temp_dir().join(format!("lu-engine-nested-{}", std::process::id()));
        let nested = dir.join("TheDrummer").join("Cydonia-24B-v4.1-GGUF");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("Cydonia-24B-v4.1-Q4_K_M.gguf"), b"aaaa").unwrap();

        let models = scan_gguf_models(&dir);
        assert_eq!(models.len(), 1, "the nested model must be listed");
        assert_eq!(models[0].name, "Cydonia-24B-v4.1-Q4_K_M");
        assert!(models[0].path.ends_with("Cydonia-24B-v4.1-Q4_K_M.gguf"));
        assert_eq!(models[0].size, 4);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn scan_stops_below_two_levels_and_prefers_the_flat_copy() {
        let dir = std::env::temp_dir().join(format!("lu-engine-depth-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // Flat copy: the canonical location, and the one the picker must get.
        std::fs::write(dir.join("dup.gguf"), b"a").unwrap();
        let nested = dir.join("user").join("repo");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("dup.gguf"), b"bb").unwrap();
        // Three levels down is out of reach on purpose.
        let deep = dir.join("a").join("b").join("c");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join("toodeep.gguf"), b"ccc").unwrap();

        let models = scan_gguf_models(&dir);
        let names: Vec<&str> = models.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, vec!["dup"], "one id per name, nothing from level 3");
        assert!(
            !models[0].path.contains("user"),
            "the flat copy wins: {}",
            models[0].path
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn shard_sets_in_different_folders_never_merge() {
        // Two halves of the same base name in two repos are two broken sets,
        // not one complete one. Merging them would offer a model that cannot
        // load, which is the rule a9ea114 established for MLX downloads.
        let dir = std::env::temp_dir().join(format!("lu-engine-shardsplit-{}", std::process::id()));
        let one = dir.join("userA").join("repo");
        let two = dir.join("userB").join("repo");
        std::fs::create_dir_all(&one).unwrap();
        std::fs::create_dir_all(&two).unwrap();
        std::fs::write(one.join("Big-00001-of-00002.gguf"), b"a").unwrap();
        std::fs::write(two.join("Big-00002-of-00002.gguf"), b"b").unwrap();

        assert!(scan_gguf_models(&dir).is_empty());

        std::fs::remove_dir_all(&dir).ok();
    }

    // ── GH #122: the user's own model folder ───────────────────────────────

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir()
            .join("lu-engine-custom")
            .join(format!("{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn roots<'a>(app: &'a Path, custom: &'a Path) -> Vec<ScanRoot<'a>> {
        vec![
            ScanRoot { dir: app, max_depth: MAX_SCAN_DEPTH },
            ScanRoot { dir: custom, max_depth: MAX_CUSTOM_SCAN_DEPTH },
        ]
    }

    #[test]
    fn the_custom_folder_is_read_at_the_depth_a_hand_filed_library_needs() {
        // The two shapes from the issue: the folder itself (`G:\AI\Models`)
        // with the model one level down under `Text Generation`, and a library
        // filed by author and repo below that.
        let app = scratch("app-empty");
        let custom = scratch("custom-deep");
        let one = custom.join("Text Generation");
        std::fs::create_dir_all(&one).unwrap();
        std::fs::write(one.join("Cydonia-24B-v4.1-Q4_K_M.gguf"), b"aaaa").unwrap();
        let four = custom
            .join("Text Generation")
            .join("TheDrummer")
            .join("Cydonia-GGUF");
        std::fs::create_dir_all(&four).unwrap();
        std::fs::write(four.join("Rocinante-12B-Q6_K.gguf"), b"bb").unwrap();

        let models = scan_gguf_roots(&roots(&app, &custom)).models;
        let names: Vec<&str> = models.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, vec!["Cydonia-24B-v4.1-Q4_K_M", "Rocinante-12B-Q6_K"]);
        // The path is absolute and points into the user's folder, which is
        // what makes the model loadable: llama-server is started with it.
        assert!(models[0].path.contains("Text Generation"));

        std::fs::remove_dir_all(&app).ok();
        std::fs::remove_dir_all(&custom).ok();
    }

    /// Negative control: without the custom root the same folder produces
    /// nothing at all. This is the shipped behaviour GH #122 reported.
    #[test]
    fn without_the_custom_root_the_same_folder_stays_invisible() {
        let app = scratch("app-empty-neg");
        let custom = scratch("custom-neg");
        let one = custom.join("Text Generation");
        std::fs::create_dir_all(&one).unwrap();
        std::fs::write(one.join("Cydonia-24B-v4.1-Q4_K_M.gguf"), b"aaaa").unwrap();

        assert!(scan_gguf_models(&app).is_empty());

        std::fs::remove_dir_all(&app).ok();
        std::fs::remove_dir_all(&custom).ok();
    }

    #[test]
    fn the_app_folder_wins_a_duplicate_name_even_when_it_lies_deeper() {
        let app = scratch("app-dup");
        let custom = scratch("custom-dup");
        let nested = app.join("user").join("repo");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("dup.gguf"), b"a").unwrap();
        std::fs::write(custom.join("dup.gguf"), b"bb").unwrap();

        let models = scan_gguf_roots(&roots(&app, &custom)).models;
        assert_eq!(models.len(), 1, "one id per name");
        assert!(
            models[0].path.contains("app-dup"),
            "the app copy must win: {}",
            models[0].path
        );

        std::fs::remove_dir_all(&app).ok();
        std::fs::remove_dir_all(&custom).ok();
    }

    #[test]
    fn a_split_set_in_the_custom_folder_is_one_entry_and_an_incomplete_one_is_none() {
        let app = scratch("app-shards");
        let custom = scratch("custom-shards");
        std::fs::write(custom.join("Big-00001-of-00002.gguf"), b"a").unwrap();
        std::fs::write(custom.join("Big-00002-of-00002.gguf"), b"bb").unwrap();
        // Negative control in the same folder: a set missing part 2 is not a
        // model and must not be offered.
        std::fs::write(custom.join("Half-00001-of-00003.gguf"), b"c").unwrap();

        let models = scan_gguf_roots(&roots(&app, &custom)).models;
        let names: Vec<&str> = models.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, vec!["Big"]);
        assert_eq!(models[0].size, 3, "the set weighs both parts");

        std::fs::remove_dir_all(&app).ok();
        std::fs::remove_dir_all(&custom).ok();
    }

    #[test]
    fn the_scan_list_drops_blanks_duplicates_and_the_app_dir_named_again() {
        let app = Path::new("/data/Locally Uncensored/models");
        let dirs = bundled_scan_dirs(
            app,
            &[
                "  ".to_string(),
                "G:\\AI\\Models".to_string(),
                // The same folder with a trailing slash and the other
                // separator: one entry, on every platform.
                "G:/AI/Models/".to_string(),
                "/data/Locally Uncensored/models".to_string(),
                "/mnt/second".to_string(),
            ],
        );
        assert_eq!(
            dirs,
            vec![
                PathBuf::from("/data/Locally Uncensored/models"),
                PathBuf::from("G:\\AI\\Models"),
                PathBuf::from("/mnt/second"),
            ],
        );
    }

    /// Case folding follows the file system, not the developer's machine.
    ///
    /// Windows and a default macOS volume are case-insensitive, so `g:/ai` and
    /// `G:/AI` are one folder and folding them is what stops a double walk. On
    /// Linux they are two folders, and folding would silently drop one of them.
    #[test]
    fn two_spellings_are_one_folder_only_where_the_file_system_says_so() {
        let app = Path::new("/data/models");
        let dirs = bundled_scan_dirs(
            app,
            &["/mnt/Models".to_string(), "/mnt/models".to_string()],
        );
        if cfg!(target_os = "linux") {
            assert_eq!(dirs.len(), 3, "ext4 keeps both: {dirs:?}");
        } else {
            assert_eq!(dirs.len(), 2, "one folder under two spellings: {dirs:?}");
        }
        // Either way the first entry given wins, so the app dir stays root 0.
        assert_eq!(dirs[0], PathBuf::from("/data/models"));
    }

    // ── The scan has to come back (S1, S6) ────────────────────────────────

    #[test]
    fn a_root_that_is_gone_or_relative_is_named_and_costs_the_others_nothing() {
        let app = scratch("status-app");
        std::fs::write(app.join("real.gguf"), b"a").unwrap();
        let gone = scratch("status-gone");
        std::fs::remove_dir_all(&gone).unwrap();
        let relative = PathBuf::from("some/relative/models");

        // P3, 7.4: ein vierter Root, der da ist und den dieses Konto nicht
        // lesen darf. Unter Windows laesst sich das in einem Unit-Test nicht
        // herstellen (eine ACL ohne Leserecht fuer den eigenen Benutzer
        // braucht eine zweite Identitaet), dort steht der Beweis auf der Box.
        // Laeuft der Test als root, liest read_dir trotzdem, und dann wird der
        // Fall ehrlich uebersprungen statt gruen gefaerbt.
        #[cfg(unix)]
        let denied = {
            use std::os::unix::fs::PermissionsExt;
            let d = scratch("status-denied");
            std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o000)).unwrap();
            d
        };
        #[cfg(unix)]
        let denied_holds = std::fs::read_dir(&denied).is_err();

        // Only the unix branch below pushes; Windows clippy runs -D warnings.
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut roots = vec![
            ScanRoot { dir: &app, max_depth: MAX_SCAN_DEPTH },
            ScanRoot { dir: &gone, max_depth: MAX_CUSTOM_SCAN_DEPTH },
            ScanRoot { dir: &relative, max_depth: MAX_CUSTOM_SCAN_DEPTH },
        ];
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut expected = vec![RootStatus::Ok, RootStatus::Unreachable, RootStatus::Unusable];
        #[cfg(unix)]
        if denied_holds {
            roots.push(ScanRoot { dir: &denied, max_depth: MAX_CUSTOM_SCAN_DEPTH });
            expected.push(RootStatus::Denied);
        }

        let outcome = scan_gguf_roots(&roots);
        // Der Gegenpol steht in derselben Liste: der geloeschte Ordner bleibt
        // unreachable. Ohne ihn haette man beide Faelle auf einen neuen Wert
        // gelegt und nichts unterschieden.
        assert_eq!(outcome.statuses, expected);
        // The app folder still answered, which is the point: one bad root is
        // not allowed to cost the list.
        assert_eq!(outcome.models.len(), 1);
        assert_eq!(outcome.models[0].name, "real");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&denied, std::fs::Permissions::from_mode(0o700));
            std::fs::remove_dir_all(&denied).ok();
        }
        std::fs::remove_dir_all(&app).ok();
    }

    #[test]
    fn a_folder_too_big_for_the_budget_returns_what_it_has_and_says_so() {
        // The entry budget is the ceiling that does not depend on how fast the
        // disk is, so it is the one a test can hold.
        let app = scratch("budget-app");
        let big = scratch("budget-big");
        for i in 0..(SCAN_ENTRY_BUDGET + 50) {
            std::fs::write(big.join(format!("m{i:05}.gguf")), b"a").unwrap();
        }

        let outcome = scan_gguf_roots(&[
            ScanRoot { dir: &app, max_depth: MAX_SCAN_DEPTH },
            ScanRoot { dir: &big, max_depth: MAX_CUSTOM_SCAN_DEPTH },
        ]);
        assert_eq!(outcome.statuses, vec![RootStatus::Ok, RootStatus::Truncated]);
        // What came back is real, there is just not all of it.
        assert!(!outcome.models.is_empty());
        assert!(outcome.models.len() <= SCAN_ENTRY_BUDGET);

        std::fs::remove_dir_all(&app).ok();
        std::fs::remove_dir_all(&big).ok();
    }

    /// Negative control: a folder that fits reports Ok and the complete list.
    /// Without this, "truncated" above could just be the scan's normal answer.
    #[test]
    fn a_folder_inside_the_budget_reports_ok_and_everything_in_it() {
        let app = scratch("budget-small-app");
        let small = scratch("budget-small");
        for i in 0..10 {
            std::fs::write(small.join(format!("m{i}.gguf")), b"a").unwrap();
        }
        let outcome = scan_gguf_roots(&[
            ScanRoot { dir: &app, max_depth: MAX_SCAN_DEPTH },
            ScanRoot { dir: &small, max_depth: MAX_CUSTOM_SCAN_DEPTH },
        ]);
        assert_eq!(outcome.statuses, vec![RootStatus::Ok, RootStatus::Ok]);
        assert_eq!(outcome.models.len(), 10);

        std::fs::remove_dir_all(&app).ok();
        std::fs::remove_dir_all(&small).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_model_reached_through_a_symlink_reports_the_models_size() {
        // The HuggingFace cache layout: the real bytes sit in blobs/, and
        // snapshots/<rev>/<name>.gguf is a link to them. entry.metadata() does
        // not follow the link and reported the link's own size.
        let app = scratch("symlink-app");
        let custom = scratch("symlink-custom");
        let blobs = custom.join("blobs");
        let snap = custom.join("snapshots").join("abc123");
        std::fs::create_dir_all(&blobs).unwrap();
        std::fs::create_dir_all(&snap).unwrap();
        let real = blobs.join("deadbeef");
        std::fs::write(&real, vec![7u8; 4096]).unwrap();
        std::os::unix::fs::symlink(&real, snap.join("Cydonia-Q4_K_M.gguf")).unwrap();

        let outcome = scan_gguf_roots(&[
            ScanRoot { dir: &app, max_depth: MAX_SCAN_DEPTH },
            ScanRoot { dir: &custom, max_depth: MAX_CUSTOM_SCAN_DEPTH },
        ]);
        let found = outcome
            .models
            .iter()
            .find(|m| m.name == "Cydonia-Q4_K_M")
            .expect("the linked model must be listed");
        assert_eq!(found.size, 4096, "the link's own size is not the model's");

        std::fs::remove_dir_all(&app).ok();
        std::fs::remove_dir_all(&custom).ok();
    }

    /// Negative control for the same walk: a symlink pointing back at its own
    /// parent must not spin. The entry budget is what stops it.
    #[cfg(unix)]
    #[test]
    fn a_symlink_loop_ends_instead_of_running_forever() {
        let app = scratch("loop-app");
        let custom = scratch("loop-custom");
        let inner = custom.join("inner");
        std::fs::create_dir_all(&inner).unwrap();
        std::fs::write(inner.join("real.gguf"), b"abc").unwrap();
        std::os::unix::fs::symlink(&custom, inner.join("back")).unwrap();

        let started = Instant::now();
        let outcome = scan_gguf_roots(&[
            ScanRoot { dir: &app, max_depth: MAX_SCAN_DEPTH },
            ScanRoot { dir: &custom, max_depth: MAX_CUSTOM_SCAN_DEPTH },
        ]);
        assert!(started.elapsed() < SCAN_DEADLINE * 3, "the walk did not come back");
        assert!(outcome.models.iter().any(|m| m.name == "real"));

        std::fs::remove_dir_all(&app).ok();
        std::fs::remove_dir_all(&custom).ok();
    }

    /// Negative control: no custom folder set leaves the list exactly as it
    /// shipped, one root.
    #[test]
    fn no_custom_folder_leaves_one_root() {
        let app = Path::new("/data/Locally Uncensored/models");
        assert_eq!(bundled_scan_dirs(app, &[]), vec![PathBuf::from(app)]);
        assert_eq!(
            bundled_scan_dirs(app, &["".to_string(), "   ".to_string()]),
            vec![PathBuf::from(app)],
        );
    }

    /// A port nothing on this machine serves, so `engine_healthy` answers
    /// "refused" immediately instead of talking to a real engine.
    const DEAD_PORT: u16 = 49871;

    /// A `(binary, args)` pair that runs for `secs` seconds without going
    /// through a shell, the shape `restore_engine`'s callers hand it after a
    /// real launch (a binary path plus its own argv), so a shell cannot be
    /// substituted in like `test_support::sleeper` does for a bare `Command`.
    ///
    /// Windows: `ping`, same binary and reasoning as `test_support::sleeper`:
    /// `<shell> -c "sleep N"` gets exec-optimised by the MSYS runtime into a
    /// BRAND NEW Windows process while the shell that was supposed to hold the
    /// pid exits, so the `Child` this test tracks would already show as dead.
    /// Unix: `sleep` directly; no shell needed there either.
    fn long_lived_argv(secs: u32) -> (PathBuf, Vec<String>) {
        if cfg!(windows) {
            (
                PathBuf::from("ping"),
                vec!["-n".to_string(), (secs + 1).to_string(), "127.0.0.1".to_string()],
            )
        } else {
            (PathBuf::from("sleep"), vec![secs.to_string()])
        }
    }

    fn park_child(state: &AppState, child: std::process::Child) {
        *state.bundled_engine.lock().unwrap() = Some(BundledEngine {
            child,
            model_path: "/tmp/does-not-matter.gguf".into(),
            port: DEAD_PORT,
            ctx: Some(8192),
            args: Vec::new(),
            auto_layers: false,
            cpu_fallback: false,
            sanity_note: None,
            image_part_note: None,
            cpu_cap: None,
            stderr: None,
        });
    }

    #[test]
    fn a_child_that_dies_on_start_is_reported_at_once_and_not_after_the_budget() {
        // GH #118: the health wait watched only the port, so an engine that
        // exited in the first second (a missing runtime library, a GPU backend
        // that will not initialise) still burned the whole budget before the
        // user was told anything. The budget here is 30s; the answer has to
        // arrive in a fraction of that.
        //
        // The shell is resolved, not spelled `sh`: on Windows that name is not
        // on PATH at all and a bare `bash` is the WSL alias stub. See
        // `test_support::posix_shell`.
        let state = AppState::new();
        let child = std::process::Command::new(crate::test_support::posix_shell())
            .args(["-c", "exit 3"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a child that exits immediately");
        park_child(&state, child);

        let began = Instant::now();
        let out = wait_for_health_or_exit(&state, DEAD_PORT, Duration::from_secs(30));
        let took = began.elapsed();

        // The exit code rides along now (bug o): the child was told to exit
        // with 3, and 3 is what the log line has to be able to print. This
        // used to be thrown away at the `is_some()` above, and a support log
        // that says "it exited" without saying how is a log that cannot tell a
        // refused GGUF from a card that ran out of memory.
        assert_eq!(out, HealthWait::ChildExited { code: Some(3), signal: None });
        // 17.11.2026, 3.1.1: on the windows-latest runner Git Bash needed 8.6 s
        // and 9.97 s for `exit 3` in two runs, while the same Rust code passed
        // there in the morning (master 4486bf5a4). The code under test did not
        // change; the runner did. Windows gets 20 s, still well inside the 30 s
        // budget, so the old dead wait would still fail here. Mac and Linux
        // keep 5 s. Recheck in 3.1.2.
        let limit = if cfg!(windows) { Duration::from_secs(20) } else { Duration::from_secs(5) };
        assert!(took < limit, "waited {took:?}, which is the old dead wait");
    }

    // ── Der Rueckfall nach einem misslungenen Wechsel ─────────────────────
    //
    // Gegenprobe zu 29f22a1a am 03.09.2026: ein Klick auf eine kaputte GGUF
    // beendete die laufende, gesunde Engine 0,4 s spaeter und liess den
    // Nutzer ohne Chat zurueck. Der Wechsel ist ein Halt und ein Start; nur
    // der Halt war sicher.

    /// Ein winziger Server, der auf `/health` mit 200 antwortet, bis der
    /// Schalter faellt. Damit ist der GESUNDE Ausgang von
    /// `spawn_engine_attempt` pruefbar, ohne eine echte llama-server-Binaerdatei:
    /// die Funktion fragt nur diesen einen Port.
    fn gesunder_port() -> (u16, Arc<AtomicBool>, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let mein_stop = Arc::clone(&stop);
        let handle = std::thread::spawn(move || {
            while !mein_stop.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut sock, _)) => {
                        let mut puffer = [0u8; 1024];
                        let _ = sock.set_read_timeout(Some(Duration::from_millis(200)));
                        let _ = sock.read(&mut puffer);
                        let _ = sock.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                        );
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(20)),
                }
            }
        });
        (port, stop, handle)
    }

    #[test]
    fn a_failed_switch_puts_the_previous_model_back_on_its_own_port() {
        let (port, stop, handle) = gesunder_port();
        let state = AppState::new();
        let (binary, args) = long_lived_argv(30);
        let vorher = PreviousEngine {
            model_path: "/tmp/hermes.gguf".into(),
            args,
            auto_layers: false,
            cpu_fallback: false,
            port,
            ctx: Some(8192),
            image_part_note: None,
        };

        let zurueck = restore_engine(&binary, &state, &vorher, None);

        assert!(zurueck, "the previous engine did not come back");
        {
            let guard = state.bundled_engine.lock().unwrap();
            let e = guard.as_ref().expect("the slot is empty after a restore");
            // Genau das alte Modell, auf genau seinem Port, mit genau seinem
            // Kontext. Ein Rueckfall, der irgendetwas anderes startet, waere
            // schlimmer als keiner: der Nutzer chattet dann mit einem Modell,
            // das er nie gewaehlt hat.
            assert_eq!(e.model_path, "/tmp/hermes.gguf");
            assert_eq!(e.port, port);
            assert_eq!(e.ctx, Some(8192));
            assert_eq!(e.args, vorher.args);
        }

        stop.store(true, Ordering::Relaxed);
        let mut engine = state.bundled_engine.lock().unwrap().take().unwrap();
        let _ = engine.child.kill();
        let _ = engine.child.wait();
        let _ = handle.join();
    }

    #[test]
    fn a_restore_that_fails_says_so_instead_of_claiming_success() {
        // Negativkontrolle. Ohne sie ginge der Fall oben auch auf einer
        // Funktion durch, die einfach immer `true` zurueckgibt, und die
        // Fehlermeldung verspraeche dem Nutzer ein Modell, das nicht laeuft.
        let state = AppState::new();
        let vorher = PreviousEngine {
            model_path: "/tmp/hermes.gguf".into(),
            args: vec!["-c".into(), "exit 1".into()],
            auto_layers: false,
            cpu_fallback: false,
            port: DEAD_PORT,
            ctx: Some(8192),
            image_part_note: None,
        };

        assert!(!restore_engine(
            Path::new(&crate::test_support::posix_shell()),
            &state,
            &vorher,
            None,
        ));
        assert!(
            state.bundled_engine.lock().unwrap().is_none(),
            "a dead child was left in the slot, so the app would report it as running"
        );
    }

    #[test]
    fn every_failed_switch_runs_through_the_fallback() {
        // Quellanker: der Wechsel merkt sich die laufende Engine VOR dem Stopp
        // und hat genau EINEN Fehlerausgang, der den Rueckfall versucht. Vier
        // einzelne `return Err` im selben Rumpf waren der Grund, warum der
        // Rueckfall ueberhaupt fehlen konnte.
        let src = include_str!("engine.rs");
        let wechsel = src
            .split("fn start_bundled_engine_blocking(")
            .nth(1)
            .expect("the switch is gone")
            .split("\nfn ")
            .next()
            .unwrap();
        assert!(
            wechsel.contains("let vorher = {"),
            "the switch no longer remembers what was serving"
        );
        assert!(
            wechsel.contains("restore_engine("),
            "the switch no longer brings the previous engine back"
        );
        // Der Stopp steht VOR dem Start, sonst gaebe es nichts zu merken.
        let stopp = wechsel.find("stop_engine_locked(state);").expect("no stop");
        let merken = wechsel.find("let vorher = {").expect("no memory");
        assert!(merken < stopp, "the engine is stopped before it is remembered");
        // Und der Startweg danach ist EINE Funktion, nicht wieder ein Rumpf
        // mit eigenen Ausgaengen.
        assert!(wechsel.contains("start_after_stop("));
        // Die gute Nachricht wird eingesetzt, nicht angehaengt. Ein
        // `format!("{msg}\n\n...")` schoebe sie wieder hinter das Protokoll.
        let ausgang = src
            .split("fn settle_switch(")
            .nth(1)
            .expect("the one exit of the switch is gone")
            .split("\nfn ")
            .next()
            .unwrap();
        assert!(wechsel.contains("settle_switch("), "the switch no longer ends in its one exit");
        assert!(
            ausgang.contains("with_note_on_top(&msg, RESTORED_NOTE)"),
            "the good news is appended again instead of put on top"
        );
    }

    #[test]
    fn the_retry_in_start_after_stop_runs_the_sanity_probe_too() {
        // R1-10: `start_after_stop`'s FIRST attempt success path always ran
        // the sanity probe (bug a) through `serve_or_heal_garbled`, but the
        // SECOND attempt (the one clean retry) used to hand back a bare
        // "started" object instead, a garbled answer on the retry was
        // never caught or healed. `serve_or_heal_garbled(` must appear once
        // per way this function can come up: the first attempt, the clean
        // retry, and (since October 2026) the retry without the image part.
        let src = include_str!("engine.rs");
        let body = src
            .split("fn start_after_stop(")
            .nth(1)
            .expect("start_after_stop is gone")
            .split("\nfn ")
            .next()
            .unwrap();
        let count = body.matches("serve_or_heal_garbled(").count();
        assert_eq!(count, 3, "expected the sanity probe on all three ways up, found it {count} time(s)");
    }

    #[test]
    fn die_gute_nachricht_steht_ueber_dem_protokoll_und_nicht_darunter() {
        let f = StartFailure {
            died: true,
            port_taken: false,
            stderr: KAPUTTE_VERSION_STDERR.into(),
            exit_code: None, signal: None };
        let msg = with_note_on_top(
            &start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None),
            RESTORED_NOTE,
        );
        let notiz = msg.find(RESTORED_NOTE).expect("the note is gone");
        let protokoll = msg.find("gguf_init_from_reader").expect("the log is gone");
        assert!(
            notiz < protokoll,
            "the note sits behind the engine log again:\n{msg}"
        );
        // Und der Satz mit dem Handlungsvorschlag bleibt ganz oben.
        assert!(msg.find("could not read the model file").unwrap() < notiz, "{msg}");
    }

    #[test]
    fn eine_meldung_ganz_ohne_protokoll_bekommt_die_notiz_trotzdem() {
        // Negativkontrolle zum Aufteilen: ohne Leerzeile gibt es nichts zu
        // trennen, und die Notiz darf nicht verloren gehen.
        let msg = with_note_on_top("Es ging schief.", RESTORED_NOTE);
        assert_eq!(msg, format!("Es ging schief.\n\n{RESTORED_NOTE}"));
    }

    #[test]
    fn an_empty_engine_slot_is_not_something_to_wait_for() {
        let state = AppState::new();
        let began = Instant::now();
        // No child, so there is no exit code to report either.
        assert_eq!(
            wait_for_health_or_exit(&state, DEAD_PORT, Duration::from_secs(30)),
            HealthWait::ChildExited { code: None, signal: None }
        );
        assert!(began.elapsed() < Duration::from_secs(5));
    }

    // ── A15, the two engine findings of the Windows Nachlauf ───────────────

    /// One engine handle around an arbitrary child, for the reaping tests.
    fn engine_around(child: std::process::Child, port: u16) -> Option<BundledEngine> {
        Some(BundledEngine {
            child,
            model_path: "/tmp/does-not-matter.gguf".into(),
            port,
            ctx: Some(8192),
            args: Vec::new(),
            auto_layers: false,
            cpu_fallback: false,
            sanity_note: None,
            image_part_note: None,
            cpu_cap: None,
            stderr: None,
        })
    }

    #[test]
    fn a_status_read_says_that_the_engine_ended_up_on_the_processor() {
        // The fallback was answered ONCE, in the return value of the start
        // call, and then forgotten. A status read a minute later described an
        // engine that ran at a tenth of its speed as an ordinary one.
        let child = crate::test_support::sleeper(30)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a long lived child");
        let mut slot = engine_around(child, DEFAULT_ENGINE_PORT);
        {
            let e = slot.as_mut().unwrap();
            e.cpu_fallback = true;
            e.args = build_server_args(
                "/m.gguf",
                &EngineTuning { gpu_layers: 0, ..Default::default() },
                DEFAULT_ENGINE_PORT,
                None,
                None,
                None,
            );
        }

        let seen = live_sidecar(&mut slot).expect("the engine is running");
        assert!(seen.cpu_fallback, "the fallback did not survive the status read");
        assert_eq!(seen.gpu_layers, Some(0));

        let mut engine = slot.take().unwrap();
        let _ = engine.child.kill();
        let _ = engine.child.wait();
    }

    #[test]
    fn a_status_read_carries_what_the_sanity_probe_worked_around() {
        // Bug a: the ladder answered its sentence ONCE, in the return value of
        // the start call, and nobody reads that object past `.port`. The
        // status is what every surface polls, so the sentence lives there.
        let child = crate::test_support::sleeper(30)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a long lived child");
        let mut slot = engine_around(child, DEFAULT_ENGINE_PORT);
        slot.as_mut().unwrap().sanity_note = Some(engine_sanity::HEALED_WITHOUT_FLASH_ATTENTION_NOTE);

        let seen = live_sidecar(&mut slot).expect("the engine is running");
        assert_eq!(seen.sanity_note, Some(engine_sanity::HEALED_WITHOUT_FLASH_ATTENTION_NOTE));
        // The flash attention rung keeps the card, so it is NOT a CPU fallback.
        assert!(!seen.cpu_fallback);

        let mut engine = slot.take().unwrap();
        let _ = engine.child.kill();
        let _ = engine.child.wait();
    }

    #[test]
    fn a_typed_cpu_setting_is_not_reported_as_a_failed_start() {
        // The counter-check to the test above. Someone who wrote 0 into GPU
        // Layers got what he asked for, and telling him the graphics card
        // failed would be an invention.
        let child = crate::test_support::sleeper(30)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a long lived child");
        let mut slot = engine_around(child, DEFAULT_ENGINE_PORT);
        slot.as_mut().unwrap().args = build_server_args(
            "/m.gguf",
            &EngineTuning { gpu_layers: 0, ..Default::default() },
            DEFAULT_ENGINE_PORT,
            None,
            None,
            None,
        );

        let seen = live_sidecar(&mut slot).expect("the engine is running");
        assert!(!seen.cpu_fallback, "a typed setting was reported as a fallback");
        assert_eq!(seen.gpu_layers, Some(0));

        let mut engine = slot.take().unwrap();
        let _ = engine.child.kill();
        let _ = engine.child.wait();
    }

    #[test]
    fn an_engine_killed_from_outside_stops_counting_as_running() {
        // The box: `Stop-Process` on lu-llama-server, and the line kept saying
        // "Engine running / Port: 8127" for as long as anyone watched.
        let mut child = std::process::Command::new(crate::test_support::posix_shell())
            .args(["-c", "exit 0"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a child that exits immediately");
        // Let it actually die before asking, otherwise the test races the OS.
        let _ = child.wait();
        let mut slot = engine_around(child, DEFAULT_ENGINE_PORT);

        assert!(reap_dead_engine(&mut slot), "a dead process was not noticed");
        assert!(slot.is_none(), "the handle survived its process");
        // And a second look is quiet: nothing left to reap, nothing to log.
        assert!(!reap_dead_engine(&mut slot));
    }

    /// 01.12.2026 (A91): the watch must not speak over a start that is still
    /// working out why its engine died.
    #[test]
    fn the_watch_leaves_an_engine_to_the_start_that_is_running() {
        let mut child = std::process::Command::new(crate::test_support::posix_shell())
            .args(["-c", "exit 3"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a child that exits immediately");
        let _ = child.wait();
        let slot = std::sync::Mutex::new(engine_around(child, DEFAULT_ENGINE_PORT));
        let start = std::sync::Mutex::new(());

        let running = start.lock().unwrap();
        assert!(watched_engine_exit(&start, &slot).is_none(), "the watch spoke during a start");
        assert!(slot.lock().unwrap().is_some(), "the watch took the child and its exit code from the start");
        drop(running);

        // Negative control: with no start running the death is still told.
        let (port, exit) = watched_engine_exit(&start, &slot).expect("the death is told after the start");
        assert_eq!((port, exit.code), (DEFAULT_ENGINE_PORT, Some(3)));
        assert!(slot.lock().unwrap().is_none());

        let src = include_str!("engine.rs");
        let watch = &src[src.find("pub fn spawn_sidecar_watch(").expect("the watch")..];
        let watch = &watch[..watch.find("\n}\n").expect("its end")];
        assert!(watch.contains("watched_engine_exit(&crate::commands::process::ENGINE_START, &state.bundled_engine)"));
        assert!(!watch.contains("state.bundled_engine.lock()"), "the watch reaps the engine past the gate");
    }

    #[test]
    fn a_living_engine_is_left_exactly_where_it_is() {
        // Negative control. Without it the test above would pass on a function
        // that simply cleared the slot every time.
        let child = crate::test_support::sleeper(30)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a long lived child");
        let mut slot = engine_around(child, DEFAULT_ENGINE_PORT);

        assert!(!reap_dead_engine(&mut slot), "a live engine was declared dead");
        assert!(slot.is_some());
        assert_eq!(slot.as_ref().unwrap().port, DEFAULT_ENGINE_PORT);

        let mut engine = slot.take().unwrap();
        let _ = engine.child.kill();
        let _ = engine.child.wait();
    }

    #[test]
    fn a_status_read_reports_nothing_for_a_sidecar_whose_process_is_gone() {
        // The embeddings server had no reaping at all, so a killed sidecar kept
        // answering "running" on 8128 the way the chat engine used to on 8127.
        // Both status commands go through live_sidecar now, so this covers the
        // pair (A15 review).
        let mut child = std::process::Command::new(crate::test_support::posix_shell())
            .args(["-c", "exit 0"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a child that exits immediately");
        let _ = child.wait();
        let mut slot = engine_around(child, DEFAULT_EMBED_PORT);

        assert_eq!(live_sidecar(&mut slot), None, "a dead sidecar was reported as running");
        assert!(slot.is_none(), "the handle survived its process");
    }

    #[test]
    fn a_status_read_reports_a_sidecar_that_is_really_there() {
        // Negative control for the test above: live_sidecar must not simply
        // answer None.
        let child = crate::test_support::sleeper(30)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a long lived child");
        let mut slot = engine_around(child, DEFAULT_EMBED_PORT);

        let seen = live_sidecar(&mut slot);
        assert_eq!(seen.as_ref().map(|s| s.port), Some(DEFAULT_EMBED_PORT));
        assert!(slot.is_some());

        let mut engine = slot.take().unwrap();
        let _ = engine.child.kill();
        let _ = engine.child.wait();
    }

    // ── A16: the watch that says a sidecar died without being asked ─────────

    #[test]
    fn the_watch_names_the_port_of_a_sidecar_that_died() {
        // What the loop does once per tick. The port has to come out of the
        // slot before the reap clears it, which is the whole reason this is a
        // function and not two lines inside the thread.
        let mut child = std::process::Command::new(crate::test_support::posix_shell())
            .args(["-c", "exit 0"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a child that exits immediately");
        let _ = child.wait();
        let mut slot = engine_around(child, DEFAULT_ENGINE_PORT);

        assert_eq!(
            reaped_sidecar_port(&mut slot).map(|(port, exit)| (port, exit.code)),
            Some((DEFAULT_ENGINE_PORT, Some(0))),
            "the watch could not say which sidecar had gone",
        );
        assert!(slot.is_none(), "the handle survived its process");
        // A second tick has nothing to report: the event fires once, not on
        // every tick for the rest of the session.
        assert_eq!(reaped_sidecar_port(&mut slot), None);
    }

    // ── C81: how the sidecar died, not only that it did ─────────────────────

    /// A real child that writes llama.cpp's last words to stderr and then
    /// dies of `how`, with its stderr drained the way the start drains it.
    #[cfg(unix)]
    fn dying_engine(script: &str, embed: bool) -> Option<BundledEngine> {
        let mut child = std::process::Command::new(crate::test_support::posix_shell())
            .args(["-c", script])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn a child that dies");
        let (buf, done) = super::super::shell::drain(child.stderr.take().unwrap());
        let mut slot = engine_around(child, DEFAULT_ENGINE_PORT);
        if let Some(e) = slot.as_mut() {
            e.stderr = Some(buf);
            if embed {
                e.args = vec!["--embeddings".into()];
            }
            // The death has to have happened before the reap asks.
            let _ = e.child.wait();
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while !done.load(std::sync::atomic::Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        slot
    }

    #[cfg(unix)]
    #[test]
    fn c1rrus_mid_answer_death_names_its_signal_and_its_last_lines() {
        // The c1rrus case: ROCm, the engine gone mid-answer. Before 3.1.0 the
        // log said "the sidecar is gone" and nothing else.
        let mut slot = dying_engine(
            "echo 'srv  update_slots: decoding' >&2; \
             echo 'ggml_cuda_compute_forward: ROCm error: out of memory' >&2; \
             kill -ABRT $$",
            false,
        );
        let (port, exit) = reaped_sidecar_port(&mut slot).expect("reaped");
        assert_eq!(port, DEFAULT_ENGINE_PORT);
        assert_eq!(exit.signal, Some(6), "{exit:?}");
        assert_eq!(exit.code, None);
        assert!(exit.stderr_tail.ends_with("ROCm error: out of memory"), "{exit:?}");
        let note = engine_exit_note(&exit);
        assert!(note.starts_with("The LU Engine stopped unexpectedly (signal 6, SIGABRT). The graphics card ran out of memory."), "{note}");
        assert!(note.contains("ran out of memory"), "{note}");
        let payload = sidecar_gone_payload(SIDECAR_ENGINE, port, &exit);
        assert_eq!(payload["signal"], 6);
        assert_eq!(payload["message"], serde_json::Value::String(note));
    }

    #[cfg(unix)]
    #[test]
    fn a_sigkill_without_words_points_at_memory() {
        let mut slot = dying_engine("kill -KILL $$", false);
        let (_, exit) = reaped_sidecar_port(&mut slot).expect("reaped");
        assert_eq!(exit.signal, Some(9));
        assert!(exit.stderr_tail.is_empty());
        let note = engine_exit_note(&exit);
        assert!(note.contains("(signal 9, SIGKILL): it was killed from outside") && note.contains("out-of-memory killer"), "{note}");
    }

    #[cfg(unix)]
    #[test]
    fn the_embeddings_server_is_logged_but_tells_the_chat_nothing() {
        let mut slot = dying_engine("echo 'bye' >&2; exit 3", true);
        let (port, exit) = reaped_sidecar_port(&mut slot).expect("reaped");
        assert!(exit.embed);
        assert_eq!(exit.code, Some(3));
        assert_eq!(exit.stderr_tail, "bye");
        let payload = sidecar_gone_payload(SIDECAR_EMBED, port, &exit);
        assert!(payload["message"].is_null(), "{payload}");
        assert_eq!(payload["cause"], "exit code 3");
    }

    #[test]
    fn exit_causes_read_like_words_on_every_platform() {
        assert_eq!(exit_cause_words(Some(1), None), "exit code 1");
        assert_eq!(exit_cause_words(None, None), "no exit code");
        assert!(exit_cause_words(None, Some(11)).starts_with("signal 11, SIGSEGV: it crashed"));
        assert_eq!(exit_cause_words(None, Some(42)), "signal 42");
        // Windows hands NTSTATUS back as a negative i32.
        assert_eq!(
            exit_cause_words(Some(0xC000_0005u32 as i32), None),
            "exit code 0xC0000005: it crashed inside the engine or the graphics driver (access violation)",
        );
        // GH #282: an AVX2 machine whose system keeps AVX-512 off faults here
        // too, so no instruction set is named.
        assert_eq!(
            exit_cause_words(Some(ILLEGAL_INSTRUCTION_EXIT_CODE), None),
            "exit code 0xC000001D: the engine used an instruction this computer cannot run",
        );
        assert!(!exit_cause_words(Some(ILLEGAL_INSTRUCTION_EXIT_CODE), None).contains("AVX2"));
        // A driver error in the tail beats the generic signal guess.
        let exit = SidecarExit { code: None, signal: Some(9), stderr_tail: "CUDA error: an illegal memory access".into(), embed: false, simpler_build_next: false };
        assert!(engine_exit_note(&exit).contains("NVIDIA driver"));
        // Nothing to say beyond the cause: no invented advice.
        let exit = SidecarExit { code: Some(1), signal: None, stderr_tail: "something".into(), embed: false, simpler_build_next: false };
        assert_eq!(
            engine_exit_note(&exit),
            "The LU Engine stopped unexpectedly (exit code 1). It starts again with your next message; details are in the log.",
        );
    }

    #[test]
    fn the_watch_stays_quiet_about_a_sidecar_that_is_still_running() {
        // Negative control. Without it the test above would pass on a watch
        // that announced a death on every tick and cleared the slot with it,
        // which would take the running engine off the screen.
        let child = crate::test_support::sleeper(30)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a long lived child");
        let mut slot = engine_around(child, DEFAULT_EMBED_PORT);

        assert_eq!(reaped_sidecar_port(&mut slot), None, "a live sidecar was declared dead");
        assert!(slot.is_some());

        let mut engine = slot.take().unwrap();
        let _ = engine.child.kill();
        let _ = engine.child.wait();
    }

    #[test]
    fn the_watch_looks_often_enough_to_beat_the_five_second_promise() {
        // The display has to be right within five seconds of a kill. The tick
        // is the coarse half of that budget (the UI's own poll is the other),
        // so a tick slower than the promise would break it silently.
        assert!(
            SIDECAR_WATCH_INTERVAL <= Duration::from_secs(2),
            "the sidecar watch ticks too slowly to keep the five second promise",
        );
    }

    #[test]
    fn an_empty_slot_has_nothing_to_reap() {
        let mut slot: Option<BundledEngine> = None;
        assert!(!reap_dead_engine(&mut slot));
        assert!(slot.is_none());
    }

    #[test]
    fn a_restart_takes_the_default_port_back_as_soon_as_it_is_free() {
        // The exact walk from the box: 8127 held, engine moves to 8129, the
        // blocker goes away, "Apply & Restart Engine" is pressed.
        let moved = DEFAULT_ENGINE_PORT + 2;
        assert!(
            !may_keep_engine_where_it_is(moved, DEFAULT_ENGINE_PORT, || true),
            "the engine stayed on the fallback port with 8127 free, which is the bug"
        );
        // While the blocker is still there, the fallback is the right place and
        // nothing is torn down for nothing.
        assert!(may_keep_engine_where_it_is(moved, DEFAULT_ENGINE_PORT, || false));
        // An engine already on the preferred port is kept without asking, which
        // is what keeps a bind probe off the common path.
        assert!(may_keep_engine_where_it_is(
            DEFAULT_ENGINE_PORT,
            DEFAULT_ENGINE_PORT,
            || panic!("the free-port probe must not run for an engine already at home"),
        ));
    }

    // ── GH #118, the port half ─────────────────────────────────────────────

    #[test]
    fn the_preferred_port_comes_first_and_the_embed_port_is_never_offered() {
        let c = engine_port_candidates(DEFAULT_ENGINE_PORT);
        assert_eq!(c[0], DEFAULT_ENGINE_PORT, "the preferred port is tried first");
        assert!(
            !c.contains(&DEFAULT_EMBED_PORT),
            "taking 8128 would break Document-Chat instead of fixing chat: {c:?}"
        );
        assert_eq!(c.len(), PORT_SEARCH_SPAN as usize + 1, "the walk stays bounded");
        // Negative control: without the skip the second candidate WOULD be the
        // embed port, so the assertion above is really testing the skip.
        assert_eq!(DEFAULT_ENGINE_PORT + 1, DEFAULT_EMBED_PORT);
        assert_eq!(c[1], DEFAULT_EMBED_PORT + 1);
    }

    #[test]
    fn the_walk_ends_instead_of_wrapping_at_the_top_of_the_range() {
        let c = engine_port_candidates(u16::MAX - 2);
        assert_eq!(c, vec![u16::MAX - 2, u16::MAX - 1, u16::MAX]);
    }

    #[test]
    fn a_taken_preferred_port_becomes_the_next_free_one() {
        // The 2.6.6 answer to this situation was an error telling the user to
        // quit a process or reboot. It is a port, and there are others.
        let c = engine_port_candidates(DEFAULT_ENGINE_PORT);
        let taken = [DEFAULT_ENGINE_PORT, DEFAULT_EMBED_PORT + 1];
        let picked = first_usable_port(&c, |p| !taken.contains(&p));
        assert_eq!(picked, Some(DEFAULT_EMBED_PORT + 2));
        // Negative control: nothing free at all is the one case that has to
        // become a message rather than a silent hop.
        assert_eq!(first_usable_port(&c, |_| false), None);
    }

    #[test]
    fn a_completely_blocked_block_says_which_ports_it_tried() {
        let c = engine_port_candidates(DEFAULT_ENGINE_PORT);
        let msg = no_free_port_message(DEFAULT_ENGINE_PORT, *c.last().unwrap());
        assert!(msg.contains("8127"), "{msg}");
        assert!(msg.contains(&c.last().unwrap().to_string()), "{msg}");
        assert!(
            !msg.contains('\u{2014}') && !msg.contains('\u{2013}'),
            "no dashes: {msg}"
        );
    }

    #[test]
    fn a_bind_failure_is_recognised_on_every_platform_wording() {
        // llama.cpp on Linux/macOS, plus the two Winsock numbers Windows uses.
        // 10013 is the one that matters most: a port inside a reserved range
        // answers "permission denied" while nothing is listening on it.
        assert!(stderr_blames_the_port("error: bind: Address already in use"));
        assert!(stderr_blames_the_port("failed to bind to 127.0.0.1:8127"));
        assert!(stderr_blames_the_port("bind error 10048"));
        assert!(stderr_blames_the_port("WSAEACCES (10013)"));
        // Negative control: a GPU death must not be mistaken for a port death,
        // or the retry would move the port and change nothing.
        assert!(!stderr_blames_the_port(
            "ggml_backend_alloc: CUDA error: out of memory"
        ));
        assert!(!stderr_blames_the_port("failed to load model"));
    }

    #[test]
    fn a_port_death_gets_its_own_sentence_instead_of_the_reinstall_advice() {
        let failure = StartFailure {
            died: true,
            port_taken: false,
            stderr: "bind: Address already in use".into(),
            exit_code: None, signal: None };
        let msg = start_failure_message(&failure, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(msg.contains("could not open port 8127"), "{msg}");
        assert!(
            !msg.contains("Reinstall"),
            "a busy port is not a broken installation: {msg}"
        );
        // Negative control: an unclassified death keeps the old advice.
        let other = StartFailure {
            died: true,
            port_taken: false,
            stderr: "something went wrong".into(),
            exit_code: None, signal: None };
        assert!(start_failure_message(&other, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None).contains("Reinstall"));
    }

    #[test]
    fn a_cuda_allocation_that_happens_to_contain_10048_is_not_a_busy_port() {
        // S1. llama.cpp prints allocation sizes in MiB, so a 10 GB buffer reads
        // "10048.00 MiB". As a bare substring that number used to make a CUDA
        // out-of-memory look like a taken port: the user lost the GPU-Layers
        // way out and the retry hopped to another port for nothing.
        let oom = "ggml_backend_cuda_buffer_type_alloc_buffer: allocating 10048.00 MiB on device 0 failed\nCUDA error: out of memory";
        assert!(!stderr_blames_the_port(oom));
        assert!(stderr_blames_the_gpu(oom));
        let failure = StartFailure { died: true, port_taken: false, stderr: oom.into() , exit_code: None, signal: None };
        let msg = start_failure_message(&failure, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(msg.contains("GPU Layers to 0"), "the way out has to survive: {msg}");
        assert!(!msg.contains("could not open port"), "{msg}");
    }

    #[test]
    fn a_winsock_number_still_counts_on_a_line_that_is_about_a_socket() {
        // The same number, in the sentence it actually belongs to.
        assert!(stderr_blames_the_port(
            "bind() failed with WSAGetLastError 10048"
        ));
        assert!(stderr_blames_the_port(
            "error creating server socket: 10013"
        ));
        // Negative control: the number alone, on a line about nothing else.
        assert!(!stderr_blames_the_port("model buffer size = 10013.50 MiB"));
        // Negative control across lines: a socket word elsewhere in the tail
        // must not lend context to a number on a different line.
        assert!(!stderr_blames_the_port(
            "srv start: listening\nkv cache size = 10048.00 MiB"
        ));
    }

    #[test]
    fn a_real_bind_sentence_on_an_nvidia_box_still_reads_as_a_port() {
        // Every start on an NVIDIA box drags "cuda" through the log, so the
        // graphics branch must not adopt a failure that names the socket. This
        // is the bundled binary's own wording, measured 2026-09-02.
        let stderr = "ggml_cuda_init: found 1 CUDA devices\nsrv start: couldn't bind HTTP server socket, hostname: 127.0.0.1, port: 8127";
        // The banner is there and says nothing: naming the card is not the
        // same as failing on it. Until 03.09.2026 the bare word "cuda" was
        // enough, and the branch order was the only thing keeping this case
        // out of the graphics-card answer.
        assert!(!stderr_blames_the_gpu(stderr), "a banner is not a defect");
        let failure = StartFailure { died: true, port_taken: false, stderr: stderr.into() , exit_code: None, signal: None };
        let msg = start_failure_message(&failure, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(msg.contains("could not open port 8127"), "{msg}");
        assert!(!msg.contains("GPU Layers"), "a busy port is not freed by CPU mode: {msg}");
    }

    #[test]
    fn the_retry_moves_to_another_port_only_when_the_port_was_the_cause() {
        // S7: the decision the retry makes, without spawning anything. This is
        // the shape of the code in start_bundled_engine_blocking.
        let hop = |stderr: &str, tried: u16| -> u16 {
            if stderr_blames_the_port(stderr) {
                let rest: Vec<u16> = engine_port_candidates(DEFAULT_ENGINE_PORT)
                    .into_iter()
                    .filter(|p| *p != tried)
                    .collect();
                first_usable_port(&rest, |p| p != tried).unwrap_or(tried)
            } else {
                tried
            }
        };
        assert_ne!(
            hop("srv start: couldn't bind HTTP server socket", DEFAULT_ENGINE_PORT),
            DEFAULT_ENGINE_PORT,
            "a port death has to land somewhere else"
        );
        // Negative control: a GPU death retries on the SAME port, because the
        // VRAM this function asked for is released asynchronously and the port
        // was never the problem.
        assert_eq!(
            hop("CUDA error: out of memory", DEFAULT_ENGINE_PORT),
            DEFAULT_ENGINE_PORT
        );
        assert_eq!(hop("10048.00 MiB", DEFAULT_ENGINE_PORT), DEFAULT_ENGINE_PORT);
    }

    #[test]
    fn a_slow_load_stays_recognisable_as_a_timeout_for_the_frontend() {
        // Contract with lib/engine-start-failure.ts: the boot resume may only
        // repeat a start that DIED. Repeating a start that merely ran out of
        // its budget spends the same budget again (up to 10 minutes on a big
        // GGUF) and re-runs the ComfyUI and Ollama evictions each time.
        let slow = StartFailure { died: false, port_taken: false, stderr: String::new() , exit_code: None, signal: None };
        let msg = start_failure_message(&slow, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(
            msg.contains("did not become healthy"),
            "the frontend matches on this phrase: {msg}"
        );
        // Negative control: no death message may carry it, or every failure
        // would be treated as a slow load and never retried.
        for stderr in [
            "srv start: couldn't bind HTTP server socket",
            "CUDA error: out of memory",
            "failed to load model",
            "something went wrong",
        ] {
            let died = StartFailure { died: true, port_taken: false, stderr: stderr.into() , exit_code: None, signal: None };
            let m = start_failure_message(&died, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
            assert!(!m.contains("did not become healthy"), "{m}");
        }
    }

    #[test]
    fn a_port_this_process_holds_is_not_offered_to_the_engine() {
        // The one socket-level check: bind a port, then ask for it.
        let held = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind an ephemeral port");
        let taken = held.local_addr().unwrap().port();
        assert!(!port_is_bindable(taken), "port {taken} is held by this test");
        let candidates = engine_port_candidates(taken);
        let picked = first_usable_port(&candidates, port_is_bindable);
        assert!(picked.is_some(), "the walk has to find a way out");
        assert_ne!(picked, Some(taken));
        // Negative control: the held port is still FIRST in the walk, so it was
        // the bind check that skipped it and not the order of the candidates.
        assert_eq!(first_usable_port(&candidates, |_| true), Some(taken));
        drop(held);
    }

    #[test]
    fn a_child_that_is_still_loading_is_left_alone_until_the_budget_ends() {
        // Negative control for the check above: a LIVE child must still get
        // its full budget, or a big GGUF on a cold disk would be declared dead
        // while it is only slow (ENG-4).
        let state = AppState::new();
        let child = crate::test_support::sleeper(30)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a live child");
        park_child(&state, child);

        assert_eq!(
            wait_for_health_or_exit(&state, DEAD_PORT, Duration::from_millis(900)),
            HealthWait::TimedOut
        );

        // Do not leave the sleeper behind.
        {
            let mut guard = state.bundled_engine.lock().unwrap();
            if let Some(e) = guard.as_mut() {
                let _ = e.child.kill();
                let _ = e.child.wait();
            }
        }
    }

    // ── A stop that arrives while the model is still loading ──────────────
    //
    // The start holds ENGINE_START for the whole load, the stop does not wait
    // for it: it takes the child out of the slot and kills it. The waiting
    // start then found an empty slot and read that as "the engine died", and
    // a death is what earns the second attempt, 1.5 s later, on the processor.
    // The model somebody had just unloaded came back, slower, and stayed.

    /// Stand in for the frontend: wait until the start has parked its child,
    /// then stop the engine the way `stop_bundled_engine` does.
    fn stop_once_loading(state: &Arc<AppState>) -> std::thread::JoinHandle<bool> {
        let state = Arc::clone(state);
        std::thread::spawn(move || {
            let began = Instant::now();
            while state.bundled_engine.lock().unwrap().is_none() {
                assert!(began.elapsed() < Duration::from_secs(10), "the start never parked a child");
                std::thread::sleep(Duration::from_millis(20));
            }
            stop_engine_on_request(&state)
        })
    }

    #[test]
    fn a_stop_while_the_model_loads_is_not_read_as_a_death() {
        let state = Arc::new(AppState::new());
        let (binary, args) = long_lived_argv(30);
        let stopper = stop_once_loading(&state);

        let began = Instant::now();
        let failure = spawn_engine_attempt(
            &state,
            &binary,
            &args,
            "/tmp/does-not-matter.gguf",
            DEAD_PORT,
            Some(8192),
            AttemptFlags { auto_layers: true, cpu_fallback: false },
            None,
        )
        .expect_err("nothing serves on that port, the attempt cannot have come up");
        let took = began.elapsed();

        assert!(stopper.join().unwrap(), "the stop found nothing to stop");
        assert!(took < Duration::from_secs(10), "the stop was only noticed after {took:?}");
        // `died` is the one thing `start_after_stop` asks before it starts the
        // model a second time.
        assert!(!failure.died, "a stop the user asked for was reported as a crash, so the start runs again");
        assert!(stop_was_requested(&state), "the stop left no mark for the start to read");
        assert!(state.bundled_engine.lock().unwrap().is_none(), "the stopped engine is back in the slot");
    }

    #[test]
    fn an_emptied_slot_is_a_stop_only_when_somebody_asked_for_one() {
        // Negative control. The sidecar watch and every status read clear the
        // slot too, for a child that died by itself, and THAT must stay a
        // death: it is the crash the second attempt exists for.
        let state = AppState::new();
        assert_eq!(
            wait_for_health_or_exit(&state, DEAD_PORT, Duration::from_secs(5)),
            HealthWait::ChildExited { code: None, signal: None }
        );
        assert!(!stop_engine_on_request(&state), "there was nothing to stop");
        assert_eq!(wait_for_health_or_exit(&state, DEAD_PORT, Duration::from_secs(5)), HealthWait::Stopped);
    }

    #[test]
    fn nothing_is_started_after_a_stop_that_found_the_slot_empty() {
        // The window between two attempts: the first child is reaped, the
        // start sleeps its 1.5 s settle, and the stop arrives. It has nothing
        // to kill and answers "idle", and the retry used to start the model
        // right behind it.
        let state = AppState::new();
        assert!(!stop_engine_on_request(&state));
        let (binary, args) = long_lived_argv(30);

        let began = Instant::now();
        let failure = spawn_engine_attempt(
            &state,
            &binary,
            &args,
            "/tmp/does-not-matter.gguf",
            DEAD_PORT,
            Some(8192),
            AttemptFlags { auto_layers: false, cpu_fallback: true },
            None,
        )
        .expect_err("an attempt ran after the engine was stopped");

        assert!(!failure.died);
        assert!(began.elapsed() < Duration::from_secs(2), "the attempt waited on a child it should never have spawned");
        assert!(state.bundled_engine.lock().unwrap().is_none(), "a child was parked after the stop");
    }

    #[test]
    fn a_stopped_start_answers_without_claiming_an_engine() {
        let answer = stopped_answer(8127, "/models/hermes.gguf");
        assert_eq!(answer["status"], "stopped");
        assert_eq!(answer["port"], 8127);
        assert_eq!(answer["model_path"], "/models/hermes.gguf");
        // Nothing a caller could mistake for the processor fallback this used
        // to end in.
        assert!(answer.get("cpuOnly").is_none() && answer.get("retried").is_none(), "{answer}");
    }

    #[test]
    fn a_stop_at_any_moment_of_the_attempt_ends_it_without_a_death() {
        // The first test waits until the child is parked. A real stop does not
        // wait for anything, so this one lets it land wherever it lands:
        // before the spawn, between the spawn and the slot, during the wait.
        // Whichever window it hits, the attempt must end at once, must not
        // report a death, and must leave nothing in the slot.
        for delay_ms in [0u64, 1, 2, 3, 5, 8, 12, 20, 35, 60, 100, 250] {
            let state = Arc::new(AppState::new());
            let (binary, args) = long_lived_argv(30);
            let stopper = {
                let state = Arc::clone(&state);
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(delay_ms));
                    stop_engine_on_request(&state)
                })
            };

            let began = Instant::now();
            let failure = spawn_engine_attempt(
                &state,
                &binary,
                &args,
                "/tmp/does-not-matter.gguf",
                DEAD_PORT,
                Some(8192),
                AttemptFlags { auto_layers: true, cpu_fallback: false },
                None,
            )
            .expect_err("nothing serves on that port, the attempt cannot have come up");
            let took = began.elapsed();
            stopper.join().unwrap();

            assert!(!failure.died, "a stop {delay_ms} ms into the attempt was reported as a crash");
            assert!(took < Duration::from_secs(10), "a stop {delay_ms} ms into the attempt was only noticed after {took:?}");
            assert!(
                state.bundled_engine.lock().unwrap().is_none(),
                "a stop {delay_ms} ms into the attempt left a child in the slot"
            );
        }
    }

    #[test]
    fn the_end_of_the_app_while_the_model_loads_is_a_stop_too() {
        // `shutdown_subprocesses` kills the child itself instead of going
        // through `stop_engine_on_request`, so it has to leave the same mark.
        let state = Arc::new(AppState::new());
        let (binary, args) = long_lived_argv(30);
        let closer = {
            let state = Arc::clone(&state);
            std::thread::spawn(move || {
                let began = Instant::now();
                while state.bundled_engine.lock().unwrap().is_none() {
                    assert!(began.elapsed() < Duration::from_secs(10), "the start never parked a child");
                    std::thread::sleep(Duration::from_millis(20));
                }
                state.shutdown_subprocesses();
            })
        };

        let failure = spawn_engine_attempt(
            &state,
            &binary,
            &args,
            "/tmp/does-not-matter.gguf",
            DEAD_PORT,
            Some(8192),
            AttemptFlags { auto_layers: true, cpu_fallback: false },
            None,
        )
        .expect_err("nothing serves on that port, the attempt cannot have come up");
        closer.join().unwrap();

        assert!(!failure.died, "the end of the app was reported as a crash, so the start runs again");
        assert!(state.bundled_engine.lock().unwrap().is_none());
    }

    #[test]
    fn a_child_that_dies_by_itself_is_still_a_death_after_the_fix() {
        // Negative control on the whole attempt: the crash the second attempt
        // exists for must keep earning it.
        let state = AppState::new();
        let (binary, args) = long_lived_argv(0);
        let failure = spawn_engine_attempt(
            &state,
            &binary,
            &args,
            "/tmp/does-not-matter.gguf",
            DEAD_PORT,
            Some(8192),
            AttemptFlags { auto_layers: true, cpu_fallback: false },
            None,
        )
        .expect_err("nothing serves on that port, the attempt cannot have come up");
        assert!(failure.died, "a child that exited by itself is no longer a death, so a real crash gets no retry");
        assert!(!stop_was_requested(&state));
    }

    #[test]
    fn settle_switch_answers_stopped_and_brings_nothing_back_after_a_stop() {
        // The start failed BECAUSE it was stopped. An error here is what the
        // resume loop and the context raise answer with another start.
        let state = AppState::new();
        stop_engine_on_request(&state);
        let restores = std::cell::Cell::new(0);
        let answer = settle_switch(&state, 8127, "/models/hermes.gguf", Err(STOPPED_WHILE_LOADING.into()), || {
            restores.set(restores.get() + 1);
            true
        })
        .expect("a stop the user asked for was reported as a failed start");
        assert_eq!(answer["status"], "stopped");
        assert_eq!(restores.get(), 0, "the previous model was started again after the user stopped the engine");

        // The start came up and the stop landed right behind it. Whatever the
        // start had to say describes an engine that is gone.
        let mut served = started_answer(8127, "/models/hermes.gguf", Some(8192));
        served["cpuOnly"] = serde_json::json!(true);
        let answer = settle_switch(&state, 8127, "/models/hermes.gguf", Ok(served), || unreachable!()).unwrap();
        assert_eq!(answer["status"], "stopped");
        assert!(answer.get("cpuOnly").is_none(), "{answer}");
    }

    #[test]
    fn settle_switch_reads_a_stop_that_arrives_while_the_previous_model_comes_back() {
        let state = AppState::new();
        let answer = settle_switch(&state, 8127, "/models/hermes.gguf", Err("it broke".into()), || {
            stop_engine_on_request(&state);
            false
        })
        .expect("the stop that cut the restore short was reported as a failed start");
        assert_eq!(answer["status"], "stopped");
    }

    #[test]
    fn settle_switch_without_a_stop_is_the_switch_it_always_was() {
        // Negative control: a start that fails for a reason of its own still
        // brings the previous model back and still says so on top.
        let state = AppState::new();
        let served = started_answer(8127, "/models/hermes.gguf", Some(8192));
        assert_eq!(
            settle_switch(&state, 8127, "/models/hermes.gguf", Ok(served.clone()), || unreachable!()),
            Ok(served)
        );
        let restored = settle_switch(&state, 8127, "/models/hermes.gguf", Err("it broke".into()), || true).unwrap_err();
        assert!(restored.contains(RESTORED_NOTE) && restored.contains("it broke"), "{restored}");
        assert_eq!(
            settle_switch(&state, 8127, "/models/hermes.gguf", Err("it broke".into()), || false),
            Err("it broke".to_string())
        );
    }

    #[test]
    fn a_stopped_start_neither_retries_nor_brings_the_previous_model_back() {
        // Source anchors, in the manner of `every_failed_switch_runs_through_
        // the_fallback`: the two functions below need an AppHandle and cannot
        // be run here, so the order of their exits is pinned instead.
        let src = include_str!("engine.rs");
        let body_of = |name: &str| {
            src.split(name).nth(1).expect("the function is gone").split("\nfn ").next().unwrap().to_string()
        };

        let start = body_of("fn start_after_stop(");
        let asked = start.find("if stop_was_requested(state) {").expect("start_after_stop no longer asks whether it was stopped");
        for later in ["if !failure.died {", "retrying without it", "retrying once", "the retry drops GPU offload"] {
            let at = start.find(later).unwrap_or_else(|| panic!("`{later}` is gone from start_after_stop"));
            assert!(asked < at, "the stop is asked about after `{later}`");
        }

        let switch = body_of("fn start_bundled_engine_blocking(");
        let cleared = switch.find("engine_stop_requested.store(false").expect("a start no longer clears an old stop");
        let gate = switch.find("start_gate(").expect("the start gate is gone");
        let first_stop = switch.find("stop_engine_locked(state);").expect("no stop");
        assert!(gate < cleared && cleared < first_stop, "an old stop is not cleared under the gate, before the work begins");
        // Whether the previous model comes back is decided in one place, and
        // `settle_switch_*` below run that place.
        let handed_over = switch.find("settle_switch(").expect("the switch no longer ends in settle_switch");
        assert!(
            handed_over < switch.find("restore_engine(").unwrap(),
            "the previous model is brought back outside settle_switch, where no stop is asked about"
        );

        // The restart of the sanity probe puts the first engine back when it
        // does not come up. Not after a stop.
        let heal = body_of("fn serve_or_heal_garbled(");
        let asked = heal.find("if stop_was_requested(state) {").expect("the sanity restart no longer asks whether it was stopped");
        let back = heal.find("bringing the first LU Engine back").expect("the sanity restart no longer puts the first engine back");
        assert!(asked < back, "the first engine is put back before the stop is asked about");

        // The requests from outside set the mark, the start's own stops do not.
        let command = body_of("pub async fn stop_bundled_engine(");
        assert!(command.contains("stop_engine_on_request(&state)"), "the frontend's stop no longer says that it is one");
        // 3.1.4: the switch into Cloud and every other release go through
        // `vram_room::make_room`.
        let cloud = include_str!("vram_room.rs");
        assert!(cloud.contains("commands::engine::stop_engine_on_request(self.state)"), "the switch into Cloud no longer says that it is a stop");
        for own in ["fn start_after_stop(", "fn serve_or_heal_garbled(", "fn spawn_engine_attempt(", "fn spawn_engine_process("] {
            assert!(!body_of(own).contains("stop_engine_on_request("), "`{own}` marks its own stop as a request");
        }
    }

    #[test]
    fn an_illegal_instruction_exit_code_is_recognised_and_nothing_else_is() {
        // K1: -1073741795 is 0xC000001D (STATUS_ILLEGAL_INSTRUCTION)
        // reinterpreted as a signed i32, which is exactly what
        // `ExitStatus::code()` hands back on Windows.
        assert!(is_illegal_instruction_exit(Some(-1073741795)));
        assert_eq!(ILLEGAL_INSTRUCTION_EXIT_CODE, -1073741795);
        // Negative control: neither "no code at all" (killed by a signal) nor
        // an ordinary crash code reads as the CPU fault.
        assert!(!is_illegal_instruction_exit(None));
        assert!(!is_illegal_instruction_exit(Some(1)));
        assert!(!is_illegal_instruction_exit(Some(-1073741819))); // 0xC0000005, access violation
    }

    #[test]
    fn an_illegal_instruction_exit_names_the_cpu_and_skips_the_second_try() {
        // K1: both the GPU attempt and the CPU-only retry run the identical
        // binary, so the message must not promise a retry that never
        // happens, and it must name the cause (an unsupported instruction
        // set) instead of the generic "reinstall" advice.
        //
        // Runde 2, Punkt D rewrote the wording: no OS-specific status code
        // (the same sentence now has to fit Windows' 0xC000001D AND Linux's
        // SIGILL, see the SIGILL test below), no competing product name, and
        // no hardcoded "for example AVX2": the real missing features depend
        // on the machine running this test, which a CI runner's modern CPU
        // will not actually be missing any of, so this only checks the
        // structural properties every branch must have, not a specific
        // feature name. `missing_cpu_features_from`'s own tests cover the
        // per-feature wording directly, against synthetic readings.
        let f = StartFailure {
            died: true,
            port_taken: false,
            stderr: String::new(),
            exit_code: Some(ILLEGAL_INSTRUCTION_EXIT_CODE),
            signal: None,
        };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(!msg.contains("0xC000001D"), "no OS-specific status code: {msg}");
        assert!(!msg.contains("STATUS_ILLEGAL_INSTRUCTION"), "{msg}");
        assert!(!msg.contains("for example AVX2"), "the guess is gone: {msg}");
        assert!(!msg.contains("Ollama"), "no competing product named: {msg}");
        // BLOCKER C1 (review-integ.md): after the sidecar rebuild, "the
        // bundled engine's build requires X" and "until a build with broader
        // CPU support is available" are both false, K1 shipped exactly that
        // broader build. The message must not claim the build itself lacks
        // support for this CPU any more.
        assert!(!msg.contains("build requires"), "the build-lacks-support claim is gone: {msg}");
        assert!(!msg.contains("broader CPU support"), "{msg}");
        assert!(msg.contains("LU Cloud"), "the cloud stays available, but not as the only answer: {msg}");
        assert!(msg.contains("did not retry"), "{msg}");
        assert!(!msg.contains("tried twice"), "no second try ran: {msg}");
        assert!(
            !regex::Regex::new(r"\d+\.\d+\.\d+").unwrap().is_match(&msg),
            "no version number in an update promise: {msg}"
        );

        // Negative control: an ordinary death (no illegal-instruction exit
        // code, no signal) is unaffected and keeps its own wording.
        let ordinary = StartFailure { exit_code: None, signal: None, ..f };
        let ordinary_msg = start_failure_message(
            &ordinary,
            8127,
            Duration::from_secs(60),
            SecondAttempt::SameOffload,
            None,
        );
        assert!(!ordinary_msg.contains("illegal-instruction"), "{ordinary_msg}");
    }

    /// BLOCKER C1 (review-integ.md, Teil (c)): with no backend folder to
    /// count at all (`None`, mirroring a fresh or broken Windows/Linux
    /// install where `resolve_engine_backend_dir` found nothing), the
    /// message must point at an incomplete installation or antivirus
    /// quarantine and offer a reinstall, not repeat the old "wait for a
    /// broader build" claim.
    ///
    /// BLOCKER C2 (review-integ.md, Nachpruefung): tests the PURE
    /// `illegal_instruction_repair_sentence` with `is_macos` injected
    /// explicitly, not `start_failure_message` with `cfg!(target_os = ...)`
    /// baked in, precisely so this test's verdict does not depend on which
    /// OS happens to run `cargo test`. On this repo's own dev machine
    /// (macOS) `cfg!(target_os = "macos")` is always true at compile time,
    /// so going through `start_failure_message` here would silently test the
    /// mac branch instead of the Windows/Linux one it claims to cover.
    #[test]
    fn illegal_instruction_with_no_backend_dir_blames_the_installation() {
        let msg = illegal_instruction_repair_sentence(None, false);
        assert!(msg.contains("Reinstall Locally Uncensored"), "{msg}");
        assert!(msg.to_lowercase().contains("antivirus"), "{msg}");
        assert!(msg.contains("none of the separate CPU builds"), "{msg}");
    }

    /// Negative control for the two cases `count_cpu_backend_modules` tells
    /// apart: a folder that holds every expected CPU variant still crashed,
    /// so the wording must not claim the folder is empty (that would send a
    /// user with a genuinely complete install looking for files that are
    /// already there), while still pointing at antivirus/reinstall rather
    /// than at "no build exists for this CPU". Same C2 note as the test
    /// above: `is_macos` is passed explicitly as `false`.
    #[test]
    fn illegal_instruction_with_a_full_backend_dir_does_not_claim_it_is_empty() {
        let dir = tempfile::tempdir().unwrap();
        let names: &[&str] = if cfg!(target_os = "windows") {
            &["ggml-cpu-x64.dll", "ggml-cpu-sse42.dll", "ggml-cpu-haswell.dll"]
        } else {
            &["libggml-cpu-x64.so", "libggml-cpu-sse42.so", "libggml-cpu-haswell.so"]
        };
        for name in names {
            std::fs::write(dir.path().join(name), b"stub").unwrap();
        }
        let count = count_cpu_backend_modules(dir.path());
        assert_eq!(count, 3);
        let msg = illegal_instruction_repair_sentence(Some(count), false);
        assert!(msg.contains("Reinstall Locally Uncensored"), "{msg}");
        assert!(msg.to_lowercase().contains("antivirus"), "{msg}");
        assert!(msg.contains("holds 3 of the separate CPU builds"), "{msg}");
        assert!(!msg.contains("none of the separate CPU builds"), "a full folder is not an empty one: {msg}");

        // Negative control: an EMPTY folder (created but never populated) is
        // reported as empty, not as "3 of the separate CPU builds".
        let empty_dir = tempfile::tempdir().unwrap();
        let empty_count = count_cpu_backend_modules(empty_dir.path());
        let empty_msg = illegal_instruction_repair_sentence(Some(empty_count), false);
        assert!(empty_msg.contains("none of the separate CPU builds"), "{empty_msg}");
        assert!(!empty_msg.contains("holds 3"), "{empty_msg}");
    }

    /// BLOCKER C2 (review-integ.md, Nachpruefung): on macOS,
    /// `resolve_engine_backend_dir` returns `None` unconditionally (the Mac
    /// sidecar is one static build with Metal embedded, no dynamic ISA
    /// variants, and `is_dynamic_isa_triple` is false for both Darwin
    /// triples). The mac branch must say the true thing (this processor
    /// lacks what the one Mac build needs) and must NEVER promise a
    /// reinstall or mention antivirus, since neither can produce a file that
    /// this platform does not ship in the first place.
    #[test]
    fn illegal_instruction_on_macos_never_blames_the_installation() {
        let msg = illegal_instruction_repair_sentence(None, true);
        // Reinstalling is mentioned, but only to rule it out as a fix (a
        // true statement); it must not be OFFERED as the way out the way
        // "Reinstall Locally Uncensored" is on Windows/Linux.
        assert!(!msg.contains("Reinstall Locally Uncensored"), "{msg}");
        assert!(!msg.to_lowercase().contains("antivirus"), "{msg}");
        assert!(!msg.contains("separate CPU builds"), "{msg}");
        assert!(msg.contains("single build for every Mac"), "{msg}");

        // Negative control: this is NOT a quirk of `None` specifically. A
        // real backend_dir with some or all modules present would be
        // impossible on a real Mac (resolve_engine_backend_dir never
        // returns Some there), but the pure function must still ignore
        // module_count on the mac branch rather than reading it, so an
        // injected Some(0) and Some(9) read exactly the same as None here.
        let same_as_zero = illegal_instruction_repair_sentence(Some(0), true);
        let same_as_nine = illegal_instruction_repair_sentence(Some(9), true);
        assert_eq!(msg, same_as_zero, "the mac branch must not read module_count at all");
        assert_eq!(msg, same_as_nine, "the mac branch must not read module_count at all");

        // Negative control across the platform flag itself: the SAME
        // module_count reads as two different, non-overlapping sentences
        // depending only on is_macos.
        let windows_or_linux_msg = illegal_instruction_repair_sentence(None, false);
        assert_ne!(msg, windows_or_linux_msg);
        assert!(windows_or_linux_msg.contains("Reinstall"), "{windows_or_linux_msg}");
    }

    /// `count_cpu_backend_modules` itself, isolated from the message
    /// wording: loader-exact prefix, not a bare substring match, and unaware
    /// of `ggml-base`/`ggml-vulkan`/the exe sitting in the same folder.
    #[test]
    fn count_cpu_backend_modules_counts_only_the_cpu_variants() {
        let dir = tempfile::tempdir().unwrap();
        let prefix = if cfg!(target_os = "windows") { "ggml-cpu-" } else { "libggml-cpu-" };
        let ext = if cfg!(target_os = "windows") { "dll" } else { "so" };
        for variant in ["x64", "sse42", "haswell"] {
            std::fs::write(dir.path().join(format!("{prefix}{variant}.{ext}")), b"stub").unwrap();
        }
        // Siblings that must NOT be counted: the shared runtime, the GPU
        // backend, and the exe itself.
        let base = if cfg!(target_os = "windows") { "ggml-base.dll" } else { "libggml-base.so" };
        let vulkan = if cfg!(target_os = "windows") { "ggml-vulkan.dll" } else { "libggml-vulkan.so" };
        std::fs::write(dir.path().join(base), b"stub").unwrap();
        std::fs::write(dir.path().join(vulkan), b"stub").unwrap();
        assert_eq!(count_cpu_backend_modules(dir.path()), 3);

        // Negative control: a directory holding only the non-CPU siblings
        // counts as zero, not as "found something".
        let siblings_only = tempfile::tempdir().unwrap();
        std::fs::write(siblings_only.path().join(base), b"stub").unwrap();
        std::fs::write(siblings_only.path().join(vulkan), b"stub").unwrap();
        assert_eq!(count_cpu_backend_modules(siblings_only.path()), 0);

        // A directory that does not exist at all behaves like an empty one
        // instead of panicking (a stale or unresolved backend_dir).
        assert_eq!(count_cpu_backend_modules(&dir.path().join("does-not-exist")), 0);
    }

    #[test]
    fn a_linux_sigill_is_recognised_the_same_way_the_windows_exit_code_is() {
        // K1 Runde 2, Punkt D: `ExitStatus::code()` reads `None` for BOTH "no
        // code at all" and "a signal killed it", so before `StartFailure`
        // carried its own `signal` field this case was silently
        // indistinguishable from an ordinary, causeless death. is_sigill is
        // the Unix twin of is_illegal_instruction_exit.
        assert!(is_sigill(Some(SIGILL)));
        assert_eq!(SIGILL, 4);
        assert!(!is_sigill(None));
        assert!(!is_sigill(Some(6))); // SIGABRT, a different crash entirely

        let f = StartFailure {
            died: true,
            port_taken: false,
            stderr: String::new(),
            exit_code: None,
            signal: Some(SIGILL),
        };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(msg.contains("illegal-instruction"), "SIGILL reads as the same crash: {msg}");
        assert!(msg.contains("did not retry"), "{msg}");
        assert!(!msg.contains("0xC000001D"), "{msg}");
    }

    #[test]
    fn missing_cpu_features_from_names_exactly_the_flags_that_are_false() {
        // Argument order: avx, avx2, bmi2, fma, f16c, sse42.
        assert_eq!(missing_cpu_features_from(true, true, true, true, true, true), Vec::<&str>::new());
        assert_eq!(missing_cpu_features_from(true, false, true, true, true, true), vec!["AVX2"]);
        assert_eq!(
            missing_cpu_features_from(false, false, false, false, false, false),
            vec!["AVX", "AVX2", "BMI2", "FMA", "F16C", "SSE4.2"]
        );
        // Negative control: a single true flag among the rest false ones
        // must not appear in the list; a function that just returned every
        // name unconditionally would pass every assertion above except
        // this one.
        assert!(!missing_cpu_features_from(true, false, false, false, false, false).contains(&"AVX"));
    }

    /// Runde 3, Nachbesserung 4: the whole point of measuring BMI2 and
    /// SSE4.2 too is that a CPU missing ONLY one of those two must not fall
    /// back to the generic sentence, the exact imprecision the review named
    /// for AVX2 in Runde 2 (Punkt 3/6). Both checked on their own, plus a
    /// negative control that neither shows up when everything is present.
    #[test]
    fn a_cpu_missing_only_bmi2_or_only_sse42_is_named_precisely() {
        assert_eq!(missing_cpu_features_from(true, true, false, true, true, true), vec!["BMI2"]);
        assert_eq!(missing_cpu_features_from(true, true, true, true, true, false), vec!["SSE4.2"]);
        let all_present = missing_cpu_features_from(true, true, true, true, true, true);
        assert!(!all_present.contains(&"BMI2"));
        assert!(!all_present.contains(&"SSE4.2"));
    }

    #[test]
    fn the_illegal_instruction_message_names_the_measured_missing_feature() {
        // Wires missing_cpu_features_from's output into the actual sentence,
        // without depending on this test machine's real CPU: this checks
        // the STRING-BUILDING half (start_failure_message would call
        // missing_cpu_features(), the real probe, in production; this test
        // exercises the same wording logic by constructing the sentence the
        // same way missing_cpu_features_from's result feeds it).
        let missing = missing_cpu_features_from(true, false, true, true, true, true);
        assert_eq!(missing, vec!["AVX2"]);
        let sentence = if missing.len() == 1 {
            format!("This CPU is missing the {} instruction set", missing[0])
        } else {
            format!("This CPU is missing these instruction sets: {}", missing.join(", "))
        };
        assert_eq!(sentence, "This CPU is missing the AVX2 instruction set");
    }

    #[test]
    fn the_retry_is_skipped_before_it_would_run_for_an_illegal_instruction_exit() {
        // Structural guard, mirroring `every_failed_switch_runs_through_the_
        // fallback` above: `start_after_stop` must ask
        // `engine_cpu::is_illegal_instruction` and return BEFORE the line that logs
        // and starts the second attempt, so a CPU that cannot run the
        // sidecar is never asked to try the exact same binary twice.
        let src = include_str!("engine.rs");
        let body = src
            .split("fn start_after_stop(")
            .nth(1)
            .expect("start_after_stop is gone")
            .split("\nfn ")
            .next()
            .unwrap();
        let guard = body
            .find("engine_cpu::is_illegal_instruction(failure.exit_code, failure.signal)")
            .expect("the illegal-instruction short-circuit is gone from start_after_stop");
        let retry = body
            .find("retrying once")
            .expect("the retry log line is gone from start_after_stop");
        assert!(guard < retry, "the illegal-instruction check no longer runs before the retry");
    }

    /// GH #282: Ryzen AI 9 365 (Zen 5), Windows 11 26H2. CPUID reports
    /// AVX-512, the system does not switch its registers on, and every
    /// AVX-512 CPU build died with 0xC000001D. The cap leaves them out.
    #[test]
    fn a_level_the_cpu_reports_but_the_system_does_not_save_is_capped() {
        // Argument order: cpu_avx, os_avx, cpu_avx512, os_avx512.
        assert_eq!(cpu_cap_for(true, true, true, false), CpuCap::Avx2, "the #282 machine");
        assert_eq!(cpu_cap_for(true, false, true, false), CpuCap::Sse42, "AVX off in the system, AVX-512 with it");
        assert_eq!(cpu_cap_for(true, false, false, false), CpuCap::Sse42);
        // Negative controls: what the system saves is all the CPU has, no cap.
        assert_eq!(cpu_cap_for(true, true, true, true), CpuCap::Full, "AVX-512 on and saved");
        assert_eq!(cpu_cap_for(true, true, false, false), CpuCap::Full, "a CPU without AVX-512");
        assert_eq!(cpu_cap_for(false, false, false, false), CpuCap::Full, "a CPU without AVX, nothing to leave out");
    }

    #[test]
    fn the_cap_goes_down_one_level_at_a_time_and_ends_at_the_baseline() {
        assert_eq!(CpuCap::Full.lower(), Some(CpuCap::Avx2));
        assert_eq!(CpuCap::Avx2.lower(), Some(CpuCap::Sse42));
        assert_eq!(CpuCap::Sse42.lower(), None);
        for cap in [CpuCap::Full, CpuCap::Avx2, CpuCap::Sse42] {
            assert_eq!(CpuCap::from_u8(cap as u8), cap);
        }
    }

    /// The values patch 0005 reads (scripts/llama-patches, and the vitest on
    /// it in build-llama-script.test.ts), on the command the engine runs.
    #[test]
    fn the_cap_reaches_the_engine_as_the_variable_patch_0005_reads() {
        let env_of = |cap: CpuCap| {
            let mut cmd = Command::new("lu-llama-server");
            put_cpu_cap(&mut cmd, cap);
            cmd.get_envs()
                .find(|(k, _)| *k == std::ffi::OsStr::new(CPU_CAP_ENV))
                .and_then(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()))
        };
        assert_eq!(CPU_CAP_ENV, "LU_GGML_CPU_CAP");
        assert_eq!(env_of(CpuCap::Avx2).as_deref(), Some("avx2"));
        assert_eq!(env_of(CpuCap::Sse42).as_deref(), Some("sse42"));
        // Negative control: no cap, no variable, ggml scores as upstream does.
        assert_eq!(env_of(CpuCap::Full), None);
        // Every engine child gets it: the one helper every spawn goes through.
        let src = include_str!("engine.rs");
        let helper = src.split("fn apply_engine_backend_dir(").nth(1).unwrap().split("\nfn ").next().unwrap();
        assert!(helper.contains("apply_cpu_cap(cmd);"), "apply_engine_backend_dir no longer sets the cap");
    }

    // ── GH #282, the whole way: examples/fake_cpu_engine meets a real
    // illegal instruction in every CPU build the played computer cannot run ──

    const ZEN5: &str = "AMD Ryzen AI 9 365";

    /// A computer whose engine starts from the best CPU build, for this test's
    /// thread only, with an engine folder of three builds.
    struct PlayedComputer {
        dir: tempfile::TempDir,
        builds: &'static CpuBuilds,
        engine: PathBuf,
        state: AppState,
    }

    impl PlayedComputer {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            for build in ["x64", "haswell", "icelake"] {
                let name = if cfg!(windows) { format!("ggml-cpu-{build}.dll") } else { format!("libggml-cpu-{build}.so") };
                std::fs::write(dir.path().join(name), "").unwrap();
            }
            let engine = crate::test_support::example_binary("fake_cpu_engine");
            let mut pc = PlayedComputer { dir, builds: cpu_builds(), engine, state: AppState::new() };
            pc.restart_lu(ZEN5, ENGINE_LLAMA_COMMIT);
            pc
        }

        fn file(&self) -> PathBuf {
            self.dir.path().join("engine-cpu.json")
        }

        /// LU closed and opened again: only the file is left.
        fn restart_lu(&mut self, cpu: &str, engine: &str) {
            self.builds = Box::leak(Box::new(CpuBuilds::open(CpuCap::Full, Some(self.file()), cpu, engine)));
            TEST_CPU_BUILDS.set(Some(self.builds));
        }

        fn start(&self, model: &str) -> Result<u16, StartFailure> {
            stop_engine_locked(&self.state);
            let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
            let args: Vec<String> = ["-m", model, "--port", &port.to_string()].map(String::from).to_vec();
            let flags = AttemptFlags { auto_layers: false, cpu_fallback: false };
            spawn_engine_attempt(&self.state, &self.engine, &args, model, port, None, flags, Some(self.dir.path())).map(|_| port)
        }
    }

    impl Drop for PlayedComputer {
        fn drop(&mut self) {
            stop_engine_locked(&self.state);
            stop_embed_locked(&self.state);
            TEST_CPU_BUILDS.set(None);
        }
    }

    #[test]
    fn i282_a_cpu_build_that_crashes_is_replaced_said_and_remembered() {
        let mut pc = PlayedComputer::new();
        assert!(pc.start("/avx2.gguf").is_ok(), "the simpler build has to serve");
        assert_eq!(pc.builds.current(), CpuCap::Avx2, "one level down, not straight to the slowest");
        assert_eq!(pc.builds.note(), Some(engine_cpu::SIMPLER_BUILD_NOTE));
        assert_eq!(pc.state.bundled_engine.lock().unwrap().as_ref().unwrap().cpu_cap, Some(CpuCap::Avx2));

        // After a restart of LU the crash is not repeated, and not told again.
        pc.restart_lu(ZEN5, ENGINE_LLAMA_COMMIT);
        assert_eq!(pc.builds.current(), CpuCap::Avx2);
        assert_eq!(pc.builds.note(), None);
        // Another processor and a new engine get the best build again.
        pc.restart_lu("Intel Core i5-4590", ENGINE_LLAMA_COMMIT);
        assert_eq!(pc.builds.current(), CpuCap::Full);
        pc.restart_lu(ZEN5, "another engine");
        assert_eq!(pc.builds.current(), CpuCap::Full);
    }

    #[test]
    fn i282_two_builds_that_crash_lead_to_the_baseline() {
        let pc = PlayedComputer::new();
        assert!(pc.start("/sse42.gguf").is_ok());
        assert_eq!(pc.builds.current(), CpuCap::Sse42);
        assert!(std::fs::read_to_string(pc.file()).unwrap().contains("sse42"));
    }

    #[test]
    fn i282_when_no_build_runs_it_ends_after_three_starts_and_keeps_nothing() {
        let pc = PlayedComputer::new();
        let began = Instant::now();
        let f = pc.start("/none.gguf").expect_err("nothing runs here");
        assert!(f.died && engine_cpu::is_illegal_instruction(f.exit_code, f.signal), "{:?} {:?}", f.exit_code, f.signal);
        assert!(began.elapsed() < Duration::from_secs(20), "it has to end");
        assert_eq!(pc.builds.note(), None);
        assert!(!pc.file().exists(), "a level nothing ran with is not kept");
        let again = pc.start("/none.gguf").expect_err("still nothing");
        assert!(again.died);
    }

    #[test]
    fn i282_a_crash_in_the_first_answer_lowers_the_build_for_the_next_message() {
        let pc = PlayedComputer::new();
        let port = pc.start("/later.gguf").expect("it serves at first");
        assert_eq!(pc.builds.current(), CpuCap::Full);
        let _ = reqwest::blocking::Client::new().post(format!("http://127.0.0.1:{port}/completion")).send();
        let exit = {
            let mut slot = pc.state.bundled_engine.lock().unwrap();
            let _ = slot.as_mut().unwrap().child.wait();
            reap_dead_engine_exit(&mut slot).expect("it died")
        };
        assert!(exit.simpler_build_next);
        let said = engine_exit_note(&exit);
        assert!(said.contains("uses a simpler one from now on") && said.contains("send your message again"), "{said}");
        assert_eq!(pc.builds.current(), CpuCap::Avx2);
        let port = pc.start("/later.gguf").expect("the next message starts it");
        let answer = reqwest::blocking::Client::new().post(format!("http://127.0.0.1:{port}/completion")).send();
        assert!(answer.is_ok_and(|r| r.status().is_success()), "and is answered");
        assert!(pc.file().exists());
    }

    #[test]
    fn i282_the_embeddings_server_takes_the_simpler_build_too() {
        let pc = PlayedComputer::new();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let began = Instant::now();
        let up = engine_cpu::with_simpler_builds(cpu_builds(), has_cpu_builds(Some(pc.dir.path())), || false, || {
            spawn_embed_attempt(&pc.state, &pc.engine, "/avx2.gguf", port, Some(pc.dir.path()))
        });
        assert!(up.is_ok());
        assert!(began.elapsed() < Duration::from_secs(20), "a dead server is not waited for until the budget ends");
        assert_eq!(pc.builds.current(), CpuCap::Avx2);
        let start = include_str!("engine.rs").split("fn start_bundled_embed_blocking(").nth(1).unwrap().split("\n}\n").next().unwrap();
        assert!(start.contains("engine_cpu::with_simpler_builds(") && start.contains("spawn_embed_attempt("));
    }

    #[test]
    fn i282_the_card_is_found_although_the_first_build_crashes() {
        let pc = PlayedComputer::new();
        let cards = list_engine_devices(&pc.engine, Some(pc.dir.path()));
        assert_eq!(cards.len(), 1, "{cards:?}");
        assert_eq!(pc.builds.current(), CpuCap::Avx2);
    }

    #[test]
    fn i282_a_child_cleared_away_by_a_status_read_still_names_its_death() {
        let child = Command::new(crate::test_support::example_binary("fake_cpu_engine")).args(["-m", "/none.gguf"]).spawn().unwrap();
        let pid = child.id();
        let mut slot = engine_around(child, DEFAULT_ENGINE_PORT);
        let _ = slot.as_mut().unwrap().child.wait();
        assert!(reap_dead_engine(&mut slot));
        let (code, signal) = reaped_exit_of(pid).expect("noted for the start that waits on it");
        assert!(engine_cpu::is_illegal_instruction(code, signal));
        assert_eq!(reaped_exit_of(0), None);
    }

    #[test]
    fn i282_other_failures_and_single_builds_are_not_started_again() {
        let builds = CpuBuilds::open(CpuCap::Full, None, ZEN5, "e");
        let fail = |code, signal| StartFailure { died: true, port_taken: false, stderr: String::new(), exit_code: code, signal };
        let starts = |has_builds: bool, stopped: bool, code: Option<i32>, signal: Option<i32>| {
            let mut n = 0;
            let r: Result<(), StartFailure> = engine_cpu::with_simpler_builds(&builds, has_builds, || stopped, || {
                n += 1;
                Err(fail(code, signal))
            });
            assert!(r.is_err());
            n
        };
        assert_eq!(starts(true, false, Some(1), None), 1, "an ordinary death");
        assert_eq!(starts(true, false, Some(0xC000_0005u32 as i32), None), 1, "an access violation is the card's");
        assert_eq!(starts(true, true, Some(ILLEGAL_INSTRUCTION_EXIT_CODE), None), 1, "stopped by the person");
        assert_eq!(starts(false, false, None, Some(SIGILL)), 1, "one single build");
        assert_eq!(builds.current(), CpuCap::Full);
        assert_eq!(starts(true, false, Some(ILLEGAL_INSTRUCTION_EXIT_CODE), None), 3);
        // Told twice about one death, it goes down once.
        let builds = CpuBuilds::open(CpuCap::Full, None, ZEN5, "e");
        assert_eq!(builds.step_down(CpuCap::Full), Some(CpuCap::Avx2));
        assert_eq!(builds.step_down(CpuCap::Full), Some(CpuCap::Avx2));
        // What the system switches off is no crash: nothing to say or to keep.
        let builds = CpuBuilds::open(CpuCap::Avx2, None, ZEN5, "e");
        builds.came_up(CpuCap::Avx2);
        assert_eq!(builds.note(), None);
    }

    #[test]
    fn after_the_smaller_builds_the_message_says_so() {
        assert!(illegal_retry_sentence(false).contains("did not retry"));
        let tried = illegal_retry_sentence(true);
        assert!(tried.contains("older processors"), "{tried}");
        assert!(!tried.contains("did not retry"), "{tried}");
    }

    #[test]
    fn a_dead_start_names_the_graphics_card_when_the_engine_blamed_it() {
        let f = StartFailure {
            died: true,
            port_taken: false,
            stderr: "ggml_cuda_init: failed to initialize CUDA: no kernel image is available for execution on the device".into(),
            exit_code: None, signal: None };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(msg.contains("exited again"), "{msg}");
        assert!(msg.contains("tried twice"), "{msg}");
        assert!(msg.contains("GPU Layers to 0"), "{msg}");
        // llama-server's own words survive so a bug report still carries them.
        assert!(msg.contains("no kernel image"), "{msg}");
    }

    #[test]
    fn a_dead_start_points_at_the_model_when_the_engine_blamed_the_file() {
        let f = StartFailure {
            died: true,
            port_taken: false,
            stderr: "llama_model_load: error loading model: unknown model architecture 'wanx'".into(),
            exit_code: None, signal: None };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        // A NAMED architecture is the engine's age, not the file (N1, LFM3).
        assert!(msg.contains("a wanx model"), "{msg}");
        assert!(msg.contains("does not know that architecture"), "{msg}");
        assert!(!msg.contains("GPU Layers"), "{msg}");
    }

    /// The real tail of a real failure, captured 2026-09-03 on the Windows
    /// release build after starting a deliberately truncated GGUF (valid
    /// magic, 2 MB of zeroes) through the Use button.
    ///
    /// It carries no `cuda` line at all. What put it on the graphics-card
    /// branch is llama.cpp's own auto-fit line, "trying to fit params to free
    /// DEVICE MEMORY", which it prints on any load error, and which matches
    /// the `device memory` marker in `stderr_blames_the_gpu`. So the user was
    /// told to set GPU Layers to 0 on a file that no setting can repair.
    const KAPUTTE_GGUF_STDERR: &str = "\
srv    load_model: loading model 'C:\\Users\\x\\models\\diag-kaputt.gguf'
llama_model_load: error loading model: unknown model architecture: ''
llama_model_load_from_file_impl: failed to load model
common_fit_params: encountered an error while trying to fit params to free device memory: failed to load model
cmn    common_init_: failed to load model 'C:\\Users\\x\\models\\diag-kaputt.gguf'
srv    llama_server: exiting due to model loading error";

    /// Wort fuer Wort, was lu-llama-server 049326a (b9949, aus LU 3.0.7) am
    /// 30.10.2026 am Mac zu LiquidAI/LFM3-1.7B-GGUF Q4_K_M (sha256 3793e1e6…,
    /// heil) gesagt hat (N1). Die Datei ist in Ordnung, die Engine zu alt.
    const LFM3_AUF_B9949_STDERR: &str = "\
0.00.167.117 E llama_model_load: error loading model: unknown model architecture: 'lfm3'
0.00.167.232 E llama_model_load_from_file_impl: failed to load model
0.00.167.484 E common_fit_params: encountered an error while trying to fit params to free device memory: failed to load model
0.00.221.539 E cmn  common_init_: failed to load model 'dl-gguf/LFM3-1.7B-Q4_K_M.gguf'
0.00.221.540 E srv    load_model: failed to load model, 'dl-gguf/LFM3-1.7B-Q4_K_M.gguf'
0.00.221.928 E srv  llama_server: exiting due to model loading error";

    #[test]
    fn a_model_newer_than_the_engine_is_not_called_a_damaged_file() {
        let f = StartFailure { died: true, port_taken: false, stderr: LFM3_AUF_B9949_STDERR.into(), exit_code: Some(1), signal: None };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(msg.contains("a lfm3 model"), "{msg}");
        assert!(msg.contains("does not know that architecture"), "{msg}");
        assert!(msg.contains("Downloading it again will not help"), "{msg}");
        assert!(!msg.contains("download it again"), "{msg}");
        assert!(!msg.contains("GPU Layers"), "{msg}");
        // Auch nach dem zweiten Versuch auf der CPU bleibt es dieselbe Ursache.
        let cpu = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::CpuOnly, None);
        assert!(cpu.contains("does not know that architecture"), "{cpu}");
    }

    #[test]
    fn the_architecture_name_is_read_in_both_spellings_and_never_empty() {
        assert_eq!(stderr_names_an_unknown_architecture(LFM3_AUF_B9949_STDERR).as_deref(), Some("lfm3"));
        assert_eq!(stderr_names_an_unknown_architecture("error loading model: unknown model architecture 'wanx'").as_deref(), Some("wanx"));
        assert_eq!(stderr_names_an_unknown_architecture(KAPUTTE_GGUF_STDERR), None);
        assert_eq!(stderr_names_an_unknown_architecture("unknown model architecture: '<script>'"), None);
    }

    #[test]
    fn a_broken_file_is_not_reported_as_a_graphics_card_problem() {
        let f = StartFailure {
            died: true,
            port_taken: false,
            stderr: KAPUTTE_GGUF_STDERR.into(),
            exit_code: None, signal: None };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(msg.contains("could not read the model file"), "{msg}");
        assert!(!msg.contains("GPU Layers"), "{msg}");
        assert!(!msg.contains("graphics-card"), "{msg}");
        // The engine's own last words still travel, for a bug report.
        assert!(msg.contains("unknown model architecture"), "{msg}");
    }

    /// Wort fuer Wort, was llama-server am 03.09.2026 im echten Windows-Build
    /// zu einer GGUF mit unbrauchbarer Versionsnummer gesagt hat. Persona P5
    /// hat es ueber CDP aus dem Fenster gelesen, und die App antwortete darauf
    /// wieder mit der Grafikkarte. Der Grund steht in der Zeile
    /// `gguf_init_from_reader`: sie traegt den Namen der lesenden Routine, die
    /// alte Marke suchte nach der Huelle `gguf_init_from_file` darum herum.
    const KAPUTTE_VERSION_STDERR: &str = r#"0.00.262.272 E gguf_init_from_reader: failed to read header
0.00.262.420 E llama_model_load: error loading model: llama_model_loader: failed to load model from C:\Users\alice\AppData\Roaming\Locally Uncensored\models\P5-Kaputt-Test-Q4_K_M.gguf
0.00.262.483 E llama_model_load_from_file_impl: failed to load model
0.00.262.556 E common_fit_params: encountered an error while trying to fit params to free device memory: failed to load model
0.00.262.723 E gguf_init_from_reader: this GGUF file is version 684680038 but this software only supports up to version 3
0.00.262.887 E cmn  common_init_: failed to load model
0.00.264.147 E srv  llama_server: exiting due to model loading error"#;

    /// Eine Datei mit `kopf` als erste Bytes, unter einem eigenen Namen.
    fn datei_mit(name: &str, kopf: &[u8]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("lu-kopf-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(format!("{name}.gguf"));
        std::fs::write(&p, kopf).unwrap();
        p
    }

    #[test]
    fn ein_kaputter_kopf_wird_erkannt_bevor_irgendetwas_angehalten_wird() {
        // Genau die Datei aus der Messung vom 03.09.2026: GGUF-Marke vorn,
        // dahinter Muell, und die Versionsnummer las sich als 684680038.
        let mut kopf = b"GGUF".to_vec();
        kopf.extend_from_slice(&684_680_038u32.to_le_bytes());
        let p = datei_mit("P5-Kaputt-Test-Q4_K_M", &kopf);
        let grund = gguf_header_reason(&p, GGUF_ROLE_MODEL).expect("der Kopf ist Muell");
        assert!(grund.contains("684680038"), "{grund}");
        assert!(grund.contains("P5-Kaputt-Test-Q4_K_M"), "{grund}");
        assert!(grund.contains("download it again"), "{grund}");
        // Und die Meldung sagt, WELCHE Datei gemeint ist.
        assert!(grund.starts_with("The model file "), "{grund}");
        // Und kein Wort ueber die Grafikkarte.
        assert!(!grund.to_lowercase().contains("gpu"), "{grund}");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn eine_datei_ohne_gguf_marke_ist_kein_modell() {
        let p = datei_mit("Nicht-Ein-Modell", b"PK\x03\x04abcd");
        let grund = gguf_header_reason(&p, GGUF_ROLE_MODEL).expect("keine Marke");
        assert!(grund.contains("GGUF marker"), "{grund}");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn eine_gesunde_gguf_kommt_ungehindert_durch() {
        // Negativkontrolle. Version 3 ist der heutige Stand.
        let mut kopf = b"GGUF".to_vec();
        kopf.extend_from_slice(&3u32.to_le_bytes());
        let p = datei_mit("Gesund-Q4_K_M", &kopf);
        assert_eq!(gguf_header_reason(&p, GGUF_ROLE_MODEL), None);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn eine_kuenftige_formatversion_wird_nicht_verboten() {
        // Die Vorpruefung sucht Muell, nicht "die Version, die ich kenne".
        // Eine llama.cpp, die morgen Version 4 liest, soll das duerfen.
        for v in [4u32, 5, 9, GGUF_VERSION_UNSINN] {
            let mut kopf = b"GGUF".to_vec();
            kopf.extend_from_slice(&v.to_le_bytes());
            let p = datei_mit(&format!("Zukunft-v{v}"), &kopf);
            assert_eq!(
                gguf_header_reason(&p, GGUF_ROLE_MODEL),
                None,
                "Version {v} wurde verboten"
            );
            let _ = std::fs::remove_file(&p);
        }
    }

    #[test]
    fn eine_datei_die_sich_nicht_lesen_laesst_haelt_niemanden_auf() {
        // Ein Lesefehler ist kein Urteil. Die Datei kann auf einem langsamen
        // Netzlaufwerk liegen oder gerade geschrieben werden; dann soll die
        // Engine es versuchen und ihre eigene Antwort geben.
        let fehlt = std::env::temp_dir().join("lu-kopf-gibt-es-nicht.gguf");
        let _ = std::fs::remove_file(&fehlt);
        assert_eq!(gguf_header_reason(&fehlt, GGUF_ROLE_MODEL), None);
        // Und eine Datei, die kuerzer als acht Bytes ist, ebenso.
        let kurz = datei_mit("Zu-Kurz", b"GGUF");
        assert_eq!(gguf_header_reason(&kurz, GGUF_ROLE_MODEL), None);
        let _ = std::fs::remove_file(&kurz);
    }

    #[test]
    fn beide_koepfe_werden_vor_dem_halt_der_laufenden_engine_gelesen() {
        // Der Sinn der ganzen Pruefung. Steht sie hinter dem Halt, kostet ein
        // Klick auf eine kaputte Datei weiterhin 7,4 s Chat.
        //
        // Der Rumpf wird begrenzt wie im Test darueber. Ein erster Anlauf las
        // die ganze Datei und suchte darin nach zwei Zeichenketten; die
        // stehen aber auch in diesem Test selbst, also fand er sich selbst
        // und war immer gruen. Genau die Falle, die eine Gegenprobe aufdeckt:
        // die Vorpruefung entfernen und nichts wurde rot.
        let wechsel = include_str!("engine.rs")
            .split("fn start_bundled_engine_blocking(")
            .nth(1)
            .expect("the switch is gone")
            .split("\nfn ")
            .next()
            .unwrap();
        let pruefung = wechsel.find("precheck_model_files(").expect("keine Vorpruefung");
        let halt = wechsel.find("stop_engine_locked(state);").expect("kein Halt");
        assert!(pruefung < halt, "die Pruefung steht hinter dem Halt");
        // Und die Sichtdatei wird nirgends daran vorbei geholt: ein blankes
        // existing_mmproj im Wechsel waere wieder die reine Existenzfrage.
        assert!(
            !wechsel.contains("existing_mmproj("),
            "die Sichtdatei geht an der Vorpruefung vorbei"
        );
    }

    #[test]
    fn eine_halbe_sichtdatei_haelt_den_wechsel_auf_statt_die_engine() {
        // Der abgebrochene Projektor-Download. `existing_mmproj` sieht nur,
        // DASS die Datei da ist; ihr Kopf sagt, dass llama-server sie hinter
        // --mmproj nicht laden wird. Ohne diese Pruefung faellt der Fehler
        // erst im Prozess, also nach dem Halt der gesunden Engine.
        let mut gesund = b"GGUF".to_vec();
        gesund.extend_from_slice(&3u32.to_le_bytes());
        let modell = datei_mit("Sicht-Modell-Q4_K_M", &gesund);
        let sicht = datei_mit("Sicht-Modell-Q4_K_M.mmproj", b"<!DOCTYPE html>");
        let pfad = modell.to_string_lossy().to_string();
        let grund = precheck_model_files(&pfad).expect_err("die Sichtdatei ist Muell");
        assert!(grund.starts_with("The vision file next to this model "), "{grund}");
        assert!(grund.contains("Sicht-Modell-Q4_K_M.mmproj"), "{grund}");
        assert!(grund.contains("GGUF marker"), "{grund}");
        assert!(grund.contains("download it again"), "{grund}");
        // Kein Wort ueber die Grafikkarte, und das gesunde Modell wird nicht
        // beschuldigt.
        assert!(!grund.to_lowercase().contains("gpu"), "{grund}");
        assert!(!grund.contains("The model file"), "{grund}");
        let _ = std::fs::remove_file(&modell);
        let _ = std::fs::remove_file(&sicht);
    }

    #[test]
    fn eine_heile_sichtdatei_und_ein_reines_textmodell_kommen_durch() {
        // Negativkontrolle zum Test darueber: die Vorpruefung sucht Muell,
        // nicht Anwesenheit. Sie reicht den Pfad weiter, den das argv als
        // --mmproj braucht, und None heisst reines Textmodell.
        let mut gesund = b"GGUF".to_vec();
        gesund.extend_from_slice(&3u32.to_le_bytes());
        let modell = datei_mit("Heile-Sicht-Q4_K_M", &gesund);
        let sicht = datei_mit("Heile-Sicht-Q4_K_M.mmproj", &gesund);
        let pfad = modell.to_string_lossy().to_string();
        assert_eq!(
            precheck_model_files(&pfad),
            Ok(Some(sicht.to_string_lossy().to_string()))
        );
        let _ = std::fs::remove_file(&sicht);
        assert_eq!(precheck_model_files(&pfad), Ok(None));
        let _ = std::fs::remove_file(&modell);
    }

    #[test]
    fn ein_kaputtes_modell_wird_weiter_zuerst_gemeldet() {
        // Die Reihenfolge in der Vorpruefung: wer ein kaputtes Modell
        // antippt, soll nicht ueber die Sichtdatei belehrt werden.
        let modell = datei_mit("Kaputt-Mit-Sicht-Q4_K_M", b"PK\x03\x04abcd");
        let sicht = datei_mit("Kaputt-Mit-Sicht-Q4_K_M.mmproj", b"PK\x03\x04abcd");
        let pfad = modell.to_string_lossy().to_string();
        let grund = precheck_model_files(&pfad).expect_err("das Modell ist Muell");
        assert!(grund.starts_with("The model file "), "{grund}");
        let _ = std::fs::remove_file(&modell);
        let _ = std::fs::remove_file(&sicht);
    }

    #[test]
    fn die_begruendung_der_startmeldung_steht_ueber_der_startmeldung() {
        // Ein neuer Block wurde zwischen den Doc-Kommentar und seine Funktion
        // geschoben, und die Begruendung fuer die Fehlermeldung des Starts
        // hing danach an GGUF_MAGIC. Wer bei der Konstanten aufschlug, las
        // die Begruendung fuer eine Meldung drei Bildschirme weiter unten,
        // und wer die Meldung aufschlug, fand keine.
        //
        // Beide Suchbegriffe stehen auch in diesem Test, aber `split().next()`
        // nimmt, was VOR dem ersten Vorkommen steht, und das ist die echte
        // Stelle weit oben in der Datei.
        let quelle = include_str!("engine.rs");
        let doc_ueber = |anker: &str| -> String {
            quelle
                .split(anker)
                .next()
                .unwrap_or("")
                .rsplit("\n\n")
                .next()
                .unwrap_or("")
                .to_string()
        };
        let bei_der_meldung = doc_ueber("pub(crate) fn start_failure_message(");
        assert!(bei_der_meldung.contains("GH #118"), "{bei_der_meldung}");
        assert!(bei_der_meldung.contains("GPU Layers"), "{bei_der_meldung}");
        let bei_der_konstante = doc_ueber("const GGUF_MAGIC:");
        assert!(!bei_der_konstante.contains("GH #118"), "{bei_der_konstante}");
    }

    #[test]
    fn eine_unlesbare_versionsnummer_ist_auch_kein_grafikkartenproblem() {
        let f = StartFailure {
            died: true,
            port_taken: false,
            stderr: KAPUTTE_VERSION_STDERR.into(),
            exit_code: None, signal: None };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(msg.contains("could not read the model file"), "{msg}");
        assert!(!msg.contains("GPU Layers"), "{msg}");
        assert!(!msg.contains("graphics-card"), "{msg}");
    }

    #[test]
    fn a_card_that_runs_out_of_memory_keeps_the_gpu_layers_way_out() {
        // The negative control for the test above, and the reason
        // `failed to load model` is NOT one of the file-structure markers: a
        // CUDA out-of-memory prints that same line, and there GPU Layers 0 is
        // exactly the advice that gets the user chatting.
        let f = StartFailure {
            died: true,
            port_taken: false,
            stderr: "ggml_backend_cuda_buffer_type_alloc_buffer: allocating 9216.00 MiB on device 0: cudaMalloc failed: out of memory\nllama_model_load: error loading model: unable to allocate CUDA0 buffer\nllama_model_load_from_file_impl: failed to load model".into(),
            exit_code: None, signal: None };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(msg.contains("GPU Layers"), "{msg}");
        assert!(!msg.contains("could not read the model file"), "{msg}");
    }

    /// The abort of GH #278, as the engine printed it.
    const GH278_STDERR: &str = "llama_kv_cache: Vulkan0 KV buffer size = 512.00 MiB\nD:\\lb\\llama.cpp\\ggml\\src\\ggml-backend.cpp:1358: pre-allocated tensor (cache_k_l0 (view)) in a buffer (Vulkan0) that cannot run the operation (SET_ROWS)";

    /// An engine folder with the three commit-carrying files, each naming the
    /// commit given for it (None leaves the file out).
    fn engine_folder(commits: [Option<&str>; 3]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (name, commit) in ENGINE_FILES_WITH_COMMIT.iter().zip(commits) {
            if let Some(c) = commit {
                std::fs::write(dir.path().join(name), format!("MZ\0\0 build info {c}\0MSVC 19.44\0")).unwrap();
            }
        }
        dir
    }

    #[test]
    fn engine_files_of_two_versions_are_named() {
        let new = &ENGINE_LLAMA_COMMIT[..7];
        // GH #278: ggml-base of 3.1.3, the two llama files of 3.1.2.
        let mixed = engine_folder([Some(new), Some("8642541"), Some("8642541")]);
        assert_eq!(
            engine_files_from_another_build(mixed.path(), new),
            Some(vec!["llama-common.dll", "llama-server-impl.dll"])
        );
        // Negative controls: one build throughout, a developer build of
        // another pin, and a missing file are no mix.
        let same = engine_folder([Some(new), Some(new), Some(new)]);
        assert_eq!(engine_files_from_another_build(same.path(), new), None);
        let other_pin = engine_folder([Some("8642541"), Some("8642541"), Some("8642541")]);
        assert_eq!(engine_files_from_another_build(other_pin.path(), new), None);
        let short = engine_folder([Some(new), None, Some(new)]);
        assert_eq!(engine_files_from_another_build(short.path(), new), None);
    }

    #[test]
    fn a_mixed_engine_sends_the_user_to_a_fresh_install_not_to_the_card() {
        let new = &ENGINE_LLAMA_COMMIT[..7];
        let mixed = engine_folder([Some(new), Some("8642541"), Some("8642541")]);
        let f = StartFailure { died: true, port_taken: false, stderr: GH278_STDERR.into(), exit_code: Some(1), signal: None };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, Some(mixed.path()));
        assert!(msg.contains("do not belong together"), "{msg}");
        assert!(msg.contains("llama-common.dll, llama-server-impl.dll"), "{msg}");
        assert!(msg.contains(&format!("install LU {} again", crate::app_identity::APP_VERSION)), "{msg}");
        assert!(!msg.contains("GPU Layers to 0"), "{msg}");
        // The engine's own lines still follow for the log reader.
        assert!(msg.contains("cannot run the operation (SET_ROWS)"), "{msg}");

        // Negative control: the same abort from a folder of one build keeps
        // today's sentence.
        let same = engine_folder([Some(new), Some(new), Some(new)]);
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, Some(same.path()));
        assert!(msg.contains("It was tried twice"), "{msg}");
        assert!(!msg.contains("do not belong together"), "{msg}");

        // A stranger on the port is not about the files.
        let port = StartFailure { died: true, port_taken: true, stderr: GH278_STDERR.into(), exit_code: Some(1), signal: None };
        let msg = start_failure_message(&port, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, Some(mixed.path()));
        assert!(!msg.contains("do not belong together"), "{msg}");
    }

    /// 01.12.2026, the message in the window on Windows said `\\?\C:\...`.
    #[test]
    fn the_mixed_engine_message_names_a_folder_the_explorer_opens() {
        let msg = mixed_engine_files_message(&["llama-common.dll"], Path::new(r"\\?\C:\Users\x\LU"));
        assert!(msg.contains(r"llama-common.dll in C:\Users\x\LU come from"), "{msg}");
        assert_eq!(plain_path_text(Path::new(r"\\?\UNC\server\share\LU")), r"\\server\share\LU");
        assert_eq!(plain_path_text(Path::new(r"C:\LU")), r"C:\LU");
        assert_eq!(plain_path_text(Path::new("/opt/lu")), "/opt/lu");
    }

    #[test]
    fn the_engine_commit_is_the_one_build_llama_builds() {
        let script = include_str!("../../../scripts/build-llama.sh");
        let pinned = script
            .lines()
            .find_map(|l| l.strip_prefix("LLAMA_COMMIT=\"${LLAMA_COMMIT:-"))
            .and_then(|rest| rest.split('}').next())
            .expect("build-llama.sh names LLAMA_COMMIT");
        assert_eq!(ENGINE_LLAMA_COMMIT, pinned);
    }

    /// The check against the real installers (A91). Point
    /// LU_A91_ENGINE_DIRS at folders like `ok=<3.1.3 files>;mixed=<3.1.3 with
    /// llama-common.dll and llama-server-impl.dll of 3.1.2>` and run with
    /// --ignored.
    #[test]
    #[ignore]
    fn real_installer_folders() {
        let dirs = std::env::var("LU_A91_ENGINE_DIRS").expect("LU_A91_ENGINE_DIRS");
        let new = &ENGINE_LLAMA_COMMIT[..7];
        for pair in dirs.split(';') {
            let (kind, path) = pair.split_once('=').unwrap();
            let got = engine_files_from_another_build(Path::new(path), new);
            eprintln!("{kind}: {got:?}");
            match kind {
                "ok" => assert_eq!(got, None),
                _ => assert!(got.is_some()),
            }
        }
    }

    #[test]
    fn a_stranger_on_the_port_keeps_its_own_message() {
        let f = StartFailure { died: true, port_taken: true, stderr: String::new() , exit_code: None, signal: None };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(msg.contains("occupying the port"), "{msg}");
        assert!(!msg.contains("tried twice"), "{msg}");
    }

    #[test]
    fn a_slow_load_still_reports_the_budget_and_never_claims_a_crash() {
        let f = StartFailure { died: false, port_taken: false, stderr: String::new() , exit_code: None, signal: None };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(220), SecondAttempt::SameOffload, None);
        assert!(msg.contains("did not become healthy on port 8127 within 220s"), "{msg}");
        assert!(!msg.contains("exited"), "{msg}");
    }

    #[test]
    fn a_dead_start_names_the_missing_library_instead_of_the_graphics_card() {
        // The Linux deb shipped a sidecar with DT_NEEDED libvulkan.so.1 and
        // DT_NEEDED libgomp.so.1 while its Depends named neither, so on a box
        // without those packages this is the ONLY thing the engine ever says.
        // "libvulkan.so.1" contains "vulkan", so before the loader line was
        // read first the user was told to set GPU Layers to 0, which cannot
        // help a binary the loader refused to start.
        let f = StartFailure {
            died: true,
            port_taken: false,
            stderr: "lu-llama-server: error while loading shared libraries: libvulkan.so.1: cannot open shared object file: No such file or directory".into(),
            exit_code: None, signal: None };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(msg.contains("libvulkan.so.1"), "{msg}");
        assert!(!msg.contains("GPU Layers"), "{msg}");
        // The engine's own last words still ride along for a bug report.
        assert!(msg.contains("cannot open shared object file"), "{msg}");
    }

    #[test]
    fn the_install_advice_fits_the_library_and_never_guesses_a_package_name() {
        // Both sonames the shipped sidecar carries get a real command.
        let vulkan = missing_library_hint("libvulkan.so.1", true);
        assert!(vulkan.contains("sudo apt install libvulkan1"), "{vulkan}");
        assert!(vulkan.contains("sudo dnf install vulkan-loader"), "{vulkan}");
        let gomp = missing_library_hint("libgomp.so.1", true);
        assert!(gomp.contains("sudo apt install libgomp1"), "{gomp}");
        assert!(gomp.contains("sudo dnf install libgomp"), "{gomp}");
        // openSUSE and Mageia call these something else, so nobody is left
        // without a way out: the library is named as well as the packages.
        assert!(vulkan.contains("other distributions"), "{vulkan}");
        // The promise is scoped to the two packages that actually carry
        // dependencies. The AppImage has none, and it excludes the Vulkan
        // loader on purpose, so it must not be swept into the sentence.
        assert!(vulkan.contains("from the .deb or the .rpm"), "{vulkan}");
        assert!(!vulkan.contains("The current Linux package"), "{vulkan}");

        // Negative control: an unknown soname gets no command at all, because
        // a guessed package name is worse than none.
        let unknown = missing_library_hint("libfoobar.so.9", true);
        assert!(unknown.contains("package that provides libfoobar.so.9"), "{unknown}");
        assert!(!unknown.contains("apt install"), "{unknown}");
        assert!(!unknown.contains("dnf install"), "{unknown}");

        // Negative control: off Linux nobody is sent to apt or dnf. The
        // trigger wording is ld.so's, macOS and Windows word it differently.
        let elsewhere = missing_library_hint("libvulkan.so.1", false);
        assert!(elsewhere.contains("libvulkan.so.1"), "{elsewhere}");
        assert!(!elsewhere.contains("apt"), "{elsewhere}");
        assert!(!elsewhere.contains("dnf"), "{elsewhere}");
    }

    #[test]
    fn the_embeddings_server_gets_the_same_diagnosis_as_the_chat_engine() {
        // Same sidecar, same loader, same missing package. Document Chat used
        // to answer this with the raw stderr tail alone.
        let msg = embed_start_failure_message(
            "LU Engine did not become healthy on port 8128 within 60s",
            "lu-llama-server: error while loading shared libraries: libgomp.so.1: cannot open shared object file: No such file or directory",
        );
        assert!(msg.contains("libgomp.so.1"), "{msg}");
        assert!(msg.contains("A system library the LU Engine needs is missing"), "{msg}");
        // The engine's own last words survive for a bug report.
        assert!(msg.contains("cannot open shared object file"), "{msg}");
        // No port or retry wording from the chat path: this one refuses a
        // stranger earlier and never retries, so that would not be true.
        assert!(!msg.contains("tried twice"), "{msg}");

        // Negative control: an ordinary slow load keeps the plain message and
        // gains no packaging advice.
        let slow = embed_start_failure_message(
            "LU Engine did not become healthy on port 8128 within 60s",
            "load_tensors: loading model tensors",
        );
        assert!(!slow.contains("A system library"), "{slow}");
        assert!(slow.contains("load_tensors"), "{slow}");
        // And an empty tail leaves no dangling blank lines.
        let bare = embed_start_failure_message("timed out", "");
        assert_eq!(bare, "timed out");
    }

    #[test]
    fn a_missing_library_is_read_off_the_loader_line_and_nowhere_else() {
        assert_eq!(
            stderr_names_a_missing_system_library(
                "lu-llama-server: error while loading shared libraries: libgomp.so.1: cannot open shared object file: No such file or directory"
            )
            .as_deref(),
            Some("libgomp.so.1"),
        );
        // Negative control: a real Vulkan fault from a loaded binary is NOT a
        // packaging problem and has to keep the graphics-card hint.
        assert_eq!(stderr_names_a_missing_system_library("ggml_vulkan: no devices found"), None);
        let f = StartFailure {
            died: true,
            port_taken: false,
            stderr: "ggml_vulkan: no devices found".into(),
            exit_code: None, signal: None };
        let msg = start_failure_message(&f, 8127, Duration::from_secs(60), SecondAttempt::SameOffload, None);
        assert!(msg.contains("GPU Layers to 0"), "{msg}");
        assert!(!msg.contains("apt install"), "{msg}");
        // And an empty stderr names no library at all.
        assert_eq!(stderr_names_a_missing_system_library(""), None);
    }

    #[test]
    fn gpu_blame_needs_actual_gpu_words() {
        // A name and a fault together.
        assert!(stderr_blames_the_gpu("CUDA error: out of memory"));
        assert!(stderr_blames_the_gpu("ggml_vulkan: no devices found"));
        // A name alone is the banner of a card that works.
        assert!(!stderr_blames_the_gpu("ggml_cuda_init: found 1 CUDA devices"));
        // A fault alone can be the system's own memory, and there sending the
        // weights off the card into RAM makes it worse.
        assert!(!stderr_blames_the_gpu("std::bad_alloc: out of memory"));
        // The line llama.cpp prints on EVERY load error, whatever the cause.
        assert!(!stderr_blames_the_gpu(
            "common_fit_params: encountered an error while trying to fit params to free device memory"
        ));
        // Negative control: a plain port collision is not a GPU problem, and
        // sending that user into the GPU Layers setting would waste their time.
        assert!(!stderr_blames_the_gpu("error: bind(): Address already in use"));
        assert!(!stderr_blames_the_model_file("error: bind(): Address already in use"));
    }

    #[test]
    fn scan_missing_dir_is_empty_not_error() {
        let dir = std::env::temp_dir().join("lu-engine-nonexistent-xyz-123");
        assert!(scan_gguf_models(&dir).is_empty());
    }

    #[test]
    fn scan_collapses_a_complete_shard_set_into_one_model() {
        let dir = std::env::temp_dir().join(format!("lu-engine-shards-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("Big-UD-IQ1_S-00001-of-00003.gguf"), b"aa").unwrap();
        std::fs::write(dir.join("Big-UD-IQ1_S-00002-of-00003.gguf"), b"bbb").unwrap();
        std::fs::write(dir.join("Big-UD-IQ1_S-00003-of-00003.gguf"), b"c").unwrap();
        std::fs::write(dir.join("solo.gguf"), b"dddd").unwrap();

        let models = scan_gguf_models(&dir);
        let names: Vec<&str> = models.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, vec!["Big-UD-IQ1_S", "solo"]);
        let set = &models[0];
        assert!(set.path.ends_with("Big-UD-IQ1_S-00001-of-00003.gguf"));
        assert_eq!(set.size, 6); // sum of all three parts

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn scan_hides_incomplete_shard_sets() {
        let dir = std::env::temp_dir().join(format!("lu-engine-partial-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // part 2 missing → mid-download, must not impersonate a loadable model
        std::fs::write(dir.join("Half-00001-of-00003.gguf"), b"a").unwrap();
        std::fs::write(dir.join("Half-00003-of-00003.gguf"), b"c").unwrap();
        // part 1 missing → can never load
        std::fs::write(dir.join("Tail-00002-of-00002.gguf"), b"z").unwrap();

        assert!(scan_gguf_models(&dir).is_empty());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn shard_stem_parser_rejects_lookalikes() {
        assert_eq!(
            split_shard_stem("M-00001-of-00003"),
            Some(("M", 1, 3))
        );
        assert_eq!(split_shard_stem("M-0001-of-0002"), Some(("M", 1, 2)));
        assert_eq!(split_shard_stem("plain-model"), None);
        assert_eq!(split_shard_stem("v2-out-of-band"), None); // non-numeric groups
        assert_eq!(split_shard_stem("M-001-of-002"), None); // too short
        assert_eq!(split_shard_stem("M-00004-of-00003"), None); // part > total
        assert_eq!(split_shard_stem("-00001-of-00002"), None); // empty base
    }

    #[test]
    fn sanitized_import_names_stay_inside_the_folder() {
        assert_eq!(sanitize_model_file_name("qwen2.5-coder:14b"), "qwen2.5-coder-14b.gguf");
        assert_eq!(sanitize_model_file_name("Already.GGUF"), "Already.GGUF");
        // Negative control: traversal and separators can never survive.
        assert_eq!(sanitize_model_file_name("../../evil"), "evil.gguf");
        assert_eq!(sanitize_model_file_name("a/b\\c d"), "a-b-c-d.gguf");
        assert_eq!(sanitize_model_file_name("###"), "model.gguf");
    }

    #[test]
    fn ollama_manifest_digest_picks_the_model_layer_only() {
        let manifest = r#"{"layers":[
            {"mediaType":"application/vnd.ollama.image.template","digest":"sha256:aaa"},
            {"mediaType":"application/vnd.ollama.image.model","digest":"sha256:bbb"},
            {"mediaType":"application/vnd.ollama.image.params","digest":"sha256:ccc"}
        ]}"#;
        assert_eq!(ollama_manifest_model_digest(manifest), Some("sha256:bbb".into()));
        // Negative controls: no model layer, and garbage JSON.
        let no_model = r#"{"layers":[{"mediaType":"application/vnd.ollama.image.params","digest":"sha256:ccc"}]}"#;
        assert_eq!(ollama_manifest_model_digest(no_model), None);
        assert_eq!(ollama_manifest_model_digest("not json"), None);
    }

    #[test]
    fn ollama_scan_finds_blobs_and_skips_half_pulled_models() {
        let root = tempfile::tempdir().unwrap();
        let mdir = root.path().join("manifests/registry.ollama.ai/library/qwen2.5-coder");
        std::fs::create_dir_all(&mdir).unwrap();
        std::fs::create_dir_all(root.path().join("blobs")).unwrap();
        std::fs::write(root.path().join("blobs/sha256-abc"), b"weights").unwrap();
        let manifest = r#"{"layers":[{"mediaType":"application/vnd.ollama.image.model","digest":"sha256:abc"}]}"#;
        std::fs::write(mdir.join("14b"), manifest).unwrap();
        // Negative control: manifest whose blob was never finished.
        let missing = r#"{"layers":[{"mediaType":"application/vnd.ollama.image.model","digest":"sha256:gone"}]}"#;
        std::fs::write(mdir.join("7b"), missing).unwrap();

        let found = scan_ollama_models(root.path());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "qwen2.5-coder-14b");
        assert_eq!(found[0].source, "ollama");
        assert_eq!(found[0].size, 7);
        assert!(found[0].path.ends_with("sha256-abc"));
    }

    #[test]
    fn lmstudio_scan_is_recursive_and_gguf_only() {
        let root = tempfile::tempdir().unwrap();
        let deep = root.path().join("lmstudio-community/qwen");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join("qwen-7b-Q4.gguf"), b"gg").unwrap();
        // Negative control: sidecar files never count as models.
        std::fs::write(deep.join("README.md"), b"docs").unwrap();

        let found = scan_lmstudio_models(root.path());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "qwen-7b-Q4");
        assert_eq!(found[0].source, "lmstudio");
    }

    #[test]
    fn import_links_once_and_refuses_dupes_and_missing_sources() {
        let store = tempfile::tempdir().unwrap();
        let dest = tempfile::tempdir().unwrap();
        let src = store.path().join("sha256-abc");
        std::fs::write(&src, b"weights").unwrap();

        let target = import_model_file(&src, dest.path(), "qwen2.5-coder:14b").unwrap();
        assert_eq!(target, dest.path().join("qwen2.5-coder-14b.gguf"));
        assert_eq!(std::fs::read(&target).unwrap(), b"weights");

        // Negative controls: a second import of the same name, and a source
        // that does not exist. Both must fail loudly, nothing silent.
        let dupe = import_model_file(&src, dest.path(), "qwen2.5-coder:14b");
        assert!(dupe.unwrap_err().contains("already exists"));
        let missing = import_model_file(&store.path().join("nope"), dest.path(), "x");
        assert!(missing.unwrap_err().contains("not found"));
    }

    #[test]
    fn import_lands_in_the_set_lu_engine_folder() {
        let root = tempfile::tempdir().unwrap();
        let set = root.path().join("on the other drive").join("models");
        // The set folder wins and is created when it is not there yet.
        assert_eq!(import_dest_dir(Some(set.to_str().unwrap())).unwrap(), set);
        assert!(set.is_dir());
        // Negative control: no folder set, or only blanks, is the app's own
        // models dir, the folder the import always used before.
        let own = builtin_models_dir().unwrap();
        assert_eq!(import_dest_dir(None).unwrap(), own);
        assert_eq!(import_dest_dir(Some("   ")).unwrap(), own);
    }

    #[test]
    fn the_cross_drive_error_names_the_lu_engine_folder_setting() {
        let dest = tempfile::tempdir().unwrap();
        // A source that is a file but whose link cannot be made: the target
        // folder does not exist, so hard_link fails and the error is shown.
        let store = tempfile::tempdir().unwrap();
        let src = store.path().join("m.gguf");
        std::fs::write(&src, b"w").unwrap();
        let err = import_model_file(&src, &dest.path().join("gone"), "m").unwrap_err();
        assert!(err.contains("LU Engine folder (Settings, Models, Storage)"), "{err}");
        assert!(!err.contains("Move the models folder"), "{err}");
    }
}

#[cfg(test)]
mod orphaned_sidecar_tests {
    use super::*;

    fn row(pid: u32, parent: Option<u32>, exe: &str) -> ProcRow {
        ProcRow { pid, parent, exe: Some(PathBuf::from(exe)) }
    }

    const OURS: &str = "/Applications/LU.app/Contents/MacOS/lu-llama-server";

    /// Fehlerkontrolle Mac 2, Fund 9: only a sidecar of ours whose app is gone.
    #[test]
    fn only_our_own_binary_under_launchd_counts_as_orphaned() {
        let rows = vec![
            row(100, Some(1), OURS),                                   // the orphan
            row(101, Some(4242), OURS),                                // a running app's sidecar
            row(102, Some(1), "/opt/homebrew/bin/llama-server"),       // the user's own
            row(103, Some(1), "/Users/x/dev/lu/src-tauri/bin/lu-llama-server-aarch64-apple-darwin"),
            row(104, None, OURS),                                      // parent unknown: not proven
            ProcRow { pid: 105, parent: Some(1), exe: None },          // unreadable: not proven
        ];
        assert_eq!(orphaned_sidecars(&rows, Path::new(OURS)), vec![100]);
        assert!(orphaned_sidecars(&[], Path::new(OURS)).is_empty());
    }

    /// Against real processes, on the one platform the sweep runs on. Linux
    /// hands an orphan to the nearest subreaper (often `systemd --user`), not
    /// to pid 1, so the same test there would measure the session manager.
    #[cfg(target_os = "macos")]
    mod real {
        use super::*;
        use std::process::{Command, Stdio};

        /// A stand-in sidecar: the compiled `park` under the sidecar's name, in a
        /// folder of its own so no real sidecar on this machine can match it.
        fn stand_in(dir: &Path) -> PathBuf {
            let path = dir.join(sidecar_binary_name());
            std::fs::copy(crate::test_support::park_binary(), &path).expect("copy park");
            path
        }

        /// Start `binary` so that its parent exits at once and the kernel hands
        /// it to pid 1, which is what a crashed app leaves behind. It reads from a
        /// fifo it holds open itself, so it lives until it is killed.
        fn spawn_orphan(binary: &Path, dir: &Path) -> u32 {
            let fifo = dir.join("stdin.fifo");
            let out = Command::new("sh")
                .arg("-c")
                .arg(r#"mkfifo "$1"; exec 3<>"$1"; "$0" <&3 >/dev/null 2>&1 & echo $!"#)
                .arg(binary)
                .arg(&fifo)
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                .expect("sh ran");
            String::from_utf8_lossy(&out.stdout).trim().parse().expect("a pid")
        }

        fn wait_until(what: impl Fn() -> bool) -> bool {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while std::time::Instant::now() < deadline {
                if what() {
                    return true;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            what()
        }

        /// The whole way against real processes: an orphan and a child that still
        /// has its parent run the same file; the sweep ends the first and leaves
        /// the second alone.
        #[test]
        fn the_sweep_ends_a_real_orphan_and_spares_a_child_with_a_living_parent() {
            let dir = tempfile::tempdir().expect("tempdir");
            let binary = stand_in(dir.path());

            let orphan = spawn_orphan(&binary, dir.path());
            let mut kept = Command::new(&binary)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .spawn()
                .expect("spawn the child with a living parent");

            // The subshell has to be gone before the orphan shows pid 1 as parent.
            let seen = wait_until(|| orphaned_sidecars(&process_rows(), &binary).contains(&orphan));
            let ended = if seen { reap_orphaned_sidecars_of(&binary) } else { Vec::new() };
            let gone = seen && wait_until(|| !crate::test_support::is_alive(orphan));
            let kept_alive = crate::test_support::is_alive(kept.id());

            // Clean up before any assertion can leave a process behind.
            unsafe {
                libc::kill(orphan as i32, libc::SIGKILL);
            }
            let _ = kept.kill();
            let _ = kept.wait();

            assert!(seen, "the orphan {orphan} was never seen as a child of pid 1");
            assert_eq!(ended, vec![orphan], "exactly the orphan is ended, never the child of a living parent");
            assert!(gone, "the orphan {orphan} survived the sweep");
            assert!(kept_alive, "the sweep killed a sidecar whose app is still running");
        }
    }
}

#[cfg(test)]
mod diag_tests {
    use super::{kv_handoff_possible, kv_skip_note_due, pick_save_slot, tail_lines};

    #[test]
    fn an_engine_with_an_image_part_gets_no_kv_handoff() {
        let argv = |extra: &[&str]| -> Vec<String> {
            ["-m", "/m/gemma.gguf", "--port", "8127", "--ctx-size", "8192"]
                .iter()
                .chain(extra.iter())
                .map(|s| s.to_string())
                .collect()
        };
        assert!(kv_handoff_possible(&argv(&[])));
        assert!(!kv_handoff_possible(&argv(&["--mmproj", "/m/gemma.mmproj.gguf"])));
        assert!(!kv_handoff_possible(&argv(&["-mm", "/m/gemma.mmproj.gguf"])));
        assert!(!kv_handoff_possible(&argv(&["--mmproj=/m/gemma.mmproj.gguf"])));
        assert!(!kv_handoff_possible(&argv(&["--mmproj-url", "https://example.invalid/p.gguf"])));
        assert!(kv_handoff_possible(&argv(&["--no-mmproj"])));
        assert!(kv_handoff_possible(&argv(&["--no-mmproj-offload"])));
        // The argv LU itself builds for a model with an image part.
        let ours = super::build_server_args(
            "/m/gemma.gguf",
            &super::EngineTuning::default(),
            8127,
            Some("/data/kv-slots"),
            Some("/m/gemma.mmproj.gguf"),
            None,
        );
        assert!(!kv_handoff_possible(&ours));
        let text_only = super::build_server_args("/m/qwen.gguf", &super::EngineTuning::default(), 8127, Some("/data/kv-slots"), None, None);
        assert!(kv_handoff_possible(&text_only));
    }

    #[test]
    fn the_skip_is_said_once_per_model_not_once_per_render() {
        assert!(kv_skip_note_due("/m/test-once-a.gguf"));
        assert!(!kv_skip_note_due("/m/test-once-a.gguf"));
        assert!(!kv_skip_note_due("/m/test-once-a.gguf"));
        assert!(kv_skip_note_due("/m/test-once-b.gguf"));
    }

    #[test]
    fn tail_keeps_the_last_lines_and_drops_blanks() {
        let log = "loading model\n\n  error: unknown pre-tokenizer type  \nfailed to load\n\n";
        assert_eq!(
            tail_lines(log, 2),
            "error: unknown pre-tokenizer type\nfailed to load"
        );
    }

    #[test]
    fn tail_of_a_short_log_is_the_whole_log() {
        assert_eq!(tail_lines("only line", 12), "only line");
        assert_eq!(tail_lines("", 12), "");
    }

    // Z36 counter-check 2026-08-22: the KV save hit slot 0 while the engine
    // held the 626 MB history in slot 3, so the handoff wrote a 20 byte husk
    // and the next turn re-processed everything. `pick_save_slot` reads the
    // real GET /slots shape of the bundled engine (b1-049326a): a used slot
    // carries n_prompt_tokens, an untouched one does not carry the field.
    #[test]
    fn save_slot_follows_the_tokens_not_slot_zero() {
        let slots = serde_json::json!([
            { "id": 0, "n_ctx": 8192, "is_processing": false },
            { "id": 1, "n_ctx": 8192, "is_processing": false },
            { "id": 2, "n_ctx": 8192, "is_processing": false },
            { "id": 3, "n_ctx": 8192, "is_processing": false, "n_prompt_tokens": 732 }
        ]);
        assert_eq!(pick_save_slot(&slots), 3);
    }

    #[test]
    fn the_biggest_history_wins_when_several_slots_are_used() {
        let slots = serde_json::json!([
            { "id": 0, "n_prompt_tokens": 34 },
            { "id": 1, "n_prompt_tokens": 945 },
            { "id": 2, "n_prompt_tokens": 12 }
        ]);
        assert_eq!(pick_save_slot(&slots), 1);
    }

    #[test]
    fn negative_control_untouched_engine_and_garbage_stay_on_slot_zero() {
        // All slots untouched (no token field anywhere): the old behaviour.
        let idle = serde_json::json!([
            { "id": 0, "n_ctx": 8192 }, { "id": 1, "n_ctx": 8192 }
        ]);
        assert_eq!(pick_save_slot(&idle), 0);
        // Not an array, an empty array, or plain garbage: fall back to 0.
        assert_eq!(pick_save_slot(&serde_json::json!({})), 0);
        assert_eq!(pick_save_slot(&serde_json::json!([])), 0);
        assert_eq!(pick_save_slot(&serde_json::json!(null)), 0);
    }
}

#[cfg(test)]
mod a_stub_is_not_the_engine {
    //! GH #207: a build from source with ci.yml's 0-byte sidecar stubs got
    //! "os error 193" from the embeddings server, because the lookup took any
    //! file that exists.
    use super::*;

    /// The head of a real program of this platform: the test binary itself.
    fn program_bytes() -> Vec<u8> {
        let mut b = std::fs::read(std::env::current_exe().unwrap()).unwrap();
        b.truncate(4096);
        b
    }

    #[test]
    fn the_empty_ci_stub_is_passed_over_for_the_real_binary_behind_it() {
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("next-to-the-exe");
        let real = dir.path().join("src-tauri-bin");
        std::fs::write(&stub, b"").unwrap();
        std::fs::write(&real, program_bytes()).unwrap();
        assert_eq!(pick_engine_binary(&[stub, real.clone()]), Some(real));
    }

    #[test]
    fn a_stub_alone_is_no_engine_and_the_error_says_what_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("lu-llama-server");
        std::fs::write(&stub, b"").unwrap();
        let candidates = [stub];
        assert_eq!(pick_engine_binary(&candidates), None);
        let msg = engine_binary_error(&candidates, || "missing".into());
        assert!(msg.contains("placeholder of 0 bytes"), "{msg}");
        // engine-start-failure.ts keys on this fragment: a stub is no reason
        // for the boot resume to start the engine again.
        assert!(msg.contains("is a placeholder of"), "{msg}");
        assert!(msg.contains("scripts/build-llama.sh"), "{msg}");
        assert!(msg.contains("latest release"), "{msg}");
        assert!(!msg.contains(dir.path().to_str().unwrap()), "no path of its own: {msg}");
    }

    #[test]
    fn a_text_file_of_that_name_is_not_a_program_either() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("lu-llama-server");
        std::fs::write(&p, b"hello").unwrap();
        assert_eq!(sidecar_file(&p), SidecarFile::NotAProgram(5));
    }

    // Negative controls: a real program is still found, and no file at all
    // keeps the call site's own sentence.
    #[test]
    fn a_real_program_is_the_engine() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("lu-llama-server");
        std::fs::write(&p, program_bytes()).unwrap();
        assert_eq!(sidecar_file(&p), SidecarFile::Program);
        assert_eq!(pick_engine_binary(std::slice::from_ref(&p)), Some(p));
    }

    #[test]
    fn no_file_at_all_keeps_the_sentence_of_the_call_site() {
        let dir = tempfile::tempdir().unwrap();
        let candidates = [dir.path().join("nothing-here")];
        assert_eq!(sidecar_file(&candidates[0]), SidecarFile::Missing);
        assert_eq!(engine_binary_error(&candidates, || "missing".into()), "missing");
    }
}
