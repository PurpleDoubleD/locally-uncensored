//! CUDA for the LU Engine on NVIDIA cards, as a pack loaded on request
//! (314-CUDA).
//!
//! The engine LU ships on Windows and Linux is one llama-server built with
//! `GGML_BACKEND_DL`: its CPU kernels and Vulkan are modules next to it. This
//! adds one more module, `ggml-cuda`, built from the same llama.cpp commit,
//! plus NVIDIA's runtime libraries. Nothing of it is in the installer and
//! nothing of it lands in the install folder: it is downloaded into
//! `<data dir>/engine-cuda/` when the user asks, checked against the pins in
//! `cuda_pack_pin.rs` and moved into place in one rename.
//!
//! How the engine finds it, read in the pinned llama.cpp source
//! (19bc41dbb41e, ggml/src/ggml-backend-reg.cpp, `ggml_backend_load_all_from_
//! path`): after scanning its own folder and the current folder for
//! `ggml-<name>-*.dll`, llama.cpp loads the one file named in the environment
//! variable `GGML_BACKEND_PATH` (`ggml_backend_load(backend_path)`, loaded
//! last, after cpu). That file is opened with `LoadLibraryW(path)` on Windows
//! and `dlopen(path, RTLD_NOW | RTLD_LOCAL)` elsewhere (ggml-backend-dl.cpp).
//! Its own dependencies are therefore found by the system's usual rules:
//! Windows searches the exe's folder, the system folders, the current folder
//! and then `PATH` (no `LOAD_WITH_ALTERED_SEARCH_PATH`, so the module's own
//! folder is NOT searched), so the pack folder goes in front of the child's
//! `PATH`; Linux honours the module's RUNPATH `$ORIGIN` (set by the build
//! script) and `LD_LIBRARY_PATH`, and the pack folder goes in front of the
//! latter as well, because cuBLAS loads cuBLASLt on its own.
//!
//! Two backends, one card: with the pack loaded the engine lists the same
//! card twice, `Vulkan0` and `CUDA0`. llama.cpp's default device pick
//! (src/llama.cpp, `llama_prepare_model_devices`) skips a second device with
//! the same `device_id` (PCI bus id) and keeps the FIRST one, and the module
//! from `GGML_BACKEND_PATH` is registered after Vulkan, so without help the
//! model would stay on Vulkan. LU therefore always names the CUDA devices
//! with `--device` when it starts on CUDA; the image part follows `--device`
//! (common/arg.cpp, `-mmdev`: "default: follows --device").
//!
//! Safe by default: `auto` starts on CUDA only when the pack is installed and
//! checked, the card the chat runs on is NVIDIA and fit for this CUDA, and
//! the engine itself lists a CUDA device for it. Anything else is exactly the
//! start LU did before. A CUDA start that fails is retried once on Vulkan at
//! once, and CUDA is left alone for the rest of the session with the reason
//! shown.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::cuda_pack_pin::{self as pin, ArchiveKind, PackArchive, PackPin};

// ── The setting ─────────────────────────────────────────────────────────

/// Which backend the LU Engine computes on with an NVIDIA card.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineGpuBackend {
    /// CUDA when the pack is there and fits, Vulkan otherwise.
    #[default]
    Auto,
    /// CUDA whenever it can, with a note when it cannot.
    Cuda,
    /// Vulkan always, as before the pack existed.
    Vulkan,
}

/// The key in config.json, next to the card picks (gpu_roles.rs).
pub const CONFIG_KEY_BACKEND: &str = "engine_gpu_backend";

/// The setting stored in a config.json value. Missing or unreadable is
/// `Auto`, which without a pack is the old behaviour.
pub fn backend_from_config(config: &serde_json::Value) -> EngineGpuBackend {
    config
        .get(CONFIG_KEY_BACKEND)
        .and_then(|v| serde_json::from_value::<EngineGpuBackend>(v.clone()).ok())
        .unwrap_or_default()
}

static MODE: Mutex<Option<EngineGpuBackend>> = Mutex::new(None);

/// The setting, read from config.json once and kept.
pub fn backend_mode() -> EngineGpuBackend {
    let mut slot = MODE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(m) = *slot {
        return m;
    }
    let m = std::fs::read_to_string(crate::os_paths::app_config_json())
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .map(|v| backend_from_config(&v))
        .unwrap_or_default();
    *slot = Some(m);
    m
}

fn set_backend_mode(mode: EngineGpuBackend) {
    *MODE.lock().unwrap_or_else(|e| e.into_inner()) = Some(mode);
    super::gpu_roles::persist_pick(CONFIG_KEY_BACKEND, &mode);
    // A new choice is a new chance: an earlier CUDA failure no longer counts.
    forget_session();
}

// ── The driver and the card ─────────────────────────────────────────────

/// One line of `nvidia-smi --query-gpu=index,name,driver_version,compute_cap`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NvidiaCard {
    pub index: u32,
    pub name: String,
    pub driver: String,
    /// `None` when the driver does not report it ("[N/A]", old drivers).
    #[serde(skip)]
    pub compute_cap: Option<(u32, u32)>,
    pub compute: Option<String>,
}

pub fn parse_nvidia_cards(raw: &str) -> Vec<NvidiaCard> {
    raw.lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.split(',').map(str::trim).collect();
            if parts.len() < 4 {
                return None;
            }
            let index: u32 = parts[0].parse().ok()?;
            let compute_cap = parts[3].split_once('.').and_then(|(a, b)| Some((a.parse().ok()?, b.parse().ok()?)));
            Some(NvidiaCard {
                index,
                name: parts[1].to_string(),
                driver: parts[2].to_string(),
                compute_cap,
                compute: compute_cap.map(|(a, b)| format!("{a}.{b}")),
            })
        })
        .collect()
}

/// Whether this CUDA build can run on a card with this driver.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fit {
    Ok,
    /// The driver is older than the branch this card needs.
    DriverTooOld { have: String, need: u32 },
    /// CUDA 13 has no code for this card (older than Turing).
    CardTooOld { compute: String },
    /// The driver version could not be read.
    Unknown,
}

pub fn card_fit(card: &NvidiaCard) -> Fit {
    let Some(major) = card.driver.split('.').next().and_then(|m| m.parse::<u32>().ok()) else {
        return Fit::Unknown;
    };
    let Some(cap) = card.compute_cap else {
        // An old driver that cannot even report the compute capability is
        // older than the floor anyway.
        return if major < pin::CUDA_MIN_DRIVER_MAJOR {
            Fit::DriverTooOld { have: card.driver.clone(), need: pin::CUDA_MIN_DRIVER_MAJOR }
        } else {
            Fit::Unknown
        };
    };
    if cap < pin::MIN_COMPUTE_CAP {
        return Fit::CardTooOld { compute: format!("{}.{}", cap.0, cap.1) };
    }
    let need = if pin::NATIVE_COMPUTE_CAPS.contains(&cap) { pin::CUDA_MIN_DRIVER_MAJOR } else { pin::CUDA_FULL_DRIVER_MAJOR };
    if major < need {
        return Fit::DriverTooOld { have: card.driver.clone(), need };
    }
    Fit::Ok
}

/// The sentence for a card that cannot use the pack, or `None` when it can.
pub fn fit_sentence(card: &NvidiaCard) -> Option<String> {
    match card_fit(card) {
        Fit::Ok => None,
        Fit::DriverTooOld { have, need } => Some(format!(
            "{}: the NVIDIA driver {have} is too old for CUDA {}. Driver {need} or newer is needed; update the driver from nvidia.com or keep Vulkan.",
            card.name,
            pin::CUDA_VERSION
        )),
        Fit::CardTooOld { compute } => Some(format!(
            "{}: CUDA {} has no support for this card (compute capability {compute}), so it stays on Vulkan.",
            card.name,
            pin::CUDA_VERSION
        )),
        Fit::Unknown => Some(format!("{}: LU could not read the NVIDIA driver version, so it stays on Vulkan.", card.name)),
    }
}

