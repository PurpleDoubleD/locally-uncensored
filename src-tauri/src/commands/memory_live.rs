//! How full graphics memory and working memory are right now, for the
//! live meters at the foot of the Model Manager's rail (A137, 3.1.7).
//!
//! David, 11.12.2026: loading, unloading and offloading a model should be
//! visible as it happens. The page asks about once a second while it is open
//! and in front, so every probe here has to be cheap. None of them starts a
//! process:
//!
//!   * Working memory: sysinfo, the reading the rest of the app takes.
//!   * Windows, every vendor: the dedicated memory of each adapter from DXGI
//!     (name and size, read once) and what is in use from the system's own
//!     performance counter "GPU Adapter Memory / Dedicated Usage", the number
//!     Task Manager shows. One query, kept open.
//!   * Linux, NVIDIA: NVML, the library the driver ships (`libnvidia-ml.so.1`;
//!     `nvidia-smi` is built on it), opened once.
//!   * Linux, AMD: `mem_info_vram_used` and `mem_info_vram_total` of amdgpu in
//!     sysfs. Intel on Linux has no such file in either driver: no meter.
//!   * Mac: one pool. The graphics share the machine's memory, so two meters
//!     would show the same gigabytes twice. The GPU's part of it is the
//!     accelerator's "In use system memory" (IOKit), shown inside that one bar.
//!   * Android and iOS: working memory only.
//!
//! A card nothing measures is left out rather than shown as 0, and so is a
//! card with less than 1 GiB of its own memory: that is a processor's
//! graphics with a carve-out, where the model sits in working memory anyway.

use serde::Serialize;

#[cfg_attr(target_os = "macos", allow(dead_code))] // a Mac has one pool, no card
const GIB: u64 = 1024 * 1024 * 1024;

/// What one graphics card holds, in bytes.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardUse {
    pub name: String,
    pub used: u64,
    pub total: u64,
}

/// Used and total bytes of one pool.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pool {
    pub used: u64,
    pub total: u64,
}

/// The answer of `memory_live`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryLive {
    /// Working memory, or none when it could not be read.
    pub ram: Option<Pool>,
    /// Every card with memory of its own that could be measured. Empty on a
    /// machine without one, and always empty where `unified` is true.
    pub gpus: Vec<CardUse>,
    /// True on a Mac: graphics and processor share `ram`.
    pub unified: bool,
    /// On a Mac, the part of `ram` the graphics hold, when IOKit said.
    pub gpu_held: Option<u64>,
    /// The chip of a Mac, for the tooltip ("Apple M4 Pro").
    pub chip: Option<String>,
}

/// Whether a card's own memory is big enough to be worth a meter.
#[cfg_attr(target_os = "macos", allow(dead_code))] // a Mac has one pool, no card
pub(crate) fn has_own_memory(total: u64) -> bool {
    total >= GIB
}

/// Keeps the cards worth a meter and drops nonsense a driver may answer.
#[cfg_attr(target_os = "macos", allow(dead_code))] // a Mac has one pool, no card
pub(crate) fn worth_showing(cards: Vec<CardUse>) -> Vec<CardUse> {
    cards
        .into_iter()
        .filter(|c| has_own_memory(c.total))
        .map(|c| CardUse { used: c.used.min(c.total), ..c })
        .collect()
}

/// Working memory as used and total bytes. Used is total minus what the
/// system could still hand out, the same count on every platform (sysinfo's
/// own "used" leaves out different things on each).
pub(crate) fn ram_pool(total: u64, available: u64) -> Option<Pool> {
    (total > 0).then(|| Pool { used: total.saturating_sub(available), total })
}

fn ram_now() -> Option<Pool> {
    use std::sync::{Mutex, OnceLock};
    static SYS: OnceLock<Mutex<sysinfo::System>> = OnceLock::new();
    let sys = SYS.get_or_init(|| Mutex::new(sysinfo::System::new()));
    let mut sys = sys.lock().ok()?;
    sys.refresh_memory();
    ram_pool(sys.total_memory(), sys.available_memory())
}

