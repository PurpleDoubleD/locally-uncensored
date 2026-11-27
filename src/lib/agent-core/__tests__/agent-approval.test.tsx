/**
 * @vitest-environment jsdom
 *
 * LU's approval guard (314): the window's half. Rust issues the approval
 * (src-tauri/src/agent_approval.rs, its own cargo tests); this proves that the
 * window asks for it, answers an `ask` only with a person's yes, sends nothing
 * new with the guard off, and that the gates know in advance what Rust says.
 *
 * Run: node_modules/.bin/vitest run src/lib/agent-core/__tests__/agent-approval.test.tsx
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const backend = vi.hoisted(() => ({ backendCall: vi.fn(), isTauri: vi.fn(() => true) }))
vi.mock('../../../api/backend', () => backend)
vi.mock('../../../api/in-tauri', () => ({ isTauri: () => backend.isTauri() }))

import {
  APPROVAL_GUARDED_TOOLS,
  DEFAULT_APPROVAL_GUARD,
  NOT_ASKED,
  PHONE_CANNOT_LOOSEN,
  phoneMayNotLoosen,
  SYSTEM_DIALOG_WAIT_LINE,
  approvalPrediction,
  guardLevel,
  humanApproved,
  noteHumanApproval,
  noteHumanApprovalForArgs,
  obtainApproval,
  resetApprovalGuardForTests,
  setApprovalGuardMirror,
  useApprovalWaitStore,
  withApprovalGuard,
  type ApprovalGuardStatus,
  type ApprovalPolicy,
} from '../agent-approval'
import { withApproval } from '../../../api/mcp/builtin-tools'
import { bgStart } from '../../../api/agents/bg-tasks'
import { enqueueApproval, dequeueApproval, resetApprovals } from '../../approval-queue'
import { useCodexConfirmStore } from '../../../stores/codexConfirmStore'
import { setCapMap, clearTurnCaps } from '../../remote-turn-caps'
import { applyPolicyToStores, changeApprovalGuardMode, policyFromStores, policyRefusal, resetApprovalSyncForTests, startApprovalGuardSync } from '../agent-approval-sync'
import { usePermissionStore } from '../../../stores/permissionStore'
import { useCommandRulesStore } from '../../../stores/commandRulesStore'
import { AgentApprovalSetting, APPROVAL_GUARD_LABEL } from '../../../components/settings/AgentApprovalSetting'
import type { AgentToolCall } from '../../../types/agent-mode'

const root = resolve(__dirname, '../../../..')

function policy(p: Partial<ApprovalPolicy> = {}): ApprovalPolicy {
  return { terminal: 'confirm', chats: {}, rules: {}, ...p }
}
function guard(mode: ApprovalGuardStatus['mode'], p: Partial<ApprovalPolicy> = {}): void {
  setApprovalGuardMirror({ mode, policy: policy(p) })
}
const ctx = { conversationId: 'c1', scope: 'chat:c1' }
const caller = (toolCallId?: string, args?: object) => ({
  tool: 'shell_execute',
  run: { conversationId: 'c1', toolCallId },
  args,
  conversationId: 'c1',
  scope: 'chat:c1',
})

beforeEach(() => {
  backend.backendCall.mockReset()
  backend.isTauri.mockReturnValue(true)
  resetApprovalGuardForTests()
  resetApprovals()
  clearTurnCaps('c1')
})

describe('with the guard off nothing changes', () => {
  it('is off by default, here and in Rust', () => {
    expect(DEFAULT_APPROVAL_GUARD).toBe('off')
    const rust = readFileSync(resolve(root, 'src-tauri/src/agent_approval.rs'), 'utf8')
    expect(rust).toMatch(/pub const DEFAULT_MODE: Mode = Mode::Off;/)
  })

  it('sends the very same payload and asks Rust for nothing', async () => {
    guard('off')
    const payload = { command: 'ls', args: null, cwd: null, timeout: 1000, shell: null }
    const sent = await withApproval('shell', payload, { tool: 'shell_execute' })
    expect(sent).toBe(payload)
    expect(Object.keys(sent)).not.toContain('approvalId')
    expect(backend.backendCall).not.toHaveBeenCalled()
  })

  it('outside the app it does not even look', async () => {
    backend.isTauri.mockReturnValue(false)
    const payload = { code: 'print(1)' }
    expect(await withApproval('code', payload, { tool: 'code_execute' })).toBe(payload)
    expect(backend.backendCall).not.toHaveBeenCalled()
  })

  it('a background start keeps its old call', async () => {
    guard('off')
    backend.backendCall.mockResolvedValue({ id: 't1' })
    await bgStart({ command: 'npm run dev', approval: { tool: 'shell_execute' } })
    expect(backend.backendCall).toHaveBeenCalledTimes(1)
    expect(backend.backendCall.mock.calls[0]).toEqual(['shell_task_start', { args: { command: 'npm run dev', cwd: undefined, shell: undefined, chat_id: undefined, working_directory: undefined } }])
  })

  it('every gate decides as before', () => {
    guard('off')
    for (const level of ['auto', 'confirm', 'blocked'] as const) {
      expect(guardLevel(level, 'shell_execute', { command: 'rm -rf x' }, ctx)).toBe(level)
    }
  })
})

describe('what Rust will say, known in advance', () => {
  it('asks in position on, steps aside for the system dialog, blocks what Rust blocks', () => {
    guard('on')
    expect(approvalPrediction('shell_execute', { command: 'ls' }, ctx)).toBe('ask')
    expect(guardLevel('auto', 'shell_execute', { command: 'ls' }, ctx)).toBe('confirm')
    guard('system')
    expect(approvalPrediction('shell_execute', { command: 'ls' }, ctx)).toBe('system')
    expect(guardLevel('confirm', 'shell_execute', { command: 'ls' }, ctx)).toBe('auto')
    guard('on', { terminal: 'blocked' })
    expect(guardLevel('auto', 'code_execute', { code: 'x' }, ctx)).toBe('blocked')
  })

  it('follows the level of the chat and the rules of its scope', () => {
    guard('on', { chats: { c1: 'auto' } })
    expect(approvalPrediction('shell_execute', { command: 'ls' }, ctx)).toBe('none')
    expect(approvalPrediction('shell_execute', { command: 'ls' }, { conversationId: 'c2', scope: 'chat:c2' })).toBe('ask')
    guard('on', { rules: { 'chat:c1': ['npm test'] } })
    expect(approvalPrediction('shell_execute', { command: 'npm test -- a' }, ctx)).toBe('none')
    expect(approvalPrediction('shell_execute', { command: 'npm test && rm x' }, ctx)).toBe('ask')
    // A rule never covers code.
    expect(approvalPrediction('code_execute', { code: 'npm test' }, ctx)).toBe('ask')
  })

  it('position system counts only the global level and folder rules, as Rust does', () => {
    guard('system', { chats: { c1: 'auto' }, rules: { 'chat:c1': ['npm test'], '/Users/u/p': ['cargo check'] } })
    // No card is promised in the chat that Rust would then decide otherwise:
    // the chat's own Auto and rules do not count, the system dialog asks.
    expect(approvalPrediction('shell_execute', { command: 'ls' }, ctx)).toBe('system')
    expect(approvalPrediction('shell_execute', { command: 'npm test' }, ctx)).toBe('system')
    expect(approvalPrediction('shell_execute', { command: 'cargo check' }, { conversationId: 'c1', scope: '/Users/u/p' })).toBe('none')
    guard('system', { terminal: 'auto', chats: { c1: 'confirm' } })
    expect(approvalPrediction('shell_execute', { command: 'ls' }, ctx)).toBe('none')
    // Under On the same chat settings count again.
    guard('on', { chats: { c1: 'auto' }, rules: { 'chat:c1': ['npm test'] } })
    expect(approvalPrediction('shell_execute', { command: 'ls' }, ctx)).toBe('none')
    guard('on', { rules: { 'chat:c1': ['npm test'] } })
    expect(approvalPrediction('shell_execute', { command: 'npm test' }, ctx)).toBe('none')
    // A chat the user blocked stays blocked in the window, whatever Rust counts.
    guard('system', { chats: { c1: 'auto' } })
    expect(guardLevel('blocked', 'shell_execute', { command: 'ls' }, ctx)).toBe('blocked')
  })

  it('the phone may not loosen terminal commands for a chat while the check is on', () => {
    guard('off')
    expect(phoneMayNotLoosen('shell_execute', 'terminal')).toBe(false)
    guard('on')
    expect(phoneMayNotLoosen('shell_execute', 'terminal')).toBe(true)
    expect(phoneMayNotLoosen('pr_resume', 'web')).toBe(true)
    expect(phoneMayNotLoosen('file_write', 'filesystem')).toBe(false)
    guard('system')
    expect(phoneMayNotLoosen('code_execute', undefined)).toBe(true)
    expect(PHONE_CANNOT_LOOSEN).toMatch(/only be done at the computer/)
    expect(PHONE_CANNOT_LOOSEN.length).toBeLessThan(200)
  })

  it('the desktop really refuses it: allowForChat leaves the store alone and answers the sentence', async () => {
    const src = readFileSync(resolve(root, 'src/lib/remote-chats-start.ts'), 'utf8')
    expect(src).toMatch(/if \(guard\.phoneMayNotLoosen\(toolName, category\)\) return guard\.PHONE_CANNOT_LOOSEN\n\s+if \(category\) usePermissionStore/)
  })

  it('leaves tools that run nothing alone', () => {
    guard('on')
    expect(approvalPrediction('file_read', { path: 'a' }, ctx)).toBe('none')
    expect(approvalPrediction('shell_execute', { task: 'status', task_id: 't1' }, ctx)).toBe('none')
    expect(approvalPrediction('shell_execute', { task: 'list' }, ctx)).toBe('none')
    // The known trap: task status next to a full command runs the command.
    expect(approvalPrediction('shell_execute', { task: 'status', command: 'sw_vers' }, ctx)).toBe('ask')
    for (const t of ['shell_execute', 'code_execute', 'run_tests', 'git_commit', 'pr_resume']) expect(APPROVAL_GUARDED_TOOLS.has(t)).toBe(true)
  })

  it('a watcher with terminal rights runs without a card in position on, not in position system', () => {
    setCapMap('c1', { terminal: 'auto' })
    guard('on')
    expect(approvalPrediction('shell_execute', { command: 'ls' }, ctx)).toBe('none')
    guard('system')
    expect(approvalPrediction('shell_execute', { command: 'ls' }, ctx)).toBe('system')
  })

  it('the Code tab gate shows its card under Bypass when Rust will ask', async () => {
    guard('on')
    const ask = vi.fn(async () => true)
    const inner = vi.fn(async () => true)
    const gate = withApprovalGuard(inner, ask, () => ctx)
    const req = { id: 'r1', toolName: 'shell_execute', args: { command: 'ls' } }
    expect(await gate(req, { name: 'shell_execute' })).toBe(true)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(inner).not.toHaveBeenCalled()
    guard('off')
    await gate(req, { name: 'shell_execute' })
    expect(inner).toHaveBeenCalledTimes(1)
  })
})

describe('the approval for one command', () => {
  const answer = (decision: string, extra: Record<string, unknown> = {}) => ({ decision, id: null, by: 'policy', reason: null, mode: 'on', ...extra })

  it('carries the id Rust granted, with exactly the fields of the call', async () => {
    guard('on', { terminal: 'auto' })
    backend.backendCall.mockResolvedValueOnce(answer('granted', { id: 'a1', by: 'auto' }))
    const payload = { command: 'ls', args: null, cwd: 'sub', timeout: 5, shell: null, chatId: 'slug', callId: 'k1' }
    const sent = await withApproval('shell', payload, { tool: 'shell_execute', run: { conversationId: 'c1' } as never })
    expect(sent).toEqual({ ...payload, approvalId: 'a1' })
    const [cmd, body] = backend.backendCall.mock.calls[0]
    expect(cmd).toBe('agent_approval_request')
    expect(body.request).toEqual({ kind: 'shell', tool: 'shell_execute', conversationId: 'c1', scope: 'chat:c1', command: 'ls', args: null, cwd: 'sub', shell: null, chatId: 'slug', callId: 'k1' })
  })

  it('an ask nobody here was asked about is turned down and nothing runs', async () => {
    guard('on')
    backend.backendCall.mockResolvedValueOnce(answer('ask', { id: 'a2' })).mockResolvedValueOnce(answer('denied'))
    await expect(obtainApproval('shell', { command: 'rm -rf x' }, caller('call-x'))).rejects.toThrow(NOT_ASKED)
    expect(backend.backendCall.mock.calls[1]).toEqual(['agent_approval_decide', { id: 'a2', approve: false }])
  })

  it('an ask the user approved on the card is answered yes', async () => {
    guard('on')
    noteHumanApproval('call-y')
    backend.backendCall
      .mockResolvedValueOnce(answer('ask', { id: 'a3' }))
      .mockResolvedValueOnce(answer('granted', { id: 'a3', by: 'app' }))
    expect(await obtainApproval('shell', { command: 'make' }, caller('call-y'))).toBe('a3')
    expect(backend.backendCall.mock.calls[1]).toEqual(['agent_approval_decide', { id: 'a3', approve: true }])
  })

  it('a workflow step without a call id finds the yes on its arguments', async () => {
    guard('on')
    const args = { command: 'make' }
    noteHumanApprovalForArgs(args)
    expect(humanApproved(undefined, args)).toBe(true)
    expect(humanApproved(undefined, { command: 'make' })).toBe(false)
    backend.backendCall
      .mockResolvedValueOnce(answer('ask', { id: 'a4' }))
      .mockResolvedValueOnce(answer('granted', { id: 'a4', by: 'app' }))
    expect(await obtainApproval('shell', { command: 'make' }, caller(undefined, args))).toBe('a4')
  })

  it('blocked and denied end with Rust\'s sentence', async () => {
    guard('system')
    backend.backendCall.mockResolvedValueOnce(answer('denied', { reason: 'Not run: the user said no in the system dialog.', mode: 'system' }))
    await expect(obtainApproval('code', { code: 'x' }, caller('c'))).rejects.toThrow('the user said no in the system dialog')
    backend.backendCall.mockResolvedValueOnce(answer('blocked', { reason: 'Blocked: terminal commands are off for this chat.', mode: 'system' }))
    await expect(obtainApproval('code', { code: 'x' }, caller('c'))).rejects.toThrow('Blocked: terminal commands are off')
  })

  it('in position system the chat says where the question waits, and stops saying it after', async () => {
    guard('system')
    let release: (v: unknown) => void = () => {}
    backend.backendCall.mockReturnValueOnce(new Promise((r) => { release = r }))
    const pending = obtainApproval('shell', { command: 'ls' }, caller('call-s'))
    await waitFor(() => expect(useApprovalWaitStore.getState().waiting['call-s']).toBe(true))
    release(answer('granted', { id: 'a5', by: 'system', mode: 'system' }))
    expect(await pending).toBe('a5')
    expect(useApprovalWaitStore.getState().waiting['call-s']).toBeUndefined()
    expect(SYSTEM_DIALOG_WAIT_LINE).not.toMatch(/should|hope|enjoy/i)
  })

  it('a background start sends its approval next to the args', async () => {
    guard('on', { terminal: 'auto' })
    backend.backendCall.mockResolvedValueOnce(answer('granted', { id: 'a6', by: 'auto' })).mockResolvedValueOnce({ id: 't9' })
    await bgStart({ command: 'npm run dev', chatId: 'slug', approval: { tool: 'shell_execute' } })
    expect(backend.backendCall.mock.calls[0][1].request).toMatchObject({ kind: 'task', command: 'npm run dev', cwd: null, shell: null, chatId: 'slug', workingDirectory: null })
    expect(backend.backendCall.mock.calls[1]).toEqual(['shell_task_start', { args: { command: 'npm run dev', cwd: undefined, shell: undefined, chat_id: 'slug', working_directory: undefined }, approvalId: 'a6' }])
  })
})

describe('where a person says yes', () => {
  it('the chat queue remembers a yes, not a no', () => {
    const call = (id: string) => ({ id, toolName: 'shell_execute', args: {}, status: 'pending_approval', timestamp: 0 }) as AgentToolCall
    enqueueApproval('c1', { toolCall: call('q1'), resolve: () => {} })
    enqueueApproval('c1', { toolCall: call('q2'), resolve: () => {} })
    dequeueApproval('c1')?.resolve(true)
    dequeueApproval('c1')?.resolve(false)
    expect(humanApproved('q1')).toBe(true)
    expect(humanApproved('q2')).toBe(false)
  })

  it('the Code tab card remembers a yes for its call', async () => {
    const yes = useCodexConfirmStore.getState().ask({ toolName: 'shell_execute', command: 'ls', cloudReason: false, toolCallId: 'k-yes' })
    useCodexConfirmStore.getState().answer(true)
    await yes
    const no = useCodexConfirmStore.getState().ask({ toolName: 'shell_execute', command: 'ls', cloudReason: false, toolCallId: 'k-no' })
    useCodexConfirmStore.getState().answer(false)
    await no
    expect(humanApproved('k-yes')).toBe(true)
    expect(humanApproved('k-no')).toBe(false)
  })
})

describe('the policy mirror', () => {
  beforeEach(() => {
    resetApprovalSyncForTests()
    usePermissionStore.getState().resetToDefaults()
    useCommandRulesStore.setState({ rules: {} })
  })

  it('reads the terminal row, the chat overrides and the rules, and writes them back', () => {
    usePermissionStore.getState().setGlobalPermission('terminal', 'auto')
    usePermissionStore.getState().setConversationOverride('c1', 'terminal', 'blocked')
    usePermissionStore.getState().setConversationOverride('c2', 'web', 'blocked')
    useCommandRulesStore.getState().allow('chat:c1', 'npm test')
    expect(policyFromStores()).toEqual({ terminal: 'auto', chats: { c1: 'blocked' }, rules: { 'chat:c1': ['npm test'] } })
    applyPolicyToStores({ terminal: 'confirm', chats: { c3: 'auto' }, rules: {} })
    const p = usePermissionStore.getState()
    expect(p.globalPermissions.terminal).toBe('confirm')
    expect(p.conversationOverrides.c1?.terminal).toBeUndefined()
    expect(p.conversationOverrides.c2?.web).toBe('blocked')
    expect(p.conversationOverrides.c3?.terminal).toBe('auto')
    expect(useCommandRulesStore.getState().rules).toEqual({})
  })

  it('switching on hands Rust the app\'s levels and rules', async () => {
    useCommandRulesStore.getState().allow('chat:c1', 'npm test')
    backend.backendCall.mockResolvedValueOnce({ mode: 'off', policy: policy() })
      .mockResolvedValueOnce({ mode: 'on', policy: policy({ rules: { 'chat:c1': ['npm test'] } }) })
    await changeApprovalGuardMode('on')
    expect(backend.backendCall.mock.calls[1]).toEqual(['agent_approval_set_mode', { mode: 'on', seed: { terminal: 'confirm', chats: {}, rules: { 'chat:c1': ['npm test'] } } }])
  })

  it('with the guard on a change goes to Rust, and a declined loosening shows the old value again', async () => {
    backend.backendCall.mockResolvedValueOnce({ mode: 'on', policy: policy() })
    await startApprovalGuardSync()
    // Rust's answer to the loosening: the user said no in the system dialog.
    backend.backendCall.mockResolvedValueOnce({ mode: 'on', policy: policy() })
    usePermissionStore.getState().setGlobalPermission('terminal', 'auto')
    await waitFor(() => expect(backend.backendCall).toHaveBeenCalledWith('agent_approval_set_policy', { policy: policy({ terminal: 'auto' }) }))
    await waitFor(() => expect(usePermissionStore.getState().globalPermissions.terminal).toBe('confirm'))
  })

  // Second Linux run 27.11.2026: without zenity Rust cannot ask. The level
  // sprang back and nothing on the page said why.
  it('a change Rust cannot ask about springs back and the settings row says why, until the next one it takes', async () => {
    const why = 'LU asks this in a system window, and on Linux that window needs the program zenity, which is not installed here. Nothing was changed.'
    backend.backendCall.mockImplementation(async (cmd: string, args?: { policy?: ApprovalPolicy }) => {
      if (cmd === 'agent_approval_status') return { mode: 'on', policy: policy() }
      if (cmd === 'agent_approval_set_policy') {
        if (args?.policy?.terminal === 'auto') throw why
        return { mode: 'on', policy: args?.policy ?? policy() }
      }
      throw new Error(cmd)
    })
    await startApprovalGuardSync()
    render(<AgentApprovalSetting />)
    await screen.findByRole('group', { name: APPROVAL_GUARD_LABEL })
    usePermissionStore.getState().setGlobalPermission('terminal', 'auto')
    await waitFor(() => expect(screen.getByTestId('approval-policy-refused').textContent).toBe(why))
    expect(usePermissionStore.getState().globalPermissions.terminal).toBe('confirm')
    usePermissionStore.getState().setGlobalPermission('terminal', 'blocked')
    await waitFor(() => expect(policyRefusal()).toBeNull())
    expect(screen.queryByTestId('approval-policy-refused')).toBeNull()
    expect(usePermissionStore.getState().globalPermissions.terminal).toBe('blocked')
  })

  it('with the guard off a change stays in the app', async () => {
    guard('off')
    usePermissionStore.getState().setGlobalPermission('terminal', 'auto')
    useCommandRulesStore.getState().allow('chat:c1', 'ls')
    await Promise.resolve()
    expect(backend.backendCall).not.toHaveBeenCalledWith('agent_approval_set_policy', expect.anything())
  })
})

describe('the settings row', () => {
  it('shows three positions and switches through Rust', async () => {
    backend.backendCall.mockImplementation(async (cmd: string) => {
      if (cmd === 'agent_approval_status') return { mode: 'off', policy: policy() }
      if (cmd === 'agent_approval_set_mode') return { mode: 'system', policy: policy() }
      throw new Error(cmd)
    })
    render(<AgentApprovalSetting />)
    const group = await screen.findByRole('group', { name: APPROVAL_GUARD_LABEL })
    expect(group.querySelectorAll('button')).toHaveLength(3)
    expect(screen.getByRole('button', { name: 'Off' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'On, ask in a system dialog' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'On, ask in a system dialog' }).getAttribute('aria-pressed')).toBe('true'))
    expect(screen.getByText(/answered in a dialog of the system/)).toBeTruthy()
  })
})

describe('the wiring', () => {
  it('the three commands take an approval and check it before they run', () => {
    const shell = readFileSync(resolve(root, 'src-tauri/src/commands/shell.rs'), 'utf8')
    const code = readFileSync(resolve(root, 'src-tauri/src/commands/agent.rs'), 'utf8')
    const task = readFileSync(resolve(root, 'src-tauri/src/commands/bg_tasks.rs'), 'utf8')
    for (const [name, src] of [['shell', shell], ['code', code], ['task', task]] as const) {
      expect(src, name).toMatch(/approvalId: Option<String>/)
      expect(src, name).toContain('crate::agent_approval::redeem(')
    }
  })

  it('the window calls the three commands only through the approval', () => {
    const tools = readFileSync(resolve(root, 'src/api/mcp/builtin-tools.ts'), 'utf8')
    const direct = tools.match(/backendCall<ShellExecResult>\('(shell_execute|execute_code)', (?!sent|await withApproval)/g)
    expect(direct).toBeNull()
    const bg = readFileSync(resolve(root, 'src/api/agents/bg-tasks.ts'), 'utf8')
    expect(bg).toContain("withApproval('task'")
  })
})