/// The NVIDIA cards as nvidia-smi reports them. Empty without a driver.
pub fn nvidia_cards() -> Vec<NvidiaCard> {
    super::gpu::nvidia_cuda_query().as_deref().map(parse_nvidia_cards).unwrap_or_default()
}

// ── The installed pack ──────────────────────────────────────────────────

/// `<data dir>/engine-cuda`. Never the install folder: that one belongs to
/// the installer and may not be writable.
pub fn pack_root() -> PathBuf {
    crate::os_paths::data_dir().join("engine-cuda")
}

const MARKER: &str = "pack.json";
const DOWNLOADS: &str = ".downloads";
const STAGING: &str = ".staging";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarkerFile {
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
}

/// Written last into the staging folder, so a folder with a marker is a
/// complete, checked pack.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Marker {
    pub llama_commit: String,
    pub cuda_version: String,
    pub module: String,
    pub files: Vec<MarkerFile>,
}

/// A pack that is there and is this build's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledPack {
    pub dir: PathBuf,
    pub module: PathBuf,
}

/// The pack under `root` when its marker names this commit and CUDA version
/// and every file it lists is there with its size. Hashes were checked at
/// install; a start must not read 600 MB first.
pub fn installed_pack_in(root: &Path, pin: &PackPin) -> Option<InstalledPack> {
    let dir = root.join(pin::pack_folder_name());
    let marker: Marker = serde_json::from_str(&std::fs::read_to_string(dir.join(MARKER)).ok()?).ok()?;
    if marker.llama_commit != pin::CUDA_PACK_LLAMA_COMMIT || marker.cuda_version != pin::CUDA_VERSION || marker.module != pin.module_file {
        return None;
    }
    let wanted: Vec<&str> = pin.nvidia.iter().flat_map(|a| a.files.iter().map(|f| f.name)).chain([pin.module_file]).collect();
    for name in &wanted {
        let entry = marker.files.iter().find(|f| f.name == *name)?;
        let len = std::fs::metadata(dir.join(name)).ok()?.len();
        if len != entry.bytes {
            return None;
        }
    }
    Some(InstalledPack { module: dir.join(pin.module_file), dir })
}

pub fn installed_pack() -> Option<InstalledPack> {
    let pin = pin::pack_for(std::env::consts::OS, std::env::consts::ARCH)?;
    pin.module.as_ref()?;
    installed_pack_in(&pack_root(), pin)
}

// ── What a start runs on ────────────────────────────────────────────────

/// What a CUDA start adds to the engine's command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CudaLaunch {
    pub dir: PathBuf,
    pub module: PathBuf,
    /// The `--device` list: `CUDA0` or `CUDA0,CUDA1`.
    pub devices: Vec<String>,
}

/// The environment of a CUDA start: the module by name, and the pack folder
/// first in the library search (see the module comment for why both).
pub fn apply_launch(cmd: &mut std::process::Command, launch: &CudaLaunch) {
    cmd.env("GGML_BACKEND_PATH", &launch.module);
    let var = if cfg!(windows) { "PATH" } else { "LD_LIBRARY_PATH" };
    let current = cmd
        .get_envs()
        .find(|(k, _)| k.to_string_lossy().eq_ignore_ascii_case(var))
        .and_then(|(_, v)| v.map(|v| v.to_os_string()))
        .or_else(|| std::env::var_os(var));
    let mut parts = vec![launch.dir.clone()];
    if let Some(cur) = current {
        parts.extend(std::env::split_paths(&cur).filter(|p| !p.as_os_str().is_empty()));
    }
    if let Ok(joined) = std::env::join_paths(parts) {
        cmd.env(var, joined);
    }
}

/// The decision for one start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Choice {
    Cuda { devices: Vec<String> },
    /// Vulkan, with the sentence to show when the user asked for CUDA or a
    /// CUDA start went wrong. `None` is a silent Vulkan start, as before.
    Vulkan { note: Option<String> },
}

/// What `decide` needs to know about the machine.
pub struct DecideInput<'a> {
    pub mode: EngineGpuBackend,
    pub installed: bool,
    /// Why CUDA failed earlier in this session, if it did.
    pub failed: Option<&'a str>,
    /// The card picked for the chat ("Card per task"), if any.
    pub chat_card: Option<&'a super::gpu_roles::GpuRef>,
    pub nvidia: &'a [NvidiaCard],
    /// What the engine lists with the pack loaded.
    pub devices: &'a [super::gpu_roles::LlamaDevice],
}

fn vulkan(mode: EngineGpuBackend, why: impl Into<String>) -> Choice {
    // In auto a pack that does not fit is the old start, said nowhere but in
    // Settings. Asked for CUDA, the user gets to read why it is not.
    Choice::Vulkan { note: (mode == EngineGpuBackend::Cuda).then(|| why.into()) }
}

/// The backend for this start. Pure, so every branch is tested.
pub fn decide(input: &DecideInput) -> Choice {
    use super::gpu::names_agree;
    let mode = input.mode;
    if mode == EngineGpuBackend::Vulkan {
        return Choice::Vulkan { note: None };
    }
    if !input.installed {
        return vulkan(mode, "CUDA is selected, but the CUDA pack is not installed. The LU Engine runs on Vulkan.");
    }
    if let Some(why) = input.failed {
        // Shown in both modes: the user saw CUDA start and fail.
        return Choice::Vulkan { note: Some(why.to_string()) };
    }
    if input.nvidia.is_empty() {
        return vulkan(mode, "CUDA is selected, but nvidia-smi finds no NVIDIA card. The LU Engine runs on Vulkan.");
    }
    let cuda: Vec<&super::gpu_roles::LlamaDevice> = input.devices.iter().filter(|d| d.id.starts_with("CUDA")).collect();
    let vk: Vec<&super::gpu_roles::LlamaDevice> = input.devices.iter().filter(|d| d.id.starts_with("Vulkan")).collect();
    if cuda.is_empty() {
        return vulkan(mode, "The LU Engine lists no CUDA device with the pack loaded. It runs on Vulkan; removing and downloading the pack again may help.");
    }
    let fits = |name: &str| -> Result<(), String> {
        match input.nvidia.iter().find(|c| names_agree(&c.name, name)) {
            Some(card) => fit_sentence(card).map_or(Ok(()), Err),
            None => Err(format!("{name} is not among the cards nvidia-smi reports.")),
        }
    };
    match input.chat_card {
        Some(card) => {
            if card.vendor != "nvidia" {
                return vulkan(mode, "The chat card picked under Card per task is not an NVIDIA card, so the LU Engine runs on Vulkan.");
            }
            let owned: Vec<super::gpu_roles::LlamaDevice> = cuda.iter().map(|d| (*d).clone()).collect();
            let detected: Vec<super::gpu::DetectedGpu> = input
                .nvidia
                .iter()
                .map(|c| super::gpu::DetectedGpu {
                    index: c.index,
                    vendor: "nvidia".into(),
                    name: c.name.clone(),
                    memory_mib: None,
                    source: "nvidia-smi".into(),
                    note: None,
                    note_severity: None,
                    arch: None,
                    uuid: None,
                    shared_memory_mib: None,
                })
                .collect();
            match super::gpu_roles::pick_llama_device(card, &detected, &owned) {
                Ok(dev) => match fits(&dev.description) {
                    Ok(()) => Choice::Cuda { devices: vec![dev.id.clone()] },
                    Err(why) => vulkan(mode, why),
                },
                Err(why) => vulkan(mode, format!("The chat card has no CUDA device ({why}). The LU Engine runs on Vulkan.")),
            }
        }
        None => {
            for d in &cuda {
                if let Err(why) = fits(&d.description) {
                    return vulkan(mode, why);
                }
            }
            if mode == EngineGpuBackend::Auto {
                // Without a pick Vulkan spreads the model over every card it
                // sees. CUDA sees only the NVIDIA ones, so auto switches only
                // when that is every card Vulkan sees as well.
                let mut names: Vec<&str> = vk.iter().map(|d| d.description.as_str()).collect();
                names.dedup();
                for name in names {
                    let on_vk = vk.iter().filter(|d| names_agree(&d.description, name)).count();
                    let on_cuda = cuda.iter().filter(|d| names_agree(&d.description, name)).count();
                    if on_cuda < on_vk {
                        return Choice::Vulkan { note: None };
                    }
                }
            }
            Choice::Cuda { devices: cuda.iter().map(|d| d.id.clone()).collect() }
        }
    }
}

