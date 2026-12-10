//! Making room on the graphics card: one way for every run (3.1.4).
//!
//! Four programs can hold graphics memory on a machine LU runs on: the LU
//! Engine (with its embedding helper and dictation), ComfyUI, Ollama and LM
//! Studio. Before 3.1.4 each kind of run freed the others in its own way: the
//! engine start asked ComfyUI and Ollama and forgot LM Studio, a render made
//! two calls from the frontend, and none of them waited until the memory they
//! had asked for was really back. A run that planned straight after asking
//! planned with too little (W60: a picture lost its image part), and a run
//! that did not plan at all walked into a full card.
//!
//! `make_room` is the one way now. The caller says which holders it needs to
//! leave alone, everything else is asked to let go, and the answer says what
//! was freed, what could not be freed and why, and how much is free once the
//! releases have landed. Nothing here ends a program that is not LU's: Ollama
//! and LM Studio are asked to unload their models, ComfyUI to drop its cache.
//!
//! On a Mac the card is the machine's memory, so "free" is the memory the
//! system can still hand out.

use crate::commands::gpu::VramReading;
use crate::commands::process::VramRelease;
use crate::state::AppState;

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;

/// A program that can hold graphics memory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Holder {
    /// The LU Engine's chat model.
    Engine,
    /// The LU Engine's embedding helper.
    Embed,
    /// The dictation server (Whisper).
    Voice,
    Ollama,
    LmStudio,
    Comfyui,
}

impl Holder {
    /// The name in the command's answer (`offloaded`), kept as the app has
    /// always spelled it.
    pub(crate) fn key(self) -> &'static str {
        match self {
            Holder::Engine => "bundled-engine",
            Holder::Embed => "bundled-embed",
            Holder::Voice => "whisper",
            Holder::Ollama => "ollama",
            Holder::LmStudio => "lmstudio",
            Holder::Comfyui => "comfyui",
        }
    }

    /// The name a person reads.
    pub(crate) fn label(self) -> &'static str {
        match self {
            Holder::Engine => "the LU Engine",
            Holder::Embed => "the embedding helper",
            Holder::Voice => "dictation",
            Holder::Ollama => "Ollama",
            Holder::LmStudio => "LM Studio",
            Holder::Comfyui => "ComfyUI",
        }
    }

    pub(crate) fn from_key(key: &str) -> Option<Holder> {
        Some(match key {
            "bundled-engine" | "engine" => Holder::Engine,
            "bundled-embed" | "embed" => Holder::Embed,
            "whisper" | "voice" => Holder::Voice,
            "ollama" => Holder::Ollama,
            "lmstudio" => Holder::LmStudio,
            "comfyui" => Holder::Comfyui,
            _ => return None,
        })
    }
}

/// Every holder, in the order they are asked: LU's own processes first, they
/// end at once; then the three that release in their own time.
pub(crate) const ALL_HOLDERS: [Holder; 6] =
    [Holder::Voice, Holder::Engine, Holder::Embed, Holder::Ollama, Holder::LmStudio, Holder::Comfyui];

/// A holder that was asked and did not let go, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NotFreed {
    pub holder: Holder,
    pub target: String,
    pub why: String,
}

/// What making room came to.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Room {
    pub freed: Vec<Holder>,
    pub not_freed: Vec<NotFreed>,
    /// The card before anyone was asked, when it could be measured.
    pub before: Option<VramReading>,
    /// The card once the releases have landed.
    pub after: Option<VramReading>,
}

impl Room {
    /// Free memory gained, in bytes. 0 when either reading is missing or is a
    /// total, which does not move.
    pub(crate) fn gained(&self) -> u64 {
        match (self.before.as_ref(), self.after.as_ref()) {
            (Some(b), Some(a)) if b.free && a.free => a.bytes.saturating_sub(b.bytes),
            _ => 0,
        }
    }

