/**
 * A135 (GitHub #314): a round that only announces the next step is not an ending,
 * and mutating tool calls in between must not reset the progress counter.
 *
 * Run: npx vitest run src/lib/__tests__/unfinished-announcement.test.ts
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  announcesMoreWork,
  ANNOUNCEMENT_CONTINUE_BUDGET,
  ANNOUNCEMENT_CONTINUE_STEER,
} from '../unfinished-announcement'

const here = dirname(fileURLToPath(import.meta.url))

describe('announcesMoreWork (GitHub #314)', () => {
  it('detects the reported STAGE 1 CONTINUED comment and multi-line comment wrappers', () => {
    expect(announcesMoreWork('STAGE 1 CONTINUED: CSS styling')).toBe(true)
    expect(announcesMoreWork('<!-- STAGE 1 CONTINUED: CSS styling -->')).toBe(true)
    expect(announcesMoreWork('<!--\nSTAGE 1 CONTINUED: CSS styling\n-->')).toBe(true)
    expect(announcesMoreWork('<!--\nSTAGE 1 CONTINUED: CSS styling\n--!>')).toBe(true)
    expect(announcesMoreWork('/*\nSTAGE 1 CONTINUED: CSS styling\n*/')).toBe(true)
  })

  it('detects trailing colons, ellipses, headings, and announced next actions', () => {
    expect(announcesMoreWork('Now let me write style.css:')).toBe(true)
    expect(announcesMoreWork('Working on the layout...')).toBe(true)
    expect(announcesMoreWork('### Step 2: CSS styling')).toBe(true)
    expect(announcesMoreWork('I am now going to write style.css.')).toBe(true)
    expect(announcesMoreWork("I'm now going to create script.js.")).toBe(true)
    expect(announcesMoreWork('Next step: create script.js.')).toBe(true)
    expect(announcesMoreWork('Let me inspect index.html first.')).toBe(true)
  })

  it('NEGATIVE CONTROL: finished answers, offers, and code examples stay endings', () => {
    expect(announcesMoreWork('')).toBe(false)
    expect(announcesMoreWork('Done — wrote index.html, style.css, and script.js.')).toBe(false)
    expect(announcesMoreWork("If you want, I'll add levels.")).toBe(false)
    expect(announcesMoreWork('Let me know if you want any changes.')).toBe(false)
    expect(announcesMoreWork('Let me explain how the game loop works.')).toBe(false)
    expect(announcesMoreWork('Here is an example:\n```js\nconsole.log(1)\n```')).toBe(false)
  })

  it('exports a bounded budget and clear continuation steer', () => {
    expect(ANNOUNCEMENT_CONTINUE_BUDGET).toBe(2)
    expect(ANNOUNCEMENT_CONTINUE_STEER).toContain('tool call')
  })
})

describe('loop progress counters stay monotonic across mutating tool calls (GitHub #314)', () => {
  const agentSrc = readFileSync(resolve(here, '../../hooks/useAgentChat.ts'), 'utf8')
  const codexSrc = readFileSync(resolve(here, '../../hooks/useCodex.ts'), 'utf8')

  it('useAgentChat tracks totalCallsExecuted instead of resettable executedCallKeys.size for #314 and G17', () => {
    expect(agentSrc).toContain('let totalCallsExecuted = 0')
    expect(agentSrc).toContain("if (result.status !== 'rejected') totalCallsExecuted++")
    expect(agentSrc).toContain('totalCallsExecuted !== callsAtAnnouncementPush')
    expect(agentSrc).toContain('callsAtAnnouncementPush = totalCallsExecuted')
    expect(agentSrc).not.toContain('executedCallKeys.size !== callsAtAnnouncementPush')
    expect(agentSrc).not.toContain('callsAtAnnouncementPush = executedCallKeys.size')
    expect(agentSrc).not.toMatch(/executedCallKeys\.size\s*>\s*0/)
    expect(agentSrc).not.toMatch(/executedCallKeys\.size\s*===\s*0/)
  })

  it('useAgentChat keeps recoveryThinking available for tool recovery and reasoning-only checks when Think is off', () => {
    expect(agentSrc).toContain('const rawReasoning = keepThinking ? \'\' : settleThinking(turnContent, turnThinking, true).thinking')
    expect(agentSrc).toContain('const recoveryThinking = keepThinking ? turnThinking : rawReasoning')
    expect(agentSrc).toContain('thinking: recoveryThinking')
    expect(agentSrc).toContain('reasoningOnlyRound(turnContent, recoveryThinking)')
  })

  it('useCodex tracks totalCallsExecuted so Hermes prompt-transport runs count tool calls too', () => {
    expect(codexSrc).toContain('let totalCallsExecuted = 0')
    expect(codexSrc).toContain("if (result.status !== 'rejected') totalCallsExecuted++")
    expect(codexSrc).toContain('totalCallsExecuted !== callsAtAnnouncementPush')
    expect(codexSrc).toContain('callsAtAnnouncementPush = totalCallsExecuted')
    expect(codexSrc).not.toContain("messages.filter((m) => m.role === 'tool').length")
  })
})