/// The whole reading. Cheap enough for once a second.
pub(crate) fn read_now() -> MemoryLive {
    let ram = ram_now();
    #[cfg(target_os = "macos")]
    {
        MemoryLive { ram, gpus: vec![], unified: true, gpu_held: mac::gpu_held(), chip: mac::chip() }
    }
    #[cfg(not(target_os = "macos"))]
    {
        MemoryLive { ram, gpus: worth_showing(cards_now()), unified: false, gpu_held: None, chip: None }
    }
}

#[cfg(target_os = "windows")]
fn cards_now() -> Vec<CardUse> {
    win::cards()
}

#[cfg(all(target_os = "linux", not(target_os = "android")))]
fn cards_now() -> Vec<CardUse> {
    let mut cards = nvml::cards();
    cards.extend(amd_sysfs::cards());
    cards
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
fn cards_now() -> Vec<CardUse> {
    vec![]
}

/// Live memory for the Model Manager's meters. Read-only.
#[tauri::command]
pub async fn memory_live() -> Result<MemoryLive, String> {
    tokio::task::spawn_blocking(read_now).await.map_err(|e| format!("memory_live task: {e}"))
}

// ── Windows ──────────────────────────────────────────────────────────────

/// The adapter a PDH instance name belongs to:
/// `luid_0x00000000_0x0000C6F2_phys_0` is high part, then low part.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn pdh_luid(instance: &str) -> Option<(i32, u32)> {
    let mut parts = instance.split('_');
    if !parts.next()?.eq_ignore_ascii_case("luid") {
        return None;
    }
    let hex = |s: &str| u32::from_str_radix(s.trim_start_matches("0x").trim_start_matches("0X"), 16).ok();
    let high = hex(parts.next()?)?;
    let low = hex(parts.next()?)?;
    Some((high as i32, low))
}

/// Sums the dedicated usage of every PDH instance per adapter.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn usage_by_luid(items: &[(String, i64)]) -> std::collections::HashMap<(i32, u32), u64> {
    let mut out = std::collections::HashMap::new();
    for (name, value) in items {
        if let Some(luid) = pdh_luid(name) {
            *out.entry(luid).or_insert(0) += (*value).max(0) as u64;
        }
    }
    out
}

