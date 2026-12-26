---
name: lu-comfyui-workflow
description: Add or debug a ComfyUI image/video workflow in Locally Uncensored. Use when importing API-format graphs, parameter maps, workflow store changes, custom node packs, or ComfyUI CORS/dev issues.
---

# Locally Uncensored — ComfyUI workflows

Create (images/video) runs through ComfyUI on Windows/Linux. macOS Create uses MLX paths instead — do not assume ComfyUI for Mac media (see README FAQ).

## Import rules (load-bearing)

- Accept **ComfyUI API format** only: `{ "1": { "class_type": "...", "inputs": {...} }, ... }`.
- Web/UI exports (`nodes` / `links`) must go through `src/api/workflow-import.ts` / `comfy-ui-format.ts` first — `validateWorkflowJson` in `src/api/workflows.ts` rejects them on purpose.
- In ComfyUI: **Save (API Format)** before handing JSON to LU.

## Key paths

| Concern | Path |
|---------|------|
| Validate / inject params / parse import | `src/api/workflows.ts` (`validateWorkflowJson`, `autoDetectParameterMap`, `injectParameters`, `parseImportedWorkflow`) |
| Web→API conversion | `src/api/workflow-import.ts`, `src/api/comfy-ui-format.ts` |
| Graph types | `src/types/comfy-graph.ts`, `src/types/workflows.ts` (`WorkflowTemplate`, `ParameterMap`) |
| Installed templates store | `src/stores/workflowStore.ts` |
| ComfyUI HTTP / folders / nodes | `src/api/comfyui.ts`, `comfyui-nodes.ts`, `comfyui-graph.ts`, `comfyui-ws.ts` |
| Agent/chat workflow tools | `src/api/mcp/workflow-tools.ts`, `workflow-defs.ts` |
| Pinned ComfyUI release | `src-tauri/src/commands/install/comfy_pin.rs` (`COMFYUI_PIN`) |
| Video/custom node pack pins | `src-tauri/src/commands/install/lu_node_packs.rs` (must stay in sync with `CUSTOM_NODE_REGISTRY` in `src/api/model-bundles.ts`) |

## Dev against your own ComfyUI

From CONTRIBUTING.md, when Vite (`:5273`) talks to ComfyUI (`:8188`):

```bash
python main.py --listen 127.0.0.1 --port 8188 --enable-cors-header "*"
```

Only raise `COMFYUI_PIN` after a real GPU render with the new tag/commit (CONTRIBUTING pin table). Model gates in `src/api` that require "ComfyUI X or newer" must stay ≤ the pin (`comfy_pin.rs` tests this).

## Adding a workflow safely

1. Export API JSON from ComfyUI.
2. Ensure `validateWorkflowJson` passes; let `autoDetectParameterMap` / `parseImportedWorkflow` build the `parameterMap`.
3. Persist via `workflowStore` (`installWorkflow`) or the existing Create/import UI — do not invent a second store.
4. For chat-driven install, follow the provenance fields on `WorkflowTemplate` (`src/types/workflows.ts`) and the workflow MCP tools' gates.

## Checks

```bash
npx tsc --noEmit
npm test
# e.g. workflow / Comfy-related Vitest under src/api and src/stores
npx vitest run src/api/mcp/__tests__/workflow-tools.test.ts
```

If you touch `lu_node_packs.rs` or `model-bundles.ts`, run the sync tests that compare both lists (see comments in `lu_node_packs.rs`).