    pub(crate) fn to_json(&self) -> serde_json::Value {
        let mib = |r: &Option<VramReading>| r.as_ref().filter(|r| r.free).map(|r| r.bytes / MIB);
        serde_json::json!({
            "offloaded": self.freed.iter().map(|h| h.key()).collect::<Vec<_>>(),
            "notOurs": self.not_freed.iter().map(|n| serde_json::json!({
                "backend": n.holder.key(),
                "target": n.target,
                "why": n.why,
            })).collect::<Vec<_>>(),
            "freeBeforeMib": mib(&self.before),
            "freeAfterMib": mib(&self.after),
            "totalMib": self.after.as_ref().or(self.before.as_ref()).and_then(|r| r.total).map(|t| t / MIB),
            "heldByOthersMib": self.after.as_ref().and_then(held_by_others).map(|b| b / MIB),
        })
    }
}

// ── What other programs hold ─────────────────────────────────────────────

/// Graphics memory in use at the moment of a reading: the desktop, a browser
/// playing a video, a game, and whatever of LU's own holders is still loaded.
/// Read right after `make_room` it is what LU cannot free. `None` when the
/// probe did not say the card's size or measured no free memory.
pub(crate) fn held_by_others(reading: &VramReading) -> Option<u64> {
    if !reading.free {
        return None;
    }
    reading.total.map(|t| t.saturating_sub(reading.bytes))
}

/// Up to this much held by other programs is an ordinary desktop: a
/// compositor, a browser with a few tabs. The fixed reserve of the plan
/// (`vram_plan::RESERVE_MEASURED`) was measured on such a machine and already
/// covers it.
///
/// Measured on the owner's PC (RTX 5080, 28.11.2026, nothing of LU loaded,
/// the desktop and the app's own windows): `nvidia-smi` says 1200 MiB used
/// and 14778 of 16303 MiB free, so total minus free, which is what
/// `held_by_others` reads, is 1525 MiB (the driver keeps about 300 MiB that
/// count as neither). 2 GiB keeps such a desktop clear of the extra reserve.
pub(crate) const ORDINARY_DESKTOP: u64 = 2048 * MIB;

/// The most that is ever held back on top of the fixed reserve.
pub(crate) const FOREIGN_MARGIN_MAX: u64 = GIB;

/// Extra memory to leave alone because other programs are busy on the card.
///
/// A program that holds a lot also moves a lot: a video player allocates new
/// surfaces when the picture changes size, a game when a level loads. When
/// the card is full to the last megabyte at that moment the driver resets,
/// the screens go black and whatever was rendering dies (staff report,
/// 23.11.2026: a video in the browser, a chat and a render on one card). So
/// a quarter of what others hold beyond an ordinary desktop is left free on
/// top of the fixed reserve, at most `FOREIGN_MARGIN_MAX`. A desktop with
/// nothing else running pays nothing.
pub(crate) fn foreign_margin(held_by_others: u64) -> u64 {
    (held_by_others.saturating_sub(ORDINARY_DESKTOP) / 4).min(FOREIGN_MARGIN_MAX)
}

// ── Waiting for a release to land ────────────────────────────────────────

/// How long a run waits for the memory it asked for.
pub(crate) const SETTLE_STEP: std::time::Duration = std::time::Duration::from_millis(500);
pub(crate) const SETTLE_STEPS: u32 = 10;
/// Less growth than this between two readings counts as quiet.
pub(crate) const SETTLE_QUIET_BYTES: u64 = 128 * MIB;

/// The free memory once the releases asked for have landed.
///
/// ComfyUI, Ollama and LM Studio free their memory in their own time, so a
/// reading taken straight after asking is too small. Reads again until two
/// readings in a row grew by less than `SETTLE_QUIET_BYTES`, at most `steps`
/// times, and keeps the largest. Only a reading of free memory is worth
/// waiting for; a total does not move.
pub(crate) fn settle_vram_reading(
    first: Option<VramReading>,
    mut read: impl FnMut() -> Option<VramReading>,
    mut wait: impl FnMut(),
    steps: u32,
) -> Option<VramReading> {
    let Some(mut best) = first.clone().filter(|r| r.free) else { return first };
    let mut previous = best.bytes;
    let mut quiet = 0;
    for _ in 0..steps {
        wait();
        let Some(next) = read().filter(|r| r.free) else { break };
        let grew = next.bytes.saturating_sub(previous);
        previous = next.bytes;
        if next.bytes > best.bytes {
            best = next;
        }
        if grew < SETTLE_QUIET_BYTES {
            quiet += 1;
            if quiet >= 2 {
                break;
            }
        } else {
            quiet = 0;
        }
    }
    Some(best)
}

