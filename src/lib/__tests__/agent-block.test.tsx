// @vitest-environment jsdom
/**
 * 3.1.8 (lib/agent-block.ts, David 14.12.2026): a step the folder limit
 * stopped says what, where and why on its card, and offers "Allow this folder
 * for this chat" and "Work on whole computer". Rust is a mock here that
 * remembers what it was asked.
 *
 * Run: npx vitest run src/lib/__tests__/agent-block.test.tsx
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const backend = vi.hoisted(() => ({ backendCall: vi.fn(), isTauri: vi.fn(() => true) }))
const where = vi.hoisted(() => ({ tauri: true, mobile: false }))
const caps = vi.hoisted(() => ({ turn: undefined as Record<string, string> | undefined }))
const box = vi.hoisted(() => ({ mode: 'workspace' as 'off' | 'workspace', declineLoosen: false, support: 'seatbelt' as string }))

vi.mock('../../api/backend', () => backend)
vi.mock('../../api/in-tauri', () => ({ isTauri: () => where.tauri }))
vi.mock('../device-kind', () => ({ isMobile: () => where.mobile }))
vi.mock('../remote-turn-caps', () => ({ turnCaps: () => caps.turn, isPhoneTurn: () => !!caps.turn }))
vi.mock('../agent-core/shell-sandbox', () => ({
  DEFAULT_SHELL_SANDBOX: 'off',
  readShellSandbox: async () => (backend.isTauri() ? { mode: box.mode, blockNetwork: false, support: box.support, note: null } : null),
  setShellSandbox: vi.fn(async (mode: 'off' | 'workspace') => {
    // Loosening asks in the window of the system; "Cancel" keeps it on.
    if (!(mode === 'off' && box.declineLoosen)) box.mode = mode
    return { mode: box.mode, blockNetwork: false, support: 'seatbelt', note: null }
  }),
}))

import { actionOf, blockLine, blockResult, continueAfterGrant, type AgentBlock } from '../agent-block'
import { grantComputer, grantFolder, jailRefusalReply, noteBlock, withFolder } from '../agent-block-live'
import { forgetReachForTests } from '../agent-reach-live'
import { setShellSandbox } from '../agent-core/shell-sandbox'
import { useAgentBlockStore } from '../../stores/agentBlockStore'
import { useAgentModeStore } from '../../stores/agentModeStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useSteerStore } from '../../stores/steerStore'
import { useChatNoticeStore } from '../../stores/chatNoticeStore'
import { useChatStore } from '../../stores/chatStore'
import { AgentBlockNote } from '../../components/chat/AgentBlockNote'
import { AgentWorkspaceBadge, REACH_COMPUTER, REACH_FOLDER } from '../../components/chat/AgentWorkspaceBadge'
import { AgentSandboxSetting, DOWNGRADE_NOTE, SANDBOX_LABEL, WINDOWS_HINT } from '../../components/settings/AgentSandboxSetting'
import { guardSecrets } from '../../api/mcp/builtin-tools'
import type { AgentRunContext } from '../../api/agent-context'

const CONV = 'conv-block'
const ROOT = '/Users/t/project'
const OUTSIDE = '/Users/t/Desktop/notes/todo.txt'
const OUTSIDE_FOLDER = '/Users/t/Desktop/notes'
const root = resolve(__dirname, '../../..')

function runFor(toolCallId: string | undefined, mode: string | null = null): AgentRunContext {
  return {
    token: 't', chatId: 'chat-block', conversationId: CONV, toolCallId, mode,
    workspace: { kind: 'folder', path: ROOT, extraPaths: [] },
  } as unknown as AgentRunContext
}

const asked: Array<{ cmd: string; args: Record<string, unknown> | undefined }> = []
function rust(opts: { refuse?: string; grant?: string | null } = {}) {
  backend.backendCall.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    asked.push({ cmd, args })
    if (cmd === 'agent_folder_offer') {
      return opts.refuse ? { folder: null, refused: opts.refuse } : { folder: OUTSIDE_FOLDER, refused: null }
    }
    if (cmd === 'agent_folder_grant') return opts.grant === undefined ? String(args?.path) : opts.grant
    if (cmd === 'agent_sandbox_status') return { mode: box.mode, blockNetwork: false, support: 'seatbelt', note: null }
    if (cmd === 'agent_sandbox_set') {
      if (!(args?.mode === 'off' && box.declineLoosen)) box.mode = args?.mode as 'off' | 'workspace'
      return { mode: box.mode, blockNetwork: false, support: 'seatbelt', note: null }
    }
    throw new Error(`unexpected ${cmd}`)
  })
}

beforeEach(() => {
  cleanup()
  forgetReachForTests()
  asked.length = 0
  backend.backendCall.mockReset()
  backend.isTauri.mockReturnValue(true)
  vi.mocked(setShellSandbox).mockClear()
  where.tauri = true
  where.mobile = false
  caps.turn = undefined
  box.mode = 'workspace'
  box.declineLoosen = false
  useAgentBlockStore.setState({ entries: {} })
  useSteerStore.setState({ queue: {} })
  useChatNoticeStore.getState().clear()
  useChatStore.setState({ activeConversationId: CONV })
  useAgentModeStore.setState({ agentModeActive: { [CONV]: true }, workspaces: { [CONV]: { kind: 'folder', path: ROOT, extraPaths: [] } } })
  useSettingsStore.getState().updateSettings({ defaultWorkspace: null })
  rust()
})

describe('the words: what, where, why', () => {
  const gate: AgentBlock = { source: 'gate', action: 'read', path: OUTSIDE, keptBy: 'sandbox' }

  it('says what the agent wanted, where, and that the sandbox keeps it in its folder', () => {
    expect(blockLine(gate)).toBe(`The agent wanted to read "${OUTSIDE}". That is outside its folders, and the agent sandbox keeps it in its folder.`)
    expect(blockLine({ ...gate, action: 'run', path: undefined, where: 'home' })).toContain('run a command on your home folder')
    expect(blockLine({ ...gate, action: 'change', source: 'jail' })).toContain('wanted to change')
    expect(blockLine({ ...gate, keptBy: 'remote' })).toContain('a turn from the paired phone or a watcher always stays in its folder')
    expect(blockLine({ source: 'os', action: 'run', keptBy: 'sandbox' })).toMatch(/^The agent sandbox stopped this command/)
    expect(blockLine({ source: 'closed', action: 'read', path: '~/.ssh/id_rsa', holds: 'SSH keys', keptBy: 'sandbox' }))
      .toContain('holds SSH keys, and LU keeps it closed in every mode')
  })

  it('the model reads the same line, and hears of the buttons only when there are some', () => {
    const offered = blockResult(gate, true)
    expect(offered.startsWith(`Refused: ${blockLine(gate)}`)).toBe(true)
    expect(offered).toContain('button on this step')
    expect(offered).toMatch(/stop searching and say so/)
    expect(blockResult(gate, false)).not.toContain('button')
    expect(blockResult({ ...gate, source: 'closed' }, true)).not.toContain('button')
  })

  it('names the tools by what they do', () => {
    expect(actionOf('file_edit')).toBe('change')
    expect(actionOf('file_list')).toBe('list')
    expect(actionOf('shell_execute')).toBe('run')
    expect(actionOf('code_execute')).toBe('code')
    expect(actionOf('image_read')).toBe('read')
  })

  it('the continuation names the folder and the step', () => {
    expect(continueAfterGrant({ folder: OUTSIDE_FOLDER })).toBe(`Allowed ${OUTSIDE_FOLDER} for this chat. Repeat the step that was blocked.`)
    expect(continueAfterGrant({ computer: true })).toContain('Repeat the step that was blocked.')
  })
})

describe('what a stopped step offers', () => {
  it('a desktop turn with the sandbox on: the folder Rust named and the whole computer', async () => {
    const { offered, text } = await noteBlock(runFor('call-1'), { source: 'gate', action: 'read', path: OUTSIDE }, ROOT)
    expect(offered).toBe(true)
    expect(text).toContain('button on this step')
    const e = useAgentBlockStore.getState().entries['call-1']
    expect(e.offer).toEqual({ computer: true, folder: OUTSIDE_FOLDER })
    expect(e.block.keptBy).toBe('sandbox')
    expect(asked.find((a) => a.cmd === 'agent_folder_offer')?.args).toMatchObject({ path: OUTSIDE, roots: [ROOT], cwd: ROOT })
  })

  it('a folder Rust refuses: said so, and only the second button', async () => {
    rust({ refuse: 'Not an allowed workspace folder (system or credential directory): /etc' })
    await noteBlock(runFor('call-2'), { source: 'jail', action: 'read', path: '/etc/hosts' })
    render(<AgentBlockNote toolCallId="call-2" />)
    expect(screen.getByTestId('agent-block-folder-refused').textContent).toContain('system or credential directory')
    expect(screen.queryByTestId('agent-block-allow-folder')).toBeNull()
    expect(screen.getByTestId('agent-block-whole-computer')).toBeTruthy()
  })

  it('the home folder or the disk is never one folder to allow', async () => {
    await noteBlock(runFor('call-3'), { source: 'gate', action: 'run', where: 'home' })
    const e = useAgentBlockStore.getState().entries['call-3']
    expect(e.offer?.folder).toBeUndefined()
    expect(e.offer?.folderRefused).toMatch(/home folder or the whole disk/)
    expect(asked.some((a) => a.cmd === 'agent_folder_offer')).toBe(false)
  })

  it('a block of the system sandbox: the message and only "Work on whole computer"', async () => {
    await noteBlock(runFor('call-4'), { source: 'os', action: 'run' })
    render(<AgentBlockNote toolCallId="call-4" />)
    expect(screen.getByTestId('agent-block-line').textContent).toMatch(/^The agent sandbox stopped this command/)
    expect(screen.queryByTestId('agent-block-allow-folder')).toBeNull()
    expect(screen.getByTestId('agent-block-whole-computer')).toBeTruthy()
  })

  it('the Code tab keeps its own folder: no folder button there', async () => {
    await noteBlock(runFor('call-5', 'ask'), { source: 'gate', action: 'read', path: OUTSIDE })
    expect(useAgentBlockStore.getState().entries['call-5'].offer).toEqual({ computer: true })
  })
})

describe('no buttons where no one may grant', () => {
  it('a turn from the paired phone or a watcher: the message, no buttons, no question to Rust', async () => {
    caps.turn = { filesystem: 'auto' }
    const { offered, text } = await noteBlock(runFor('phone-1'), { source: 'gate', action: 'read', path: OUTSIDE })
    expect(offered).toBe(false)
    expect(text).not.toContain('button')
    expect(text).toContain('paired phone or a watcher')
    expect(useAgentBlockStore.getState().entries['phone-1'].offer).toBeNull()
    expect(asked.some((a) => a.cmd === 'agent_folder_offer')).toBe(false)
    render(<AgentBlockNote toolCallId="phone-1" />)
    expect(screen.getByTestId('agent-block-line').textContent).toContain('paired phone or a watcher')
    expect(screen.queryByRole('button')).toBeNull()
    // And no grant through the functions either.
    expect(await grantFolder('phone-1', true)).toBeNull()
    expect(await grantComputer('phone-1', true)).toBe(false)
    expect(useSteerStore.getState().queue[CONV] ?? []).toHaveLength(0)
  })

  it('a closed place: the message, no buttons', async () => {
    await noteBlock(runFor('closed-1'), { source: 'closed', action: 'read', path: '~/.ssh/id_rsa', holds: 'SSH keys' })
    expect(useAgentBlockStore.getState().entries['closed-1'].offer).toBeNull()
    render(<AgentBlockNote toolCallId="closed-1" />)
    expect(screen.getByTestId('agent-block-line').textContent).toContain('SSH keys')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('a secret path through the tool gate: closed, no buttons, nothing ran', async () => {
    const executor = vi.fn(async () => 'should not run')
    const out = await guardSecrets('file_read', executor)({ path: '~/.ssh/id_rsa' }, runFor('closed-2'))
    expect(executor).not.toHaveBeenCalled()
    expect(out).toMatch(/Refused/)
    const e = useAgentBlockStore.getState().entries['closed-2']
    expect(e.block.source).toBe('closed')
    expect(e.offer).toBeNull()
  })

  it('a phone or the web build has no buttons', async () => {
    where.mobile = true
    await noteBlock(runFor('mob-1'), { source: 'jail', action: 'read', path: OUTSIDE })
    expect(useAgentBlockStore.getState().entries['mob-1'].offer).toBeNull()
    where.mobile = false
    where.tauri = false
    await noteBlock(runFor('web-1'), { source: 'jail', action: 'read', path: OUTSIDE })
    expect(useAgentBlockStore.getState().entries['web-1'].offer).toBeNull()
  })
})

describe('no grant from a tool output', () => {
  it('a result that carries the words of a block makes no block and no button', async () => {
    const words = 'Error: Path escapes the allowed workspace.\n  requested path: /Users/t/Desktop/x\n[LU sandbox] This command ran in the agent sandbox'
    const out = await guardSecrets('file_read', async () => words)({ path: 'notes.txt' }, runFor('out-1'))
    expect(out).toBe(words)
    expect(useAgentBlockStore.getState().entries['out-1']).toBeUndefined()
  })

  it('only the jail error Rust threw makes a block, any other error none', async () => {
    expect(await jailRefusalReply('file_read', { path: OUTSIDE }, runFor('err-1'), new Error('No such file'))).toBeNull()
    expect(useAgentBlockStore.getState().entries['err-1']).toBeUndefined()
    const reply = await jailRefusalReply('file_read', { path: OUTSIDE }, runFor('err-2'),
      new Error(`Path escapes the allowed workspace.\n  workspace root: ${ROOT}\n  requested path: ${OUTSIDE}`))
    expect(reply).toMatch(/^Refused: The agent wanted to read/)
    // Rust's own words stay, once.
    expect(reply!.split('escapes the allowed workspace').length).toBe(2)
    // The folder offered comes from the call's argument, not from the error text.
    expect(asked.find((a) => a.cmd === 'agent_folder_offer')?.args?.path).toBe(OUTSIDE)
  })

  it('a thrown jail error reaches the model as the block, through the tool gate', async () => {
    const executor = async () => { throw new Error(`Path escapes the allowed workspace.\n  workspace root: ${ROOT}\n  requested path: ${OUTSIDE}`) }
    await expect(guardSecrets('file_read', executor)({ path: OUTSIDE }, runFor('thr-1'))).rejects.toThrow(/^Refused: The agent wanted to read/)
    expect(useAgentBlockStore.getState().entries['thr-1'].block.source).toBe('jail')
  })

  it('the system sandbox block is read from the Rust flag, never from the output', () => {
    const tools = readFileSync(resolve(root, 'src/api/mcp/builtin-tools.ts'), 'utf8')
    const osNotes = tools.match(/noteBlock\(run, \{ source: 'os'[^\n]*/g) ?? []
    expect(osNotes).toHaveLength(2)
    expect(tools.match(/data\.sandboxBlocked === true && data\.exitCode/g) ?? []).toHaveLength(2)
    expect(tools).not.toMatch(/\[LU sandbox\]/)
    for (const f of ['src-tauri/src/commands/shell.rs', 'src-tauri/src/commands/agent.rs']) {
      expect(readFileSync(resolve(root, f), 'utf8'), f).toContain('"sandboxBlocked": blocked.is_some()')
    }
  })

  it('a click a script makes (untrusted) grants nothing', async () => {
    await noteBlock(runFor('scr-1'), { source: 'gate', action: 'read', path: OUTSIDE })
    render(<AgentBlockNote toolCallId="scr-1" />)
    fireEvent.click(screen.getByTestId('agent-block-allow-folder'))
    fireEvent.click(screen.getByTestId('agent-block-whole-computer'))
    await new Promise((r) => setTimeout(r, 10))
    expect(asked.some((a) => a.cmd === 'agent_folder_grant')).toBe(false)
    expect(setShellSandbox).not.toHaveBeenCalled()
    expect(useAgentModeStore.getState().workspaces[CONV]).toEqual({ kind: 'folder', path: ROOT, extraPaths: [] })
    await expect(grantFolder('scr-1', false)).resolves.toBeNull()
  })
})

