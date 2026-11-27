//! The CUDA pack for the LU Engine, pinned (314-CUDA).
//!
//! NVIDIA cards can run the local chat on CUDA instead of Vulkan. The engine
//! the installer ships stays as it is; CUDA is one more loadable ggml module
//! (`ggml-cuda.dll` / `libggml-cuda.so`) plus NVIDIA's runtime libraries,
//! downloaded on request into the app's data folder (`engine_cuda.rs`).
//!
//! Two sources, both pinned the way cloudflared is (`cloudflared_pin.rs`):
//!
//! * NVIDIA's runtime (cudart, cublas, cublasLt) comes straight from NVIDIA's
//!   redist server. LU does not host NVIDIA files. Size and SHA-256 below are
//!   copied from NVIDIA's own manifest `redistrib_13.5.0.json` and were
//!   checked on 27.11.2026 by downloading each archive and hashing it.
//! * The ggml-cuda module is LU's own build of the same llama.cpp commit the
//!   engine is built from, with the same patches (`scripts/build-llama-cuda-
//!   pack.sh`, workflow `engine-cuda-pack.yml`). Until that workflow has run
//!   and its files sit on a LU release, `module` is `None` and the app says
//!   the pack is not available in this build.
//!
//! The CUDA version is the one llama.cpp's own release workflow builds its
//! Windows x64 CUDA package with at the pinned commit (`windows-cuda`, matrix
//! entry `13.5`, the cudart 13.5.37 and cublas 13.10.0.20 archives named in
//! `.github/actions/windows-setup-cuda`). Its Linux build uses 13.5.0 too.

/// The llama.cpp commit the module is built from. It must be the engine's own
/// (`LLAMA_COMMIT` in scripts/build-llama.sh): the module talks to the
/// engine's ggml-base through an internal interface, and llama.cpp refuses a
/// module of another API version. A test below holds the two together.
pub(crate) const CUDA_PACK_LLAMA_COMMIT: &str = "19bc41dbb41e858eebc269b49ccdec1f0d28880c";

/// The CUDA release the NVIDIA archives belong to (`release_label` in the
/// manifest).
pub(crate) const CUDA_VERSION: &str = "13.5.0";

/// The day NVIDIA published that release (`release_date` in the manifest).
pub(crate) const CUDA_PUBLISHED: &str = "2026-11-04";

/// NVIDIA's manifest the archives below are copied from.
pub(crate) const CUDA_MANIFEST_URL: &str = "https://developer.download.nvidia.com/compute/cuda/redist/redistrib_13.5.0.json";

/// The license the NVIDIA archives come under (`license: "CUDA Toolkit"` in
/// the manifest, the LICENSE file inside each archive).
pub(crate) const NVIDIA_LICENSE_URL: &str = "https://docs.nvidia.com/cuda/eula/index.html";

/// Oldest driver branch a CUDA 13.x program runs on ("13.x >= 580", Table 3
/// of the CUDA 13.5 release notes, minor version compatibility). Applies to
/// cards the module carries finished machine code for.
pub(crate) const CUDA_MIN_DRIVER_MAJOR: u32 = 580;

/// The driver branch that belongs to CUDA 13.5 (R620, Table 2 of the same
/// notes). A card the module carries only PTX for has that PTX compiled by
/// the driver on first use, and a driver older than the toolkit cannot
/// compile it.
pub(crate) const CUDA_FULL_DRIVER_MAJOR: u32 = 620;

/// Cards the module carries finished machine code for, from the default
/// architecture list in ggml/src/ggml-cuda/CMakeLists.txt at the pinned
/// commit for CUDA >= 12.9 (86-real, 89-real, 120a-real, 103-real,
/// 121a-real): RTX 30, RTX 40, RTX 50 and the Blackwell data center and
/// Spark parts. Everything else from 7.5 up runs on PTX (75-virtual,
/// 80-virtual, 90-virtual) and needs the R620 driver.
pub(crate) const NATIVE_COMPUTE_CAPS: &[(u32, u32)] = &[(8, 6), (8, 9), (10, 3), (12, 0), (12, 1)];

