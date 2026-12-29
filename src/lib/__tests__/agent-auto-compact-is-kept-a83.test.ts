/**
 * A83 (GitHub #275): in Agent mode the automatic compaction was never kept.
 *
 * Reported on 3.1.3: a local model with a window of about 16K, one tool call
 * per turn, about 50 turns. Every turn showed "Summarised N earlier step
 * messages of this run", no compaction record ever came, only a manual
 * /compact helped.
 *
 * This file drives that chat over 30 agent turns with the real pieces of the
 * agent loop: the check at the start of the turn (maybeAutoCompact), the
 * payload the loop builds from the stored conversation (hidden tool chain
 * included, stored compaction applied), the summary inside the run
 * (compactRunMidway) before each step, and the size report the loop leaves
 * behind (sendSizeStore). Only the summariser model is replaced, so the calls
 * can be counted.
 *
 * Run: npx vitest run src/lib/__tests__/agent-auto-compact-is-kept-a83.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

vi.mock('../agent-num-ctx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agent-num-ctx')>()
  return {
    ...actual,
    resolveAgentNumCtx: vi.fn(async () => WINDOW),
    resolveAgentNumCtxWithConfidence: vi.fn(async () => ({ ctx: WINDOW, gemessen: true })),
  }
})
vi.mock('../compact-run', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../compact-run')>()
  return { ...actual, runCompactSummary: vi.fn() }
})

import { runCompactSummary } from '../compact-run'
import { maybeAutoCompact } from '../run-compact-command'
import { compactRunMidway, newRunCompactState, runCompactAt } from '../run-compact-midway'
import { applyStoredCompaction, EMPTY_SUMMARY, type CompactSummary } from '../compact-summary'
import { trimWorkingHistory, type DecayMessage } from '../context-decay'
import { estimateMessageTokens } from '../context-compaction'
import { budgetBesideTheCatalog, effectiveSendWindow } from '../send-window'
import { budgetBelowTheFit } from '../fit-to-window'
import { useChatStore } from '../../stores/chatStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useSendSizeStore } from '../../stores/sendSizeStore'
import { DEFAULT_SETTINGS } from '../constants'
import type { Message } from '../../types/chat'

const WINDOW = 16384
/** An MCP server's tools plus LU's own, in tokens. */
const CATALOG = 3500
/** Real tokens per estimated one, as a Qwen tokenizer counts this text. */
const TOKENIZER_RATIO = 1.25
const MODEL = 'qwen3:4b'
const SYSTEM = 'You are LU in Agent mode. Use the tools when they help.'
const TURNS = 30

const summarise = vi.mocked(runCompactSummary)
const SUMMARY: CompactSummary = {
  ...EMPTY_SUMMARY,
  task: 'Look up the weather and the news for the user, one tool call per turn.',
  requests: '"what is the weather in town today"',
  progress: 'Looked up weather and news for the earlier turns.',
  facts: 'The user lives in Graz.',
}

type Wire = DecayMessage & { content: string }

let seq = 0
const id = (p: string) => `${p}-${++seq}`

function add(convId: string, m: Partial<Message> & { role: Message['role']; content: string }): Message {
  const msg = { id: id(m.role), timestamp: Date.now(), ...m } as Message
  useChatStore.getState().addMessage(convId, msg)
  return msg
}

/** The payload the agent loop builds from the store (useAgentChat, before the steps). */
function payloadFromStore(convId: string): Wire[] {
  const conv = useChatStore.getState().conversations.find((c) => c.id === convId)!
  return [
    { role: 'system', content: SYSTEM },
    ...applyStoredCompaction(
      conv.messages.filter((m) => m.role !== 'system' && (m.content.trim() !== '' || m.hidden)),
      conv.compactions,
    ).messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}),
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
    }) as Wire),
  ]
}

interface Counts { midway: number; midwayTurns: number[]; kept: number; summaryCalls: number }

/**
 * One agent turn: the user asks, the run calls one tool, then answers. Before
 * each of its two requests the run may summarise its working copy.
 */