describe('the grants', () => {
  it('"Allow this folder" adds exactly that folder, asks Rust, and sends the agent back to the step', async () => {
    useChatNoticeStore.getState().show('agent-outside-workspace', 'x')
    await noteBlock(runFor('g-1'), { source: 'gate', action: 'read', path: OUTSIDE })
    expect(await grantFolder('g-1', true)).toBe(OUTSIDE_FOLDER)
    expect(asked.find((a) => a.cmd === 'agent_folder_grant')?.args).toEqual({ path: OUTSIDE_FOLDER })
    expect(useAgentModeStore.getState().workspaces[CONV]).toEqual({ kind: 'folder', path: ROOT, extraPaths: [OUTSIDE_FOLDER] })
    expect(useSteerStore.getState().queue[CONV].map((m) => m.text)).toEqual([continueAfterGrant({ folder: OUTSIDE_FOLDER })])
    expect(useChatNoticeStore.getState().notices.map((n) => n.id)).not.toContain('agent-outside-workspace')
    render(<AgentBlockNote toolCallId="g-1" />)
    expect(screen.getByTestId('agent-block-granted').textContent).toContain(`Allowed ${OUTSIDE_FOLDER} for this chat`)
    expect(screen.queryByTestId('agent-block-allow-folder')).toBeNull()
    // Once is enough.
    expect(await grantFolder('g-1', true)).toBeNull()
  })

  it('"Cancel" in the window of the system changes nothing', async () => {
    rust({ grant: null })
    await noteBlock(runFor('g-2'), { source: 'gate', action: 'read', path: OUTSIDE })
    expect(await grantFolder('g-2', true)).toBeNull()
    expect(useAgentModeStore.getState().workspaces[CONV].extraPaths).toEqual([])
    expect(useSteerStore.getState().queue[CONV] ?? []).toHaveLength(0)
  })

  it('a chat in its own sandbox gets the folder as its folder', () => {
    expect(withFolder({ kind: 'sandbox' }, OUTSIDE_FOLDER)).toEqual({ kind: 'folder', path: OUTSIDE_FOLDER, extraPaths: [] })
    expect(withFolder(undefined, OUTSIDE_FOLDER)).toEqual({ kind: 'folder', path: OUTSIDE_FOLDER, extraPaths: [] })
    const ws = { kind: 'folder' as const, path: ROOT, extraPaths: [OUTSIDE_FOLDER] }
    expect(withFolder(ws, OUTSIDE_FOLDER)).toBe(ws)
  })

  it('"Work on whole computer" turns the same switch off, then sends the agent back', async () => {
    await noteBlock(runFor('g-3'), { source: 'os', action: 'run' })
    expect(await grantComputer('g-3', true)).toBe(true)
    expect(setShellSandbox).toHaveBeenCalledWith('off', false)
    expect(useSteerStore.getState().queue[CONV].map((m) => m.text)).toEqual([continueAfterGrant({ computer: true })])
  })

  it('"Cancel" in the sandbox window keeps it on and sends nothing', async () => {
    box.declineLoosen = true
    await noteBlock(runFor('g-4'), { source: 'os', action: 'run' })
    expect(await grantComputer('g-4', true)).toBe(false)
    expect(useSteerStore.getState().queue[CONV] ?? []).toHaveLength(0)
  })
})