// ── This session ────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Backend {
    Cuda,
    Vulkan,
}

#[derive(Default)]
struct Session {
    /// Why a CUDA start failed this session. Set only when the Vulkan retry
    /// right after it came up, so CUDA was the cause.
    failed: Option<String>,
    /// What the engine that came up last runs on, and its note.
    last: Option<(Backend, Option<String>)>,
    /// The decision for one binary and one set of picks, so the attempts of a
    /// start do not each list the devices again.
    cached: Option<(String, Choice)>,
}

static SESSION: Mutex<Session> = Mutex::new(Session { failed: None, last: None, cached: None });

fn session() -> std::sync::MutexGuard<'static, Session> {
    SESSION.lock().unwrap_or_else(|e| e.into_inner())
}

fn forget_session() {
    let mut s = session();
    s.failed = None;
    s.cached = None;
}

pub fn session_failure() -> Option<String> {
    session().failed.clone()
}

pub fn cached_choice(key: &str) -> Option<Choice> {
    session().cached.as_ref().filter(|(k, _)| k == key).map(|(_, c)| c.clone())
}

pub fn remember_choice(key: &str, choice: &Choice) {
    session().cached = Some((key.to_string(), choice.clone()));
}

/// The sentence for a CUDA start that failed while Vulkan then came up.
pub fn failure_note(stderr: &str) -> String {
    let last = stderr.lines().rev().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    let last: String = last.chars().take(200).collect();
    if last.is_empty() {
        "The LU Engine did not start on CUDA, so it runs on Vulkan for this session.".to_string()
    } else {
        format!("The LU Engine did not start on CUDA ({last}), so it runs on Vulkan for this session.")
    }
}

pub fn record_cuda_failure(note: String) {
    let mut s = session();
    s.failed = Some(note.clone());
    s.cached = None;
    s.last = Some((Backend::Vulkan, Some(note)));
}

/// What the engine that just came up runs on. `None` for the processor
/// retry, which is neither.
pub fn record_started(backend: Option<Backend>, note: Option<String>) {
    session().last = backend.map(|b| (b, note));
}

/// What the running engine computes on, and the sentence about it.
pub fn last_started() -> Option<(Backend, Option<String>)> {
    session().last.clone()
}

// ── Download, check, unpack ─────────────────────────────────────────────

/// The pack install as the Downloads tray and the panel show it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallView {
    pub running: bool,
    pub cancelling: bool,
    pub done: u64,
    pub total: u64,
    pub speed: u64,
    pub phase: String,
    pub error: Option<String>,
}

static INSTALL: Mutex<InstallView> = Mutex::new(InstallView {
    running: false,
    cancelling: false,
    done: 0,
    total: 0,
    speed: 0,
    phase: String::new(),
    error: None,
});
static CANCEL: AtomicBool = AtomicBool::new(false);

