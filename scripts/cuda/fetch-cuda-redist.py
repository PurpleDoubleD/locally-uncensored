#!/usr/bin/env python3
"""Install a CUDA toolkit for building the LU Engine's CUDA module (314-CUDA).

Fetches components from NVIDIA's redist server into one folder, the same
components llama.cpp's own release workflow installs at the pinned commit
(.github/actions/windows-setup-cuda, CUDA 13.5). Trust is anchored in ONE
pinned hash: the manifest's SHA-256 is checked first, and every archive is
then checked against the size and SHA-256 the manifest names for it. Nothing
that fails a check is unpacked.

    python3 -I scripts/cuda/fetch-cuda-redist.py <manifest-url> <manifest-sha256> \
        <platform> <dest> <component> [<component> ...]

platform: linux-x86_64 or windows-x86_64. Used by
.github/workflows/engine-cuda-pack.yml; runs the same by hand on Linux.
"""

import hashlib
import json
import os
import shutil
import sys
import tarfile
import tempfile
import urllib.request
import zipfile

BASE = "https://developer.download.nvidia.com/compute/cuda/redist/"


def fetch(url: str, path: str) -> None:
    if not url.startswith(BASE):
        sys.exit(f"refusing a download outside NVIDIA's redist server: {url}")
    with urllib.request.urlopen(url, timeout=60) as resp, open(path, "wb") as out:
        shutil.copyfileobj(resp, out, 1 << 20)


def sha256_of(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def merge_tree(src: str, dest: str) -> None:
    for root, dirs, files in os.walk(src):
        rel = os.path.relpath(root, src)
        target = os.path.join(dest, rel) if rel != "." else dest
        os.makedirs(target, exist_ok=True)
        for name in files + [d for d in dirs if os.path.islink(os.path.join(root, d))]:
            s = os.path.join(root, name)
            d = os.path.join(target, name)
            if os.path.lexists(d):
                if os.path.isdir(d) and not os.path.islink(d):
                    shutil.rmtree(d)
                else:
                    os.remove(d)
            if os.path.islink(s):
                os.symlink(os.readlink(s), d)
            else:
                shutil.copy2(s, d)


def unpack(archive: str, dest: str) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        if archive.endswith(".zip"):
            with zipfile.ZipFile(archive) as z:
                for info in z.infolist():
                    name = os.path.normpath(info.filename)
                    if name.startswith("..") or os.path.isabs(name):
                        sys.exit(f"unsafe path in {archive}: {info.filename}")
                z.extractall(tmp)
        else:
            with tarfile.open(archive, "r:xz") as t:
                # The data filter refuses absolute paths, links out of the
                # tree and device files (Python 3.12+).
                t.extractall(tmp, filter="data")
        tops = os.listdir(tmp)
        if len(tops) != 1:
            sys.exit(f"{archive} does not have one top folder")
        merge_tree(os.path.join(tmp, tops[0]), dest)


def link_lib64(platform: str, dest: str) -> None:
    """The Linux archives unpack their libraries into lib/, and nvcc.profile
    looks in lib64/ (the layout of NVIDIA's own installer). Without the link
    CMake's compiler check ends on "cannot find -lcudadevrt" (Linux run,
    27.11.2026)."""
    lib, lib64 = os.path.join(dest, "lib"), os.path.join(dest, "lib64")
    if platform.startswith("linux") and os.path.isdir(lib) and not os.path.lexists(lib64):
        os.symlink("lib", lib64)


def main() -> None:
    if len(sys.argv) < 6:
        sys.exit(__doc__)
    manifest_url, manifest_sha, platform, dest = sys.argv[1:5]
    components = sys.argv[5:]
    os.makedirs(dest, exist_ok=True)
    with tempfile.TemporaryDirectory() as work:
        mpath = os.path.join(work, "manifest.json")
        fetch(manifest_url, mpath)
        got = sha256_of(mpath)
        if got != manifest_sha.lower():
            sys.exit(f"manifest sha256 {got}, expected {manifest_sha}")
        with open(mpath, encoding="utf-8") as f:
            manifest = json.load(f)
        for comp in components:
            entry = manifest.get(comp, {}).get(platform)
            if not entry:
                sys.exit(f"{comp} has no {platform} archive in the manifest")
            url = BASE + entry["relative_path"]
            path = os.path.join(work, os.path.basename(entry["relative_path"]))
            print(f"{comp} {manifest[comp]['version']}: {url}", flush=True)
            fetch(url, path)
            size = os.path.getsize(path)
            if size != int(entry["size"]):
                sys.exit(f"{comp}: {size} bytes, the manifest says {entry['size']}")
            got = sha256_of(path)
            if got != entry["sha256"]:
                sys.exit(f"{comp}: sha256 {got}, the manifest says {entry['sha256']}")
            unpack(path, dest)
            os.remove(path)
    link_lib64(platform, dest)
    print(f"CUDA components installed in {dest}")


if __name__ == "__main__":
    main()