// ── The card, as this machine can measure it ─────────────────────────────

/// The free memory a model run can plan with on this machine right now, or
/// `None` where nothing measures it.
///
/// A PC: the graphics card's free memory as `nvidia-smi` reports it. A card
/// of which only the size is known (AMD and Intel on Windows) is `None` here:
/// a total does not move, so there is nothing to wait for, and finding it out
/// costs the whole `detect_gpus` sweep, which a render must not pay before
/// every picture. A Mac: the memory the system can still hand out, of all it
/// has, because there the card is the machine's memory.
pub(crate) fn card_now() -> Option<VramReading> {
    if cfg!(target_os = "macos") {
        return unified_now();
    }
    crate::commands::gpu::measured_free_reading()
}

/// Available and total memory of a machine whose graphics share it.
pub(crate) fn unified_now() -> Option<VramReading> {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    let (available, total) = (sys.available_memory(), sys.total_memory());
    (available > 0 && total > 0).then_some(VramReading { bytes: available, free: true, source: "available memory", total: Some(total), devices: 1 })
}

// ── Making room ──────────────────────────────────────────────────────────

/// The four things making room needs from the machine, so the order and the
/// bookkeeping can be tested without one.
pub(crate) trait Machine {
    /// Ask one holder to let go.
    fn release(&mut self, holder: Holder) -> VramRelease;
    fn read(&mut self) -> Option<VramReading>;
    fn wait(&mut self);
}

/// Ask every holder that is not in `leave` to let go, wait until the memory
/// has landed, and say what came of it.
pub(crate) fn make_room_on(machine: &mut impl Machine, leave: &[Holder]) -> Room {
    let before = machine.read();
    let mut room = Room { before: before.clone(), ..Room::default() };
    for holder in ALL_HOLDERS {
        if leave.contains(&holder) {
            continue;
        }
        match machine.release(holder) {
            VramRelease::Released => room.freed.push(holder),
            VramRelease::NothingLoaded => {}
            VramRelease::NotResponsible { target, why } => room.not_freed.push(NotFreed { holder, target, why }),
        }
    }
    // Nothing was freed: the first reading still stands, and nobody waits.
    room.after = if room.freed.is_empty() {
        before
    } else {
        let first = machine.read();
        // The machine is borrowed by both closures in turn, never at once.
        let cell = std::cell::RefCell::new(machine);
        settle_vram_reading(first, || cell.borrow_mut().read(), || cell.borrow_mut().wait(), SETTLE_STEPS)
    };
    room
}

struct ThisMachine<'a> {
    state: &'a AppState,
}

impl Machine for ThisMachine<'_> {
    fn release(&mut self, holder: Holder) -> VramRelease {
        let gone = |stopped: bool| if stopped { VramRelease::Released } else { VramRelease::NothingLoaded };
        match holder {
            Holder::Voice => match self.state.whisper.lock() {
                Ok(mut w) if w.is_running() => {
                    w.stop();
                    VramRelease::Released
                }
                _ => VramRelease::NothingLoaded,
            },
            Holder::Engine => gone(crate::commands::engine::stop_engine_on_request(self.state)),
            Holder::Embed => gone(crate::commands::engine::stop_embed_locked(self.state)),
            Holder::Ollama => crate::commands::process::offload_ollama_loaded_models(self.state),
            Holder::LmStudio => crate::commands::install::lmstudio_release_all(),
            Holder::Comfyui => crate::commands::process::free_comfyui_memory(self.state),
        }
    }

    fn read(&mut self) -> Option<VramReading> {
        card_now()
    }

    fn wait(&mut self) {
        std::thread::sleep(SETTLE_STEP);
    }
}

