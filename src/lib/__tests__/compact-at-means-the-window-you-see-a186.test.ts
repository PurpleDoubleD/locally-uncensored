/**
 * A186 (Discord, 27.12.2026): "Compact at" 85 % on a 64K window compacted at
 * about 40K instead of about 54K.
 *
 * Two causes, both held here:
 *  - Agent and Code took the percentage of 80 % of the window, less the tool
 *    list, less a margin.
 *  - On text the token estimate reads high (measured up to 1.4 times, Windows
 *    run d307-k), the mechanical trim believed the window full long before it
 *    was, and the summary ran ahead of it.
 *
 * The number in Settings is a share of the window the counter shows. The
 * payload still has to fit it, with room for the answer.
 *
 * Run: npx vitest run src/lib/__tests__/compact-at-means-the-window-you-see-a186.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'

const WINDOW = 64000
const MODEL = 'qwen4:35b'

vi.mock('../agent-num-ctx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent-num-ctx')>()),
  resolveAgentNumCtx: vi.fn(async () => 64000),
  resolveAgentNumCtxWithConfidence: vi.fn(async () => ({ ctx: 64000, gemessen: true })),
}))
vi.mock('../compact-run', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../compact-run')>()),
  runCompactSummary: vi.fn(),
}))

import { runCompactSummary } from '../compact-run'
import { estimateFactorOf, maybeAutoCompact } from '../run-compact-command'
import { compactRunMidway, newRunCompactState, runCompactAt } from '../run-compact-midway'
import { EMPTY_SUMMARY } from '../compact-summary'
import { trimWorkingHistory, type DecayMessage } from '../context-decay'
import { estimateMessageTokens } from '../context-compaction'
import { budgetBesideTheCatalog, effectiveSendWindow } from '../send-window'
import { answerRoom, budgetBelowTheFit, fitToWindow } from '../fit-to-window'
import { applyChatSendBudget, sendBudgetWouldTrim } from '../chat-send-budget'
import { chatEstimateFactor, MIN_CALIBRATION, TokenCalibration } from '../token-calibration'
import { compactThresholdCeiling, resolveCompactThreshold } from '../compact-trigger'
import { useChatStore } from '../../stores/chatStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useSendSizeStore } from '../../stores/sendSizeStore'
import { DEFAULT_SETTINGS } from '../constants'
import type { Message } from '../../types/chat'

const CATALOG = 4000
const SYSTEM = 'You are LU in Agent mode.'
const summarise = vi.mocked(runCompactSummary)
const sizeOf = (m: unknown) => estimateMessageTokens(m as Parameters<typeof estimateMessageTokens>[0])
/** About `n` tokens of prose, by the estimate. */
const words = (n: number) => 'word word '.repeat(Math.floor((n * 4) / 10))

beforeEach(() => {
  summarise.mockReset()
  summarise.mockResolvedValue({ ok: true, summary: { ...EMPTY_SUMMARY, task: 'Go on.', facts: 'Kept.' }, reason: 'ok' })
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, autoCompact: true, autoCompactThreshold: 0.85 } })
  useChatStore.setState({ conversations: [] } as never)
  useSendSizeStore.setState({ byConv: {} })
})

/** A stored chat of `turns` messages that weighs `total` tokens. */
function stored(total: number, reported?: number): string {
  const id = useChatStore.getState().createConversation(MODEL, SYSTEM)
  const n = 20
  for (let i = 0; i < n; i++) {
    useChatStore.getState().addMessage(id, {
      id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: words(total / n - 5), timestamp: i,
      ...(reported !== undefined && i === n - 1
        ? { usage: { promptTokens: reported - Math.round(total / n), completionTokens: 1, totalTokens: reported } }
        : {}),
    } as Message)
  }
  return id
}

describe('plain chat, 64K and 85 %', () => {
  const ask = (id: string) => maybeAutoCompact({ conversationId: id, activeModel: MODEL, window: WINDOW, windowIsTrue: true })

  it.each([45000, 50000, 53500])('%i tokens the model counted: no summary', async (used) => {
    expect(await ask(stored(used, used))).toBeNull()
    expect(summarise).not.toHaveBeenCalled()
  })

  it('54.5K tokens: the summary is written', async () => {
    expect(await ask(stored(54500, 54500))).not.toBeNull()
  })

  it('the trim does not run ahead of it where the estimate reads high', () => {
    // Real run d307-k: the estimate said 1.4 times what the model counted.
    // 45K real are 63K estimated.
    const msgs = Array.from({ length: 21 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: words(3000) }))
    const est = sizeOf(msgs)
    const factor = chatEstimateFactor(Math.round(est / 1.4), est)
    const input = { providerId: 'ollama', modelWindow: WINDOW, contextDecay: true }
    expect(sendBudgetWouldTrim(msgs, input)).toBe(true)
    expect(sendBudgetWouldTrim(msgs, { ...input, estimateFactor: factor })).toBe(false)
    expect(applyChatSendBudget(msgs, { ...input, estimateFactor: factor }).messages).toHaveLength(21)
    // Not without end: past the window it still trims.
    const more = [...msgs, ...msgs]
    const sent = applyChatSendBudget(more, { ...input, estimateFactor: factor })
    expect(sent.messages.length).toBeLessThan(more.length)
    expect(sent.promptTokens * factor).toBeLessThan(WINDOW)
  })

  it('a count that cannot be right changes nothing', () => {
    // A server that reports only the tokens it did not have cached.
    expect(chatEstimateFactor(900, 50000)).toBe(1)
    expect(chatEstimateFactor(0, 50000)).toBe(1)
    expect(chatEstimateFactor(60000, 50000)).toBe(1)
    expect(chatEstimateFactor(33000, 50000)).toBe(MIN_CALIBRATION)
  })
})

