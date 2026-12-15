/**
 * Code tab, David 14.12.2026: the live thought goes before the closing
 * answer of its round, like in the chat. See also
 * e2e/code-tab-thought-before-answer.spec.ts (fails on the old placement).
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { liveThoughtBeforeId, roundHasAnswerText } from '../code-thought-place'
import type { AgentBlock } from '../../types/agent-mode'

const b = (id: string, phase: AgentBlock['phase'], extra: Partial<AgentBlock> = {}) =>
  ({ id, phase, content: id, timestamp: 0, ...extra }) as AgentBlock

describe('liveThoughtBeforeId', () => {
  it('a transcript that ends in an answer: before the first answer of that run', () => {
    expect(liveThoughtBeforeId([b('a1', 'answer')])).toBe('a1')
    expect(liveThoughtBeforeId([b('c', 'tool_call'), b('a1', 'answer'), b('a2', 'answer')])).toBe('a1')
  })

  it('a transcript that ends in a tool call or a user message: no place, under it as before', () => {
    expect(liveThoughtBeforeId([b('a1', 'answer'), b('c', 'tool_call')])).toBeNull()
    expect(liveThoughtBeforeId([b('a1', 'answer', { steer: true } as Partial<AgentBlock>)])).toBeNull()
    expect(liveThoughtBeforeId([])).toBeNull()
  })

  it('a thought block of an earlier round ends the run', () => {
    expect(liveThoughtBeforeId([b('t', 'thinking'), b('a', 'answer')])).toBe('a')
  })

  it('CodexView puts the live thought there and not a second time below', () => {
    const src = readFileSync(join(__dirname, '../../components/chat/CodexView.tsx'), 'utf8')
    expect(src).toContain('const thoughtBefore = liveThought ? liveThoughtBeforeId(ordered) : null')
    expect(src).toContain('<Fragment key={block.id}>{liveThought}{renderSingle(block)}</Fragment>')
    expect(src).toContain('{hasBlocks && !thoughtPlaced && liveThought}')
  })
})

describe('roundHasAnswerText', () => {
  const ans = (c: string) => b(c, 'answer', { content: c })
  it('first round: live until its first answer character', () => {
    expect(roundHasAnswerText('', [])).toBe(false)
    expect(roundHasAnswerText(undefined, undefined)).toBe(false)
    expect(roundHasAnswerText('H', [])).toBe(true)
  })
  it('a later round: the answers of finished rounds do not count', () => {
    expect(roundHasAnswerText('Reading the spec.', [ans('Reading the spec.')])).toBe(false)
    expect(roundHasAnswerText('One.\n\nTwo.', [ans('One.'), ans('Two.')])).toBe(false)
    expect(roundHasAnswerText('Reading the spec.\n\nHe', [ans('Reading the spec.')])).toBe(true)
  })
})