/// `make_room_on` this machine. Blocking: call it from a blocking task.
pub(crate) fn make_room(state: &AppState, leave: &[Holder]) -> Room {
    let room = make_room_on(&mut ThisMachine { state }, leave);
    tracing::info!(
        target: "engine",
        left = ?leave.iter().map(|h| h.key()).collect::<Vec<_>>(),
        freed = ?room.freed.iter().map(|h| h.key()).collect::<Vec<_>>(),
        not_freed = room.not_freed.len(),
        free_before_mib = room.before.as_ref().filter(|r| r.free).map(|r| r.bytes / MIB).unwrap_or(0),
        free_after_mib = room.after.as_ref().filter(|r| r.free).map(|r| r.bytes / MIB).unwrap_or(0),
        "made room on the graphics card"
    );
    for n in &room.not_freed {
        tracing::info!(target: "engine", backend = n.holder.key(), addr = %n.target, reason = %n.why, "not this app's to free");
    }
    room
}

// ── What a person is told ────────────────────────────────────────────────

fn gb(bytes: u64) -> String {
    let v = bytes as f64 / GIB as f64;
    if v >= 10.0 { format!("{v:.0} GB") } else { format!("{v:.1} GB") }
}

fn list(names: &[&str]) -> String {
    match names {
        [] => String::new(),
        [one] => (*one).to_string(),
        [head @ .., last] => format!("{} and {last}", head.join(", ")),
    }
}

/// The sentence that goes with "it does not fit": what LU already freed, and
/// what other programs still hold. `None` when there is nothing to say, which
/// is the case on a machine where nothing else was loaded.
pub(crate) fn room_sentence(room: &Room, unified: bool) -> Option<String> {
    let mut out = String::new();
    if !room.freed.is_empty() {
        let names: Vec<&str> = room.freed.iter().map(|h| h.label()).collect();
        out.push_str(&format!("LU already unloaded {}", list(&names)));
        if room.gained() >= 100 * MIB {
            out.push_str(&format!(", which freed {}", gb(room.gained())));
        }
        out.push('.');
    }
    let others = room.after.as_ref().and_then(held_by_others).unwrap_or(0);
    if others >= ORDINARY_DESKTOP {
        if !out.is_empty() {
            out.push(' ');
        }
        if unified {
            // A Mac: one memory for everything, so what is in use is the
            // system and every open program, not only what draws.
            out.push_str(&format!("The other programs on this Mac use {} of its memory; closing some of them gives it back.", gb(others)));
        } else {
            out.push_str(&format!(
                "Other programs hold {} of the graphics memory; closing a video, a game or a browser gives it back.",
                gb(others)
            ));
        }
    }
    (!out.is_empty()).then_some(out)
}

// ── Command ──────────────────────────────────────────────────────────────
//
// Making room itself is `process::offload_local_models`, the command every
// caller already used; it runs `make_room`.

