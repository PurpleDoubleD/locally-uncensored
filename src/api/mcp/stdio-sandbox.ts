/**
 * External MCP servers in the agent sandbox (314, 27.11.2026).
 *
 * With the agent sandbox off, or on a machine without one (a Linux without
 * bubblewrap), a stdio server starts exactly as before: through
 * `@tauri-apps/plugin-shell`, from `external-client.ts`. With it on, Rust
 * starts the server behind a fence of its own (src-tauri/src/commands/
 * mcp_stdio.rs): it writes only in its own folder, key and token folders
 * stay closed, and the network follows the sandbox's switch. A user can let
 * one server out ("Run outside the sandbox"); that exception lives in Rust
 * and is bound to the server's command, arguments and folder.
 *
 * Which way a server starts is Rust's answer (`mcp_stdio_route`), never the
 * caller's choice.
 */

import type { MCPServerConfig } from './types'
import { isTauri } from '../in-tauri'
import { isMobile } from '../../lib/device-kind'
import { log } from '../../lib/logger'
import { errorText, isRecord, prop, asNumber } from '../../types/json-guards'

export type StdioRoute = 'shell' | 'sandbox'

/** `RouteInfo` in mcp_stdio.rs. */
export interface McpRouteInfo {
  route: StdioRoute
  /** The agent sandbox is on and this machine has one. */
  sandboxOn: boolean
  /** The user let this server, as it is configured now, out of the sandbox. */
  exempt: boolean
  blockNetwork: boolean
}

/** The old way: outside Tauri, and whenever Rust has nothing to say. */
export const SHELL_ROUTE: McpRouteInfo = { route: 'shell', sandboxOn: false, exempt: false, blockNetwork: false }

type RouteFields = Pick<MCPServerConfig, 'id' | 'command' | 'args' | 'cwd'>

function routeArgs(config: RouteFields) {
  return { serverId: config.id, command: config.command, args: config.args, cwd: config.cwd ?? null }
}

function asRouteInfo(v: unknown): McpRouteInfo | null {
  if (!isRecord(v)) return null
  const route = v.route
  if (route !== 'shell' && route !== 'sandbox') return null
  return { route, sandboxOn: v.sandboxOn === true, exempt: v.exempt === true, blockNetwork: v.blockNetwork === true }
}

/** The error line of a server whose way LU could not settle. */
export const ROUTE_UNKNOWN_MESSAGE =
  'LU could not tell whether this server belongs in the agent sandbox, so it did not start it. Quit and reopen LU, then connect again.'

/**
 * Which way this server starts.
 *
 * When Rust cannot answer for the server, the sandbox's own status decides:
 * off, or no sandbox on this machine, is the shell route every server took
 * before the sandbox, so "sandbox off" never breaks. A sandbox that is on,
 * or a status that cannot be read either, refuses the start
 * (ROUTE_UNKNOWN_MESSAGE): an error must not take a server around a sandbox
 * the user turned on.
 */
export async function mcpRoute(config: RouteFields): Promise<McpRouteInfo> {
  // A phone starts no server processes and has no such command.
  if (!isTauri() || isMobile()) return SHELL_ROUTE
  const { invoke } = await import('@tauri-apps/api/core')
  try {
    const info = asRouteInfo(await invoke('mcp_stdio_route', routeArgs(config)))
    if (info) return info
    log.warn('[MCP] the answer on which way the server starts was unreadable')
  } catch (err) {
    log.warn('[MCP] could not ask which way the server starts', { err: errorText(err) })
  }
  let status: unknown = null
  try {
    status = await invoke('agent_sandbox_status')
  } catch {
    // Unreadable as well: refused below.
  }
  if (prop(status, 'mode') === 'off' || prop(status, 'support') === 'none') return SHELL_ROUTE
  throw new Error(ROUTE_UNKNOWN_MESSAGE)
}

/**
 * Whether a server that runs with `started` would start differently now:
 * another route, or in the sandbox with the network switch changed. Such a
 * server keeps running as it started until it is reconnected.
 */
export function startedDifferently(started: McpRouteInfo, now: McpRouteInfo): boolean {
  if (started.route !== now.route) return true
  return now.route === 'sandbox' && started.blockNetwork !== now.blockNetwork
}

/** The row's sentence for such a server, or null. */
export function staleRouteNote(started: McpRouteInfo | null, now: McpRouteInfo | null): string | null {
  if (!started || !now || !startedDifferently(started, now)) return null
  if (started.route !== now.route) {
    return started.route === 'sandbox'
      ? 'This server still runs in the sandbox until you reconnect it.'
      : 'This server still runs outside the sandbox until you reconnect it.'
  }
  return started.blockNetwork
    ? 'This server still runs with the network blocked until you reconnect it.'
    : 'This server still runs with the network allowed until you reconnect it.'
}

