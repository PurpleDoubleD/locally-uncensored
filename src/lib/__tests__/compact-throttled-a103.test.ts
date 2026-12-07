/**
 * A103, measured on 07.12.2026 through the chat proxy: an Agent run on
 * Abliterated Large V2 had used the account's share of the minute on that
 * model. The proxy refused both summary calls of the run with 429 (request
 * limit, nothing billed), the run counted them as two failed compactions and
 * gave up on compaction for the rest of the run, with the warning in the chat.
 *
 * A refusal for the request limit is now not a failure of the compaction: the
 * run tries again after its next step, up to MAX_RUN_THROTTLED times. An empty
 * wallet (also 429, code credits_exhausted) still counts at once.
 *
 * Run: npx vitest run src/lib/__tests__/compact-throttled-a103.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../api/providers', async (orig) => ({
  ...(await orig<typeof import('../../api/providers')>()),
  getProviderForModel: vi.fn(),
}))

import { getProviderForModel } from '../../api/providers'
import { ProviderError } from '../../api/providers/types'
import { runCompactSummary } from '../compact-run'
import {
  compactRunMidway,
  newRunCompactState,
  MAX_RUN_FAILURES,
  MAX_RUN_THROTTLED,
  RUN_COMPACT_NOTICE_PREFIX,
} from '../run-compact-midway'
import type { DecayMessage } from '../context-decay'
import { useChatStore } from '../../stores/chatStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useRunActivityStore } from '../../stores/runActivityStore'
import { DEFAULT_SETTINGS } from '../constants'

const RECORD = 'TASK\nFix the login.\n\nUSER REQUESTS\n"fix the login"\n\nPROGRESS\n- read src/auth.ts\n\nOPEN\n- write the test'

let calls = 0
/** A provider whose first `refusals` calls are refused with `err`. */
function provider(refusals: number, err: () => Error) {
  return {
    modelId: 'sim',
    provider: {
      chatStream: async function* () {
        calls++
        if (calls <= refusals) throw err()
        yield { content: RECORD, done: false }
        yield { content: '', done: true, finishReason: 'stop' }
      },
    },
  } as never
}

const limit = () => new ProviderError('Too many requests for this model, try again in 8 s.', 'lu-cloud', 'rate_limit', 429)
const wallet = () => new ProviderError('Out of credits.', 'lu-cloud', 'credits_exhausted', 429)

type Msg = DecayMessage & { content: string }
function run(steps: number): Msg[] {
  const out: Msg[] = [
    { role: 'system', content: 'You are a coding agent.' },
    { role: 'user', content: 'fix the login' },
  ]
  for (let i = 0; i < steps; i++) {
    out.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, function: { name: 'file_read', arguments: JSON.stringify({ path: `src/f${i}.ts` }) } }] })
    out.push({ role: 'tool', tool_call_id: `c${i}`, content: `file ${i} ` + 'x'.repeat(3000) })
  }
  return out
}

function seed(): string {
  useChatStore.setState({ conversations: [], activeConversationId: null })
  const convId = useChatStore.getState().createConversation('lu-cloud::sim', '')
  useChatStore.getState().addMessage(convId, { id: 'u1', role: 'user', content: 'fix the login', timestamp: 1 })
  useChatStore.getState().addMessage(convId, { id: 'a1', role: 'assistant', content: '', timestamp: 2 })
  return convId
}
const warnings = (convId: string) =>
  (useChatStore.getState().conversations.find((c) => c.id === convId)?.messages ?? [])
    .filter((m) => m.id.startsWith(RUN_COMPACT_NOTICE_PREFIX) && m.notice === 'warn')

beforeEach(() => {
  calls = 0
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS } })
  useRunActivityStore.setState({ activity: {} })
})

describe('A103: a summary call refused for the request limit', () => {
  it('runCompactSummary names it a throttle, an empty wallet not', async () => {
    vi.mocked(getProviderForModel).mockImplementation(() => provider(1, limit))
    const r = await runCompactSummary({ turns: [{ role: 'user', content: 'x'.repeat(4000) }], activeModel: 'lu-cloud::sim' })
    expect(r.ok).toBe(false)
    expect(r.throttled).toBe(true)

    calls = 0
    vi.mocked(getProviderForModel).mockImplementation(() => provider(1, wallet))
    const w = await runCompactSummary({ turns: [{ role: 'user', content: 'x'.repeat(4000) }], activeModel: 'lu-cloud::sim' })
    expect(w.ok).toBe(false)
    expect(w.throttled).toBeUndefined()
  })

  it('the run does not give up: two refusals, then the record goes in after the next step', async () => {
    const convId = seed()
    vi.mocked(getProviderForModel).mockImplementation(() => provider(2, limit))
    const state = newRunCompactState()
    let messages = run(30)
    const args = { budgetTokens: 16384, modelWindow: 32768, activeModel: 'lu-cloud::sim', convId, state }
    expect((await compactRunMidway({ ...args, messages })).compacted).toBe(false)
    messages = [...messages, ...run(5).slice(2)]
    expect((await compactRunMidway({ ...args, messages })).compacted).toBe(false)
    expect(state.failures).toBe(0)
    expect(warnings(convId)).toHaveLength(0)
    messages = [...messages, ...run(5).slice(2)]
    const third = await compactRunMidway({ ...args, messages })
    expect(third.compacted).toBe(true)
    expect(calls).toBe(3)
  })

  it('a limit that never passes still ends as before, after MAX_RUN_THROTTLED tries', async () => {
    const convId = seed()
    vi.mocked(getProviderForModel).mockImplementation(() => provider(1000, limit))
    const state = newRunCompactState()
    let messages = run(30)
    const args = { budgetTokens: 16384, modelWindow: 32768, activeModel: 'lu-cloud::sim', convId, state }
    for (let i = 0; i < MAX_RUN_THROTTLED + MAX_RUN_FAILURES; i++) {
      await compactRunMidway({ ...args, messages })
      messages = [...messages, ...run(5).slice(2)]
    }
    expect(state.failures).toBe(MAX_RUN_FAILURES)
    expect((await compactRunMidway({ ...args, messages })).reason).toBe('gave-up')
    expect(warnings(convId)).toHaveLength(1)
  })

  it('an empty wallet counts at once, as before', async () => {
    const convId = seed()
    vi.mocked(getProviderForModel).mockImplementation(() => provider(1000, wallet))
    const state = newRunCompactState()
    await compactRunMidway({ budgetTokens: 16384, modelWindow: 32768, activeModel: 'lu-cloud::sim', convId, state, messages: run(30) })
    expect(state.failures).toBe(1)
    expect(warnings(convId)).toHaveLength(1)
  })
})
