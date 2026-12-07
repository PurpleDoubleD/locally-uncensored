/**
 * A103 (web log 07.12.2026): the auto-compaction of the desktop app never
 * went through in LU Cloud and was billed every time. 37 of 37 summary calls
 * ended on `length`:
 *
 *  a) models that always reason (GLM 5.3, Abliterated Large V2): `content`
 *     empty, the whole budget went into reasoning. The app sent
 *     `thinking: false`, which the proxy turns into the model's default rung
 *     on GLM 5.3 and into nothing at all on Abliterated Large V2.
 *  b) DeepSeek V4.1 Flash, no reasoning: the record was longer than the
 *     ceiling (3,100 to 4,400 characters into 1,200 tokens), because the
 *     prompt named no length.
 *
 * Real here: runCompactSummary with its prompt, budget and checks. Faked:
 * only the provider, as a model that behaves as measured: reasoning paid
 * from max_tokens, a natural record length, and a model that keeps roughly
 * to a length it is given.
 *
 * Run: npx vitest run src/lib/__tests__/compact-gelingt-a103.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../api/providers', async (orig) => ({
  ...(await orig<typeof import('../../api/providers')>()),
  getProviderForModel: vi.fn(),
}))

import { getProviderForModel } from '../../api/providers'
import { runCompactSummary, CUT_OFF_DETAIL } from '../compact-run'
import {
  compactCallShape,
  targetCharsFor,
  REASONING_RESERVE_TOKENS,
  UNBOUNDED_REASONING_RESERVE_TOKENS,
  type CompactModelMeta,
} from '../compact-call'
import {
  buildCompactPrompt,
  cutOffRecord,
  isUsableSummary,
  renderTranscript,
  MAX_SUMMARY_SHARE,
  type TranscriptTurn,
} from '../compact-summary'

// ── The three models of the log, as the app's model list knows them ───────

const GLM: CompactModelMeta = { thinkMode: 'always', effortLevels: ['low', 'medium', 'high', 'max'], effortDefault: 'high' }
const ABLITERATED: CompactModelMeta = { thinkMode: 'always' }
const FLASH: CompactModelMeta = { thinkMode: 'toggle', effortLevels: ['low', 'medium', 'high'], effortDefault: 'high' }

interface Seen { maxTokens: number; thinking?: boolean; reasoningEffort?: string; prompt: string }
let seen: Seen[] = []

/** Reasoning tokens the model spends before its answer, given what reached it. */
type Reasoner = (o: Seen) => number

/**
 * What the proxy makes of the request (lib/chat/effort.ts of the web repo)
 * and how much the model then reasons. GLM 5.3: an off signal or no field is
 * its default rung 'high'; a named rung is that rung.
 */
const glmReasoning: Reasoner = (o) => (o.thinking === true && o.reasoningEffort === 'low' ? 1100 : 5200)
/** No rungs, no off switch: reasons as long as it likes, whatever is sent. */
const abliteratedReasoning: Reasoner = () => 3600
/** Switches off on 'none' (the upstream's off switch for reasoning). */
const flashReasoning: Reasoner = (o) => (o.thinking === false ? 0 : 2000)

const CHARS_PER_TOKEN = 3.2
const tokensOf = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN)

/** A record of about `chars` characters that ends with OPEN, as these models write them. */
function record(chars: number): string {
  const head = [
    'TASK', 'Port the importer in src/import to the new streaming reader, no API change.',
    '', 'USER REQUESTS', '"port the importer to the streaming reader, keep the public API"',
    '', 'PROGRESS',
  ]
  const tail = [
    '', 'OPEN', '- run the full test suite after the last file', '- next: port src/import/csv.ts',
  ]
  const body: string[] = []
  let k = 0
  const size = () => [...head, ...body, ...tail].join('\n').length
  while (size() < chars) {
    body.push(`- src/import/part${k}.ts ported, reader.next() replaces readAll(), limit ${k * 64} rows`)
    k++
  }
  return [...head, ...body, '', 'FILES', '- src/import/index.ts changed', '', 'FACTS', '- reader chunk size 65536', ...tail].join('\n')
}