async function agentTurn(convId: string, n: number, atTurnStart: (convId: string) => Promise<unknown>, counts: Counts) {
  add(convId, { role: 'user', content: `Turn ${n}: what is the weather in town today, and anything new? ` + 'Please be thorough. '.repeat(6) })
  const reply = add(convId, { role: 'assistant', content: '' })

  await atTurnStart(convId)

  // As the loop: the send window in the model's own tokens (1 until the
  // first step reported, then the tokenizer's ratio), less the tool
  // catalogue that rides beside the messages, never past the last check.
  const sendWindow = effectiveSendWindow({ providerId: 'ollama', modelWindow: WINDOW, capEnabled: true, localBackend: true })
  const budgetAt = (factor: number) => budgetBelowTheFit(
    budgetBesideTheCatalog(Math.floor(sendWindow / factor), CATALOG), Math.floor(WINDOW / factor), CATALOG, true)
  useSendSizeStore.getState().reportTools(convId, CATALOG)
  const state = newRunCompactState()
  let working = payloadFromStore(convId)
  const call: Wire = { role: 'assistant', content: '', tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'mcp_weather', arguments: '{"city":"Graz"}' } }] } as Wire
  const result: Wire = { role: 'tool', tool_call_id: `c${n}`, content: `Weather and news for turn ${n}: ` + 'sunny, 12 degrees, light wind from the west. '.repeat(40) } as Wire

  for (const step of [0, 1]) {
    const factor = step === 0 ? 1 : TOKENIZER_RATIO
    const budget = budgetAt(factor)
    if (step === 1) working = [...working, call, result]
    const window = trimWorkingHistory(working, budget, { enabled: true, hysteresis: true }).messages
    // As both loops since A186: the point is a share of the window the counter
    // shows, asked about the whole run.
    const compactAt = runCompactAt(useSettingsStore.getState().settings, {
      providerId: 'ollama', modelWindow: WINDOW, localBackend: true, inEstimate: (t) => t / factor, catalogTokens: CATALOG, trimBudget: budget, hysteresis: true,
    })
    const outcome = await compactRunMidway({
      messages: compactAt === null ? window : working, compactAt, budgetTokens: budget, modelWindow: WINDOW, activeModel: MODEL, convId, beforeMessageId: reply.id, state, decay: { enabled: true },
    })
    if (process.env.A83_TRACE) console.info(`turn ${n} step ${step}: store payload ${estimateMessageTokens(payloadFromStore(convId) as never)}, window ${estimateMessageTokens(window as never)}, budget ${budget}, midway ${outcome.reason}`)
    if (outcome.compacted) {
      counts.midway++
      counts.midwayTurns.push(n)
      working = outcome.messages
    }
    const sent = outcome.compacted ? outcome.messages : window
    useSendSizeStore.getState().report(convId, {
      tokens: estimateMessageTokens(sent as unknown as Parameters<typeof estimateMessageTokens>[0]),
      window: budget,
      atMessageCount: useChatStore.getState().conversations.find((c) => c.id === convId)!.messages.length,
      trimmedResults: 0,
      savedChars: 0,
      calibration: factor,
    })
  }

  // The run writes its tool chain back hidden, in front of its answer.
  const conv = useChatStore.getState().conversations.find((c) => c.id === convId)!
  const at = conv.messages.findIndex((m) => m.id === reply.id)
  const chain: Message[] = [
    { id: id('chain'), role: 'assistant', content: '', hidden: true, tool_calls: call.tool_calls, timestamp: Date.now() } as Message,
    { id: id('chain'), role: 'tool', content: result.content, hidden: true, tool_call_id: `c${n}`, timestamp: Date.now() } as Message,
  ]
  useChatStore.setState((s) => ({
    conversations: s.conversations.map((c) => c.id !== convId ? c : {
      ...c,
      messages: [...c.messages.slice(0, at), ...chain, { ...c.messages[at], content: `Turn ${n}: it is sunny and 12 degrees in Graz. Nothing new in the news today. ` + 'All good. '.repeat(10) }, ...c.messages.slice(at + 1)],
    }),
  }))
}