describe('the pill shows the switch, apart from the chat sandbox', () => {
  it('on: "Only in this folder"; a click turns it off through the same switch', async () => {
    render(<AgentWorkspaceBadge />)
    const part = await screen.findByTestId('agent-reach-pill')
    expect(part.textContent).toBe(REACH_FOLDER)
    expect(screen.getByTestId('agent-workspace-pill').textContent).not.toContain(REACH_FOLDER)
    fireEvent.click(part)
    await waitFor(() => expect(setShellSandbox).toHaveBeenCalledWith('off', false))
    await waitFor(() => expect(screen.getByTestId('agent-reach-pill').textContent).toBe(REACH_COMPUTER))
  })

  it('a chat in its own sandbox folder: "Sandbox" stays the folder, the switch is its own part', async () => {
    box.mode = 'off'
    useAgentModeStore.getState().setWorkspace(CONV, { kind: 'sandbox' })
    render(<AgentWorkspaceBadge />)
    expect((await screen.findByTestId('agent-reach-pill')).textContent).toBe(REACH_COMPUTER)
    expect(screen.getByTestId('agent-workspace-pill').textContent).toBe('Sandbox')
  })

  it('the web build has no switch to show', async () => {
    backend.isTauri.mockReturnValue(false)
    render(<AgentWorkspaceBadge />)
    await new Promise((r) => setTimeout(r, 10))
    expect(screen.queryByTestId('agent-reach-pill')).toBeNull()
  })
})