/** The length the prompt asks for, or undefined when it names none. */
function askedLength(prompt: string): number | undefined {
  const m = prompt.match(/LENGTH: the whole record must stay under (\d+) characters/)
  return m ? Number(m[1]) : undefined
}

/** A provider that answers like the measured model. */
function provider(reasoning: Reasoner, naturalChars: number) {
  return {
    modelId: 'sim',
    provider: {
      chatStream: async function* (_m: string, msgs: Array<{ content: string }>, opts: { maxTokens: number; thinking?: boolean; reasoningEffort?: string }) {
        const o: Seen = { maxTokens: opts.maxTokens, thinking: opts.thinking, reasoningEffort: opts.reasoningEffort, prompt: msgs[0].content }
        seen.push(o)
        const think = reasoning(o)
        if (think >= opts.maxTokens) {
          yield { content: '', thinking: 'x'.repeat(200), done: false }
          yield { content: '', done: true, finishReason: 'length' }
          return
        }
        // Keeps to a named length within 10 percent, otherwise writes what it wants.
        const asked = askedLength(o.prompt)
        const text = record(asked ? Math.min(naturalChars, Math.floor(asked * 1.1)) : naturalChars)
        const room = opts.maxTokens - think
        if (tokensOf(text.length) > room) {
          yield { content: text.slice(0, Math.floor(room * CHARS_PER_TOKEN)), done: false }
          yield { content: '', done: true, finishReason: 'length' }
          return
        }
        yield { content: text, done: false }
        yield { content: '', done: true, finishReason: 'stop' }
      },
    },
  } as never
}

/** A long coding run with a large folder: 40 file reads with their contents. */
function codingRun(): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [{ role: 'user', content: 'port the importer to the streaming reader, keep the public API' }]
  for (let i = 0; i < 40; i++) {
    turns.push({ role: 'assistant', content: `[tool call] file_read({"path":"src/import/part${i}.ts"})` })
    turns.push({ role: 'tool result', content: `export function part${i}(rows: Row[]) {\n` + `  for (const r of rows) out.push(parse(r, ${i}))\n`.repeat(30) + '}' })
  }
  return turns
}

beforeEach(() => {
  seen = []
})

describe('A103: how the summary call asks a model to think', () => {
  it('a model with a switch: off, no reserve (local models unchanged)', () => {
    expect(compactCallShape(undefined)).toMatchObject({ thinking: false, reasoningReserve: 0, extraTimeoutMs: 0 })
    expect(compactCallShape(FLASH)).toMatchObject({ thinking: false, reasoningReserve: 0 })
    expect(compactCallShape({ thinkMode: 'never' })).toMatchObject({ thinking: false, reasoningReserve: 0 })
  })

  it('always reasons, with rungs: the lowest rung by name, and a reserve', () => {
    const s = compactCallShape(GLM)
    expect(s.thinking).toBe(true)
    expect(s.reasoningEffort).toBe('low')
    expect(s.reasoningReserve).toBe(REASONING_RESERVE_TOKENS)
    expect(compactCallShape({ thinkMode: 'always', effortLevels: ['high', 'medium'] }).reasoningEffort).toBe('medium')
  })

  it('always reasons, no rungs: no field at all, and a reserve', () => {
    const s = compactCallShape(ABLITERATED)
    expect(s.thinking).toBeUndefined()
    expect(s.reasoningEffort).toBeUndefined()
    expect(s.reasoningReserve).toBe(UNBOUNDED_REASONING_RESERVE_TOKENS)
  })
})

