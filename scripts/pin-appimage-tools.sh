#!/usr/bin/env bash
# Puts the AppImage tools of tauri's bundler into its cache, each checked
# against scripts/appimage-tools.sha256, before `tauri build` runs. The bundler
# fetches nothing that is already there, so a file that changed at its address
# stops the build here instead of reaching a release unseen.
#
#   scripts/pin-appimage-tools.sh [cache-dir]     (default: ~/.cache/tauri)
#   LU_APPIMAGE_TOOLS_FROM=<dir>  take the files from a folder instead of the
#                                 network (the test of this script)
#
# The runtime (runtime-x86_64) is the first code that runs when somebody starts
# the AppImage. appimagetool fetches it from an address that moves unless it is
# handed a file, so the pinned one lies in its own folder and LDAI_RUNTIME_FILE
# names it: linuxdeploy-plugin-appimage passes that on as --runtime-file. In
# Actions the variable is set for every later step of the job.
# scripts/check-appimage-runtime.mjs compares the runtime in the built AppImage.
# Beside its sha256 its GnuPG signature has to be good, by exactly this key.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
list="$here/appimage-tools.sha256"
cache="${1:-${XDG_CACHE_HOME:-$HOME/.cache}/tauri}"
from="${LU_APPIMAGE_TOOLS_FROM:-}"
runtime_key="$here/appimage-runtime-key.asc"
runtime_fingerprint="570C77ACEA40C0F1B758902CBF96CCA56490F695"

sum() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

mkdir -p "$cache"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

count=0
while read -r want name url; do
  case "$want" in ''|'#'*) continue ;; esac
  if [ -n "$from" ]; then
    cp "$from/$name" "$work/$name"
  else
    curl -fsSL --retry 3 --max-time 300 -o "$work/$name" "$url"
  fi
  got="$(sum "$work/$name")"
  if [ "$got" != "$want" ]; then
    echo "FAIL: $name is not the pinned file." >&2
    echo "  address: $url" >&2
    echo "  pinned:  $want" >&2
    echo "  fetched: $got" >&2
    echo "  Nothing was put into $cache. Read what changed before moving the pin (scripts/appimage-tools.sha256)." >&2
    exit 1
  fi
  # What the bundler does to its copy of linuxdeploy after the download: the
  # AppImage magic bytes are cleared so it runs where FUSE is missing.
  if [ "$name" = "linuxdeploy-x86_64.AppImage" ]; then
    printf '\0\0\0' | dd of="$work/$name" bs=1 seek=8 conv=notrunc 2>/dev/null
  fi
  chmod 0755 "$work/$name"
  echo "ok  $name  $want"
  count=$((count + 1))
done < "$list"

[ "$count" -eq 7 ] || { echo "FAIL: $count of 7 files checked, the list was not read whole." >&2; exit 1; }

# A keyring of its own with this one key in it. VALIDSIG ends with the
# fingerprint of the primary key, so another key in the file would not pass.
keys="$(mktemp -d)"
trap 'rm -rf "$work" "$keys"' EXIT
gpg --homedir "$keys" --batch --quiet --import "$runtime_key"
status="$(gpg --homedir "$keys" --batch --status-fd 1 --verify "$work/runtime-x86_64.sig" "$work/runtime-x86_64" 2>/dev/null || true)"
if ! grep -qE "^\[GNUPG:\] VALIDSIG .* $runtime_fingerprint\$" <<< "$status"; then
  echo "FAIL: runtime-x86_64 is not signed by $runtime_fingerprint." >&2
  echo "$status" >&2
  exit 1
fi
echo "ok  runtime-x86_64.sig  good signature by $runtime_fingerprint"
rm -f "$work/runtime-x86_64.sig"

# All seven are the pinned files: only now do the six that are used move on.
runtime="$cache/lu-appimage-runtime/runtime-x86_64"
mkdir -p "$(dirname "$runtime")"
mv -f "$work/runtime-x86_64" "$runtime"
mv -f "$work"/* "$cache"/
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "LDAI_RUNTIME_FILE=$runtime" >> "$GITHUB_ENV"
else
  echo "For a build outside Actions: export LDAI_RUNTIME_FILE=$runtime"
fi
echo "AppImage tools pinned in $cache, runtime in $runtime"