#[cfg(target_os = "windows")]
mod win {
    use super::CardUse;
    use std::sync::{Mutex, OnceLock};
    use windows::core::w;
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE};
    use windows::Win32::System::Performance::{
        PdhAddEnglishCounterW, PdhCollectQueryData, PdhGetFormattedCounterArrayW, PdhOpenQueryW, PDH_FMT_COUNTERVALUE_ITEM_W,
        PDH_FMT_LARGE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA,
    };

    struct Adapter {
        luid: (i32, u32),
        name: String,
        total: u64,
    }

    /// The hardware adapters, read once: they do not change while LU runs.
    fn adapters() -> &'static [Adapter] {
        static ADAPTERS: OnceLock<Vec<Adapter>> = OnceLock::new();
        ADAPTERS.get_or_init(|| {
            let mut out = Vec::new();
            // SAFETY: plain DXGI enumeration; every returned interface is
            // released when it goes out of scope.
            unsafe {
                let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else { return out };
                let mut i = 0;
                while let Ok(adapter) = factory.EnumAdapters1(i) {
                    i += 1;
                    let Ok(desc) = adapter.GetDesc1() else { continue };
                    if desc.Flags & (DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
                        continue;
                    }
                    let len = desc.Description.iter().position(|&c| c == 0).unwrap_or(desc.Description.len());
                    out.push(Adapter {
                        luid: (desc.AdapterLuid.HighPart, desc.AdapterLuid.LowPart),
                        name: String::from_utf16_lossy(&desc.Description[..len]).trim().to_string(),
                        total: desc.DedicatedVideoMemory as u64,
                    });
                }
            }
            out
        })
    }

    struct Query {
        query: PDH_HQUERY,
        counter: PDH_HCOUNTER,
    }
    // SAFETY: PDH handles may be used from any thread; the mutex below keeps
    // to one user at a time.
    unsafe impl Send for Query {}

    fn open() -> Option<Query> {
        // SAFETY: out-parameters are valid locals.
        unsafe {
            let mut query = PDH_HQUERY::default();
            if PdhOpenQueryW(None, 0, &mut query) != 0 {
                return None;
            }
            let mut counter = PDH_HCOUNTER::default();
            if PdhAddEnglishCounterW(query, w!("\\GPU Adapter Memory(*)\\Dedicated Usage"), 0, &mut counter) != 0 {
                return None;
            }
            Some(Query { query, counter })
        }
    }

    fn usage() -> Option<Vec<(String, i64)>> {
        static QUERY: OnceLock<Mutex<Option<Query>>> = OnceLock::new();
        let lock = QUERY.get_or_init(|| Mutex::new(open()));
        let guard = lock.lock().ok()?;
        let q = guard.as_ref()?;
        // SAFETY: the buffer is sized by PDH's first answer and read only up
        // to the item count it returns; names point into that buffer.
        unsafe {
            if PdhCollectQueryData(q.query) != 0 {
                return None;
            }
            let (mut size, mut count) = (0u32, 0u32);
            let first = PdhGetFormattedCounterArrayW(q.counter, PDH_FMT_LARGE, &mut size, &mut count, None);
            if first != PDH_MORE_DATA || size == 0 {
                return None;
            }
            let items = (size as usize).div_ceil(std::mem::size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>());
            let mut buf: Vec<PDH_FMT_COUNTERVALUE_ITEM_W> = vec![PDH_FMT_COUNTERVALUE_ITEM_W::default(); items];
            if PdhGetFormattedCounterArrayW(q.counter, PDH_FMT_LARGE, &mut size, &mut count, Some(buf.as_mut_ptr())) != 0 {
                return None;
            }
            let mut out = Vec::with_capacity(count as usize);
            for item in buf.iter().take(count as usize) {
                if item.FmtValue.CStatus != 0 {
                    continue;
                }
                let Ok(name) = item.szName.to_string() else { continue };
                out.push((name, item.FmtValue.Anonymous.largeValue));
            }
            Some(out)
        }
    }

    pub(super) fn cards() -> Vec<CardUse> {
        let adapters = adapters();
        if !adapters.iter().any(|a| super::has_own_memory(a.total)) {
            return vec![];
        }
        let Some(items) = usage() else { return vec![] };
        let used = super::usage_by_luid(&items);
        adapters
            .iter()
            .filter_map(|a| used.get(&a.luid).map(|&u| CardUse { name: a.name.clone(), used: u, total: a.total }))
            .collect()
    }
}

// ── Linux: NVIDIA through NVML ───────────────────────────────────────────

#[cfg(all(target_os = "linux", not(target_os = "android")))]
mod nvml {
    use super::CardUse;
    use std::ffi::{c_char, c_uint, c_void, CStr};
    use std::sync::OnceLock;

    type Device = *mut c_void;
    #[repr(C)]
    struct Memory {
        total: u64,
        free: u64,
        used: u64,
    }

    struct Lib {
        _lib: libloading::Library,
        count: unsafe extern "C" fn(*mut c_uint) -> i32,
        handle: unsafe extern "C" fn(c_uint, *mut Device) -> i32,
        memory: unsafe extern "C" fn(Device, *mut Memory) -> i32,
        name: unsafe extern "C" fn(Device, *mut c_char, c_uint) -> i32,
    }
    // SAFETY: NVML is thread-safe once initialised.
    unsafe impl Send for Lib {}
    unsafe impl Sync for Lib {}

