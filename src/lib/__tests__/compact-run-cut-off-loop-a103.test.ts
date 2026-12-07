/**
 * A103: auto-compaction in a cloud agent run was cut off at its token limit
 * again and again, and every attempt was a paid request.
 *
 * In 3.1.4 a merge cut off at MERGE_MAX_TOKENS fell back to a summary of the
 * new steps alone. That one worked, the failure counter went back to 0, the
 * old record was gone, and the next merge was cut off again: two requests per
 * compaction until the run ended.
 *
 * A run as useAgentChat drives it: before each step the trim, then
 * compactRunMidway, then a tool call and its result. Real: compactRunMidway,
 * runCompactSummary, the checks, keepVerbatimFromPrevious, the ledger. Faked:
 * only the provider, as a model that writes lines per file it saw.
 *
 * Run: npx vitest run src/lib/__tests__/compact-run-cut-off-loop-a103.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../api/providers', async (orig) => ({
  ...(await orig<typeof import('../../api/providers')>()),
  getProviderForModel: vi.fn(),
}))

import { getProviderForModel } from '../../api/providers'
import { runCompactSummary, COMPACT_MAX_TOKENS, MERGE_MAX_TOKENS, STATE_TOO_LARGE_DETAIL } from '../compact-run'
import { compactRunMidway, newRunCompactState, MAX_RUN_FAILURES } from '../run-compact-midway'
import { trimWorkingHistory, type DecayMessage } from '../context-decay'
import { estimateTokens } from '../context-compaction'
import { EMPTY_SUMMARY, parseCompactSummary, type CompactSummary } from '../compact-summary'
import { useSettingsStore } from '../../stores/settingsStore'
import { useRunActivityStore } from '../../stores/runActivityStore'
import { DEFAULT_SETTINGS } from '../constants'

// A run of 150 steps is the case these tests are about, and it is real work:
// every step trims the whole history and compacts it again. On this Mac the
// 150 step cases take 0.9 to 1.5 s; on a GitHub runner they went past
// vitest's 5 s (release run 46771664771, CI 46771660456, 02.12.2026), which
// stopped the release gate. The two it.each blocks (60 and 150 steps) get
// their own limit; the checks stay the same.
const LONG_RUN_MS = 30_000

type Mode = 'limit' | 'clean'
interface Call { kind: 'merge' | 'fresh'; maxTokens: number; outTokens: number; finish: string }

let model: { fresh: Mode; merge: Mode } = { fresh: 'limit', merge: 'limit' }
let calls: Call[] = []

const HEAD: Array<[string, string]> = [
  ['task', 'TASK'], ['requests', 'USER REQUESTS'], ['progress', 'PROGRESS'],
  ['decisions', 'DECISIONS'], ['files', 'FILES'], ['facts', 'FACTS'], ['open', 'OPEN'],
]

function between(s: string, a: string, b: string): string {
  const i = s.indexOf(a)
  if (i < 0) return ''
  const j = s.indexOf(b, i + a.length)
  return s.slice(i + a.length, j < 0 ? undefined : j)
}

function filesIn(text: string): number[] {
  const out = new Set<number>()
  for (const m of text.matchAll(/src\/file(\d+)\.ts/g)) out.add(Number(m[1]))
  return [...out].sort((a, b) => a - b)
}

function render(s: Record<string, string>): string {
  return HEAD.filter(([k]) => (s[k] ?? '').trim()).map(([k, h]) => `${h}\n${s[k].trim()}`).join('\n\n')
}

function cutToTokens(text: string, max: number): string {
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTokens(text.slice(0, mid)) <= max) lo = mid
    else hi = mid - 1
  }
  return text.slice(0, lo)
}

/** What the fake model writes: the old record, a line per file, and in 'limit' mode more until the budget is gone. */
function answer(prompt: string, maxTokens: number): { text: string; finish: string; kind: 'merge' | 'fresh' } {
  const merge = prompt.includes('--- PREVIOUS RECORD ---')
  const kind = merge ? 'merge' : 'fresh'
  const mode = merge ? model.merge : model.fresh
  const s: Record<string, string> = merge
    ? { ...(parseCompactSummary(between(prompt, '--- PREVIOUS RECORD ---\n', '\n--- END PREVIOUS RECORD ---')) as unknown as Record<string, string>) }
    : {}
  const turns = merge
    ? between(prompt, '--- NEW TURNS ---', '--- END NEW TURNS ---')
    : between(prompt, '--- TRANSCRIPT ---', '--- END TRANSCRIPT ---')
  const files = filesIn(turns)
  const add = (k: string, lines: string[]) => {
    s[k] = [(s[k] ?? '').trim(), ...lines].filter(Boolean).join('\n')
  }
  if (!s.task) s.task = 'Fix the login bug in the auth module, step by step through all handlers.'
  if (!s.requests) s.requests = '"fix the login, no refactoring"'
  add('progress', files.map((n) => `- read \`src/file${n}.ts\`, it holds handler${n} that checks the token and returns early on null`))
  add('files', files.map((n) => `- \`src/file${n}.ts\` read, function handler${n}`))
  add('facts', files.map((n) => `- \`src/file${n}.ts\`: limit ${n * 7}, timeout ${n * 100} ms`))
  if (!s.open) s.open = '- write the fix for the null check\n- run the tests'
  let text = render(s)
  if (mode === 'limit') {
    const extra: string[] = []
    for (let k = 0; estimateTokens(render({ ...s, progress: [s.progress, ...extra].join('\n') })) <= maxTokens + 50; k++) {
      const n = files.length ? files[k % files.length] : k
      extra.push(`- detail ${k}: looked at \`src/file${n}.ts\` around line ${10 + k}, nothing else to change there`)
    }
    text = render({ ...s, progress: [s.progress, ...extra].join('\n') })
  }
  if (estimateTokens(text) > maxTokens) return { text: cutToTokens(text, maxTokens), finish: 'length', kind }
  return { text, finish: 'stop', kind }
}