/// CUDA 13 dropped Maxwell, Pascal and Volta: the same CMakeLists adds
/// 50/61/70 only below CUDA 13. Those cards keep Vulkan.
pub(crate) const MIN_COMPUTE_CAP: (u32, u32) = (7, 5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ArchiveKind {
    Zip,
    TarXz,
}

/// One file taken out of an archive: its exact path inside the archive and
/// the name it gets in the pack. On Linux the real file behind a soname link
/// is taken and stored under the soname, so the pack holds no links.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct PackFile {
    pub member: &'static str,
    pub name: &'static str,
}

/// One download of the pack.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct PackArchive {
    /// Shown in the Downloads tray and the log.
    pub label: &'static str,
    pub url: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
    pub kind: ArchiveKind,
    pub files: &'static [PackFile],
}

/// Everything the pack of one platform consists of.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct PackPin {
    /// `windows-x86_64` / `linux-x86_64`, the redist platform names.
    pub platform: &'static str,
    pub nvidia: &'static [PackArchive],
    /// LU's ggml-cuda build. `None` until engine-cuda-pack.yml has run and
    /// its zip is on a LU release.
    pub module: Option<PackArchive>,
    /// The module's file name, the one `GGML_BACKEND_PATH` points at.
    pub module_file: &'static str,
    /// The day the module was built and published, for check-pin-age.mjs.
    /// `None` together with `module`.
    pub module_published: Option<&'static str>,
}

pub(crate) const PACK_WINDOWS_X64: PackPin = PackPin {
    platform: "windows-x86_64",
    nvidia: &[
        PackArchive {
            label: "CUDA runtime 13.5.37",
            url: "https://developer.download.nvidia.com/compute/cuda/redist/cuda_cudart/windows-x86_64/cuda_cudart-windows-x86_64-13.5.37-archive.zip",
            bytes: 2_742_330,
            sha256: "ef9747b13bd2c2c199a5f2756b56c94d0b5acf04556ce95ef4649122ee9b752a",
            kind: ArchiveKind::Zip,
            files: &[PackFile { member: "cuda_cudart-windows-x86_64-13.5.37-archive/bin/x64/cudart64_13.dll", name: "cudart64_13.dll" }],
        },
        PackArchive {
            label: "cuBLAS 13.10.0.20",
            url: "https://developer.download.nvidia.com/compute/cuda/redist/libcublas/windows-x86_64/libcublas-windows-x86_64-13.10.0.20-archive.zip",
            bytes: 426_404_439,
            sha256: "468d90ff5680fd08fd9130e6e443c6e0c934f2f98b6ae4189960b9d9039e8969",
            kind: ArchiveKind::Zip,
            files: &[
                PackFile { member: "libcublas-windows-x86_64-13.10.0.20-archive/bin/x64/cublas64_13.dll", name: "cublas64_13.dll" },
                PackFile { member: "libcublas-windows-x86_64-13.10.0.20-archive/bin/x64/cublasLt64_13.dll", name: "cublasLt64_13.dll" },
            ],
        },
    ],
    module: None,
    module_file: "ggml-cuda.dll",
    module_published: None,
};

pub(crate) const PACK_LINUX_X64: PackPin = PackPin {
    platform: "linux-x86_64",
    nvidia: &[
        PackArchive {
            label: "CUDA runtime 13.5.37",
            url: "https://developer.download.nvidia.com/compute/cuda/redist/cuda_cudart/linux-x86_64/cuda_cudart-linux-x86_64-13.5.37-archive.tar.xz",
            bytes: 1_694_180,
            sha256: "26ca1b8963ce1b73e0e77113c711730545cacaaee7233c0526477d96d4c621fe",
            kind: ArchiveKind::TarXz,
            files: &[PackFile { member: "cuda_cudart-linux-x86_64-13.5.37-archive/lib/libcudart.so.13.5.37", name: "libcudart.so.13" }],
        },
        PackArchive {
            label: "cuBLAS 13.10.0.20",
            url: "https://developer.download.nvidia.com/compute/cuda/redist/libcublas/linux-x86_64/libcublas-linux-x86_64-13.10.0.20-archive.tar.xz",
            bytes: 888_132_896,
            sha256: "6da2dd456733bc45235e344a6e6aab3e8f43fb775a835c5dc432f4a1fc9f93d2",
            kind: ArchiveKind::TarXz,
            files: &[
                PackFile { member: "libcublas-linux-x86_64-13.10.0.20-archive/lib/libcublas.so.13.10.0.20", name: "libcublas.so.13" },
                PackFile { member: "libcublas-linux-x86_64-13.10.0.20-archive/lib/libcublasLt.so.13.10.0.20", name: "libcublasLt.so.13" },
            ],
        },
    ],
    module: None,
    module_file: "libggml-cuda.so",
    module_published: None,
};