pub fn install_view() -> InstallView {
    INSTALL.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn update_view(f: impl FnOnce(&mut InstallView)) {
    f(&mut INSTALL.lock().unwrap_or_else(|e| e.into_inner()));
}

pub fn cancel_install() {
    if install_view().running {
        CANCEL.store(true, Ordering::SeqCst);
        update_view(|v| v.cancelling = true);
    }
}

pub const CANCELLED: &str = "The CUDA pack download was stopped. Download continues where it stopped.";

/// One archive to fetch, with the pinned values. Owned so a test can point it
/// at a local server.
#[derive(Debug, Clone)]
pub struct Fetch {
    pub label: String,
    pub url: String,
    pub bytes: u64,
    pub sha256: String,
    pub kind: ArchiveKind,
    /// (path inside the archive, name in the pack)
    pub files: Vec<(String, String)>,
}

impl From<&PackArchive> for Fetch {
    fn from(a: &PackArchive) -> Self {
        Fetch {
            label: a.label.to_string(),
            url: a.url.to_string(),
            bytes: a.bytes,
            sha256: a.sha256.to_string(),
            kind: a.kind,
            files: a.files.iter().map(|f| (f.member.to_string(), f.name.to_string())).collect(),
        }
    }
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut f = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn io(context: &str, e: &std::io::Error) -> String {
    format!("{context}: {}", crate::os_error::english(e))
}

/// The local name of a download: the digest in front, so two pins never
/// share a half file.
fn download_name(f: &Fetch) -> String {
    let file = f.url.rsplit('/').next().unwrap_or("download");
    format!("{}-{file}", &f.sha256[..12.min(f.sha256.len())])
}

/// Fetch one archive into `downloads`, going on from a part file a stopped
/// run left behind. Returns the finished, checked file. `before` is what the
/// earlier archives of this run already count in the progress.
async fn fetch_one(client: &reqwest::Client, f: &Fetch, downloads: &Path, before: u64, started: std::time::Instant, base: u64) -> Result<PathBuf, String> {
    let done_path = downloads.join(download_name(f));
    let part = downloads.join(format!("{}.part", download_name(f)));
    if done_path.is_file() {
        let path = done_path.clone();
        let want = f.sha256.clone();
        let ok = tokio::task::spawn_blocking(move || sha256_file(&path).map(|h| h.eq_ignore_ascii_case(&want)).unwrap_or(false))
            .await
            .unwrap_or(false);
        if ok && std::fs::metadata(&done_path).map(|m| m.len()).unwrap_or(0) == f.bytes {
            update_view(|v| v.done = before + f.bytes);
            return Ok(done_path);
        }
        let _ = std::fs::remove_file(&done_path);
    }
    let mut have = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    if have > f.bytes {
        let _ = std::fs::remove_file(&part);
        have = 0;
    }
    update_view(|v| {
        v.phase = format!("Downloading {}", f.label);
        v.done = before + have;
    });
    if have < f.bytes {
        let mut req = client.get(&f.url);
        if have > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={have}-"));
        }
        let mut resp = req.send().await.map_err(|e| format!("Download of {} failed: {}", f.label, crate::os_error::english(&e)))?;
        let status = resp.status();
        let append = if status == reqwest::StatusCode::PARTIAL_CONTENT {
            true
        } else if status.is_success() {
            // The server ignored the range: start the file over.
            have = 0;
            false
        } else {
            return Err(format!("Download of {} failed: HTTP {status}", f.label));
        };
        let mut out = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .append(append)
            .truncate(!append)
            .open(&part)
            .map_err(|e| io("Could not write the download", &e))?;
        while let Some(chunk) = resp.chunk().await.map_err(|e| format!("Download of {} failed: {}", f.label, crate::os_error::english(&e)))? {
            if CANCEL.load(Ordering::SeqCst) {
                let _ = out.flush();
                return Err(CANCELLED.to_string());
            }
            // The pinned file has one exact size; more is not it.
            if have + chunk.len() as u64 > f.bytes {
                drop(out);
                let _ = std::fs::remove_file(&part);
                return Err(format!("{} is larger than the pinned {} bytes, so LU did not keep it.", f.label, f.bytes));
            }
            out.write_all(&chunk).map_err(|e| io("Could not write the download", &e))?;
            have += chunk.len() as u64;
            let total_done = before + have;
            let speed = super::cloudflared_pin::average_speed(total_done.saturating_sub(base), started.elapsed());
            update_view(|v| {
                v.done = total_done;
                v.speed = speed;
            });
        }
        out.flush().map_err(|e| io("Could not write the download", &e))?;
    }
    if have != f.bytes {
        return Err(format!("Download of {} ended early ({have} of {} bytes). Download again to continue.", f.label, f.bytes));
    }
    update_view(|v| v.phase = format!("Checking {}", f.label));
    let path = part.clone();
    let got = tokio::task::spawn_blocking(move || sha256_file(&path))
        .await
        .map_err(|e| format!("check task: {e}"))?
        .map_err(|e| io("Could not read the download", &e))?;
    if !got.eq_ignore_ascii_case(&f.sha256) {
        tracing::warn!(target: "engine", file = %f.label, got = %got, want = %f.sha256, "CUDA pack download does not match its pin");
        let _ = std::fs::remove_file(&part);
        return Err(format!("{} did not match the expected file, so LU did not use it. Download again.", f.label));
    }
    std::fs::rename(&part, &done_path).map_err(|e| io("Could not keep the download", &e))?;
    Ok(done_path)
}

/// Take the pinned members out of one checked archive into `staging`.
fn unpack(f: &Fetch, archive: &Path, staging: &Path) -> Result<(), String> {
    match f.kind {
        ArchiveKind::Zip => {
            let file = std::fs::File::open(archive).map_err(|e| io("Could not open the archive", &e))?;
            let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("{} is not a readable zip: {}", f.label, crate::os_error::english(&e)))?;
            for (member, name) in &f.files {
                let mut entry = zip.by_name(member).map_err(|_| format!("{} does not contain {member}.", f.label))?;
                let mut out = std::fs::File::create(staging.join(name)).map_err(|e| io("Could not unpack", &e))?;
                std::io::copy(&mut entry, &mut out).map_err(|e| io("Could not unpack", &e))?;
            }
        }
        ArchiveKind::TarXz => {
            // System tar: no new dependency for xz. Only the named members
            // are written, into a folder of their own.
            let tmp = staging.join(".tar");
            let _ = std::fs::remove_dir_all(&tmp);
            std::fs::create_dir_all(&tmp).map_err(|e| io("Could not unpack", &e))?;
            let status = crate::process_util::foreign_system_command("tar")
                .arg("-xJf")
                .arg(archive)
                .arg("-C")
                .arg(&tmp)
                .args(f.files.iter().map(|(m, _)| m.as_str()))
                .status()
                .map_err(|e| io("Could not run tar", &e))?;
            if !status.success() {
                let _ = std::fs::remove_dir_all(&tmp);
                return Err(format!("tar could not unpack {}.", f.label));
            }
            for (member, name) in &f.files {
                let from = tmp.join(member);
                let meta = std::fs::symlink_metadata(&from).map_err(|_| format!("{} does not contain {member}.", f.label))?;
                if !meta.file_type().is_file() {
                    let _ = std::fs::remove_dir_all(&tmp);
                    return Err(format!("{member} in {} is not a plain file.", f.label));
                }
                std::fs::rename(&from, staging.join(name)).map_err(|e| io("Could not unpack", &e))?;
            }
            let _ = std::fs::remove_dir_all(&tmp);
        }
    }
    Ok(())
}

/// Download, check and unpack every archive into `root`, and move the pack
/// into place with one rename. A stop keeps the part files; the next run
/// continues them.
pub async fn install_into(root: &Path, fetches: &[Fetch], module_file: &str) -> Result<InstalledPack, String> {
    let downloads = root.join(DOWNLOADS);
    std::fs::create_dir_all(&downloads).map_err(|e| io("Could not create the CUDA pack folder", &e))?;
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(30))
        .read_timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;
    let total: u64 = fetches.iter().map(|f| f.bytes).sum();
    // What is already on disk counts as done, so the speed and the time left
    // are about this run only.
    let base: u64 = fetches
        .iter()
        .map(|f| {
            let done = downloads.join(download_name(f));
            if done.is_file() {
                f.bytes
            } else {
                std::fs::metadata(downloads.join(format!("{}.part", download_name(f)))).map(|m| m.len().min(f.bytes)).unwrap_or(0)
            }
        })
        .sum();
    update_view(|v| {
        v.total = total;
        v.done = base;
    });
    let started = std::time::Instant::now();
    let mut archives = Vec::new();
    let mut before = 0u64;
    for f in fetches {
        archives.push(fetch_one(&client, f, &downloads, before, started, base).await?);
        before += f.bytes;
    }

    update_view(|v| {
        v.phase = "Unpacking".to_string();
        v.speed = 0;
    });
    let root_owned = root.to_path_buf();
    let fetches_owned = fetches.to_vec();
    let module_owned = module_file.to_string();
    tokio::task::spawn_blocking(move || place_pack(&root_owned, &fetches_owned, &archives, &module_owned))
        .await
        .map_err(|e| format!("unpack task: {e}"))?
}

fn place_pack(root: &Path, fetches: &[Fetch], archives: &[PathBuf], module_file: &str) -> Result<InstalledPack, String> {
    let staging = root.join(STAGING);
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging).map_err(|e| io("Could not create the staging folder", &e))?;
    let result = (|| {
        for (f, archive) in fetches.iter().zip(archives) {
            if CANCEL.load(Ordering::SeqCst) {
                return Err(CANCELLED.to_string());
            }
            unpack(f, archive, &staging)?;
        }
        let names: Vec<&String> = fetches.iter().flat_map(|f| f.files.iter().map(|(_, n)| n)).collect();
        if !names.iter().any(|n| n.as_str() == module_file) {
            return Err(format!("The pack has no {module_file}."));
        }
        let mut files = Vec::new();
        for name in names {
            let path = staging.join(name);
            let bytes = std::fs::metadata(&path).map_err(|e| io("Could not read the unpacked file", &e))?.len();
            let sha256 = sha256_file(&path).map_err(|e| io("Could not read the unpacked file", &e))?;
            files.push(MarkerFile { name: name.clone(), bytes, sha256 });
        }
        let marker = Marker {
            llama_commit: pin::CUDA_PACK_LLAMA_COMMIT.to_string(),
            cuda_version: pin::CUDA_VERSION.to_string(),
            module: module_file.to_string(),
            files,
        };
        std::fs::write(staging.join(MARKER), serde_json::to_string_pretty(&marker).unwrap_or_default())
            .map_err(|e| io("Could not write the pack marker", &e))?;
        let target = root.join(pin::pack_folder_name());
        if target.exists() {
            std::fs::remove_dir_all(&target).map_err(|e| io("Could not replace the old CUDA pack (is the chat model still loaded on CUDA?)", &e))?;
        }
        std::fs::rename(&staging, &target).map_err(|e| io("Could not move the CUDA pack into place", &e))?;
        Ok(InstalledPack { module: target.join(module_file), dir: target })
    })();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&staging);
        return result;
    }
    // Only what the pack needs stays: the archives, and any pack of another
    // engine build, go.
    let keep = pin::pack_folder_name();
    if let Ok(entries) = std::fs::read_dir(root) {
        for e in entries.flatten() {
            if e.file_name().to_string_lossy() != keep {
                let p = e.path();
                let _ = if p.is_dir() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
            }
        }
    }
    result
}

