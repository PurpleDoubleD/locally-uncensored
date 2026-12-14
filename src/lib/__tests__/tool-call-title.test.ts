import { describe, expect, it } from 'vitest'
import { diffStat, hasToolTitle, shellExitCode, stripAnsi, toolCallTitle } from '../tool-call-title'

describe('what a tool row says (CA U1)', () => {
  it('reads as a sentence, with the target in monospace', () => {
    expect(toolCallTitle('shell_execute', { command: 'npm test -- math' }, 'completed')).toEqual({ verb: 'Ran', target: 'npm test -- math', mono: true })
    expect(toolCallTitle('file_edit', { path: 'src/math.ts' }, 'running')).toEqual({ verb: 'Editing', target: 'src/math.ts', mono: true })
    expect(toolCallTitle('file_read', { path: 'a.ts' }, 'pending_approval').verb).toBe('Wants to read')
    expect(toolCallTitle('web_search', { query: 'vitest median' }, 'completed')).toEqual({ verb: 'Searched the web for', target: 'vitest median' })
    expect(toolCallTitle('web_fetch', { url: 'https://example.com/docs/a' }, 'completed').target).toBe('example.com/docs/a')
    expect(toolCallTitle('todo_write', { todos: [] }, 'completed')).toEqual({ verb: 'Updated the plan' })
  })

  it('says when the user declined', () => {
    expect(toolCallTitle('shell_execute', { command: 'rm x' }, 'rejected').verb).toBe('Declined: run')
  })

  // purple test 3.1.7, F2: the head said "Wrote" and "Opened" for calls that
  // were refused or turned down.
  it('never claims a failed call did its work', () => {
    const w = toolCallTitle('file_write', { path: 'C:\\Program Files\\x.txt' }, 'failed', undefined, 'Error: Not available: C:\\Program Files')
    expect(w.verb).toBe('Could not write')
    expect(w.target).toBe('C:\\Program Files\\x.txt')
    expect(toolCallTitle('browser_open', { url: 'https://lu-probe-eins.com' }, 'failed', undefined,
      'Error: The user did not allow opening https://lu-probe-eins.com. Only open addresses the user gave.').verb).toBe('Declined: open')
    expect(toolCallTitle('web_fetch', { url: 'https://example.com' }, 'failed', undefined, 'Error: fetch failed').verb).toBe('Could not open')
    expect(toolCallTitle('file_read', { path: 'a.ts' }, 'failed').verb).toBe('Could not read')
  })

  it('a command that ran and exited with a code still ran', () => {
    expect(toolCallTitle('shell_execute', { command: 'npm test' }, 'failed', undefined, 'Error (1): 2 tests failed').verb).toBe('Ran')
    expect(toolCallTitle('shell_execute', { command: 'npm test' }, 'failed', undefined, 'Error: Not available here').verb).toBe('Could not run')
  })

  it('a finished call keeps its past tense', () => {
    expect(toolCallTitle('file_write', { path: 'a.txt' }, 'completed', undefined, 'Wrote 3 bytes').verb).toBe('Wrote')
  })

  it('never shows the internal name for an unknown tool, and keeps a server name', () => {
    expect(toolCallTitle('git_status', {}, 'completed').verb).toBe('Git status')
    expect(toolCallTitle('search_issues', {}, 'completed', 'github: search_issues').verb).toBe('github: search_issues')
    expect(toolCallTitle('Step 2 of 6: Upscale', {}, 'running').verb).toBe('Step 2 of 6: Upscale')
  })

  it('cuts a long or multi-line command to one line', () => {
    const t = toolCallTitle('shell_execute', { command: 'python3 -\nprint(1)' }, 'completed').target!
    expect(t).toBe('python3 - …')
    expect(toolCallTitle('shell_execute', { command: 'x'.repeat(200) }, 'completed').target!.length).toBeLessThanOrEqual(90)
  })

  it('counts a diff and reads an exit code', () => {
    expect(diffStat('--- a\n+++ b\n@@ -1 +1,2 @@\n-a\n+b\n+c')).toEqual({ added: 2, removed: 1 })
    expect(diffStat(undefined)).toBeNull()
    expect(shellExitCode('Error (2):\nboom')).toBe(2)
    expect(shellExitCode('ok')).toBeNull()
  })

  it('strips terminal colour codes', () => {
    expect(stripAnsi('\u001b[32m✓\u001b[0m 3 passed')).toBe('✓ 3 passed')
  })

  it('knows which tools need no raw-args block', () => {
    expect(hasToolTitle('shell_execute')).toBe(true)
    expect(hasToolTitle('some_mcp_tool')).toBe(false)
  })
})

describe('3.1.8: a step the folder limit stopped', () => {
  it('says Stopped, not Ran, and keeps its target', () => {
    expect(toolCallTitle('shell_execute', { command: 'echo hi > /x' }, 'failed', undefined, undefined, true)).toMatchObject({ verb: 'Stopped: run', target: 'echo hi > /x' })
    expect(toolCallTitle('file_write', { path: '/x/a.txt' }, 'completed', undefined, undefined, true).verb).toBe('Stopped: write')
    // Without the stop the same command that ran and failed reads Ran (exit code beside it, #347).
    expect(toolCallTitle('shell_execute', { command: 'ls' }, 'failed', undefined, 'Error (1): ls: x: No such file').verb).toBe('Ran')
  })
})
