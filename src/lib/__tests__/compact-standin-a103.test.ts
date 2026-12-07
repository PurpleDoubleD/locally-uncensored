/**
 * A103, decision of 07.12.2026: a chat model of LU Cloud that always reasons
 * and has neither a switch nor rungs (Abliterated Large V2) does not write its
 * own record. DeepSeek V4.1 Flash of the same group writes it with reasoning
 * off. Only when that fails (error, cut off, refused, not in the list) does the
 * chat model write it, with its reserve as before. Local models never.
 *
 * Measured before: Abliterated reasoned 6,000 to more than 21,500 tokens per
 * summary, one call in four ended with no answer, 6,400 to 9,600 credits each.
 *
 * Run: npx vitest run src/lib/__tests__/compact-standin-a103.test.ts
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
  standInSummariser,
  CLOUD_SUMMARISER_ID,
  UNBOUNDED_REASONING_RESERVE_TOKENS,
  type SummariserRow,
} from '../compact-call'
import { useModelStore } from '../../stores/modelStore'

const ABL = 'lu-cloud::direct/abliterated-large-v2'
const FLASH = `lu-cloud::${CLOUD_SUMMARISER_ID}`
const GLM = 'lu-cloud::zai-org/GLM-5.3'

const ROWS: SummariserRow[] = [
  { name: ABL, thinkMode: 'always', effortLevels: [], unrestricted: true },
  { name: FLASH, thinkMode: 'toggle', effortLevels: ['low', 'medium', 'high'], effortDefault: 'high', unrestricted: true },
  { name: GLM, thinkMode: 'always', effortLevels: ['low', 'medium', 'high', 'max'], effortDefault: 'high' },
  { name: 'qwen3:8b', thinkMode: 'always' },
]

const RECORD = [
  'TASK', 'Audit the folder, sum every LIMIT.', '',
  'USER REQUESTS', '"Audit this project folder"', '',
  'PROGRESS', ...Array.from({ length: 12 }, (_, i) => `- src/mod${i}.ts read, LIMIT ${1000 + i * 37}`), '',
  'OPEN', '- read src/mod12.ts to src/mod35.ts', '- give the sum',
].join('\n')

interface Seen { model: string; maxTokens: number; thinking?: boolean }
let seen: Seen[] = []
type Answer = 'ok' | 'error' | 'throttled' | 'cut' | 'empty'

/** One provider per model name; `plan` says how each model answers. */
function route(plan: Record<string, Answer>) {
  vi.mocked(getProviderForModel).mockImplementation((name: string) => ({
    modelId: name.split('::')[1] ?? name,
    provider: {
      chatStream: async function* (_m: string, _msgs: unknown, o: { maxTokens: number; thinking?: boolean }) {
        seen.push({ model: name, maxTokens: o.maxTokens, thinking: o.thinking })
        const a = plan[name] ?? 'ok'
        if (a === 'error') throw new ProviderError('upstream failed', 'lu-cloud', 'network', 502)
        if (a === 'throttled') throw new ProviderError('Too many requests', 'lu-cloud', 'rate_limit', 429)
        if (a === 'empty') { yield { content: '', done: false }; yield { content: '', done: true, finishReason: 'length' }; return }
        if (a === 'cut') { yield { content: RECORD.slice(0, RECORD.length - 6), done: false }; yield { content: '', done: true, finishReason: 'length' }; return }
        yield { content: RECORD, done: false }
        yield { content: '', done: true, finishReason: 'stop' }
      },
    },
  }) as never)
}

const turns = () => [
  { role: 'user' as const, content: 'Audit this project folder' },
  ...Array.from({ length: 30 }, (_, i) => ({ role: 'tool result' as const, content: `// module ${i}\nexport const LIMIT = ${1000 + i * 37}\n` + 'export function step() {}\n'.repeat(60) })),
]

beforeEach(() => {
  seen = []
  useModelStore.setState({ models: ROWS as never })
})

describe('A103: who writes the record', () => {
  it('Abliterated Large V2 on LU Cloud: the stand-in of its group', () => {
    expect(standInSummariser(ABL, ROWS)?.name).toBe(FLASH)
  })

  it('nobody else: a model with rungs, a model with a switch, the stand-in itself, a local model', () => {
    expect(standInSummariser(GLM, ROWS)).toBeNull()
    expect(standInSummariser(FLASH, ROWS)).toBeNull()
    expect(standInSummariser('qwen3:8b', ROWS)).toBeNull()
    expect(standInSummariser('ollama::qwen3:8b', [{ name: 'ollama::qwen3:8b', thinkMode: 'always' }, ...ROWS])).toBeNull()
  })

  it('no stand-in when it is not in the list, always reasons, or is of another group', () => {
    expect(standInSummariser(ABL, ROWS.filter((r) => r.name !== FLASH))).toBeNull()
    expect(standInSummariser(ABL, ROWS.map((r) => (r.name === FLASH ? { ...r, thinkMode: 'always' as const, effortLevels: [] } : r)))).toBeNull()
    expect(standInSummariser(ABL, ROWS.map((r) => (r.name === FLASH ? { ...r, unrestricted: undefined } : r)))).toBeNull()
  })
})

describe('A103: the summary of an Abliterated run', () => {
  it('is written by the stand-in, reasoning off, no reserve, one call', async () => {
    route({})
    const r = await runCompactSummary({ turns: turns(), activeModel: ABL, window: 1_000_000 })
    expect(r.ok).toBe(true)
    expect(r.summariser).toBe(FLASH)
    expect(seen).toHaveLength(1)
    expect(seen[0].model).toBe(FLASH)
    expect(seen[0].thinking).toBe(false)
    expect(seen[0].maxTokens).toBeLessThan(UNBOUNDED_REASONING_RESERVE_TOKENS)
  })

  it.each<Answer>(['error', 'throttled', 'cut', 'empty'])('stand-in %s: then the chat model with its reserve', async (a) => {
    route({ [FLASH]: a })
    const r = await runCompactSummary({ turns: turns(), activeModel: ABL, window: 1_000_000 })
    expect(seen.map((s) => s.model)).toEqual([FLASH, ABL])
    expect(seen[1].maxTokens).toBeGreaterThan(UNBOUNDED_REASONING_RESERVE_TOKENS)
    expect(r.ok).toBe(true)
    expect(r.summariser).toBeUndefined()
  })

  it('stand-in not in the list: the chat model at once', async () => {
    useModelStore.setState({ models: ROWS.filter((r) => r.name !== FLASH) as never })
    route({})
    await runCompactSummary({ turns: turns(), activeModel: ABL, window: 1_000_000 })
    expect(seen.map((s) => s.model)).toEqual([ABL])
  })

  it('both fail: the chat model\'s failure is the answer, nothing new to see', async () => {
    route({ [FLASH]: 'error', [ABL]: 'throttled' })
    const r = await runCompactSummary({ turns: turns(), activeModel: ABL, window: 1_000_000 })
    expect(r.ok).toBe(false)
    expect(r.throttled).toBe(true)
    expect(seen).toHaveLength(2)
  })
})

describe('A103: everyone else writes their own record, as before', () => {
  it.each([GLM, FLASH, 'qwen3:8b'])('%s', async (model) => {
    route({})
    const r = await runCompactSummary({ turns: turns(), activeModel: model, window: 1_000_000 })
    expect(r.ok).toBe(true)
    expect(seen.map((s) => s.model)).toEqual([model])
    expect(r.summariser).toBeUndefined()
  })
})