/// Remove the pack, its downloads and its staging folder.
pub fn remove_in(root: &Path) -> Result<(), String> {
    if !root.exists() {
        return Ok(());
    }
    std::fs::remove_dir_all(root).map_err(|e| {
        io("Could not remove the CUDA pack. Unload the chat model first if it runs on CUDA", &e)
    })
}

// ── The commands ────────────────────────────────────────────────────────

/// Everything the panel in Settings shows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CudaPackStatus {
    /// This platform has a pack at all (Windows or Linux on x86_64).
    pub supported: bool,
    /// The module is pinned in this build, so the pack can be downloaded.
    pub available: bool,
    pub installed: bool,
    pub mode: EngineGpuBackend,
    pub cuda_version: String,
    /// The day NVIDIA published that CUDA release.
    pub cuda_published: String,
    pub llama_commit: String,
    pub download_bytes: u64,
    pub nvidia_source: String,
    pub module_source: Option<String>,
    pub license_url: String,
    pub min_driver: u32,
    pub cards: Vec<NvidiaCard>,
    /// One sentence per NVIDIA card that cannot use this CUDA.
    pub fit_notes: Vec<String>,
    pub install: InstallView,
    /// What the engine that came up last runs on.
    pub running_on: Option<Backend>,
    pub note: Option<String>,
}

fn status_now() -> CudaPackStatus {
    let pin = pin::pack_for(std::env::consts::OS, std::env::consts::ARCH);
    let cards = if pin.is_some() { nvidia_cards() } else { Vec::new() };
    let last = last_started();
    CudaPackStatus {
        supported: pin.is_some(),
        available: pin.is_some_and(|p| p.module.is_some()),
        installed: installed_pack().is_some(),
        mode: backend_mode(),
        cuda_version: pin::CUDA_VERSION.to_string(),
        cuda_published: pin::CUDA_PUBLISHED.to_string(),
        llama_commit: pin::CUDA_PACK_LLAMA_COMMIT.to_string(),
        download_bytes: pin.map(pin::download_bytes).unwrap_or(0),
        nvidia_source: pin::CUDA_MANIFEST_URL.to_string(),
        module_source: pin.and_then(|p| p.module.as_ref()).map(|m| m.url.to_string()),
        license_url: pin::NVIDIA_LICENSE_URL.to_string(),
        min_driver: pin::CUDA_MIN_DRIVER_MAJOR,
        fit_notes: cards.iter().filter_map(fit_sentence).collect(),
        cards,
        install: install_view(),
        running_on: last.as_ref().map(|(b, _)| *b),
        note: last.and_then(|(_, n)| n).or_else(session_failure),
    }
}

#[tauri::command]
pub async fn engine_cuda_status() -> Result<CudaPackStatus, String> {
    tokio::task::spawn_blocking(status_now).await.map_err(|e| format!("engine_cuda_status task: {e}"))
}

#[tauri::command]
pub async fn engine_cuda_set_mode(mode: EngineGpuBackend) -> Result<(), String> {
    tokio::task::spawn_blocking(move || set_backend_mode(mode)).await.map_err(|e| format!("engine_cuda_set_mode task: {e}"))
}

/// Download and install the pack. Answers when it is done; the tray and the
/// panel follow it through `engine_cuda_status` / `install_jobs`.
#[tauri::command]
pub async fn engine_cuda_install() -> Result<(), String> {
    let pin = pin::pack_for(std::env::consts::OS, std::env::consts::ARCH).ok_or("The CUDA pack is only for Windows and Linux on x86_64.")?;
    let archives = pin::archives(pin).ok_or("The CUDA pack is not available in this build.")?;
    {
        let mut v = INSTALL.lock().unwrap_or_else(|e| e.into_inner());
        if v.running {
            return Err("The CUDA pack is already downloading.".to_string());
        }
        *v = InstallView { running: true, phase: "Starting".to_string(), ..InstallView::default() };
    }
    CANCEL.store(false, Ordering::SeqCst);
    let fetches: Vec<Fetch> = archives.into_iter().map(Fetch::from).collect();
    let result = install_into(&pack_root(), &fetches, pin.module_file).await;
    forget_session();
    update_view(|v| {
        v.running = false;
        v.cancelling = false;
        v.speed = 0;
        match &result {
            Ok(_) => {
                v.phase = "Installed".to_string();
                v.error = None;
            }
            Err(e) => {
                v.phase = String::new();
                v.error = Some(e.clone());
            }
        }
    });
    match &result {
        Ok(p) => tracing::info!(target: "engine", dir = %p.dir.display(), "CUDA pack installed"),
        Err(e) => tracing::warn!(target: "engine", error = %e, "CUDA pack not installed"),
    }
    result.map(|_| ())
}

#[tauri::command]
pub async fn engine_cuda_remove() -> Result<(), String> {
    if install_view().running {
        return Err("Stop the download first.".to_string());
    }
    let r = tokio::task::spawn_blocking(|| remove_in(&pack_root())).await.map_err(|e| format!("engine_cuda_remove task: {e}"))?;
    forget_session();
    update_view(|v| *v = InstallView::default());
    r
}

#[cfg(test)]
mod tests {
    use super::super::gpu_roles::{GpuRef, LlamaDevice};
    use super::*;

    fn dev(id: &str, name: &str) -> LlamaDevice {
        LlamaDevice { id: id.into(), description: name.into(), total_mib: 12288, free_mib: 11000 }
    }

    fn card(index: u32, name: &str, driver: &str, cap: &str) -> NvidiaCard {
        parse_nvidia_cards(&format!("{index}, {name}, {driver}, {cap}")).remove(0)
    }

    fn input<'a>(mode: EngineGpuBackend, nvidia: &'a [NvidiaCard], devices: &'a [LlamaDevice]) -> DecideInput<'a> {
        DecideInput { mode, installed: true, failed: None, chat_card: None, nvidia, devices }
    }

    const RTX: &str = "NVIDIA GeForce RTX 3060";

    #[test]
    fn nvidia_smi_lines_are_read_with_driver_and_compute() {
        let cards = parse_nvidia_cards("0, NVIDIA GeForce RTX 3060, 591.44, 8.6\n1, NVIDIA GeForce GTX 1080, 566.03, 6.1\nbroken\n2, Tesla, 470.1, [N/A]\n");
        assert_eq!(cards.len(), 3);
        assert_eq!(cards[0].compute_cap, Some((8, 6)));
        assert_eq!(cards[0].compute.as_deref(), Some("8.6"));
        assert_eq!(cards[1].driver, "566.03");
        assert_eq!(cards[2].compute_cap, None);
    }

