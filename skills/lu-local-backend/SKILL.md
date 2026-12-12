---
name: lu-local-backend
description: Connect or debug a local chat model backend in Locally Uncensored (Ollama, LM Studio, LU Engine, OpenAI-compatible slots). Use when adding provider wiring, onboarding backend selection, Ollama host config, or LM Studio discovery.
---

# Locally Uncensored — local model backends

The app finds engines already on the machine and can install Ollama or ship its own **LU Engine** (bundled `llama-server`). README "Bring your own engine" lists: Ollama, LM Studio, Jan, GPT4All, KoboldCpp, llama.cpp, vLLM, LocalAI, text-generation-webui, TabbyAPI, Aphrodite, SGLang, plus optional cloud keys.

## Where the code lives

| Concern | Path |
|---------|------|
| Onboarding pick (builtin / ollama / openai-compat) | `src/lib/onboarding-backend.ts` (`BUILTIN_BACKEND_ID`, `OnboardingBackendKind`) |
| Ollama HTTP base + URL helpers | `src/api/backend.ts` (`setOllamaBase`, `getOllamaBase`, `ollamaUrl`; default `http://localhost:11434`) |
| Ollama client / pull / load | `src/api/ollama.ts` |
| LM Studio helpers | `src/api/lmstudio.ts` |
| Provider clients | `src/api/providers/` (`ollama-provider.ts`, `openai-provider.ts`, `compat-slot-provider.ts`, `registry.ts`) |
| Provider settings UI | `src/components/settings/ProviderConfig.tsx`, `BuiltinEngineSettings.tsx` |
| Rust: find/start Ollama, set host | `src-tauri/src/commands/process.rs` (`find_ollama`, Ollama base URL), `src-tauri/src/commands/install/ollama.rs` |
| Health probes | `src-tauri/src/commands/health.rs` |

Cloud / keyed providers (OpenAI, Anthropic, OpenRouter, …) also go through `src/api/providers/` and the settings providers UI; local mode does not need an account.

## Typical agent tasks

1. **Ollama already running** — ensure Settings (or onboarding) selects Ollama; base URL defaults to `http://localhost:11434`. Remote Ollama: user sets host via the GUI path backed by `set_ollama_host` / `get_ollama_host` in `src/api/backend.ts`.
2. **OpenAI-compatible engine** (LM Studio, llama.cpp server, vLLM, …) — add/configure an OpenAI-compatible provider slot (`CompatSlotProvider` / `openaiEntries` in the provider store). LM Studio is commonly `http://localhost:1234/v1`.
3. **No engine** — LU Engine sidecar (`scripts/build-llama.sh` or copy from a release); onboarding falls back to `BUILTIN_BACKEND_ID` when Ollama is not ready (`src/lib/onboarding-backend.ts`).

## Do not invent backends

Only document or wire engines the repo already detects or configures. Prefer extending existing providers and Rust install/health commands over a new parallel client.

## Checks

```bash
npx tsc --noEmit
npm test
# if Rust install/process/health changed:
cd src-tauri && cargo test
```

Related Vitest areas: `src/api/__tests__/`, `src/api/providers/__tests__/`, onboarding/model-path tests under `src/dev/` and `src/lib/`.
