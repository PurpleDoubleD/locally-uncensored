---
name: lu-mcp-tools
description: Add or debug Locally Uncensored agent tools and external MCP client connections. Use when editing src/api/mcp, tool-registry builtins, stdio/HTTP MCP servers, sandbox spawn rules, or mcp __tests__.
---

# Locally Uncensored — agent / MCP tools

This project is an **MCP client** (connects to external servers; ships built-in tools with an MCP-shaped schema). It does **not** ship a standalone MCP server for other agents — do not add a root `.mcp.json` unless that changes.

## Layout

| Piece | Path |
|-------|------|
| Entry / builtin registration | `src/api/mcp/index.ts`, `builtin-tools.ts` (`registerBuiltinTools`) |
| Registry (builtins untouchable by externals) | `src/api/mcp/tool-registry.ts` |
| Types / permissions / `MCPServerConfig` | `src/api/mcp/types.ts` |
| External stdio client | `src/api/mcp/external-client.ts` |
| Streamable HTTP client | `src/api/mcp/http-client.ts`, `http-fetch.ts` |
| Sandbox routing | `src/api/mcp/stdio-sandbox.ts` |
| Rust sandboxed spawn | `src-tauri/src/commands/mcp_stdio.rs` |
| Allowed spawn programs | `src-tauri/capabilities/default.json` (`shell:allow-spawn`) |
| Persisted server list | `src/stores/mcpStore.ts` |
| Settings UI | `src/components/settings/MCPServerSettings.tsx` |
| Tests | `src/api/mcp/__tests__/` |

Related modules (registered from `registerBuiltinTools`): `create-tools.ts`, `settings-tools.ts`, `self-control-defs.ts`, `workflow-defs.ts`, `watcher-tools.ts`, `computer-use-registration.ts`.

## Adding a built-in tool

1. Define the `MCPToolDefinition` + executor next to the right module (`builtin-tools.ts` or a focused `*-tools.ts`).
2. Register through `registry.registerBuiltin(...)` so external servers cannot hijack the name (`tool-registry.ts`).
3. Respect device filters (`lib/mobile-tools.ts` / `toolExistsOnThisDevice`) — phones omit many tools.
4. Add a Vitest under `src/api/mcp/__tests__/` that fails without your change (CONTRIBUTING).

Example focused tests already in tree: `tool-registry-builtin-hijack.test.ts`, `external-client.test.ts`, `mcp-in-der-sandbox.test.ts`, `nur-zwei-starter.test.ts`.

## Connecting an external MCP server

`MCPServerConfig` (`types.ts`):

- `transport: 'stdio'` (default) — `command` + `args`; only **`npx` / `uvx`** (and Windows `.cmd` / uv local-bin variants) are allowed — see `shell:allow-spawn` and `MCP_STARTER` in `external-client.ts`.
- `transport: 'http'` — `url` for Streamable HTTP; secrets via vault (`hasAuth`), never in localStorage.

With the agent sandbox on, Rust starts stdio servers (`mcp_stdio.rs`) into `<data>/mcp/<server>/`. Do not widen `shell:allow-spawn` without an explicit security decision (`nur-zwei-starter.test.ts` locks the small allow-list).

## Checks

```bash
npx tsc --noEmit
npm test
npx vitest run src/api/mcp
# if mcp_stdio.rs / capabilities changed:
cd src-tauri && cargo test
```