    #[test]
    fn the_driver_floor_depends_on_whether_the_card_runs_finished_code() {
        // RTX 30/40/50 have finished code in the module: 580 is enough.
        assert_eq!(card_fit(&card(0, RTX, "580.88", "8.6")), Fit::Ok);
        assert_eq!(card_fit(&card(0, "RTX 5090", "580.10", "12.0")), Fit::Ok);
        assert_eq!(card_fit(&card(0, RTX, "576.02", "8.6")), Fit::DriverTooOld { have: "576.02".into(), need: 580 });
        // RTX 20 runs on PTX, which only a 13.5 driver (R620) can compile.
        assert_eq!(card_fit(&card(0, "RTX 2080", "590.10", "7.5")), Fit::DriverTooOld { have: "590.10".into(), need: 620 });
        assert_eq!(card_fit(&card(0, "RTX 2080", "620.01", "7.5")), Fit::Ok);
        // Pascal is gone in CUDA 13.
        assert_eq!(card_fit(&card(0, "GTX 1080", "620.01", "6.1")), Fit::CardTooOld { compute: "6.1".into() });
        assert_eq!(card_fit(&card(0, "Old", "470.1", "[N/A]")), Fit::DriverTooOld { have: "470.1".into(), need: 580 });
        assert_eq!(card_fit(&card(0, "Odd", "x", "8.6")), Fit::Unknown);
        let s = fit_sentence(&card(0, RTX, "551.61", "8.6")).unwrap();
        assert!(s.contains("551.61") && s.contains("580") && s.contains("too old"), "{s}");
        assert!(fit_sentence(&card(0, RTX, "591.44", "8.6")).is_none());
    }

    #[test]
    fn without_the_pack_nothing_changes_for_anyone() {
        let nv = [card(0, RTX, "591.44", "8.6")];
        let devs = [dev("Vulkan0", RTX)];
        let mut i = input(EngineGpuBackend::Auto, &nv, &devs);
        i.installed = false;
        assert_eq!(decide(&i), Choice::Vulkan { note: None });
        i.mode = EngineGpuBackend::Cuda;
        assert!(matches!(decide(&i), Choice::Vulkan { note: Some(n) } if n.contains("not installed")));
        i.mode = EngineGpuBackend::Vulkan;
        i.installed = true;
        assert_eq!(decide(&i), Choice::Vulkan { note: None });
    }

    #[test]
    fn auto_runs_one_nvidia_card_on_cuda_and_names_the_device() {
        let nv = [card(0, RTX, "591.44", "8.6")];
        let devs = [dev("Vulkan0", RTX), dev("CUDA0", RTX)];
        assert_eq!(decide(&input(EngineGpuBackend::Auto, &nv, &devs)), Choice::Cuda { devices: vec!["CUDA0".into()] });
    }

    #[test]
    fn auto_keeps_vulkan_when_vulkan_would_use_a_card_cuda_cannot() {
        let nv = [card(0, RTX, "591.44", "8.6")];
        let devs = [dev("Vulkan0", RTX), dev("Vulkan1", "AMD Radeon RX 7900 XTX"), dev("CUDA0", RTX)];
        assert_eq!(decide(&input(EngineGpuBackend::Auto, &nv, &devs)), Choice::Vulkan { note: None });
        // Asked for CUDA, the NVIDIA card alone is what the user wants.
        assert_eq!(decide(&input(EngineGpuBackend::Cuda, &nv, &devs)), Choice::Cuda { devices: vec!["CUDA0".into()] });
    }

    #[test]
    fn two_nvidia_cards_without_a_pick_both_go_to_cuda() {
        let nv = [card(0, RTX, "591.44", "8.6"), card(1, "NVIDIA GeForce RTX 4090", "591.44", "8.9")];
        let devs = [dev("Vulkan0", RTX), dev("Vulkan1", "NVIDIA GeForce RTX 4090"), dev("CUDA0", RTX), dev("CUDA1", "NVIDIA GeForce RTX 4090")];
        assert_eq!(decide(&input(EngineGpuBackend::Auto, &nv, &devs)), Choice::Cuda { devices: vec!["CUDA0".into(), "CUDA1".into()] });
    }

    #[test]
    fn the_chat_card_is_found_among_the_cuda_devices_only() {
        // Vulkan1 and CUDA0 carry the same name; the twin logic of
        // pick_llama_device must only see the CUDA ones.
        let nv = [card(0, RTX, "591.44", "8.6"), card(1, "NVIDIA GeForce RTX 4090", "591.44", "8.9")];
        let devs = [dev("Vulkan0", "NVIDIA GeForce RTX 4090"), dev("Vulkan1", RTX), dev("CUDA0", RTX), dev("CUDA1", "NVIDIA GeForce RTX 4090")];
        let chat = GpuRef { vendor: "nvidia".into(), index: 1, name: "NVIDIA GeForce RTX 4090".into() };
        let mut i = input(EngineGpuBackend::Auto, &nv, &devs);
        i.chat_card = Some(&chat);
        assert_eq!(decide(&i), Choice::Cuda { devices: vec!["CUDA1".into()] });
        let amd = GpuRef { vendor: "amd".into(), index: 0, name: "AMD Radeon RX 7900 XTX".into() };
        i.chat_card = Some(&amd);
        assert_eq!(decide(&i), Choice::Vulkan { note: None });
        i.mode = EngineGpuBackend::Cuda;
        assert!(matches!(decide(&i), Choice::Vulkan { note: Some(n) } if n.contains("not an NVIDIA card")));
    }

    #[test]
    fn two_identical_cards_keep_their_order() {
        let nv = [card(0, RTX, "591.44", "8.6"), card(1, RTX, "591.44", "8.6")];
        let devs = [dev("Vulkan0", RTX), dev("Vulkan1", RTX), dev("CUDA0", RTX), dev("CUDA1", RTX)];
        let second = GpuRef { vendor: "nvidia".into(), index: 1, name: RTX.into() };
        let mut i = input(EngineGpuBackend::Auto, &nv, &devs);
        i.chat_card = Some(&second);
        assert_eq!(decide(&i), Choice::Cuda { devices: vec!["CUDA1".into()] });
    }

    #[test]
    fn a_too_old_driver_keeps_vulkan_and_says_so_when_cuda_was_asked_for() {
        let nv = [card(0, RTX, "551.61", "8.6")];
        let devs = [dev("Vulkan0", RTX), dev("CUDA0", RTX)];
        assert_eq!(decide(&input(EngineGpuBackend::Auto, &nv, &devs)), Choice::Vulkan { note: None });
        match decide(&input(EngineGpuBackend::Cuda, &nv, &devs)) {
            Choice::Vulkan { note: Some(n) } => assert!(n.contains("too old") && n.contains("580"), "{n}"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_module_that_did_not_load_lists_no_cuda_device_and_keeps_vulkan() {
        let nv = [card(0, RTX, "591.44", "8.6")];
        let devs = [dev("Vulkan0", RTX)];
        assert_eq!(decide(&input(EngineGpuBackend::Auto, &nv, &devs)), Choice::Vulkan { note: None });
        assert!(matches!(decide(&input(EngineGpuBackend::Cuda, &nv, &devs)), Choice::Vulkan { note: Some(_) }));
    }

    #[test]
    fn a_failure_this_session_keeps_vulkan_with_its_reason_in_both_modes() {
        let nv = [card(0, RTX, "591.44", "8.6")];
        let devs = [dev("Vulkan0", RTX), dev("CUDA0", RTX)];
        for mode in [EngineGpuBackend::Auto, EngineGpuBackend::Cuda] {
            let mut i = input(mode, &nv, &devs);
            i.failed = Some("boom");
            assert_eq!(decide(&i), Choice::Vulkan { note: Some("boom".into()) });
        }
        let n = failure_note("ggml_cuda_init: failed\nCUDA error: no kernel image is available\n\n");
        assert!(n.contains("no kernel image") && n.contains("Vulkan"), "{n}");
        assert!(failure_note("").contains("Vulkan"));
    }

    #[test]
    fn the_setting_is_read_from_config_and_defaults_to_auto() {
        assert_eq!(backend_from_config(&serde_json::json!({})), EngineGpuBackend::Auto);
        assert_eq!(backend_from_config(&serde_json::json!({"engine_gpu_backend": "cuda"})), EngineGpuBackend::Cuda);
        assert_eq!(backend_from_config(&serde_json::json!({"engine_gpu_backend": "vulkan"})), EngineGpuBackend::Vulkan);
        assert_eq!(backend_from_config(&serde_json::json!({"engine_gpu_backend": "rocm"})), EngineGpuBackend::Auto);
    }

    #[test]
    fn the_launch_names_the_module_and_puts_the_pack_first_in_the_search() {
        let launch = CudaLaunch { dir: PathBuf::from("/pack"), module: PathBuf::from("/pack/libggml-cuda.so"), devices: vec!["CUDA0".into()] };
        let var = if cfg!(windows) { "PATH" } else { "LD_LIBRARY_PATH" };
        let mut cmd = std::process::Command::new("x");
        cmd.env(var, std::env::join_paths([PathBuf::from("/resources")]).unwrap());
        apply_launch(&mut cmd, &launch);
        let envs: std::collections::HashMap<String, String> = cmd
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_string_lossy().into_owned(), v?.to_string_lossy().into_owned())))
            .collect();
        assert_eq!(envs["GGML_BACKEND_PATH"], "/pack/libggml-cuda.so");
        let parts: Vec<PathBuf> = std::env::split_paths(&envs[var]).collect();
        assert_eq!(parts, vec![PathBuf::from("/pack"), PathBuf::from("/resources")]);
    }

