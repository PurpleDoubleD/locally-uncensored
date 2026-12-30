//! Which of its CPU builds the LU Engine runs on this computer (GH #282).
//!
//! The Windows and Linux engine ships one CPU build per instruction level and
//! loads the best one the processor offers. On a computer that cannot run that
//! one the engine dies on an illegal instruction. LU then takes the next
//! simpler build: without AVX-512, then without AVX at all (`CpuCap` in
//! engine.rs, read by patch 0005). This file holds what LU learned that way:
//!
//! - the level in force, for the chat engine, the embeddings server and every
//!   other run of the engine binary,
//! - the file that keeps it over a restart of LU, next to `engine-memory.json`.
//!   It counts for this processor and this engine version only: a new engine or
//!   another processor starts from the best build again,
//! - the sentence for the person.
//!
//! It only ever goes down, one level per fault, and ends at the baseline, so a
//! computer on which nothing runs gets three starts and then the message.

use super::engine::{is_illegal_instruction_exit, is_sigill, CpuCap, StartFailure};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::SeqCst};
use std::time::Duration;

/// What the person reads after LU changed the build, on the LU Engine line.
pub(crate) const SIMPLER_BUILD_NOTE: &str = "The fastest processor build of the LU Engine crashed on this computer, so LU uses a simpler one from now on. Models that run on the processor can be a little slower.";

#[derive(serde::Serialize, serde::Deserialize)]
struct Remembered {
    cap: String,
    cpu: String,
    engine: String,
}

/// The level in force and what is kept of it.
pub(crate) struct CpuBuilds {
    level: AtomicU8,
    /// A fault lowered the level since LU started.
    learned: AtomicBool,
    /// And a start came up with it.
    proven: AtomicBool,
    file: Option<PathBuf>,
    cpu: String,
    engine: String,
}

impl CpuBuilds {
    /// `measured` is what the system says before anything ran; a level from
    /// the file can only make it lower.
    pub(crate) fn open(measured: CpuCap, file: Option<PathBuf>, cpu: &str, engine: &str) -> Self {
        let kept = file
            .as_deref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|t| serde_json::from_str::<Remembered>(&t).ok())
            .filter(|r| r.cpu == cpu && r.engine == engine)
            .and_then(|r| CpuCap::from_env_value(&r.cap));
        if let Some(cap) = kept {
            tracing::info!(target: "engine", cap = ?cap, "the LU Engine crashed with a faster CPU build here before, starting with the simpler one");
        }
        CpuBuilds {
            level: AtomicU8::new(kept.map_or(measured, |k| k.min(measured)) as u8),
            learned: AtomicBool::new(false),
            proven: AtomicBool::new(false),
            file,
            cpu: cpu.to_string(),
            engine: engine.to_string(),
        }
    }

    pub(crate) fn current(&self) -> CpuCap {
        CpuCap::from_u8(self.level.load(SeqCst))
    }

    /// A process that ran with `used` died on an illegal instruction: the level
    /// for the next one, none when there is nothing simpler. Reported twice for
    /// one death (by the start and by the watch), it still goes down once.
    pub(crate) fn step_down(&self, used: CpuCap) -> Option<CpuCap> {
        let Some(lower) = used.lower() else {
            // The baseline has nothing a 64 bit processor could lack, so the
            // CPU build is not what is wrong here. Nothing to remember.
            if let Some(file) = &self.file {
                let _ = std::fs::remove_file(file);
            }
            return None;
        };
        self.level.fetch_min(lower as u8, SeqCst);
        self.learned.store(true, SeqCst);
        Some(self.current())
    }

    /// A start with `used` came up. A level learned from a fault is kept now
    /// and not before: a level nothing ran with is no answer.
    pub(crate) fn came_up(&self, used: CpuCap) {
        if !self.learned.load(SeqCst) || used != self.current() {
            return;
        }
        self.proven.store(true, SeqCst);
        let (Some(file), Some(cap)) = (&self.file, used.env_value()) else { return };
        let kept = Remembered { cap: cap.to_string(), cpu: self.cpu.clone(), engine: self.engine.clone() };
        let written = serde_json::to_string_pretty(&kept).map_err(std::io::Error::other).and_then(|t| std::fs::write(file, t));
        if let Err(e) = written {
            tracing::warn!(target: "engine", reason = %crate::os_error::english(&e), "the simpler CPU build could not be remembered, the next start of LU finds it again");
        }
    }

    /// The sentence, from the start that came up until LU is closed.
    pub(crate) fn note(&self) -> Option<&'static str> {
        self.proven.load(SeqCst).then_some(SIMPLER_BUILD_NOTE)
    }
}

/// Died on an illegal instruction, on Windows or on Linux.
pub(crate) fn is_illegal_instruction(code: Option<i32>, signal: Option<i32>) -> bool {
    is_illegal_instruction_exit(code) || is_sigill(signal)
}

/// Run one start of the engine, and after an illegal instruction run it again
/// with the next simpler CPU build. `has_builds` is false where the engine is
/// one single build (a Mac) or its folder holds nothing to choose from; then
/// this is the one start it always was. Every other failure, and a stop by the
/// person, ends it at once.
pub(crate) fn with_simpler_builds<T>(
    builds: &CpuBuilds,
    has_builds: bool,
    stopped: impl Fn() -> bool,
    mut start: impl FnMut() -> Result<T, StartFailure>,
) -> Result<T, StartFailure> {
    loop {
        let used = builds.current();
        let result = start();
        if !has_builds {
            return result;
        }
        match &result {
            Ok(_) => {
                builds.came_up(used);
                return result;
            }
            Err(f) if f.died && is_illegal_instruction(f.exit_code, f.signal) && !stopped() => {
                // `next` is below `used` every time, so this ends.
                let Some(next) = builds.step_down(used) else { return result };
                tracing::warn!(
                    target: "engine",
                    crashed = ?used,
                    next = ?next,
                    exit_code = f.exit_code.unwrap_or_default(),
                    signal = f.signal.unwrap_or_default(),
                    "the LU Engine died on an illegal instruction, starting it again with a simpler CPU build"
                );
                std::thread::sleep(Duration::from_millis(500));
            }
            Err(_) => return result,
        }
    }
}

/// The processor's own name, so a level learned on one computer does not
/// follow a copied profile to another.
pub(crate) fn processor_name() -> String {
    #[cfg(target_arch = "x86_64")]
    {
        use std::arch::x86_64::__cpuid;
        #[allow(unused_unsafe)]
        let bytes: Vec<u8> = unsafe {
            if __cpuid(0x8000_0000).eax < 0x8000_0004 {
                return "unknown".into();
            }
            (0x8000_0002u32..=0x8000_0004)
                .flat_map(|leaf| {
                    let r = __cpuid(leaf);
                    [r.eax, r.ebx, r.ecx, r.edx]
                })
                .flat_map(u32::to_le_bytes)
                .collect()
        };
        String::from_utf8_lossy(&bytes).trim_matches(['\0', ' ']).to_string()
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        std::env::consts::ARCH.to_string()
    }
}
