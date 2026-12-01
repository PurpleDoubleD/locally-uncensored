/**
 * A103, between turns: a long chain of summaries is still merged.
 *
 * In a run LU skips a merge whose old record leaves no room under the cap.
 * Between turns the old record is the whole chain. Skipped there, no merge
 * ever came again and every compaction added one more link. This file runs
 * the real path with a model that condenses when it is asked to merge.
 *
 * Run: npx vitest run src/lib/__tests__/compact-chain-between-turns-a103.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../api/providers', () => ({
  getProviderForModel: vi.fn(),
  getProviderIdFromModel: vi.fn(() => 'ollama'),
}))
vi.mock('../agent-num-ctx', () => ({ resolveAgentNumCtxWithConfidence: vi.fn() }))

import { getProviderForModel } from '../../api/providers'
import { runCompactForConversation } from '../run-compact-command'
import { MERGE_MAX_TOKENS, MERGE_NEW_ROOM_TOKENS } from '../compact-run'
import { chainToSend, renderCompactSummary, EMPTY_SUMMARY } from '../compact-summary'
import { estimateTokens } from '../context-compaction'
import { useChatStore } from '../../stores/chatStore'
import type { CompactionRecord, Conversation, Message } from '../../types/chat'

const CHAT_ID = 'chain-a103'
let calls: Array<'merge' | 'fresh'>

const message = (i: number): Message => ({
  id: `m${i}`,
  role: i % 2 ? 'assistant' : 'user',
  content: `Turn ${i}: we talk about the layout of the table and the order of the rows again. `.repeat(14),
  timestamp: i,
})

/** An older link in plain words, about 1000 tokens. */
const link = (k: number): CompactionRecord => ({
  id: `c${k}`,
  summary: renderCompactSummary({
    ...EMPTY_SUMMARY,
    task: 'Table work.',
    progress: Array.from({ length: 48 }, (_, i) =>
      `- ${['alpha', 'beta', 'gamma', 'delta'][k]} part ${'x'.repeat((i % 9) + 1)} of the table was talked through and settled with the person`).join('\n'),
  }),
  upToMessageId: `m${k}`, replaced: 1, atMessageCount: 24,
  tokensBefore: 1000, tokensAfter: 1000, trigger: 'auto', at: k,
})

const conversation = () => useChatStore.getState().conversations[0]

function sent(): { links: number; tokens: number } {
  const records = conversation().compactions ?? []
  const chain = chainToSend(records, records.length - 1)
  return { links: chain.length, tokens: chain.reduce((n, r) => n + estimateTokens(r.summary), 0) }
}

beforeEach(() => {
  calls = []
  vi.mocked(getProviderForModel).mockImplementation(() => ({
    modelId: 'sim',
    provider: {
      chatStream: async function* (_m: string, messages: Array<{ content: string }>) {
        const merge = messages[0].content.includes('--- PREVIOUS RECORD ---')
        calls.push(merge ? 'merge' : 'fresh')
        const answer = renderCompactSummary({
          ...EMPTY_SUMMARY,
          task: 'Table work.',
          progress: Array.from({ length: merge ? 60 : 30 }, () => '- part of the table was settled in short words').join('\n'),
        })
        yield { content: answer.split('\n').slice(2, -1).join('\n'), done: false }
        yield { content: '', done: true, finishReason: 'stop' }
      },
    },
  }) as never)
  const conv: Conversation = {
    id: CHAT_ID, title: 'T', model: 'sim', systemPrompt: '', createdAt: 1, updatedAt: 1,
    messages: Array.from({ length: 24 }, (_, i) => message(i)),
    compactions: [0, 1, 2, 3].map(link),
  }
  useChatStore.setState({ conversations: [conv] })
})

async function compactOnce() {
  const conv = conversation()
  const next = conv.messages.length
  useChatStore.setState({
    conversations: [{ ...conv, messages: [...conv.messages, ...Array.from({ length: 14 }, (_, i) => message(next + i))] }],
  })
  return runCompactForConversation({ conversationId: CHAT_ID, activeModel: 'sim', trigger: 'auto', window: 65536 })
}

describe('A103: a chain between turns past the merge room', () => {
  it('starts past the point where a running agent skips the merge', () => {
    expect(sent().links).toBe(4)
    expect(sent().tokens).toBeGreaterThan(MERGE_MAX_TOKENS - MERGE_NEW_ROOM_TOKENS)
  })

  it('is merged into one record by the first compaction and stays one', async () => {
    const before = sent().tokens
    for (let round = 0; round < 6; round++) {
      expect((await compactOnce()).ok).toBe(true)
      expect(sent().links).toBe(1)
      expect(sent().tokens).toBeLessThan(before / 2)
    }
    expect(calls).toEqual(Array.from({ length: 6 }, () => 'merge'))
  })
})
