---
name: lu-dev-setup
description: Set up and run the Locally Uncensored (Tauri 2 + React/TypeScript + Rust) desktop studio for development. Use when cloning the repo, choosing among tauri:dev / browser-only / production build, or running typecheck, Vitest, ESLint, and cargo checks.
---

# Locally Uncensored — dev setup

Read [CONTRIBUTING.md](../../CONTRIBUTING.md) and the "Build from source" block in [README.md](../../README.md) before changing tooling.

## Prerequisites

- **Node.js** 22+ (`engines.node` in `package.json`; `.nvmrc` if present)
- **Rust** 1.95 or newer (`rustup update stable`) — older compilers fail (sysinfo 0.39)
- **Git**
- **Ollama** for local text-model testing ([ollama.com](https://ollama.com/))
- **ComfyUI** only if you touch image/video generation

Optional bootstrap scripts: `setup.sh` (Linux/macOS), `setup.bat` / `setup.ps1` (Windows).

## Install

```bash
npm install
```

## Three workflows

| Goal | Command | Notes |
|------|---------|-------|
| Full desktop (default) | `npm run tauri:dev` | Hot-reload React + live Rust rebuilds. Use for ~95% of work. |
| Browser UI only | `npm run dev` | Vite at `http://localhost:5273`. No Tauri invokes (`backendCall`, filesystem, auto-update). |
| Real installer | `npm run tauri:build` | Bundles under `src-tauri/target/release/bundle/`. |

`npm run tauri` is the raw Tauri CLI; prefer the `tauri:dev` / `tauri:build` scripts above.

### LU Engine sidecar

`tauri.conf` expects `src-tauri/bin/lu-llama-server-<triple>[.exe]` (and platform companions). It is not in git.

- Build: `scripts/build-llama.sh` (optional `--check`)
- Or copy from a [Release](https://github.com/PurpleDoubleD/locally-uncensored/releases) into the paths in CONTRIBUTING.md
- CI stubs empty placeholders for `cargo check` / `cargo test` / `cargo clippy` only — do not use stubs for a runnable app (see CONTRIBUTING / GH #207)

### Own ComfyUI under `tauri:dev`

If you point the app at a ComfyUI you started yourself, CORS must allow Vite:

```bash
python main.py --listen 127.0.0.1 --port 8188 --enable-cors-header "*"
```

LU's auto-started ComfyUI already passes that flag.

## Checks before a PR

From the repo root (as in CONTRIBUTING.md and `.github/workflows/ci.yml`):

```bash
npx tsc --noEmit          # or: npm run typecheck  (tsc -b --force)
npm test                  # vitest run
npm run lint              # eslint .
```

If you touched Rust under `src-tauri/`:

```bash
cd src-tauri
cargo test
cargo clippy --all-targets -- -D warnings
```

Behaviour changes need a Vitest test next to the code (`__tests__/`), a `#[test]` in the Rust module, and/or a Playwright spec in `e2e/`.

## Layout quick map

```
src/           React/TS UI, API clients, stores
src/api/       Ollama, ComfyUI, providers, MCP client
src-tauri/     Rust/Tauri backend
docs/          Website + guides (GitHub Pages)
scripts/       Build, pin-age, release helpers
```

Commit messages: short and descriptive (no conventional-commit requirement). License: AGPL-3.0-only.