describe('how far the estimate reads high is taken from the chat itself', () => {
  const chat = (over: Partial<Message> = {}, size = 2000, real = 0.75): Message[] => {
    const out: Message[] = []
    let est = 0
    for (let i = 0; i < 20; i++) {
      const m = { id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: words(size), timestamp: i, modelId: MODEL } as Message
      if (i % 2) Object.assign(m, { usage: { promptTokens: Math.round(est * real), completionTokens: 1, totalTokens: est }, ...over })
      est += sizeOf([m])
      out.push(m)
    }
    return out
  }
  const factor = (messages: Message[], model = MODEL) => estimateFactorOf({ messages }, model, '', WINDOW)

  it('the newest real count against what was sent for it', () => {
    expect(factor(chat())).toBeCloseTo(0.75, 2)
  })

  it('nothing is assumed without a clean sample', () => {
    expect(factor(chat({ usage: undefined }))).toBe(1)
    expect(factor(chat(), 'another:7b')).toBe(1)
    expect(factor(chat({ historyTrim: { dropped: 3, window: WINDOW } }))).toBe(1)
    expect(factor(chat({ agentBlocks: [{}] as never }))).toBe(1)
    expect(factor([])).toBe(1)
  })

  it('a request that may have gone out shortened is no sample, an older one is', () => {
    // The newest answers sit past the window by the estimate.
    const messages = chat({}, 4500, 0.8)
    messages[19].usage = { promptTokens: 20000, completionTokens: 1, totalTokens: 20001 }
    expect(factor(messages)).toBeCloseTo(0.8, 2)
  })
})

describe('Settings says what is kept free', () => {
  it.each(['en', 'it'])('%s', (lang) => {
    const note = readFileSync(`src/i18n/${lang}.ts`, 'utf8').split('\n').find((l) => l.includes("'settings.compactNote'"))!
    expect(note).toContain('88%')
    expect(note).toMatch(/estimate|stimata/)
    expect(compactThresholdCeiling(WINDOW)).toBe(0.88)
    expect(resolveCompactThreshold({ autoCompactThreshold: 0.95 }, WINDOW)).toBe(0.88)
  })
})

describe('Agent and Code, 64K and 85 %, at the start of a turn', () => {
  const ask = async (total: number) => {
    const id = stored(total - CATALOG)
    useSendSizeStore.setState({ byConv: { [id]: {
      tokens: total - CATALOG, toolsTokens: CATALOG, window: WINDOW, trimmedResults: 0, savedChars: 0,
      atMessageCount: useChatStore.getState().conversations.find((c) => c.id === id)!.messages.length,
    } } })
    return maybeAutoCompact({ conversationId: id, activeModel: MODEL, agentRun: { systemPrompt: SYSTEM } })
  }

  it.each([45000, 50000, 53500])('%i tokens with the tool list: no summary', async (total) => {
    expect(await ask(total)).toBeNull()
  })

  it('54.6K tokens: the summary is written', async () => {
    expect(await ask(54600)).not.toBeNull()
  })
})

/** One long run as the two loops build it, step by step, until it compacts. */
async function runUntilCompacted(resultTokens: number, ratio = 1) {
  const settings = useSettingsStore.getState().settings
  const calib = new TokenCalibration({ readsHighToo: true })
  const sendWindow = effectiveSendWindow({ providerId: 'ollama', modelWindow: WINDOW })
  const state = newRunCompactState()
  let run: DecayMessage[] = [{ role: 'system', content: SYSTEM }, { role: 'user', content: 'Read the files.' }]
  let largest = 0
  for (let step = 1; step < 200; step++) {
    run = [...run,
      { role: 'assistant', content: '', tool_calls: [{ id: `c${step}`, type: 'function', function: { name: 'file_read', arguments: `{"path":"f${step}"}` } }] } as DecayMessage,
      // Below the size the age decay shortens at, so the run really grows.
      { role: 'tool', tool_call_id: `c${step}`, content: words(resultTokens) } as DecayMessage]
    const budget = budgetBelowTheFit(budgetBesideTheCatalog(calib.budget(sendWindow), CATALOG), calib.budget(WINDOW), CATALOG, true)
    const compactAt = runCompactAt(settings, { providerId: 'ollama', modelWindow: WINDOW, inEstimate: (t) => calib.budget(t), catalogTokens: CATALOG, trimBudget: budget, hysteresis: true })
    const window = trimWorkingHistory(run, budget, { enabled: true, hysteresis: true }).messages
    const before = (sizeOf(run) + CATALOG) * ratio
    const out = await compactRunMidway({
      messages: compactAt === null ? window : run, budgetTokens: budget, compactAt, modelWindow: WINDOW, activeModel: MODEL, state, decay: { enabled: true },
    })
    if (out.compacted) return { at: before, largest, after: (sizeOf(out.messages) + CATALOG) * ratio }
    const fit = fitToWindow(window as { role: string; content: string }[], calib.budget(WINDOW), CATALOG)
    expect(fit.fits).toBe(true)
    expect(fit.shortened).toBe(0)
    largest = Math.max(largest, fit.tokens * ratio)
    calib.observe(fit.tokens, fit.tokens * ratio)
  }
  throw new Error('never compacted')
}

