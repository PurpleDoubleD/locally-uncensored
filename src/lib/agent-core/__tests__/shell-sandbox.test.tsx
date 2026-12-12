/**
 * @vitest-environment jsdom
 *
 * The agent sandbox (314): the setting lives in Rust, the page only shows it.
 *
 * Run: npx vitest run src/lib/agent-core/__tests__/shell-sandbox.test.tsx
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const backend = vi.hoisted(() => ({ backendCall: vi.fn(), isTauri: vi.fn(() => true) }))
vi.mock('../../../api/backend', () => backend)

import { DEFAULT_SHELL_SANDBOX } from '../shell-sandbox'
import { AgentSandboxSetting, SANDBOX_LABEL, SANDBOX_NETWORK_LABEL } from '../../../components/settings/AgentSandboxSetting'

const root = resolve(__dirname, '../../../..')
const rust = readFileSync(resolve(root, 'src-tauri/src/agent_sandbox.rs'), 'utf8')

beforeEach(() => {
  backend.backendCall.mockReset()
  backend.isTauri.mockReturnValue(true)
})

describe('the agent sandbox setting', () => {
  it('is off by default, here and in Rust', () => {
    expect(DEFAULT_SHELL_SANDBOX).toBe('off')
    expect(rust).toMatch(/pub const DEFAULT_MODE: Mode = Mode::Off;/)
  })

  it('no command takes the sandbox as a parameter: the shell, background and code paths read the Rust setting', () => {
    for (const f of ['src-tauri/src/commands/shell.rs', 'src-tauri/src/commands/agent.rs', 'src-tauri/src/commands/bg_tasks.rs']) {
      const src = readFileSync(resolve(root, f), 'utf8')
      expect(src, f).toContain('crate::agent_sandbox::confine(')
      expect(src, f).not.toMatch(/sandbox:\s*Option<|sandboxMode|noSandbox/i)
    }
  })

  it('the note on a blocked command names the section and the row that exist', () => {
    expect(rust).toContain(`Settings > Agent > Agent Permissions > ${SANDBOX_LABEL}`)
    const page = readFileSync(resolve(root, 'src/components/settings/SettingsPage.tsx'), 'utf8')
    const section = page.indexOf('<Section title="Agent Permissions">')
    expect(section).toBeGreaterThan(-1)
    expect(page.indexOf('<AgentSandboxSetting />', section)).toBeGreaterThan(section)
  })

  it('shows the switch from the Rust status and sends the change to Rust', async () => {
    backend.backendCall.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'agent_sandbox_status') return { mode: 'off', blockNetwork: false, support: 'seatbelt', note: null }
      if (cmd === 'agent_sandbox_set') return { mode: args?.mode, blockNetwork: args?.blockNetwork, support: 'seatbelt', note: null }
      throw new Error(cmd)
    })
    render(<AgentSandboxSetting />)
    const toggle = await screen.findByRole('switch', { name: SANDBOX_LABEL })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.queryByRole('switch', { name: SANDBOX_NETWORK_LABEL })).toBeNull()
    fireEvent.click(toggle)
    await waitFor(() => expect(backend.backendCall).toHaveBeenCalledWith('agent_sandbox_set', { mode: 'workspace', blockNetwork: false }))
    expect(await screen.findByRole('switch', { name: SANDBOX_NETWORK_LABEL })).toBeTruthy()
  })

  it('3.1.7: without a system sandbox the switch still keeps the agent in its folder, and says so', async () => {
    backend.backendCall.mockResolvedValue({ mode: 'off', blockNetwork: false, support: 'none', note: 'Windows has no agent sandbox in LU yet.' })
    render(<AgentSandboxSetting />)
    const toggle = await screen.findByRole('switch', { name: SANDBOX_LABEL })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(/Windows has no agent sandbox/)).toBeTruthy()
    expect(screen.getByText(/On: it stays in its folders/)).toBeTruthy()
    // No network switch: without a sandbox there is nothing to close.
    expect(screen.queryByRole('switch', { name: SANDBOX_NETWORK_LABEL })).toBeNull()
  })
})