    fn open() -> Option<Lib> {
        // SAFETY: the driver's own library, loaded by its stable soname; the
        // symbols are the documented NVML entry points.
        unsafe {
            let lib = libloading::Library::new("libnvidia-ml.so.1").ok()?;
            let init: libloading::Symbol<unsafe extern "C" fn() -> i32> = lib.get(b"nvmlInit_v2\0").ok()?;
            if init() != 0 {
                return None;
            }
            let count = *lib.get(b"nvmlDeviceGetCount_v2\0").ok()?;
            let handle = *lib.get(b"nvmlDeviceGetHandleByIndex_v2\0").ok()?;
            let memory = *lib.get(b"nvmlDeviceGetMemoryInfo\0").ok()?;
            let name = *lib.get(b"nvmlDeviceGetName\0").ok()?;
            Some(Lib { _lib: lib, count, handle, memory, name })
        }
    }

    pub(super) fn cards() -> Vec<CardUse> {
        static LIB: OnceLock<Option<Lib>> = OnceLock::new();
        let Some(lib) = LIB.get_or_init(open) else { return vec![] };
        let mut out = Vec::new();
        // SAFETY: out-parameters are valid locals; the name buffer is
        // NUL-terminated by NVML within the length given.
        unsafe {
            let mut n: c_uint = 0;
            if (lib.count)(&mut n) != 0 {
                return out;
            }
            for i in 0..n {
                let mut dev: Device = std::ptr::null_mut();
                if (lib.handle)(i, &mut dev) != 0 {
                    continue;
                }
                let mut mem = Memory { total: 0, free: 0, used: 0 };
                if (lib.memory)(dev, &mut mem) != 0 {
                    continue;
                }
                let mut buf = [0 as c_char; 96];
                let name = if (lib.name)(dev, buf.as_mut_ptr(), buf.len() as c_uint) == 0 {
                    CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned()
                } else {
                    format!("NVIDIA GPU {i}")
                };
                out.push(CardUse { name, used: mem.used, total: mem.total });
            }
        }
        out
    }
}

// ── Linux: AMD through sysfs ─────────────────────────────────────────────

/// One number from an amdgpu sysfs file ("8573157376\n").
#[cfg_attr(not(all(target_os = "linux", not(target_os = "android"))), allow(dead_code))]
pub(crate) fn sysfs_bytes(raw: &str) -> Option<u64> {
    raw.trim().parse().ok()
}

#[cfg(all(target_os = "linux", not(target_os = "android")))]
mod amd_sysfs {
    use super::CardUse;
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::{Mutex, OnceLock};

    fn read(path: &Path) -> Option<String> {
        std::fs::read_to_string(path).ok()
    }

    /// The card's name from pci.ids, looked up once per card.
    fn name_for(device_dir: &Path) -> String {
        static NAMES: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
        let key = device_dir.to_string_lossy().into_owned();
        let names = NAMES.get_or_init(|| Mutex::new(HashMap::new()));
        if let Some(n) = names.lock().ok().and_then(|m| m.get(&key).cloned()) {
            return n;
        }
        let id = |f: &str| read(&device_dir.join(f)).and_then(|s| u16::from_str_radix(s.trim().trim_start_matches("0x"), 16).ok());
        let name = match (id("vendor"), id("device")) {
            (Some(v), Some(d)) => {
                let ids = crate::commands::gpu::read_pci_ids();
                crate::commands::gpu::pci_ids_names(&ids, v, d).map(|(_, dev)| dev).unwrap_or_else(|| "AMD GPU".into())
            }
            _ => "AMD GPU".into(),
        };
        if let Ok(mut m) = names.lock() {
            m.insert(key, name.clone());
        }
        name
    }

    pub(super) fn cards() -> Vec<CardUse> {
        let mut out = Vec::new();
        let Ok(entries) = std::fs::read_dir("/sys/class/drm") else { return out };
        let mut dirs: Vec<_> = entries
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.strip_prefix("card").is_some_and(|r| !r.is_empty() && r.bytes().all(|b| b.is_ascii_digit())))
            .collect();
        dirs.sort();
        for card in dirs {
            let device = Path::new("/sys/class/drm").join(&card).join("device");
            let Some(used) = read(&device.join("mem_info_vram_used")).as_deref().and_then(super::sysfs_bytes) else { continue };
            let Some(total) = read(&device.join("mem_info_vram_total")).as_deref().and_then(super::sysfs_bytes) else { continue };
            out.push(CardUse { name: name_for(&device), used, total });
        }
        out
    }
}

