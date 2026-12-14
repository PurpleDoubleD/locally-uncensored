/**
 * @vitest-environment jsdom
 *
 * David 14.12.2026: while a thought streams in its block (header, clock,
 * last lines), the run line under the transcript does not say "Thinking"
 * a second time. It stays for screen readers only. Waits without a thought
 * block keep the visible line. In the Code tab the answers of finished
 * rounds stay in the message text; a new round's thought is still a thought.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createElement } from 'react'
import { render, screen, cleanup, act } from '@testing-library/react'
import { WorkingAnchor } from '../WorkingAnchor'
import { useRunActivityStore } from '../../../stores/runActivityStore'
import { deriveRunStatus } from '../../status/run-status'
import type { AgentBlock } from '../../../types/agent-mode'

beforeEach(() => useRunActivityStore.setState({ activity: {} }))
afterEach(() => cleanup())

const line = () => screen.getByTestId('working-anchor')
const answer = (content: string): AgentBlock => ({ id: content, phase: 'answer', content, timestamp: 1 }) as AgentBlock

describe('one display while a thought streams', () => {
  it('the line steps aside while the thought shows', () => {
    render(createElement(WorkingAnchor, { isRunning: true, conversationId: 'c1', message: { content: '', thinking: 'Let me see.' } }))
    expect(line().className).toContain('sr-only')
    expect(line().textContent).toContain('Thinking')
    expect(screen.queryByTestId('working-beacon')).toBeNull()
  })

  it('without a thought the line shows as before', () => {
    render(createElement(WorkingAnchor, { isRunning: true, conversationId: 'c1', message: { content: '' } }))
    expect(line().className).not.toContain('sr-only')
    cleanup()
    render(createElement(WorkingAnchor, { isRunning: true, conversationId: 'c1', message: { content: 'Here', thinking: 'Let me see.' } }))
    expect(line().className).not.toContain('sr-only')
    expect(line().textContent).toContain('Responding')
  })

  it('a later round of the Code tab: its thought is a thought, its text a response', () => {
    const blocks = [answer('Reading the spec.')]
    expect(deriveRunStatus({ message: { content: 'Reading the spec.', thinking: 'Now the loop.', agentBlocks: blocks } }).kind).toBe('thinking')
    expect(deriveRunStatus({ message: { content: 'Reading the spec.\n\nThe', thinking: 'Now the loop.', agentBlocks: blocks } }).kind).toBe('responding')
  })
})

describe('the seconds sit in the header of the running thought', () => {
  it('counts while it streams, from the first full second, and goes when it is over', async () => {
    const { vi } = await import('vitest')
    const { ThinkingBlock } = await import('../ThinkingBlock')
    vi.useFakeTimers()
    try {
      const view = render(createElement(ThinkingBlock, { thinking: 'Let me see.', streaming: true }))
      expect(screen.queryByTestId('thinking-seconds')).toBeNull()
      act(() => { vi.advanceTimersByTime(3_000) })
      expect(screen.getByTestId('thinking-seconds').textContent).toBe('3s')
      view.rerender(createElement(ThinkingBlock, { thinking: 'Let me see.', streaming: false, label: 'Thought for 3 s' }))
      expect(screen.queryByTestId('thinking-seconds')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
