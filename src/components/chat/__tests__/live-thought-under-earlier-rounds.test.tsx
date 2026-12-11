// @vitest-environment jsdom
/**
 * 3.1.7, David 11.12.2026: "wenn der Bot mehrmals beim Turn nachdenkt, dann
 * ist der aktuelle Denkstream immer über dem alten." The thought of the round
 * that runs now sits under the earlier rounds, where it happens.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { MessageBubble } from '../MessageBubble'
import type { Message } from '../../../types/chat'

afterEach(cleanup)

const call = { id: 'c1', toolName: 'file_read', args: { path: 'a.txt' }, status: 'completed' as const, result: 'x', timestamp: 3 }

const running = (over: Partial<Message> = {}): Message => ({
  id: 'a1', role: 'assistant', content: '', timestamp: 1, modelId: 'openai::qwen',
  thinking: 'LIVE-GEDANKE der zweiten Runde',
  agentBlocks: [
    { id: 'b1', phase: 'thinking', content: 'ALTER-GEDANKE der ersten Runde', timestamp: 2 },
    { id: 'b2', phase: 'reflection', content: 'ALTE-NOTIZ vor dem Aufruf', timestamp: 2.5 },
    { id: 'b3', phase: 'tool_call', content: 'Running: file_read', toolCall: call, toolCalls: [call], timestamp: 3 },
  ],
  ...over,
})

describe('the live thought in a run with earlier rounds', () => {
  it('renders after the blocks of the earlier rounds', () => {
    const { container } = render(<MessageBubble message={running()} isStreaming isLast />)
    const text = container.textContent ?? ''
    expect(text).toContain('LIVE-GEDANKE')
    expect(text.indexOf('ALTE-NOTIZ')).toBeGreaterThanOrEqual(0)
    expect(text.indexOf('LIVE-GEDANKE')).toBeGreaterThan(text.indexOf('ALTE-NOTIZ'))
  })

  it('without earlier rounds the thought stays above the answer, as always', () => {
    const { container } = render(<MessageBubble message={running({ agentBlocks: [], content: 'DIE-ANTWORT', thinking: 'EIN-GEDANKE' })} />)
    const html = container.innerHTML
    expect(html.indexOf('Thought') >= 0 || html.indexOf('Thinking') >= 0).toBe(true)
    expect(html.indexOf('DIE-ANTWORT')).toBeGreaterThan(html.search(/Thought|Thinking/))
  })
})