// ── Mac: the accelerator's share of the one pool ─────────────────────────

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::{c_char, c_void, CStr};
    use std::sync::OnceLock;

    type CFTypeRef = *const c_void;
    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOServiceMatching(name: *const c_char) -> *mut c_void;
        fn IOServiceGetMatchingServices(main_port: u32, matching: *mut c_void, existing: *mut u32) -> i32;
        fn IOIteratorNext(iterator: u32) -> u32;
        fn IOObjectRelease(object: u32) -> i32;
        fn IORegistryEntryCreateCFProperty(entry: u32, key: CFTypeRef, allocator: CFTypeRef, options: u32) -> CFTypeRef;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(alloc: CFTypeRef, s: *const c_char, encoding: u32) -> CFTypeRef;
        fn CFDictionaryGetValue(dict: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
        fn CFNumberGetValue(number: CFTypeRef, kind: i32, out: *mut c_void) -> bool;
        fn CFGetTypeID(cf: CFTypeRef) -> usize;
        fn CFDictionaryGetTypeID() -> usize;
        fn CFNumberGetTypeID() -> usize;
        fn CFRelease(cf: CFTypeRef);
    }
    const UTF8: u32 = 0x0800_0100;
    const SINT64: i32 = 4;

    fn cfstr(s: &CStr) -> CFTypeRef {
        // SAFETY: a NUL-terminated literal; the caller releases the string.
        unsafe { CFStringCreateWithCString(std::ptr::null(), s.as_ptr(), UTF8) }
    }

    /// What the graphics hold of the shared memory: the sum of every
    /// accelerator's "In use system memory", or none when IOKit did not say.
    pub(super) fn gpu_held() -> Option<u64> {
        // SAFETY: every IOKit object and CF value created here is released
        // before return; values read out of the dictionary are borrowed.
        unsafe {
            let matching = IOServiceMatching(c"IOAccelerator".as_ptr());
            if matching.is_null() {
                return None;
            }
            let mut iter: u32 = 0;
            // Consumes `matching`.
            if IOServiceGetMatchingServices(0, matching, &mut iter) != 0 {
                return None;
            }
            let stats_key = cfstr(c"PerformanceStatistics");
            let used_key = cfstr(c"In use system memory");
            let mut total: Option<u64> = None;
            loop {
                let entry = IOIteratorNext(iter);
                if entry == 0 {
                    break;
                }
                let stats = IORegistryEntryCreateCFProperty(entry, stats_key, std::ptr::null(), 0);
                if !stats.is_null() {
                    if CFGetTypeID(stats) == CFDictionaryGetTypeID() {
                        let n = CFDictionaryGetValue(stats, used_key);
                        let mut v: i64 = 0;
                        if !n.is_null() && CFGetTypeID(n) == CFNumberGetTypeID() && CFNumberGetValue(n, SINT64, &mut v as *mut i64 as *mut c_void) && v >= 0 {
                            total = Some(total.unwrap_or(0) + v as u64);
                        }
                    }
                    CFRelease(stats);
                }
                IOObjectRelease(entry);
            }
            IOObjectRelease(iter);
            CFRelease(stats_key);
            CFRelease(used_key);
            total
        }
    }

    /// "Apple M4 Pro", read once.
    pub(super) fn chip() -> Option<String> {
        static CHIP: OnceLock<Option<String>> = OnceLock::new();
        CHIP.get_or_init(|| {
            let mut buf = [0u8; 128];
            let mut len = buf.len();
            // SAFETY: sysctlbyname writes at most `len` bytes into `buf`.
            let rc = unsafe {
                libc::sysctlbyname(c"machdep.cpu.brand_string".as_ptr(), buf.as_mut_ptr() as *mut c_void, &mut len, std::ptr::null_mut(), 0)
            };
            if rc != 0 || len == 0 {
                return None;
            }
            let s = String::from_utf8_lossy(&buf[..len]).trim_end_matches('\0').trim().to_string();
            (!s.is_empty()).then_some(s)
        })
        .clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(name: &str, used: u64, total: u64) -> CardUse {
        CardUse { name: name.into(), used, total }
    }

    #[test]
    fn a_processor_graphics_carve_out_gets_no_meter() {
        // Intel's 128 MB and an APU's 512 MB of "dedicated" memory are not
        // where a model goes; a real card is.
        let kept = worth_showing(vec![card("Intel UHD", 50 << 20, 128 << 20), card("APU", 100 << 20, 512 << 20), card("RTX 4070", 3 * GIB, 12 * GIB)]);
        assert_eq!(kept, vec![card("RTX 4070", 3 * GIB, 12 * GIB)]);
    }

    #[test]
    fn no_card_means_no_meter_not_a_zero() {
        assert!(worth_showing(vec![]).is_empty());
    }

    #[test]
    fn a_driver_that_reports_more_used_than_there_is_is_capped() {
        assert_eq!(worth_showing(vec![card("x", 20 * GIB, 16 * GIB)])[0].used, 16 * GIB);
    }

    #[test]
    fn working_memory_is_total_minus_available() {
        assert_eq!(ram_pool(32 * GIB, 20 * GIB), Some(Pool { used: 12 * GIB, total: 32 * GIB }));
        assert_eq!(ram_pool(16 * GIB, 20 * GIB), Some(Pool { used: 0, total: 16 * GIB }));
        assert_eq!(ram_pool(0, 0), None);
    }

    #[test]
    fn pdh_instance_names_give_the_adapter_luid() {
        assert_eq!(pdh_luid("luid_0x00000000_0x0000C6F2_phys_0"), Some((0, 0xC6F2)));
        assert_eq!(pdh_luid("luid_0xFFFFFFFF_0x00012345_phys_0"), Some((-1, 0x12345)));
        assert_eq!(pdh_luid("pid_1234_luid_0x0_0x1"), None);
        assert_eq!(pdh_luid("luid_zz_0x1_phys_0"), None);
    }

    #[test]
    fn pdh_usage_is_summed_per_adapter() {
        let items = vec![
            ("luid_0x00000000_0x0000C6F2_phys_0".to_string(), 2_000),
            ("luid_0x00000000_0x0000C6F2_phys_1".to_string(), 500),
            ("luid_0x00000000_0x0000AAAA_phys_0".to_string(), 7),
            ("something else".to_string(), 99),
            ("luid_0x00000000_0x0000AAAA_phys_1".to_string(), -5),
        ];
        let m = usage_by_luid(&items);
        assert_eq!(m.get(&(0, 0xC6F2)), Some(&2_500));
        assert_eq!(m.get(&(0, 0xAAAA)), Some(&7));
        assert_eq!(m.len(), 2);
    }

    #[test]
    fn amdgpu_sysfs_numbers_parse() {
        assert_eq!(sysfs_bytes("8573157376\n"), Some(8_573_157_376));
        assert_eq!(sysfs_bytes(""), None);
        assert_eq!(sysfs_bytes("n/a"), None);
    }

    #[test]
    fn the_answer_is_camel_case_for_the_page() {
        let v = serde_json::to_value(MemoryLive {
            ram: Some(Pool { used: 1, total: 2 }),
            gpus: vec![card("A", 3, 4)],
            unified: false,
            gpu_held: None,
            chip: None,
        })
        .unwrap();
        assert_eq!(v["ram"]["used"], 1);
        assert_eq!(v["gpus"][0]["name"], "A");
        assert!(v.get("gpuHeld").is_some());
    }

    #[test]
    fn a_reading_here_has_working_memory() {
        let r = read_now();
        let ram = r.ram.expect("this machine has memory");
        assert!(ram.total > 0 && ram.used <= ram.total);
        assert_eq!(r.unified, cfg!(target_os = "macos"));
        if r.unified {
            assert!(r.gpus.is_empty(), "a Mac shows one pool, never a second meter for the same memory");
        }
    }
}
