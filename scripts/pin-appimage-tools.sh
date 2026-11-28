#!/usr/bin/env bash
# Puts the AppImage tools of tauri's bundler into its cache, each checked
# against scripts/appimage-tools.sha256, before `tauri build` runs. The bundler
# fetches nothing that is already there, so a file that changed at its address
# stops the build here instead of reaching a release unseen.
#
#   scripts/pin-appimage-tools.sh [cache-dir]     (default: ~/.cache/tauri)
#   LU_APPIMAGE_TOOLS_FROM=<dir>  take the files from a folder instead of the
#                                 network (the test of this script)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
list="$here/appimage-tools.sha256"
cache="${1:-${XDG_CACHE_HOME:-$HOME/.cache}/tauri}"
from="${LU_APPIMAGE_TOOLS_FROM:-}"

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

[ "$count" -eq 5 ] || { echo "FAIL: $count of 5 tools checked, the list was not read whole." >&2; exit 1; }
# All five are the pinned files: only now do they reach the cache.
mv -f "$work"/* "$cache"/
echo "AppImage tools pinned in $cache"
