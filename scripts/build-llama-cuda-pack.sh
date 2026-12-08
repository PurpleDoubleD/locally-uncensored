#!/usr/bin/env bash
#
# build-llama-cuda-pack.sh: build the CUDA module of the LU Engine (314-CUDA).
#
# The engine LU ships on Windows and Linux is llama-server built with
# GGML_BACKEND_DL (scripts/build-llama.sh): its CPU kernels and Vulkan are
# loadable modules next to it. This script builds ONE more module,
# ggml-cuda.dll / libggml-cuda.so, from the SAME pinned llama.cpp commit with
# the SAME LU patches, so it fits the ggml-base that ships with the app. It
# builds nothing else: the exe and the other modules stay what the release
# built. The app downloads the result on request (cuda_pack_pin.rs,
# engine_cuda.rs); NVIDIA's runtime libraries come from NVIDIA, not from here.
#
# The cmake line follows llama.cpp's own release workflow at the pin
# (.github/workflows/release.yml, job windows-cuda: GGML_BACKEND_DL=ON,
# GGML_NATIVE=OFF, GGML_CPU=OFF, GGML_CUDA=ON, target ggml-cuda), with the
# default CUDA architecture list of ggml/src/ggml-cuda/CMakeLists.txt.
#
# Usage (CI: .github/workflows/engine-cuda-pack.yml; by hand on Linux works
# the same, a CUDA toolkit 13.5 with nvcc on PATH is all it needs, no card):
#   scripts/build-llama-cuda-pack.sh                         # host triple
#   scripts/build-llama-cuda-pack.sh x86_64-unknown-linux-gnu
#   scripts/build-llama-cuda-pack.sh x86_64-pc-windows-msvc  # Git Bash + MSVC env
#
# Output: dist/engine-cuda/lu-ggml-cuda-<tag>-cuda<ver>-<platform>.zip with
# the module as its only entry, and the size and SHA-256 of zip and module
# printed as the lines that go into cuda_pack_pin.rs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Reuse the engine build's pin, source checks and patch handling: one place
# names the llama.cpp commit, and the module cannot drift from it.
# shellcheck source=build-llama.sh
. "$SCRIPT_DIR/build-llama.sh"

# The CUDA release this module is built against. Kept in step with
# CUDA_VERSION in src-tauri/src/commands/cuda_pack_pin.rs (a cargo test
# compares the two).
CUDA_EXPECTED="${CUDA_EXPECTED:-13.5}"
OUT_DIR="${LLAMA_CUDA_OUT_DIR:-$REPO_ROOT/dist/engine-cuda}"

cuda_log() { printf '\033[1;32m[cuda-pack]\033[0m %s\n' "$*"; }

cuda_platform_for() {
  case "$1" in
    x86_64-pc-windows-msvc)   echo "windows-x86_64" ;;
    x86_64-unknown-linux-gnu) echo "linux-x86_64" ;;
    *) die "the CUDA pack is built for x86_64-pc-windows-msvc and x86_64-unknown-linux-gnu only, not $1" ;;
  esac
}

cuda_module_name_for() {
  case "$1" in
    *-windows-*) echo "ggml-cuda.dll" ;;
    *)           echo "libggml-cuda.so" ;;
  esac
}

# The cmake flags for the module. GGML_CPU=OFF: the CPU backends ship with
# the app already. GGML_CUDA_NCCL=OFF: NCCL is one more NVIDIA library the
# pack would have to carry, for multi-card tensor parallel LU does not use.
# Linux: $ORIGIN RPATH as for the engine (build-llama.sh, BLOCKER B3), so the
# module finds the NVIDIA libraries the app puts next to it.
cuda_cmake_flags_for() {
  local common="-DLLAMA_OPENSSL=OFF -DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF -DGGML_NATIVE=OFF -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON -DGGML_BACKEND_DL=ON -DGGML_CPU=OFF -DGGML_CUDA=ON -DGGML_CUDA_NCCL=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_TOOLS=OFF -DLLAMA_BUILD_SERVER=OFF"
  case "$1" in
    *-windows-*) echo "$common" ;;
    *)           echo "$common -DCMAKE_BUILD_RPATH_USE_ORIGIN=ON" ;;
  esac
}

# nvcc must be the release the pin downloads the runtime of: a module built
# with another CUDA asks for other library names (cudart64_12 against _13).
require_cuda() {
  command -v nvcc >/dev/null 2>&1 || die "nvcc not found: install the CUDA toolkit $CUDA_EXPECTED and put its bin folder on PATH"
  local ver
  ver="$(nvcc --version | sed -n 's/.*release \([0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n1)"
  [ "$ver" = "$CUDA_EXPECTED" ] || die "nvcc is CUDA $ver, the pack is pinned to CUDA $CUDA_EXPECTED (set CUDA_EXPECTED only together with cuda_pack_pin.rs)"
  cuda_log "nvcc is CUDA $ver"
}