/// What the card holds right now: free and total memory, and what is in use.
/// Read-only, for the agent's `vram_status` and the plan of a render.
#[tauri::command]
pub async fn vram_reading() -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(|| {
        let reading = card_now();
        let free = reading.as_ref().filter(|r| r.free).map(|r| r.bytes / MIB);
        let total = reading.as_ref().and_then(|r| r.total).map(|t| t / MIB);
        serde_json::json!({
            "freeMib": free,
            "totalMib": total,
            "usedMib": reading.as_ref().and_then(held_by_others).map(|b| b / MIB),
            "unified": cfg!(target_os = "macos"),
            "source": reading.as_ref().map(|r| r.source),
        })
    })
    .await
    .map_err(|e| format!("vram_reading task: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn free(mib: u64, total_mib: u64) -> Option<VramReading> {
        Some(VramReading { bytes: mib * MIB, free: true, source: "test", total: Some(total_mib * MIB), devices: 1 })
    }

    /// A machine made of a script: who holds how much, and how slowly it
    /// comes back.
    struct Fake {
        total: u64,
        others: u64,
        /// (holder, MiB it holds, readings until it is gone)
        held: Vec<(Holder, u64, u32)>,
        releasing: Vec<(u64, u32)>,
        asked: Vec<Holder>,
        waits: u32,
        remote: Vec<Holder>,
    }

    impl Fake {
        fn new(total: u64, others: u64, held: &[(Holder, u64, u32)]) -> Self {
            Fake { total, others, held: held.to_vec(), releasing: vec![], asked: vec![], waits: 0, remote: vec![] }
        }
    }

    impl Machine for Fake {
        fn release(&mut self, holder: Holder) -> VramRelease {
            self.asked.push(holder);
            if self.remote.contains(&holder) {
                return VramRelease::NotResponsible { target: "http://10.0.0.5:8188".into(), why: "runs on another host".into() };
            }
            match self.held.iter().position(|(h, _, _)| *h == holder) {
                Some(i) => {
                    let (_, mib, delay) = self.held.remove(i);
                    self.releasing.push((mib, delay));
                    VramRelease::Released
                }
                None => VramRelease::NothingLoaded,
            }
        }

        fn read(&mut self) -> Option<VramReading> {
            let held: u64 = self.held.iter().map(|(_, m, _)| m).sum();
            let landing: u64 = self.releasing.iter().filter(|(_, d)| *d > 0).map(|(m, _)| m).sum();
            free(self.total - self.others - held - landing, self.total)
        }

        fn wait(&mut self) {
            self.waits += 1;
            for r in &mut self.releasing {
                r.1 = r.1.saturating_sub(1);
            }
        }
    }

    #[test]
    fn a_render_frees_every_chat_backend_and_leaves_comfyui_alone() {
        let mut m = Fake::new(16000, 900, &[(Holder::Engine, 6000, 0), (Holder::Ollama, 3000, 2), (Holder::LmStudio, 2000, 3), (Holder::Comfyui, 1500, 0)]);
        let room = make_room_on(&mut m, &[Holder::Comfyui]);
        assert_eq!(room.freed, vec![Holder::Engine, Holder::Ollama, Holder::LmStudio]);
        assert!(!m.asked.contains(&Holder::Comfyui));
        // 16000 - 900 others - 1500 ComfyUI: the slow ones were waited for.
        assert_eq!(room.after.as_ref().unwrap().bytes / MIB, 13600);
        assert_eq!(room.gained() / MIB, 11000);
    }

    #[test]
    fn an_engine_start_frees_the_three_others() {
        let mut m = Fake::new(12000, 700, &[(Holder::Comfyui, 6000, 4), (Holder::Ollama, 2000, 1), (Holder::LmStudio, 1000, 2)]);
        let room = make_room_on(&mut m, &[Holder::Engine, Holder::Embed, Holder::Voice]);
        assert_eq!(room.freed, vec![Holder::Ollama, Holder::LmStudio, Holder::Comfyui]);
        assert_eq!(room.after.as_ref().unwrap().bytes / MIB, 11300);
    }

    #[test]
    fn nothing_loaded_costs_no_wait() {
        let mut m = Fake::new(8000, 600, &[]);
        let room = make_room_on(&mut m, &[]);
        assert!(room.freed.is_empty());
        assert_eq!(m.waits, 0);
        assert_eq!(room.after, room.before);
        assert_eq!(room_sentence(&room, false), None);
    }

    #[test]
    fn a_holder_on_another_machine_is_named_and_not_counted_as_freed() {
        let mut m = Fake::new(8000, 600, &[(Holder::Ollama, 3000, 0)]);
        m.remote = vec![Holder::Comfyui];
        let room = make_room_on(&mut m, &[Holder::Engine]);
        assert_eq!(room.freed, vec![Holder::Ollama]);
        assert_eq!(room.not_freed.len(), 1);
        assert_eq!(room.not_freed[0].holder, Holder::Comfyui);
        let json = room.to_json();
        assert_eq!(json["offloaded"], serde_json::json!(["ollama"]));
        assert_eq!(json["notOurs"][0]["backend"], "comfyui");
        assert_eq!(json["freeAfterMib"], 7400);
        assert_eq!(json["heldByOthersMib"], 600);
    }

    #[test]
    fn the_wait_ends_when_the_memory_stops_coming_back() {
        // A holder that never lets go must not hold the run up for ever.
        let mut m = Fake::new(8000, 600, &[(Holder::Ollama, 3000, 999)]);
        let room = make_room_on(&mut m, &[]);
        assert_eq!(m.waits, 2, "two quiet readings end the wait");
        assert_eq!(room.gained(), 0);
    }

    #[test]
    fn an_ordinary_desktop_pays_no_extra_reserve() {
        assert_eq!(foreign_margin(0), 0);
        assert_eq!(foreign_margin(900 * MIB), 0);
        assert_eq!(foreign_margin(ORDINARY_DESKTOP), 0);
    }

    #[test]
    fn a_busy_card_keeps_a_quarter_of_what_others_hold_beyond_a_desktop() {
        // A browser video and a game launcher: 4 GB held by others.
        assert_eq!(foreign_margin(4096 * MIB), 512 * MIB);
        // The owner's idle desktop (1525 MiB) pays nothing.
        assert_eq!(foreign_margin(1525 * MIB), 0);
        // A game holding 10 GB: capped.
        assert_eq!(foreign_margin(10 * GIB), FOREIGN_MARGIN_MAX);
    }

    #[test]
    fn what_others_hold_needs_a_free_reading_and_a_total() {
        assert_eq!(held_by_others(&free(5000, 8000).unwrap()), Some(3000 * MIB));
        let total_only = VramReading { bytes: 8000 * MIB, free: false, source: "detect_gpus", total: Some(8000 * MIB), devices: 1 };
        assert_eq!(held_by_others(&total_only), None);
        let no_total = VramReading { bytes: 5000 * MIB, free: true, source: "nvidia-smi", total: None, devices: 1 };
        assert_eq!(held_by_others(&no_total), None);
    }

    #[test]
    fn the_sentence_says_what_was_freed_and_what_others_hold() {
        let mut m = Fake::new(16000, 4096, &[(Holder::Comfyui, 5000, 1), (Holder::Ollama, 2000, 1)]);
        let room = make_room_on(&mut m, &[Holder::Engine]);
        assert_eq!(
            room_sentence(&room, false).unwrap(),
            "LU already unloaded Ollama and ComfyUI, which freed 6.8 GB. Other programs hold 4.0 GB of the graphics memory; closing a video, a game or a browser gives it back."
        );
    }

    #[test]
    fn the_sentence_names_only_other_programs_when_lu_had_nothing_to_free() {
        let mut m = Fake::new(16000, 6144, &[]);
        let room = make_room_on(&mut m, &[]);
        assert_eq!(
            room_sentence(&room, false).unwrap(),
            "Other programs hold 6.0 GB of the graphics memory; closing a video, a game or a browser gives it back."
        );
    }

    #[test]
    fn on_a_mac_the_sentence_speaks_of_its_memory() {
        let mut m = Fake::new(36864, 20480, &[(Holder::Comfyui, 9000, 1)]);
        let room = make_room_on(&mut m, &[Holder::Engine]);
        assert_eq!(
            room_sentence(&room, true).unwrap(),
            "LU already unloaded ComfyUI, which freed 8.8 GB. The other programs on this Mac use 20 GB of its memory; closing some of them gives it back."
        );
    }

    #[test]
    fn every_holder_has_a_key_that_reads_back() {
        for h in ALL_HOLDERS {
            assert_eq!(Holder::from_key(h.key()), Some(h));
        }
        assert_eq!(Holder::from_key("netflix"), None);
    }

    #[test]
    fn the_settle_wait_reads_until_the_freed_memory_has_landed() {
        let r = |mib: u64| Some(VramReading { bytes: mib * MIB, free: true, source: "nvidia-smi", total: None, devices: 1 });
        let mut seq = [r(3000), r(6000), r(9000), r(9050), r(9060)].into_iter();
        let mut waits = 0;
        let got = settle_vram_reading(r(1000), || seq.next().flatten(), || waits += 1, SETTLE_STEPS).unwrap();
        assert_eq!(got.bytes, 9060 * MIB);
        assert_eq!(waits, 5);
        let total = Some(VramReading { bytes: 16 * GIB, free: false, source: "detect_gpus", total: None, devices: 1 });
        let got = settle_vram_reading(total.clone(), || panic!("no second read"), || panic!("no wait"), SETTLE_STEPS);
        assert_eq!(got, total);
    }
}
