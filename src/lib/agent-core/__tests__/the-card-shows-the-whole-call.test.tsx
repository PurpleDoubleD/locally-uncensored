/**
 * @vitest-environment jsdom
 *
 * 3.1.6: what the user approves is all that runs.
 *
 * A shell_execute call carries `shell`, `args` and `stdin` besides `command`.
 * The agent chat's card showed `$ command` alone, the Code tab hid `shell`,
 * and an "Always allow" rule matched the command text alone. So a call could
 * read `$ python3 -` while a script ran on stdin, or match a rule for
 * `npm test` while it named another program. Rust refuses another program
 * and appended arguments (commands/shell.rs, its own cargo tests); this is
 * the window's half.
 *
 * Run: node_modules/.bin/vitest run src/lib/agent-core/__tests__/the-card-shows-the-whole-call.test.tsx
 */
import { describe, expect, it, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { isPlainShellCall } from '../command-rules'
import { commandAllowedHere, useCommandRulesStore } from '../../../stores/commandRulesStore'
import { plainCommandOf } from '../../../components/chat/CodexConfirmDialog'
import { shellCallFields, stdinPreview, STDIN_PREVIEW_LINES } from '../../shell-call-fields'
import { ToolCallBlock } from '../../../components/chat/ToolCallBlock'
import type { AgentToolCall } from '../../../types/agent-mode'

describe('isPlainShellCall', () => {
  it('a command alone, or with the default shell named, is plain', () => {
    expect(isPlainShellCall({ command: 'npm test' }, false)).toBe(true)
    expect(isPlainShellCall({ command: 'npm test', shell: 'bash' }, false)).toBe(true)
    expect(isPlainShellCall({ command: 'npm test', shell: 'PowerShell.exe' }, true)).toBe(true)
    expect(isPlainShellCall({ command: 'npm test', args: [], stdin: '' }, false)).toBe(true)
  })

  it('another shell, appended arguments or stdin are not', () => {
    expect(isPlainShellCall({ command: 'npm test', shell: 'python3' }, false)).toBe(false)
    expect(isPlainShellCall({ command: 'npm test', shell: 'zsh' }, false)).toBe(false)
    expect(isPlainShellCall({ command: 'npm test', shell: 'bash' }, true)).toBe(false)
    expect(isPlainShellCall({ command: 'git status', args: ['; Start-Process calc'] }, true)).toBe(false)
    expect(isPlainShellCall({ command: 'python3 -', stdin: 'import os' }, false)).toBe(false)
  })
})

describe('an Always-allow rule covers only the whole call', () => {
  beforeEach(() => {
    useCommandRulesStore.setState({ rules: { '/repo': ['npm test'] } })
  })

  it('the plain call runs under the rule', () => {
    expect(commandAllowedHere('/repo', { command: 'npm test' })).toBe(true)
  })

  it('the same command with stdin, args or another program asks again', () => {
    expect(commandAllowedHere('/repo', { command: 'npm test', stdin: 'rm -rf ~' })).toBe(false)
    expect(commandAllowedHere('/repo', { command: 'npm test', args: ['x'] })).toBe(false)
    expect(commandAllowedHere('/repo', { command: 'npm test', shell: 'python3' })).toBe(false)
  })
})

describe('the Code tab dialog', () => {
  it('offers no plain line, and so no rule, for another shell', () => {
    expect(plainCommandOf({ command: 'ls', shell: 'bash' }, false)).toBe('ls')
    expect(plainCommandOf({ command: 'ls', shell: 'python3' }, false)).toBeNull()
  })
})

describe('shellCallFields and stdinPreview', () => {
  it('names what runs besides the command', () => {
    expect(shellCallFields({ command: 'ls' })).toEqual({})
    expect(shellCallFields({ command: 'ls', shell: ' zsh ', args: ['-x', 2], stdin: 'a' })).toEqual({ shell: 'zsh', args: ['-x', '2'], stdin: 'a' })
  })

  it('folds a long stdin and says how much the fold holds', () => {
    const long = Array.from({ length: STDIN_PREVIEW_LINES + 5 }, (_, i) => `line ${i}`).join('\n')
    const p = stdinPreview(long)
    expect(p.hiddenChars).toBe(long.length - p.head.length)
    expect(p.hiddenChars).toBeGreaterThan(0)
    expect(stdinPreview('short').hiddenChars).toBe(0)
  })
})

describe('the agent chat card', () => {
  const call = (args: Record<string, unknown>): AgentToolCall => ({
    id: 't1',
    toolName: 'shell_execute',
    args,
    status: 'pending_approval',
    timestamp: Date.now(),
    ruleScope: '/repo',
  })

  it('shows shell, args and stdin under the command, and offers no rule', () => {
    render(<ToolCallBlock toolCall={call({ command: 'python3 -', shell: 'zsh', args: ['--flag'], stdin: 'print("hidden payload")' })} onApprove={() => {}} onReject={() => {}} />)
    const terminal = screen.getByTestId('tool-terminal')
    expect(terminal.textContent).toContain('python3 -')
    expect(terminal.textContent).toContain('shell: zsh')
    expect(terminal.textContent).toContain('args: --flag')
    expect(terminal.textContent).toContain('print("hidden payload")')
    expect(screen.queryByTestId('approve-always-here')).toBeNull()
  })

  it('a long stdin folds and opens in full', () => {
    const tail = 'THE LAST LINE'
    const stdin = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') + `\n${tail}`
    render(<ToolCallBlock toolCall={call({ command: 'bash -s', stdin })} onApprove={() => {}} onReject={() => {}} />)
    const terminal = screen.getByTestId('tool-terminal')
    expect(terminal.textContent).not.toContain(tail)
    fireEvent.click(screen.getByText(/Show all \(\d+ more characters\)/))
    expect(screen.getByTestId('tool-terminal').textContent).toContain(tail)
  })

  it('NEGATIVE CONTROL: a plain call keeps its one line and its rule', () => {
    render(<ToolCallBlock toolCall={call({ command: 'npm test' })} onApprove={() => {}} onReject={() => {}} />)
    expect(screen.queryByTestId('shell-call-extras')).toBeNull()
    expect(screen.getByTestId('approve-always-here')).toBeTruthy()
  })
})