async function runChat(atTurnStart: (convId: string) => Promise<unknown>): Promise<Counts> {
  const convId = useChatStore.getState().createConversation(MODEL, SYSTEM)
  const counts: Counts = { midway: 0, midwayTurns: [], kept: 0, summaryCalls: 0 }
  for (let n = 1; n <= TURNS; n++) await agentTurn(convId, n, atTurnStart, counts)
  counts.kept = useChatStore.getState().conversations.find((c) => c.id === convId)!.compactions?.length ?? 0
  counts.summaryCalls = summarise.mock.calls.length
  return counts
}

beforeEach(() => {
  seq = 0
  summarise.mockReset()
  summarise.mockResolvedValue({ ok: true, summary: { ...SUMMARY }, reason: 'ok' })
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS } })
  useChatStore.setState({ conversations: [] } as never)
  useSendSizeStore.setState({ byConv: {} })
})

describe('A83: Agent mode over 30 turns on a 16K window', () => {
  it('3.1.3: the check at the turn start, as the agent called it, never keeps a compaction', async () => {
    const counts = await runChat((convId) => maybeAutoCompact({ conversationId: convId, activeModel: MODEL }))
    console.info(`[A83 before] ${TURNS} turns: ${counts.summaryCalls} summary calls, ${counts.midway} inside the run, ${counts.kept} kept`)
    expect(counts.kept).toBe(0)
    expect(counts.midway).toBeGreaterThan(TURNS / 2)
  })

  it('3.1.4: the turn start asks the run\'s question, a compaction is kept and the runs stop summarising', async () => {
    const counts = await runChat((convId) => maybeAutoCompact({ conversationId: convId, activeModel: MODEL, agentRun: { systemPrompt: SYSTEM } }))
    console.info(`[A83 after] ${TURNS} turns: ${counts.summaryCalls} summary calls, ${counts.midway} inside the run, ${counts.kept} kept`)
    expect(counts.kept).toBeGreaterThan(0)
    // A run still summarises when its own new result crosses the line; the
    // next turn start then keeps a compaction. Never two turns in a row.
    expect(counts.midway).toBeLessThanOrEqual(counts.kept)
    expect(counts.midwayTurns.some((t, i) => counts.midwayTurns[i + 1] === t + 1)).toBe(false)
    expect(counts.summaryCalls).toBeLessThanOrEqual(TURNS / 2)
    // What the next run sends from the store stays inside the window.
    const convId = useChatStore.getState().conversations[0].id
    expect(estimateMessageTokens(payloadFromStore(convId) as never)).toBeLessThan(WINDOW)
  })

  it('both loops hand the run\'s system prompt to the turn start', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    for (const [file, prompt] of [['useAgentChat.ts', 'agentSystemPrompt'], ['useCodex.ts', 'systemPrompt']]) {
      const source = readFileSync(resolve(here, '../../hooks', file), 'utf8')
      expect(source, file).toContain(`maybeAutoCompact({ conversationId: convId, activeModel, agentRun: { systemPrompt${prompt === 'systemPrompt' ? '' : ': ' + prompt} } })`)
      // The probe filters the store as the loop does.
      expect(source, file).toMatch(/\.filter\(\(?m\)? => m\.role !== 'system' && \(m\.content\.trim\(\)( !== '')? \|\| m\.hidden\)\)/)
    }
  })
})

describe('A83: the cooldown after a compaction counts the messages the model sees', () => {
  it('hidden tool chain and notices before the cut do not stretch it', async () => {
    const { visibleAtCompaction } = await import('../run-compact-command')
    const msgs = [
      { id: 'u1', role: 'user', content: 'a' },
      { id: 'h1', role: 'assistant', content: '', hidden: true },
      { id: 'n1', role: 'system', content: 'notice' },
      { id: 'a1', role: 'assistant', content: 'b' },
    ] as Message[]
    expect(visibleAtCompaction(msgs, { atMessageCount: 4 })).toBe(2)
    expect(visibleAtCompaction(msgs, null)).toBeUndefined()
  })
})