describe('A103: the compaction goes through on the three models of the log', () => {
  const cases: Array<[string, CompactModelMeta, Reasoner, number]> = [
    ['zai-org/GLM-5.3', GLM, glmReasoning, 4000],
    ['direct/abliterated-large-v2', ABLITERATED, abliteratedReasoning, 4000],
    ['direct/deepseek-v4.1-flash', FLASH, flashReasoning, 4400],
  ]
  it.each(cases)('%s: one request, a record, not cut off', async (_name, meta, reasoning, natural) => {
    vi.mocked(getProviderForModel).mockImplementation(() => provider(reasoning, natural))
    const r = await runCompactSummary({ turns: codingRun(), activeModel: 'lu-cloud::sim', window: 1_000_000, modelMeta: meta })
    expect(r.reason).toBe('ok')
    expect(r.ok).toBe(true)
    expect(seen).toHaveLength(1)
    expect(r.summary.open).toContain('next: port src/import/csv.ts')
  })

  it('the prompt names a length the size check accepts', async () => {
    vi.mocked(getProviderForModel).mockImplementation(() => provider(flashReasoning, 4400))
    const turns = codingRun()
    await runCompactSummary({ turns, activeModel: 'lu-cloud::sim', window: 1_000_000, modelMeta: FLASH })
    const asked = askedLength(seen[0].prompt)
    expect(asked).toBeDefined()
    const replacedChars = renderTranscript(turns).length
    expect(asked!).toBeLessThanOrEqual(replacedChars * MAX_SUMMARY_SHARE)
  })

  it('a short stretch gets a short target, so the answer is not refused as not smaller', () => {
    const t = targetCharsFor({ replacedChars: 3000, maxShare: MAX_SUMMARY_SHARE })
    const rendered = record(t)
    expect(isUsableSummary({ summary: { task: rendered, requests: '', progress: '', decisions: '', files: '', facts: '', open: '', rest: '' }, replacedChars: 3000 }).usable).toBe(true)
  })
})

describe('A103: an answer stopped at its limit', () => {
  const full = record(3000)

  it('inside OPEN: kept, without the line the limit cut through', () => {
    const cut = full.slice(0, full.length - 8)
    const kept = cutOffRecord(cut)
    expect(kept).not.toBeNull()
    expect(kept!.open).toBe('- run the full test suite after the last file')
    expect(kept!.task).toContain('streaming reader')
  })

  it('before OPEN: refused, as A83 decided', () => {
    const cut = full.slice(0, full.indexOf('\nOPEN'))
    expect(cutOffRecord(cut)).toBeNull()
    expect(cutOffRecord(full.slice(0, 300))).toBeNull()
  })

  it('in the run: a record stopped inside OPEN is used, one stopped earlier is not', async () => {
    const answerWith = (text: string) => ({
      modelId: 'sim',
      provider: {
        chatStream: async function* (_m: string, msgs: Array<{ content: string }>, o: { maxTokens: number }) {
          seen.push({ maxTokens: o.maxTokens, prompt: msgs[0].content })
          yield { content: text, done: false }
          yield { content: '', done: true, finishReason: 'length' }
        },
      },
    }) as never
    vi.mocked(getProviderForModel).mockImplementation(() => answerWith(full.slice(0, full.length - 8)))
    const kept = await runCompactSummary({ turns: codingRun(), activeModel: 'lu-cloud::sim', modelMeta: FLASH })
    expect(kept.ok).toBe(true)
    expect(kept.cutOff).toBe(true)

    vi.mocked(getProviderForModel).mockImplementation(() => answerWith(full.slice(0, 900)))
    const refused = await runCompactSummary({ turns: codingRun(), activeModel: 'lu-cloud::sim', modelMeta: FLASH })
    expect(refused.ok).toBe(false)
    expect(refused.detail).toBe(CUT_OFF_DETAIL)
  })
})

describe('A103: the prompt without a length is the prompt as before', () => {
  it('names no length when none is given', () => {
    expect(buildCompactPrompt([{ role: 'user', content: 'x'.repeat(2000) }])).not.toContain('LENGTH:')
    expect(buildCompactPrompt([{ role: 'user', content: 'x'.repeat(2000) }], { maxSummaryChars: 3000 })).toContain('LENGTH: the whole record must stay under 3000 characters')
  })
})
