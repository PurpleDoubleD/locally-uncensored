// @vitest-environment jsdom
/**
 * A136 (5): the mark on the context bar sits where auto-compaction fires.
 *
 * An Agent or Code turn on a local model counted against 80 percent of the
 * model window while the counter divided by the whole one, so on a 128K engine
 * the mark sat at 85 percent, the trigger fired at about 68, and David read a
 * compaction "at 59 percent". A136 moved the mark to the trigger. A186 moved
 * the trigger to the window the counter shows, so both sit on the number in
 * Settings. Small-Model Mode still counts against its own, smaller window.
 *
 * Run: npx vitest run src/components/chat/__tests__/die-marke-sitzt-wo-der-ausloeser-feuert-a136.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

let use: 'chat' | 'agent' = 'agent'
vi.mock('../../../hooks/useActiveContextWindow', () => ({
  useActiveContextWindow: () => ({
    provider: 'builtin', contextWindow: 131072, modelMax: 1048576, sendWindow: 131072, isTrue: true,
    adjustable: true, source: 'probe', windowKey: '',
  }),
  useActiveWindowUse: () => use,
}))

import { TokenCounter } from '../TokenCounter'
import { useChatStore } from '../../../stores/chatStore'
import { useModelStore } from '../../../stores/modelStore'
import { useSettingsStore } from '../../../stores/settingsStore'
import { BUILT_IN_PERSONAS, DEFAULT_SETTINGS } from '../../../lib/constants'
import type { Message } from '../../../types/chat'

const MODEL = 'openai::qwen4-35b'
let n = 0
const msg = (m: Partial<Message>): Message => ({ id: `m${n++}`, role: 'user', content: 'x', timestamp: n, ...m }) as Message

beforeEach(() => {
  useChatStore.setState({ conversations: [], activeConversationId: null })
  useModelStore.setState({ activeModel: MODEL })
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, autoCompact: true, autoCompactThreshold: 0.8 }, personas: [...BUILT_IN_PERSONAS] })
  const id = useChatStore.getState().createConversation(MODEL, '')
  useChatStore.getState().setActiveConversation(id)
  for (let i = 0; i < 8; i++) useChatStore.getState().addMessage(id, msg({ role: i % 2 ? 'assistant' : 'user' }))
  useChatStore.getState().addMessage(id, msg({ role: 'assistant', modelId: MODEL, usage: { promptTokens: 60000, completionTokens: 10, totalTokens: 60010 } }))
})
afterEach(cleanup)

const markAt = () => parseFloat((screen.getByTestId('auto-compact-mark') as HTMLElement).style.left)

describe('the auto-compaction mark', () => {
  it('in Agent and Code sits where it does in a plain chat, on the number in Settings', () => {
    use = 'agent'
    render(<TokenCounter />)
    const plain = (() => { cleanup(); use = 'chat'; render(<TokenCounter />); return markAt() })()
    cleanup(); use = 'agent'; render(<TokenCounter />)
    expect(markAt()).toBeCloseTo(plain, 1)
    expect(markAt()).toBeCloseTo(80, 1)
  })

  it('in Small-Model Mode sits on that mode\'s own window', () => {
    use = 'agent'
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, smallModelMode: true } }))
    render(<TokenCounter />)
    // On 6000 tokens the summary needs room from 63 % on, less the 3 points
    // of a real report.
    expect(markAt()).toBeCloseTo((0.6 * 6000 / 131072) * 100, 1)
  })

  it('in a plain chat stays on the whole window', () => {
    use = 'chat'
    render(<TokenCounter />)
    // The number in Settings: a real count needs no margin at 80 percent.
    expect(markAt()).toBeCloseTo(80, 1)
  })
})