/// The pack for this system (`std::env::consts::OS` and `ARCH`). Only the two
/// platforms the engine ships a Vulkan build for on x86_64; macOS runs Metal,
/// and Windows/Linux on ARM have no LU engine with these modules.
pub(crate) fn pack_for(os: &str, arch: &str) -> Option<&'static PackPin> {
    match (os, arch) {
        ("windows", "x86_64") => Some(&PACK_WINDOWS_X64),
        ("linux", "x86_64") => Some(&PACK_LINUX_X64),
        _ => None,
    }
}

/// The folder name of an installed pack: commit and CUDA version, so a pack
/// of another engine build is never taken for this one.
pub(crate) fn pack_folder_name() -> String {
    format!("llama-{}-cuda-{}", &CUDA_PACK_LLAMA_COMMIT[..12], CUDA_VERSION)
}

/// Every archive of a pin in download order: NVIDIA's first, LU's module
/// last. `None` while the module is not built.
pub(crate) fn archives(pin: &'static PackPin) -> Option<Vec<&'static PackArchive>> {
    let module = pin.module.as_ref()?;
    let mut all: Vec<&'static PackArchive> = pin.nvidia.iter().collect();
    all.push(module);
    Some(all)
}

/// Bytes the whole pack downloads.
pub(crate) fn download_bytes(pin: &PackPin) -> u64 {
    pin.nvidia.iter().map(|a| a.bytes).sum::<u64>() + pin.module.as_ref().map(|m| m.bytes).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NV: &str = "https://developer.download.nvidia.com/compute/cuda/redist/";

    fn is_hex64(s: &str) -> bool {
        s.len() == 64 && s.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
    }

    #[test]
    fn the_module_is_built_from_the_engines_own_llama_commit_or_not_pinned_at_all() {
        // Whoever moves LLAMA_COMMIT in build-llama.sh must either build the
        // module again or empty its pin: a module of another commit can be
        // refused by the engine, or worse, load and disagree with it.
        let script = include_str!("../../../scripts/build-llama.sh");
        let engine = script
            .lines()
            .find_map(|l| l.strip_prefix("LLAMA_COMMIT=\"${LLAMA_COMMIT:-"))
            .and_then(|rest| rest.split('}').next())
            .expect("build-llama.sh names LLAMA_COMMIT");
        for pin in [&PACK_WINDOWS_X64, &PACK_LINUX_X64] {
            if pin.module.is_some() {
                assert_eq!(CUDA_PACK_LLAMA_COMMIT, engine, "{}: the CUDA module pin names another llama.cpp commit than the engine; rebuild it with engine-cuda-pack.yml or set module to None", pin.platform);
            }
        }
        assert_eq!(CUDA_PACK_LLAMA_COMMIT.len(), 40);
    }

    #[test]
    fn the_build_script_builds_the_cuda_version_this_pin_downloads() {
        let script = include_str!("../../../scripts/build-llama-cuda-pack.sh");
        let major_minor: String = CUDA_VERSION.split('.').take(2).collect::<Vec<_>>().join(".");
        assert!(script.contains(&format!("CUDA_EXPECTED=\"${{CUDA_EXPECTED:-{major_minor}}}\"")), "build-llama-cuda-pack.sh expects CUDA {major_minor}");
    }

    #[test]
    fn every_nvidia_file_comes_from_nvidias_own_redist_server() {
        for pin in [&PACK_WINDOWS_X64, &PACK_LINUX_X64] {
            assert!(!pin.nvidia.is_empty());
            for a in pin.nvidia {
                assert!(a.url.starts_with(NV), "{}", a.url);
                assert!(a.url.contains(pin.platform), "{}", a.url);
                assert!(is_hex64(a.sha256), "{}", a.url);
                assert!(a.bytes > 1_000_000, "{}", a.url);
                let file = a.url.rsplit('/').next().unwrap();
                let stem = file.trim_end_matches(".zip").trim_end_matches(".tar.xz");
                assert_eq!(a.kind == ArchiveKind::Zip, file.ends_with(".zip"), "{file}");
                assert_eq!(a.kind == ArchiveKind::TarXz, file.ends_with(".tar.xz"), "{file}");
                for f in a.files {
                    assert!(f.member.starts_with(&format!("{stem}/")), "{} is not inside {stem}", f.member);
                    assert!(!f.name.contains('/') && !f.name.contains('\\'), "{}", f.name);
                }
            }
        }
    }

    #[test]
    fn the_pack_holds_exactly_what_the_module_links_against() {
        // ggml/src/ggml-cuda/CMakeLists.txt links CUDA::cudart, CUDA::cublas
        // and CUDA::cublasLt (the non-static branch). The driver library
        // (nvcuda.dll / libcuda.so.1) comes with the driver, never with LU.
        let names = |pin: &PackPin| pin.nvidia.iter().flat_map(|a| a.files.iter().map(|f| f.name)).collect::<Vec<_>>();
        assert_eq!(names(&PACK_WINDOWS_X64), vec!["cudart64_13.dll", "cublas64_13.dll", "cublasLt64_13.dll"]);
        assert_eq!(names(&PACK_LINUX_X64), vec!["libcudart.so.13", "libcublas.so.13", "libcublasLt.so.13"]);
    }

    #[test]
    fn a_built_module_carries_its_digest_its_day_and_a_lu_release_address() {
        for pin in [&PACK_WINDOWS_X64, &PACK_LINUX_X64] {
            assert_eq!(pin.module.is_some(), pin.module_published.is_some(), "{}", pin.platform);
            if let Some(m) = &pin.module {
                assert!(m.url.starts_with("https://github.com/purpledoubled/locally-uncensored/releases/download/"), "{}", m.url);
                assert!(!m.url.contains("latest"));
                assert!(is_hex64(m.sha256));
                assert_eq!(m.kind, ArchiveKind::Zip);
                assert_eq!(m.files.len(), 1);
                assert_eq!(m.files[0].name, pin.module_file);
                let day = pin.module_published.unwrap();
                chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").expect("module_published reads YYYY-MM-DD");
            }
        }
    }

    #[test]
    fn the_publish_day_is_a_real_date_for_the_age_check() {
        chrono::NaiveDate::parse_from_str(CUDA_PUBLISHED, "%Y-%m-%d").expect("CUDA_PUBLISHED must read YYYY-MM-DD");
        assert!(CUDA_MANIFEST_URL.ends_with(&format!("redistrib_{CUDA_VERSION}.json")));
    }

    #[test]
    fn only_windows_and_linux_on_x86_64_have_a_pack() {
        assert_eq!(pack_for("windows", "x86_64"), Some(&PACK_WINDOWS_X64));
        assert_eq!(pack_for("linux", "x86_64"), Some(&PACK_LINUX_X64));
        assert_eq!(pack_for("windows", "aarch64"), None);
        assert_eq!(pack_for("linux", "aarch64"), None);
        assert_eq!(pack_for("macos", "aarch64"), None);
        assert_eq!(pack_for("android", "aarch64"), None);
    }

    #[test]
    fn without_a_module_there_is_nothing_to_download() {
        assert!(archives(&PACK_WINDOWS_X64).is_none() || PACK_WINDOWS_X64.module.is_some());
        assert_eq!(download_bytes(&PACK_WINDOWS_X64), 2_742_330 + 426_404_439 + PACK_WINDOWS_X64.module.as_ref().map(|m| m.bytes).unwrap_or(0));
        assert!(pack_folder_name().starts_with("llama-19bc41dbb41e-cuda-13.5.0"));
    }

    #[test]
    fn the_driver_floor_is_below_the_full_branch() {
        const { assert!(CUDA_MIN_DRIVER_MAJOR < CUDA_FULL_DRIVER_MAJOR) };
        assert!(NATIVE_COMPUTE_CAPS.iter().all(|c| *c >= MIN_COMPUTE_CAP));
    }
}
