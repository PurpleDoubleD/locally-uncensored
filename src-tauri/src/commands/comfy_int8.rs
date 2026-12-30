//! int8 models on AMD cards without int8 math (GH #400).
//!
//! An RX 6650 XT ended every MiniMax H3 run in HIPBLAS_STATUS_INVALID_VALUE:
//! PyTorch multiplies int8 through hipBLASLt, which has no kernels for RDNA 2
//! and older (`torch_wheels::amd_coverage`), and ComfyUI v0.46.0 does not ask.
//! It has a way around it, the one it takes on a Mac: weights turned into
//! floating point layer by layer. The pack in `resources/comfy_nodes` makes it
//! take that way on a card that fails a one time test. Everything about the
//! test and its two hooks is written there.
//!
//! The pack gets in through ComfyUI's own `custom_nodes` key of an
//! extra-model-paths file, from LU's data folder, so no file of the user's
//! ComfyUI is touched. Handed over only on a machine with an AMD card. A
//! ComfyUI the user started has none of it; the words for that case are in
//! `src/lib/amd-int8.ts`.

use std::path::Path;

const PACK: &str = include_str!("../../resources/comfy_nodes/lu_amd_int8/__init__.py");
const PACK_NAME: &str = "lu_amd_int8";

/// What a start of ComfyUI gets for this, nothing without an AMD card.
///
/// A folder that cannot be written costs int8 on such a card, never the start.
pub(crate) fn start_args() -> Vec<String> {
    if !crate::commands::torch_wheels::gpu_vendor_facts().1 {
        return Vec::new();
    }
    let dir = match crate::commands::custom_models::extra_model_paths_file() {
        Ok(f) => f.with_file_name("comfy_nodes"),
        Err(e) => {
            eprintln!("[ComfyUI] int8 on AMD: {e}");
            return Vec::new();
        }
    };
    write_to(&dir).unwrap_or_else(|e| {
        eprintln!("[ComfyUI] int8 on AMD: pack not written: {}", crate::os_error::english(&e));
        Vec::new()
    })
}

/// The pack under `dir` and the file that names `dir`, written on every start
/// so an update of LU reaches it.
fn write_to(dir: &Path) -> std::io::Result<Vec<String>> {
    let pack = dir.join(PACK_NAME);
    std::fs::create_dir_all(&pack)?;
    std::fs::write(pack.join("__init__.py"), PACK)?;
    // Beside the folder, not in it: ComfyUI loads what lies in there.
    let config = dir.with_extension("yaml");
    std::fs::write(
        &config,
        format!("# Written by LU on every start of ComfyUI.\nlu_nodes:\n{}", super::custom_models::yaml_path_line("custom_nodes", dir)),
    )?;
    Ok(vec!["--extra-model-paths-config".into(), config.to_string_lossy().into_owned()])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_start_gets_a_file_that_names_the_folder_of_the_pack() {
        let tmp = tempfile::tempdir().unwrap();
        // A quote in the path is where a hand made YAML line breaks.
        let dir = tmp.path().join("O'Brien").join("comfy_nodes");
        std::fs::create_dir_all(dir.join(PACK_NAME)).unwrap();
        std::fs::write(dir.join(PACK_NAME).join("__init__.py"), "an older LU").unwrap();
        let args = write_to(&dir).unwrap();
        assert_eq!(args[0], "--extra-model-paths-config");
        let entries = crate::commands::comfy_user_paths::parse_extra_model_paths(
            &std::fs::read_to_string(&args[1]).unwrap(), "/", Path::new(&args[1]), None, &|_: &str| None,
        )
        .unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!((entries[0].key.as_str(), entries[0].path.as_path()), ("custom_nodes", dir.as_path()));
        assert_eq!(std::fs::read_to_string(dir.join(PACK_NAME).join("__init__.py")).unwrap(), PACK);
        // Nothing but the pack lies where ComfyUI loads everything.
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    }

    #[test]
    fn both_starts_of_comfyui_hand_it_over() {
        let src = include_str!("process.rs").split("#[cfg(test)]").next().unwrap();
        for name in ["fn start_comfyui_blocking", "fn auto_start_comfyui"] {
            let body = &src[src.find(name).unwrap()..];
            let body = &body[..body.find("\n}\n").unwrap()];
            assert!(body.contains("comfy_int8::start_args()") && body.contains("comfy_args.extend(int8_args"), "{name}");
        }
    }
}
