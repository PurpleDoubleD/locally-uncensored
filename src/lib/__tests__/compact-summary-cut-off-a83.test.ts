/**
 * A83 (GH #275), observation 1: a summary the model had to stop because its
 * token budget ran out (finish reason "length") was taken as a finished one.
 * It stands in for the turns it replaces while its tail is missing.
 *
 * Run: npx vitest run src/lib/__tests__/compact-summary-cut-off-a83.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../api/providers', () => ({
  getProviderForModel: vi.fn(),
  getProviderIdFromModel: vi.fn(() => 'ollama'),
}))

import { runCompactSummary } from '../compact-run'
import { getProviderForModel } from '../../api/providers'

const SUMMARY = `TASK
Fix the login.

PROGRESS
Read auth.ts, found the null at line 40.

FACTS
src/auth.ts:40, verifyToken.

OPEN
Write the`

const turns = Array.from({ length: 24 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `Turn ${i}: ` + 'words '.repeat(60) }))

let finishReason: string | undefined
beforeEach(() => {
  vi.mocked(getProviderForModel).mockImplementation(() => ({
    modelId: 'qwen:4b',
    provider: {
      chatStream: async function* () {
        yield { content: SUMMARY, done: false }
        yield { content: '', done: true, finishReason }
      },
    },
  }) as never)
})

describe('a summary cut off at its token limit', () => {
  it('is not taken', async () => {
    finishReason = 'length'
    const r = await runCompactSummary({ turns, activeModel: 'qwen:4b' })
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('unusable')
    expect(r.detail).toBe('cut-off')
  })

  it('a finished one still is', async () => {
    finishReason = 'stop'
    expect((await runCompactSummary({ turns, activeModel: 'qwen:4b' })).ok).toBe(true)
    finishReason = undefined
    expect((await runCompactSummary({ turns, activeModel: 'qwen:4b' })).ok).toBe(true)
  })
})

// A136 (Mac, 11.12.2026): a stream that broke off ends with finishReason
// 'disconnect' and keeps what arrived. It was stored as a finished summary
// and replaced twelve turns with a record that stopped mid-sentence.
describe('a summary whose connection broke off', () => {
  it('is a failed call, not a summary', async () => {
    finishReason = 'disconnect'
    const r = await runCompactSummary({ turns, activeModel: 'qwen:4b' })
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('call-failed')
    expect(r.detail).toBe('connection dropped')
  })
})