describe('Agent and Code, 64K and 85 %, in the middle of a run', () => {
  it('compacts at about 54K, and no step before it was too large', async () => {
    const r = await runUntilCompacted(400)
    expect(r.at).toBeGreaterThanOrEqual(54400)
    expect(r.at).toBeLessThan(56000)
    expect(r.largest).toBeGreaterThan(50000)
    expect(r.largest).toBeLessThanOrEqual(WINDOW - answerRoom(WINDOW))
    expect(r.after).toBeLessThan(30000)
  })

  it.each([0.75, 1.25])('the same in the model\'s own tokens, %f per estimated one', async (ratio) => {
    const r = await runUntilCompacted(400, ratio)
    expect(r.at).toBeGreaterThan(54000)
    expect(r.at).toBeLessThan(56500)
    expect(r.largest).toBeLessThanOrEqual(WINDOW - answerRoom(WINDOW))
  })

  it('a step that jumps past the trim still gets its summary', async () => {
    // From below 85 % to above the trim's 88 % in one step: the trim cuts the
    // window of that step, and the run would never read as full again.
    const id = stored(1000)
    void id
    const run: DecayMessage[] = [{ role: 'system', content: SYSTEM }, { role: 'user', content: 'Go.' }]
    for (let i = 0; i < 24; i++) run.push({ role: i % 2 ? 'user' : 'assistant', content: words(2600) })
    const budget = budgetBelowTheFit(budgetBesideTheCatalog(effectiveSendWindow({ providerId: 'ollama', modelWindow: WINDOW }), CATALOG), WINDOW, CATALOG, true)
    expect(trimWorkingHistory(run, budget, { enabled: true, hysteresis: true }).dropped).toBeGreaterThan(0)
    const compactAt = runCompactAt(useSettingsStore.getState().settings, { providerId: 'ollama', modelWindow: WINDOW, inEstimate: (t) => t, catalogTokens: CATALOG, trimBudget: budget, hysteresis: true })
    const out = await compactRunMidway({ messages: run, budgetTokens: budget, compactAt, modelWindow: WINDOW, activeModel: MODEL, state: newRunCompactState(), decay: { enabled: true } })
    expect(out.compacted).toBe(true)
  })

  it('a paid provider and Small-Model Mode keep their own, smaller window', () => {
    const at = { modelWindow: 262144, inEstimate: (t: number) => t, catalogTokens: CATALOG, trimBudget: 28000, hysteresis: true }
    const settings = useSettingsStore.getState().settings
    expect(runCompactAt(settings, { ...at, providerId: 'lu-cloud' })).toBeNull()
    expect(runCompactAt({ ...settings, smallModelMode: true }, { ...at, providerId: 'ollama' })).toBeNull()
  })

  it('a tool list larger than its share never makes it earlier than before', () => {
    const settings = useSettingsStore.getState().settings
    const at = runCompactAt(settings, { providerId: 'ollama', modelWindow: 16384, inEstimate: (t) => t, catalogTokens: 12000, trimBudget: 2100, hysteresis: true })!
    expect(at).toBeGreaterThanOrEqual(Math.floor(0.85 * 2100))
  })
})

describe('both loops use it', () => {
  it.each([['useAgentChat.ts', 'agentMessages'], ['useCodex.ts', 'messages']])('%s', (file, run) => {
    const src = readFileSync(`src/hooks/${file}`, 'utf8')
    expect(src).toContain('const compactAt = runCompactAt(settings, {')
    expect(src).toContain(`messages: compactAt === null ? stepWindow : ${run},`)
    expect(src).toMatch(/new TokenCalibration\(\{ readsHighToo: /)
  })

  it('plain chat scales its budget and its last check by the model\'s own count', () => {
    const src = readFileSync('src/hooks/useChat.ts', 'utf8')
    expect(src.match(/\bestimateFactor,/g)?.length).toBe(2)
    expect(src).toContain('fitToWindow(continued ?? budgeted, windowInEstimate, 0, {')
  })
})
