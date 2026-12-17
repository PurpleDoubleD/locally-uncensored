/**
 * @vitest-environment jsdom
 *
 * A135 (#314) im Code-Tab (3.1.7 Nachtrag): ein Zug, der nur den naechsten
 * Schritt ankuendigt ("## STAGE 2 CONTINUED: CSS styling"), ist kein Ende.
 * Hoechstens zwei Anstoesse pro Lauf, nie zwei ohne Werkzeugaufruf dazwischen.
 *
 * Run: npx vitest run src/hooks/__tests__/code-tab-announced-step-a135.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

vi.mock('../../api/cloud/supabase', () => ({ getAccessToken: async () => 'session-token-abc' }))
vi.mock('../../api/rag', () => ({
  retrieveContext: async () => ({ context: { chunks: [], query: '', documentIds: [] }, scoredChunks: [] }),
  generateEmbeddings: async () => [[0.1, 0.2]],
}))
vi.mock('../../lib/ttsBridge', () => ({ autoSpeak: () => {} }))
vi.mock('../../api/vram-handoff', () => ({ requestGenerationCancel: () => {} }))
vi.mock('../useMemory', () => ({
  useMemory: () => ({ extractAndSave: async () => {} }),
  extractMemoriesFromPair: async () => {},
}))

import { useCodex } from '../useCodex'
import { useChatStore } from '../../stores/chatStore'
import { useModelStore } from '../../stores/modelStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useProviderStore } from '../../stores/providerStore'
import { useAgentModeStore } from '../../stores/agentModeStore'
import { useAgentTaskStore } from '../../stores/agentTaskStore'
import { useAgentLoopStore } from '../../stores/agentLoopStore'
import { useGenerationStore } from '../../stores/generationStore'
import { useTodoStore } from '../../stores/todoStore'
import { useToolAuditStore } from '../../stores/toolAuditStore'
import { DEFAULT_SETTINGS } from '../../lib/constants'
import { __resetRunStopsForTests } from '../../lib/run-stop'
import { _resetCreditLedger } from '../../lib/agent-core/credit-ledger'
import { ANNOUNCEMENT_CONTINUE_STEER } from '../../lib/unfinished-announcement'
import { toolRegistry, registerBuiltinTools } from '../../api/mcp'

const MODEL = 'lu-cloud::direct/deepseek-v4.1-flash'
const ANNOUNCE = 'The page skeleton is in place.\n\n## STAGE 2 CONTINUED: CSS styling'
let bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = []
let answerWith: (i: number) => Response

const sse = (chunks: unknown[]) =>
  new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  })
const text = (t: string) => sse([
  { choices: [{ delta: { role: 'assistant', content: t } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }] },
])
const listCall = (i: number) => sse([
  { choices: [{ delta: { role: 'assistant', content: '', tool_calls: [{ index: 0, id: `c${i}`, type: 'function', function: { name: 'file_list', arguments: JSON.stringify({ path: '.' }) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
])

beforeEach(() => {
  bodies = []
  _resetCreditLedger()
  registerBuiltinTools(toolRegistry)
  __resetRunStopsForTests()
  useChatStore.setState({ conversations: [], activeConversationId: null })
  useAgentTaskStore.setState({ byConv: {} })
  useAgentLoopStore.setState({ loops: {} })
  useGenerationStore.setState({ generating: {}, aborters: {}, runs: {} })
  useAgentModeStore.setState({ agentModeActive: {} })
  useTodoStore.setState({ byConversation: {}, updatedAt: {} })
  useToolAuditStore.setState({ entries: {} })
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, appMode: 'cloud', cavemanMode: 'off' } })
  useProviderStore.setState((s) => ({ providers: { ...s.providers, 'lu-cloud': { ...s.providers['lu-cloud'], enabled: true } } }))
  useModelStore.setState({ models: [], activeModel: MODEL })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).includes('/chat/completions')) return new Response('{}', { status: 200 })
    bodies.push(JSON.parse(String(init?.body ?? '{}')))
    if (bodies.length > 12) throw new Error('the run did not stop')
    return answerWith(bodies.length)
  })
})
afterEach(() => vi.restoreAllMocks())

async function run(prompt: string) {
  const { result } = renderHook(() => useCodex())
  const convId = useChatStore.getState().createConversation(MODEL, '', 'codex')
  useChatStore.getState().setActiveConversation(convId)
  await act(async () => { await result.current.sendInstruction(prompt) })
}

const steers = () => bodies.map((b) => b.messages.filter((m) => m.role === 'user' && m.content === ANNOUNCEMENT_CONTINUE_STEER).length)

describe('A135 im Code-Tab', () => {
  it('eine Ankuendigung ohne Aufruf bekommt einen Anstoss, eine zweite ohne Aufruf dazwischen keinen', { timeout: 30_000 }, async () => {
    answerWith = () => text(ANNOUNCE)
    await run('Build a small landing page with HTML and CSS')
    expect(steers().at(-1)).toBe(1)
    // Request 1, dann genau ein Anstoss; die Antwort danach ist wieder nur eine Ankuendigung: Ende.
    expect(bodies.filter((b) => b.messages.some((m) => m.content === ANNOUNCEMENT_CONTINUE_STEER))).toHaveLength(bodies.length - 1)
  })

  it('mit einem Aufruf dazwischen gibt es den zweiten, mehr als zwei nie', { timeout: 30_000 }, async () => {
    answerWith = (i) => (i === 2 || i === 4 ? listCall(i) : text(ANNOUNCE))
    await run('Build a small landing page with HTML and CSS')
    expect(Math.max(...steers())).toBe(2)
  })

  // PR #362 (mr-codastic): auf dem Prompt-Transport (Modelle ohne native
  // Werkzeuge, oft lokal) gehen die Ergebnisse als user-Nachricht zurueck. Der
  // alte Zaehler las nur role 'tool', sah also nie einen Aufruf, und die zweite
  // Ankuendigung beendete den Lauf.
  it('auch auf dem Prompt-Transport gibt es den zweiten Anstoss nach einem Aufruf', { timeout: 30_000 }, async () => {
    useModelStore.setState({ models: [{ name: MODEL, model: MODEL, type: 'text', supportsTools: false } as never], activeModel: MODEL })
    answerWith = (i) => (i === 2 || i === 4 ? text(`<tool_call>{"name": "file_list", "arguments": {"path": "."}}</tool_call>`) : text(ANNOUNCE))
    await run('Build a small landing page with HTML and CSS')
    expect(bodies[0].messages[0].content).toContain('<tool_call>')
    expect(Math.max(...steers())).toBe(2)
  })

  it('NEGATIVKONTROLLE: eine fertige Antwort bekommt keinen Anstoss', { timeout: 30_000 }, async () => {
    answerWith = () => text('The landing page is finished: index.html and style.css are written and the layout works.')
    await run('Build a small landing page with HTML and CSS')
    expect(Math.max(0, ...steers())).toBe(0)
  })
})
