---
name: lu-release-pins
description: Bump Locally Uncensored's pinned downloadable binaries and ComfyUI/node pack versions before a release. Use when updating cloudflared, llama.cpp, CUDA pack, ComfyUI, or LU node packs per the CONTRIBUTING pin table.
---

# Locally Uncensored — release pins

Before a release, move only the pins that are due. Source of truth: **Pins that move with a release** in [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Pin table

| What | Where | How |
|------|-------|-----|
| cloudflared | `src-tauri/src/commands/cloudflared_pin.rs` | Version, publish day, asset sizes + digests from the GitHub API for `cloudflare/cloudflared`. trycloudflare rejects old clients — `node scripts/check-pin-age.mjs --strict` fails above 45 days. Smoke a real tunnel after moving. |
| llama.cpp (LU Engine) | `scripts/build-llama.sh` (`LLAMA_TAG`, `LLAMA_COMMIT`) | Change tag+full commit SHA, rebuild, `scripts/build-llama.sh --check`, Metal shader check when relevant. CUDA pack must match (below). |
| CUDA pack | `src-tauri/src/commands/cuda_pack_pin.rs`, `scripts/build-llama-cuda-pack.sh`, `.github/workflows/engine-cuda-pack.yml` | Move only with the llama.cpp module. Sizes/SHA-256 from NVIDIA `redistrib_<version>.json` for the CUDA version llama.cpp builds with. Or set `module: None` (tests + `check-pin-age.mjs --strict` enforce consistency). |
| ComfyUI | `src-tauri/src/commands/install/comfy_pin.rs` (`COMFYUI_PIN` tag+commit) | Only after a real GPU render on the new version. Keep ≥ highest "needs ComfyUI X" gate in `src/api`. |
| Video node packs | `src-tauri/src/commands/install/lu_node_packs.rs` | `git ls-remote <repo> HEAD`, then one real workflow per pack. Keep in sync with `CUSTOM_NODE_REGISTRY` in `src/api/model-bundles.ts` (Vitest compares them). |

## Age check

```bash
node scripts/check-pin-age.mjs            # warn if cloudflared pin > 45 days
node scripts/check-pin-age.mjs --strict   # exit 1 (release / CI gate)
```

Script location: `scripts/check-pin-age.mjs` (reads `cloudflared_pin.rs`; also checks CUDA pack vs engine).

## Workflow

1. Read the current constants in the file you are changing — do not invent versions.
2. Update checksums/sizes/commits exactly as upstream publishes them.
3. Run the matching rebuild or install path from CONTRIBUTING (engine build, ComfyUI update, tunnel smoke).
4. Run:

```bash
node scripts/check-pin-age.mjs --strict
npx tsc --noEmit
npm test
cd src-tauri && cargo test
```

5. Note the bump in release notes / CHANGELOG only when cutting the release that ships it.

Never bump a pin "while here" without the evidence column in the CONTRIBUTING table (render, tunnel, or rebuild).
