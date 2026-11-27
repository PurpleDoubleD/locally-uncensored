/**
 * The agent's commands in an OS sandbox (314, 26.11.2026).
 *
 * The sandbox itself lives in Rust (src-tauri/src/agent_sandbox.rs): Seatbelt
 * on macOS, bubblewrap on Linux, nothing on Windows yet. `shell_execute`,
 * background tasks and `execute_code` read the setting from the Rust side,
 * never from the call, so this module only shows and changes it.
 *
 * Off by default until the sandbox is proven on all three systems
 * (Zentrale, 26.11.2026).
 */

import { backendCall, isTauri } from '../../api/backend'

export type ShellSandboxMode = 'off' | 'workspace'

/** Mirrors `agent_sandbox::DEFAULT_MODE`. */
export const DEFAULT_SHELL_SANDBOX: ShellSandboxMode = 'off'

/** `agent_sandbox_status` / `agent_sandbox_set` in Rust. */
export interface ShellSandboxStatus {
  mode: ShellSandboxMode
  blockNetwork: boolean
  /** What this machine can run: Seatbelt, bubblewrap, or nothing. */
  support: 'seatbelt' | 'bubblewrap' | 'none'
  /** Why there is no sandbox here, when there is none. */
  note: string | null
}

export async function readShellSandbox(): Promise<ShellSandboxStatus | null> {
  if (!isTauri()) return null
  return backendCall<ShellSandboxStatus>('agent_sandbox_status')
}

/** Loosening it asks in a window of the system; the answer is the status after that. */
export async function setShellSandbox(mode: ShellSandboxMode, blockNetwork: boolean): Promise<ShellSandboxStatus> {
  return backendCall<ShellSandboxStatus>('agent_sandbox_set', { mode, blockNetwork })
}