# On Linux the module must find its NVIDIA libraries next to itself and must
# not point into this machine's build or toolkit folders.
check_linux_module() {
  local so="$1"
  command -v readelf >/dev/null 2>&1 || { cuda_log "readelf not found, RPATH not checked"; return 0; }
  local dyn; dyn="$(readelf -d "$so")"
  printf '%s\n' "$dyn" | grep -E 'NEEDED|RPATH|RUNPATH' || true
  printf '%s\n' "$dyn" | grep -Eq '(RPATH|RUNPATH).*\$ORIGIN' || die "$so carries no \$ORIGIN RPATH"
  if printf '%s\n' "$dyn" | grep -E '(RPATH|RUNPATH)' | grep -Eq "$CACHE_DIR|/usr/local/cuda"; then
    die "$so carries an absolute RPATH into the build machine"
  fi
  local lib
  for lib in libcudart.so.13 libcublas.so.13 libcublasLt.so.13; do
    printf '%s\n' "$dyn" | grep -q "\[$lib\]" || die "$so does not link $lib, so cuda_pack_pin.rs would ship the wrong runtime"
  done
}

build_cuda_module() {
  local triple="$1"
  local platform module build_dir flags tag_short
  platform="$(cuda_platform_for "$triple")"
  module="$(cuda_module_name_for "$triple")"
  build_dir="$CACHE_DIR/build-cuda-$triple"
  flags="$(cuda_cmake_flags_for "$triple")"

  require_cmake
  require_cuda
  ensure_src
  fresh_build_dir "$build_dir" "$(build_stamp "$flags")"

  cuda_log "configuring $triple ($platform) in $build_dir"
  # shellcheck disable=SC2086
  cmake -S "$SRC_DIR" -B "$build_dir" $flags
  local jobs="${LLAMA_CUDA_JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"
  cuda_log "building ggml-cuda with $jobs jobs (this takes a while)"
  cmake --build "$build_dir" --config Release --target ggml-cuda -j "$jobs"

  local built
  built="$(find "$build_dir" -name "$module" -type f | head -n1)"
  [ -n "$built" ] || die "cmake did not produce $module under $build_dir"
  case "$triple" in
    *-linux-*) check_linux_module "$built" ;;
  esac

  mkdir -p "$OUT_DIR"
  local stage="$OUT_DIR/stage-$platform"
  rm -rf "$stage"
  mkdir -p "$stage"
  cp "$built" "$stage/$module"
  local zip_name="lu-ggml-cuda-$LLAMA_TAG-cuda$CUDA_EXPECTED-$platform.zip"
  rm -f "$OUT_DIR/$zip_name"
  # cmake's own zip writer: there on every machine that got this far.
  (cd "$stage" && cmake -E tar cf "$OUT_DIR/$zip_name" --format=zip "$module")
  local zip_sha mod_sha zip_bytes
  zip_sha="$(sha256_of "$OUT_DIR/$zip_name")"
  mod_sha="$(sha256_of "$stage/$module")"
  zip_bytes="$(wc -c < "$OUT_DIR/$zip_name" | tr -d ' ')"
  rm -rf "$stage"
  tag_short="${LLAMA_COMMIT:0:12}"

  cuda_log "done: $OUT_DIR/$zip_name"
  cat <<EOF_PIN
--- cuda_pack_pin.rs, $platform (llama.cpp $LLAMA_TAG, $tag_short, CUDA $CUDA_EXPECTED) ---
    module: Some(PackArchive {
        label: "LU CUDA module $LLAMA_TAG",
        url: "https://github.com/purpledoubled/locally-uncensored/releases/download/<release tag>/$zip_name",
        bytes: $zip_bytes,
        sha256: "$zip_sha",
        kind: ArchiveKind::Zip,
        files: &[PackFile { member: "$module", name: "$module" }],
    }),
    module_published: Some("<YYYY-MM-DD of the release>"),
    // module itself: sha256 $mod_sha
EOF_PIN
}

cuda_main() {
  local triples=("$@")
  [ "${#triples[@]}" -gt 0 ] || triples=("$(host_triple)")
  local t
  for t in "${triples[@]}"; do
    build_cuda_module "$t"
  done
}

if [ "${BASH_SOURCE[0]}" = "${0}" ]; then
  cuda_main "$@"
fi