    // ── The installer against a local server ───────────────────────────

    /// A small HTTP server on 127.0.0.1 that serves `files` and honours one
    /// `Range: bytes=N-`. `cut` ends the body after that many bytes once.
    struct TestServer {
        base: String,
        hits: std::sync::Arc<Mutex<Vec<String>>>,
    }

    fn serve(files: Vec<(String, Vec<u8>)>, cut_first: Option<usize>) -> TestServer {
        use std::io::BufRead;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hits = std::sync::Arc::new(Mutex::new(Vec::new()));
        let log = hits.clone();
        let cut = std::sync::Arc::new(Mutex::new(cut_first));
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                if reader.read_line(&mut first).is_err() {
                    continue;
                }
                let path = first.split_whitespace().nth(1).unwrap_or("/").to_string();
                let mut range: Option<usize> = None;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("range: bytes=") {
                        range = v.trim().trim_end_matches('-').parse().ok();
                    }
                }
                log.lock().unwrap().push(format!("{path} {}", range.map(|r| r.to_string()).unwrap_or_default()));
                let mut out = stream;
                let Some((_, body)) = files.iter().find(|(p, _)| *p == path) else {
                    let _ = out.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    continue;
                };
                let from = range.unwrap_or(0).min(body.len());
                let mut slice = &body[from..];
                let head = if range.is_some() {
                    format!("HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {from}-{}/{}\r\nConnection: close\r\n\r\n", slice.len(), body.len() - 1, body.len())
                } else {
                    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", slice.len())
                };
                let _ = out.write_all(head.as_bytes());
                if let Some(n) = cut.lock().unwrap().take() {
                    slice = &slice[..n.min(slice.len())];
                }
                let _ = out.write_all(slice);
            }
        });
        TestServer { base, hits }
    }

    fn sha_hex(b: &[u8]) -> String {
        Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
    }

    fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            for (name, data) in entries {
                w.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
                w.write_all(data).unwrap();
            }
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    fn fetch(server: &TestServer, path: &str, body: &[u8], kind: ArchiveKind, files: &[(&str, &str)]) -> Fetch {
        Fetch {
            label: path.trim_start_matches('/').to_string(),
            url: format!("{}{path}", server.base),
            bytes: body.len() as u64,
            sha256: sha_hex(body),
            kind,
            files: files.iter().map(|(m, n)| (m.to_string(), n.to_string())).collect(),
        }
    }

    /// The installer's statics are shared; the tests that use them run one
    /// at a time.
    static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn test_pin() -> &'static PackPin {
        // The marker check reads names from a pin; the real Linux pin's names
        // are what the test archives carry.
        &pin::PACK_LINUX_X64
    }

    type TestArchive = (String, Vec<u8>, ArchiveKind, Vec<(&'static str, &'static str)>);

    fn linux_pack_archives() -> Vec<TestArchive> {
        let runtime = zip_of(&[
            ("rt/lib/libcudart.so.13.5.37", b"cudart bytes"),
            ("rt/LICENSE", b"license"),
        ]);
        let blas = zip_of(&[
            ("blas/lib/libcublas.so.13.10.0.20", b"cublas bytes"),
            ("blas/lib/libcublasLt.so.13.10.0.20", &[7u8; 300_000]),
        ]);
        let module = zip_of(&[("libggml-cuda.so", b"module bytes")]);
        vec![
            ("/rt.zip".into(), runtime, ArchiveKind::Zip, vec![("rt/lib/libcudart.so.13.5.37", "libcudart.so.13")]),
            ("/blas.zip".into(), blas, ArchiveKind::Zip, vec![("blas/lib/libcublas.so.13.10.0.20", "libcublas.so.13"), ("blas/lib/libcublasLt.so.13.10.0.20", "libcublasLt.so.13")]),
            ("/module.zip".into(), module, ArchiveKind::Zip, vec![("libggml-cuda.so", "libggml-cuda.so")]),
        ]
    }

    #[tokio::test]
    async fn the_pack_is_downloaded_checked_unpacked_and_moved_into_place() {
        let _g = SERIAL.lock().await;
        CANCEL.store(false, Ordering::SeqCst);
        let archives = linux_pack_archives();
        let server = serve(archives.iter().map(|(p, b, _, _)| (p.clone(), b.clone())).collect(), None);
        let fetches: Vec<Fetch> = archives.iter().map(|(p, b, k, f)| fetch(&server, p, b, *k, f)).collect();
        let root = tempfile::tempdir().unwrap();
        let pack = install_into(root.path(), &fetches, "libggml-cuda.so").await.expect("installs");
        assert_eq!(pack.dir, root.path().join(pin::pack_folder_name()));
        assert_eq!(std::fs::read(pack.dir.join("libcudart.so.13")).unwrap(), b"cudart bytes");
        assert_eq!(std::fs::read(pack.dir.join("libggml-cuda.so")).unwrap(), b"module bytes");
        assert!(!pack.dir.join("LICENSE").exists(), "only the pinned files are kept");
        // Nothing but the pack is left: no archives, no staging.
        let left: Vec<String> = std::fs::read_dir(root.path()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(left, vec![pin::pack_folder_name()]);
        assert_eq!(installed_pack_in(root.path(), test_pin()), Some(pack.clone()));
        // A file that lost bytes is no longer an installed pack.
        std::fs::write(pack.dir.join("libcublas.so.13"), b"x").unwrap();
        assert_eq!(installed_pack_in(root.path(), test_pin()), None);
        remove_in(root.path()).unwrap();
        assert!(!root.path().exists());
        assert_eq!(install_view().done, install_view().total);
    }

    #[tokio::test]
    async fn a_download_that_stops_halfway_continues_where_it_stopped() {
        let _g = SERIAL.lock().await;
        CANCEL.store(false, Ordering::SeqCst);
        let body = zip_of(&[("libggml-cuda.so", &[9u8; 200_000])]);
        // Deflate packs the zeros small; the cut must fall inside the body.
        let cut = body.len() / 2;
        let server = serve(vec![("/module.zip".into(), body.clone())], Some(cut));
        let f = fetch(&server, "/module.zip", &body, ArchiveKind::Zip, &[("libggml-cuda.so", "libggml-cuda.so")]);
        let root = tempfile::tempdir().unwrap();
        // The server closes the line in the middle of the body.
        let first = install_into(root.path(), std::slice::from_ref(&f), "libggml-cuda.so").await;
        assert!(first.is_err());
        let part = root.path().join(DOWNLOADS).join(format!("{}.part", download_name(&f)));
        assert_eq!(std::fs::metadata(&part).unwrap().len(), cut as u64);
        install_into(root.path(), &[f], "libggml-cuda.so").await.expect("continues");
        let hits = server.hits.lock().unwrap().clone();
        assert_eq!(hits, vec!["/module.zip ".to_string(), format!("/module.zip {cut}")], "the second request asks for the rest only");
    }

    #[tokio::test]
    async fn a_file_that_does_not_match_its_pin_is_never_unpacked() {
        let _g = SERIAL.lock().await;
        CANCEL.store(false, Ordering::SeqCst);
        let body = zip_of(&[("libggml-cuda.so", b"evil")]);
        let server = serve(vec![("/module.zip".into(), body.clone())], None);
        let mut f = fetch(&server, "/module.zip", &body, ArchiveKind::Zip, &[("libggml-cuda.so", "libggml-cuda.so")]);
        f.sha256 = "0".repeat(64);
        let root = tempfile::tempdir().unwrap();
        let err = install_into(root.path(), std::slice::from_ref(&f), "libggml-cuda.so").await.unwrap_err();
        assert!(err.contains("did not match"), "{err}");
        assert!(!root.path().join(pin::pack_folder_name()).exists());
        assert!(!root.path().join(DOWNLOADS).join(format!("{}.part", download_name(&f))).exists(), "the wrong file is gone");
        // A larger file than pinned is cut off, not kept.
        let mut small = fetch(&server, "/module.zip", &body, ArchiveKind::Zip, &[("libggml-cuda.so", "libggml-cuda.so")]);
        small.bytes -= 1;
        let err = install_into(root.path(), &[small], "libggml-cuda.so").await.unwrap_err();
        assert!(err.contains("larger than the pinned"), "{err}");
    }

    #[tokio::test]
    async fn a_stop_keeps_what_arrived_and_installs_nothing() {
        let _g = SERIAL.lock().await;
        let body = zip_of(&[("libggml-cuda.so", b"m")]);
        let server = serve(vec![("/module.zip".into(), body.clone())], None);
        let f = fetch(&server, "/module.zip", &body, ArchiveKind::Zip, &[("libggml-cuda.so", "libggml-cuda.so")]);
        let root = tempfile::tempdir().unwrap();
        CANCEL.store(true, Ordering::SeqCst);
        let err = install_into(root.path(), &[f], "libggml-cuda.so").await.unwrap_err();
        CANCEL.store(false, Ordering::SeqCst);
        assert_eq!(err, CANCELLED);
        assert!(!root.path().join(pin::pack_folder_name()).exists());
    }

    /// The real NVIDIA archives through the real installer, with the real
    /// pins, from a local server. Needs the four archives in the folder named
    /// by LU_CUDA_REAL_ARCHIVES (downloaded from NVIDIA by hand); the module is
    /// a stand-in. `cargo test --lib engine_cuda -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn the_real_nvidia_archives_install_with_the_real_pins() {
        let _g = SERIAL.lock().await;
        CANCEL.store(false, Ordering::SeqCst);
        let dir = PathBuf::from(std::env::var("LU_CUDA_REAL_ARCHIVES").expect("LU_CUDA_REAL_ARCHIVES"));
        for pin in [&pin::PACK_WINDOWS_X64, &pin::PACK_LINUX_X64] {
            let module = zip_of(&[(pin.module_file, b"stand-in module")]);
            let mut files: Vec<(String, Vec<u8>)> = vec![("/module.zip".into(), module.clone())];
            let mut fetches = Vec::new();
            for a in pin.nvidia {
                let name = a.url.rsplit('/').next().unwrap();
                files.push((format!("/{name}"), std::fs::read(dir.join(name)).expect(name)));
            }
            let server = serve(files, None);
            for a in pin.nvidia {
                let mut f = Fetch::from(a);
                f.url = format!("{}/{}", server.base, a.url.rsplit('/').next().unwrap());
                fetches.push(f);
            }
            fetches.push(fetch(&server, "/module.zip", &module, ArchiveKind::Zip, &[(pin.module_file, pin.module_file)]));
            let root = tempfile::tempdir().unwrap();
            let pack = install_into(root.path(), &fetches, pin.module_file).await.expect("installs");
            let marker: Marker = serde_json::from_str(&std::fs::read_to_string(pack.dir.join(MARKER)).unwrap()).unwrap();
            for f in &marker.files {
                eprintln!("{} {} {} {}", pin.platform, f.name, f.bytes, f.sha256);
            }
            assert_eq!(installed_pack_in(root.path(), pin), Some(pack));
        }
    }

    #[tokio::test]
    async fn a_tar_xz_archive_is_unpacked_with_the_system_tar_and_links_are_refused() {
        let _g = SERIAL.lock().await;
        CANCEL.store(false, Ordering::SeqCst);
        // Build a real .tar.xz with the system tar, the way NVIDIA's look:
        // the soname is a link to the real file, LU takes the real file.
        let src = tempfile::tempdir().unwrap();
        let lib = src.path().join("cuda_cudart-linux-x86_64-13.5.37-archive").join("lib");
        std::fs::create_dir_all(&lib).unwrap();
        std::fs::write(lib.join("libcudart.so.13.5.37"), b"real cudart").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("libcudart.so.13.5.37", lib.join("libcudart.so.13")).unwrap();
        let tar = src.path().join("rt.tar.xz");
        let ok = std::process::Command::new("tar")
            .arg("-cJf")
            .arg(&tar)
            .arg("-C")
            .arg(src.path())
            .arg("cuda_cudart-linux-x86_64-13.5.37-archive")
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !ok {
            eprintln!("no tar with xz here, skipped");
            return;
        }
        let body = std::fs::read(&tar).unwrap();
        let module = zip_of(&[("libggml-cuda.so", b"module")]);
        let server = serve(vec![("/rt.tar.xz".into(), body.clone()), ("/module.zip".into(), module.clone())], None);
        let fetches = vec![
            fetch(&server, "/rt.tar.xz", &body, ArchiveKind::TarXz, &[("cuda_cudart-linux-x86_64-13.5.37-archive/lib/libcudart.so.13.5.37", "libcudart.so.13")]),
            fetch(&server, "/module.zip", &module, ArchiveKind::Zip, &[("libggml-cuda.so", "libggml-cuda.so")]),
        ];
        let root = tempfile::tempdir().unwrap();
        let pack = install_into(root.path(), &fetches, "libggml-cuda.so").await.expect("installs");
        assert_eq!(std::fs::read(pack.dir.join("libcudart.so.13")).unwrap(), b"real cudart");
        assert!(!std::fs::symlink_metadata(pack.dir.join("libcudart.so.13")).unwrap().file_type().is_symlink());
        #[cfg(unix)]
        {
            // Pinning the link instead of the file is refused.
            let link = vec![fetch(&server, "/rt.tar.xz", &body, ArchiveKind::TarXz, &[("cuda_cudart-linux-x86_64-13.5.37-archive/lib/libcudart.so.13", "libcudart.so.13")])];
            let root2 = tempfile::tempdir().unwrap();
            let dl = tempfile::tempdir().unwrap();
            let archive = dl.path().join("rt.tar.xz");
            std::fs::write(&archive, &body).unwrap();
            let err = place_pack(root2.path(), &link, &[archive], "libcudart.so.13").unwrap_err();
            assert!(err.contains("not a plain file"), "{err}");
        }
    }
}