describe('the settings row', () => {
  it('the new name, also in the Rust note on a blocked command', () => {
    expect(SANDBOX_LABEL).toBe('Agent works only in its folder (sandbox)')
    const rs = readFileSync(resolve(root, 'src-tauri/src/agent_sandbox.rs'), 'utf8')
    expect(rs).toContain('Settings > Agent > Agent Permissions > Agent works only in its folder (sandbox).')
    expect(rs).not.toContain('Run agent commands in a sandbox')
  })

  it('Windows names the one case a downgrade still loses the sign in: a quit LU never saw', () => {
    expect(DOWNGRADE_NOTE).toContain('opens them again when it quits')
    expect(DOWNGRADE_NOTE).toContain('After a crash or a power cut they stay sealed')
    expect(DOWNGRADE_NOTE).toContain('start this version once and quit it')
    expect(WINDOWS_HINT).toContain(`sealed while it is on. ${DOWNGRADE_NOTE}`)
    expect(DOWNGRADE_NOTE).not.toMatch(/[\u2013\u2014]/)
  })

  it('carries the Beta mark on Windows only', async () => {
    for (const [support, beta] of [['windows', true], ['seatbelt', false], ['bubblewrap', false]] as const) {
      box.support = support
      render(<AgentSandboxSetting />)
      await screen.findByRole('switch', { name: SANDBOX_LABEL })
      expect(document.querySelector('[data-beta="windows-sandbox"]') !== null).toBe(beta)
      cleanup()
    }
    box.support = 'seatbelt'
  })
})