type Msg = DecayMessage & { content: string }

async function simulate(steps: number, window = 32768, resultChars = 6000) {
  calls = []
  const budget = Math.floor(window * 0.75)
  let agent: Msg[] = [
    { role: 'system', content: 'You are a coding agent. ' + 'Rules and tool notes. '.repeat(300) },
    { role: 'user', content: 'fix the login, no refactoring' },
  ]
  const state = newRunCompactState()
  let compactions = 0
  for (let i = 0; i < steps; i++) {
    const win = trimWorkingHistory(agent, budget, { enabled: true, hysteresis: true }).messages
    const r = await compactRunMidway({
      messages: win, budgetTokens: budget, modelWindow: window, activeModel: 'lu-cloud::sim', state, decay: { enabled: true },
    })
    if (r.compacted) {
      agent = r.messages as Msg[]
      compactions++
    }
    agent.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, function: { name: 'file_read', arguments: JSON.stringify({ path: `src/file${i}.ts` }) } }] } as Msg)
    agent.push({ role: 'tool', tool_call_id: `c${i}`, content: `content of src/file${i}.ts\n` + `export function handler${i}(t) { if (!t) return null; return check(t) }\n`.repeat(Math.ceil(resultChars / 70)) } as Msg)
  }
  const note = agent.map((m) => m.content).find((c) => c.includes('[compacted-context]')) ?? ''
  return {
    calls: calls.length,
    cutOff: calls.filter((c) => c.finish === 'length').length,
    outTokens: calls.reduce((n, c) => n + c.outTokens, 0),
    compactions,
    state,
    note,
  }
}

beforeEach(() => {
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS } })
  useRunActivityStore.setState({ activity: {} })
  vi.mocked(getProviderForModel).mockImplementation(() => ({
    modelId: 'sim',
    provider: {
      chatStream: async function* (_m: string, msgs: Array<{ content: string }>, opts: { maxTokens: number }) {
        const a = answer(msgs[0].content, opts.maxTokens)
        calls.push({ kind: a.kind, maxTokens: opts.maxTokens, outTokens: a.finish === 'length' ? opts.maxTokens : estimateTokens(a.text), finish: a.finish })
        yield { content: a.text, done: false }
        yield { content: '', done: true, finishReason: a.finish }
      },
    },
  }) as never)
})

describe('A103: a model that always writes to the limit', () => {
  it.each([60, 150])('costs two requests over %i steps, then the run stops trying', async (steps) => {
    model = { fresh: 'limit', merge: 'limit' }
    const r = await simulate(steps)
    expect(r.calls).toBe(2)
    expect(r.outTokens).toBe(2 * COMPACT_MAX_TOKENS)
    expect(r.compactions).toBe(0)
    expect(r.state.failures).toBe(MAX_RUN_FAILURES)
  }, LONG_RUN_MS)
})

describe('A103: the summary of the new steps ends cleanly, every merge is cut off', () => {
  it.each([60, 150])('does not repeat until the run ends (%i steps)', async (steps) => {
    model = { fresh: 'clean', merge: 'limit' }
    const r = await simulate(steps)
    // Was 9 requests over 60 steps and 29 over 150 (5 and 15 compactions),
    // with the counter back at 0 after every one.
    expect(r.calls).toBeLessThanOrEqual(1 + 2 * MAX_RUN_FAILURES)
    expect(r.cutOff).toBeLessThanOrEqual(MAX_RUN_FAILURES)
    expect(r.outTokens).toBeLessThanOrEqual(COMPACT_MAX_TOKENS + MAX_RUN_FAILURES * (MERGE_MAX_TOKENS + COMPACT_MAX_TOKENS))
    expect(r.state.failures).toBe(MAX_RUN_FAILURES)
  }, LONG_RUN_MS)

  it('keeps the old record instead of only the newest steps', async () => {
    model = { fresh: 'clean', merge: 'limit' }
    const r = await simulate(60)
    // file0 was summarised by the first compaction only; the later ones
    // replaced that record with a summary of their own steps.
    expect(r.note).toContain('src/file0.ts')
    expect(r.note).toContain('fix the login, no refactoring')
  })
})

describe('A103: an honest model is not held back', () => {
  it('keeps compacting while the merges end cleanly', async () => {
    model = { fresh: 'clean', merge: 'clean' }
    const r = await simulate(60)
    expect(r.cutOff).toBe(0)
    expect(r.compactions).toBeGreaterThanOrEqual(5)
    expect(r.state.failures).toBe(0)
  })
})

describe('A103: a merge that cannot fit is not asked for', () => {
  it('returns state-too-large without a request', async () => {
    const line = (i: number) => `- \`src/file${i}.ts\` read, function handler${i}, limit ${i * 7}`
    const previous: CompactSummary = {
      ...EMPTY_SUMMARY,
      task: 'Fix the login.',
      facts: Array.from({ length: 400 }, (_, i) => line(i)).join('\n'),
    }
    calls = []
    const turns = Array.from({ length: 24 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `Turn ${i}: ` + 'words '.repeat(60) }))
    const r = await runCompactSummary({ turns, activeModel: 'lu-cloud::sim', previous, skipOversizedMerge: true })
    expect(r.ok).toBe(false)
    expect(r.detail).toBe(STATE_TOO_LARGE_DETAIL)
    expect(calls).toHaveLength(0)
  })
})
