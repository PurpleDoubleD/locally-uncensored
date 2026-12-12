// @vitest-environment jsdom
/**
 * 3.1.7, David 12.12.2026: "wenn die AI eine Zwischenantwort gibt, sind die
 * darauf folgenden Tool Calls wieder ueber der letzten Nachricht, nicht
 * drunter, sieht verwirrend aus, quasi selbes Problem wie mit dem Thinking."
 *
 * Reproduced on the state the agent loop left while the calls after an
 * interim answer ran: the answer was filed as a reflection block before the
 * calls AND stayed in the message text. The block folded into the band of the
 * earlier calls, the text rendered at the bottom, and the band with the new
 * calls stood above it. Two causes, two fixes:
 *  1. the loop empties the message text once the round's text is a block;
 *  2. a real interim answer is no narration line, so it does not fold into
 *     the band; the calls after it start a new band under it.
 *
 * Run: npx vitest run src/components/chat/__tests__/interim-answer-stays-above-later-calls.test.tsx
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { MessageBubble } from '../MessageBubble'
import type { Message } from '../../../types/chat'
import type { AgentBlock } from '../../../types/agent-mode'

afterEach(cleanup)

const ANSWER = 'ZWISCHENANTWORT: index.html steht. Das Spielfeld ist 10 mal 20 Felder gross, die Steine fallen jede Sekunde eine Reihe. Jetzt kommen die Farben.'
const c1 = { id: 'c1', toolName: 'file_read', args: { path: 'a.txt' }, status: 'completed' as const, result: 'x', timestamp: 1 }
const c2 = { id: 'c2', toolName: 'file_write', args: { path: 'style.css' }, status: 'running' as const, timestamp: 3 }

const blocks: AgentBlock[] = [
  { id: 'b1', phase: 'tool_call', content: 'Running: file_read', toolCall: c1, toolCalls: [c1], timestamp: 1 },
  { id: 'b2', phase: 'reflection', content: ANSWER, timestamp: 2 },
  { id: 'b3', phase: 'tool_call', content: 'Running: file_write', toolCall: c2, toolCalls: [c2], timestamp: 3 },
]

const msg = (content: string): Message => ({
  id: 'a1', role: 'assistant', content, timestamp: 0, modelId: 'openai::qwen', agentBlocks: blocks,
} as Message)

describe('the calls after an interim answer stand under it', () => {
  it('the answer is shown once, before the call that came after it', () => {
    const { container } = render(<MessageBubble message={msg('')} isStreaming isLast />)
    const text = container.textContent ?? ''
    const at = text.indexOf('ZWISCHENANTWORT')
    expect(at).toBeGreaterThanOrEqual(0)
    expect(text.indexOf('ZWISCHENANTWORT', at + 1)).toBe(-1)
    expect(text.indexOf('style.css')).toBeGreaterThan(at)
  })

  it('the agent loop empties the message text once the round text is a block', () => {
    const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../hooks/useAgentChat.ts'), 'utf8')
    expect(src).toMatch(/phase: 'reflection',\s*\n\s*content: turnContent,\s*\n\s*timestamp: Date\.now\(\),\s*\n\s*\}\)\s*\n\s*\}\s*\n(\s*\/\/[^\n]*\n)*\s*runState\.content = ''\s*\n\s*runState\.thinking = ''/)
  })
})