/**
 * Let a server run outside the sandbox, or take it back in. Letting it out
 * asks in a window of the system; the answer is the route after that.
 */
export async function setMcpSandboxExempt(
  config: RouteFields & Pick<MCPServerConfig, 'name'>,
  exempt: boolean,
): Promise<McpRouteInfo> {
  if (!isTauri()) return SHELL_ROUTE
  const { invoke } = await import('@tauri-apps/api/core')
  const info = asRouteInfo(await invoke('mcp_sandbox_exempt', { ...routeArgs(config), name: config.name, exempt }))
  if (!info) throw new Error('LU could not change where this server runs.')
  return info
}

/** A removed server leaves no exception behind. Best effort. */
export async function forgetMcpSandboxExempt(config: RouteFields & Pick<MCPServerConfig, 'name'>): Promise<void> {
  if (!isTauri()) return
  await setMcpSandboxExempt(config, false).catch(() => {})
}

/** `StdioEvent` in mcp_stdio.rs. */
export type SandboxedEvent =
  | { event: 'stdout'; data: string }
  | { event: 'stderr'; data: string }
  | { event: 'exit'; code: number | null; blocked: boolean }

export interface SandboxedHandlers {
  onStdout(data: string): void
  onStderr(data: string): void
  /** The process is gone. `blocked`: its last stderr reads like a sandbox refusal. */
  onExit(blocked: boolean): void
}

/** A server Rust started in the sandbox. `kill` takes its whole tree. */
export interface SandboxedProcess {
  pid: number
  write(data: string): Promise<void>
  kill(): Promise<void>
}

/**
 * This page's token. Rust takes down servers a reloaded page started (their
 * handles died with that page) at the next start of a live one.
 */
const PAGE = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

/**
 * Start a server in the sandbox. `program` is the scope name the shell plugin
 * would have been given (`npx`, `uvx`, …); Rust checks it against the same
 * list.
 */
export async function startSandboxed(
  config: Pick<MCPServerConfig, 'id' | 'args' | 'cwd'>,
  program: string,
  env: Record<string, string> | undefined,
  handlers: SandboxedHandlers,
): Promise<SandboxedProcess> {
  const { invoke, Channel } = await import('@tauri-apps/api/core')
  const channel = new Channel<SandboxedEvent>()
  channel.onmessage = (ev) => {
    if (ev.event === 'stdout') handlers.onStdout(ev.data)
    else if (ev.event === 'stderr') handlers.onStderr(ev.data)
    else if (ev.event === 'exit') handlers.onExit(ev.blocked === true)
  }
  const started: unknown = await invoke('mcp_stdio_start', {
    page: PAGE,
    serverId: config.id,
    program,
    args: config.args,
    env: env ?? null,
    cwd: config.cwd ?? null,
    onEvent: channel,
  })
  const handle = asNumber(prop(started, 'handle'))
  const pid = asNumber(prop(started, 'pid'))
  if (handle === undefined || pid === undefined) throw new Error('LU could not start this server in the sandbox.')
  return {
    pid,
    write: async (data) => { await invoke('mcp_stdio_write', { handle, data }) },
    kill: async () => { await invoke('mcp_stdio_kill', { handle }) },
  }
}

/** Where a user lets one server out of the sandbox. */
export const SANDBOX_SWITCH_HINT = 'If it needs more, turn on Run outside the sandbox for this server in Settings > Agent > MCP Servers.'

/**
 * What a server that failed in the sandbox adds to its error line, or null.
 *
 * With the network blocked a server that uvx or npx has not fetched into its
 * sandbox cache yet cannot start at all, and nothing in npm's or uv's own
 * words says that the sandbox is why, so that case is always named. A server
 * whose last stderr reads like a refusal (Operation not permitted, …) gets
 * the general sentence.
 */
export function sandboxFailureNote(blockNetwork: boolean, exitBlocked: boolean, hint: string = SANDBOX_SWITCH_HINT): string | null {
  if (blockNetwork) {
    return 'The sandbox blocks the network, so a server that is missing from its sandbox cache cannot be downloaded: '
      + 'allow the network in Settings > Agent > Agent Permissions for its first start. ' + hint
  }
  if (exitBlocked) {
    return 'The sandbox may have kept it from starting: it writes only in its own folder and cannot read key and token folders. ' + hint
  }
  return null
}
