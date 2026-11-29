/**
 * @vitest-environment jsdom
 *
 * Engine boost (29.11.2026): in the Code tab the clock line closed the system
 * prompt. The system prompt stands in front of the whole chat, and a prefix
 * cache stops at the first byte that differs, so every new instruction a
 * minute later re-read every earlier message. Measured with the LU Engine,
 * 6 agent turns of Qwen3.8-27B: 63 s with a stable prompt against 169 s with
 * a changing line in front (Mac M5 Pro), 14 s against 73 s (RTX 5080).
 *
 * Now the clock rides in a note right behind the newest user message, as in
 * the agent loop (A7, lib/turn-context.ts). This test sends two instructions
 * in one chat with the clock moving in between and checks the requests the
 * engine gets.
 *
 * Run: npx vitest run src/hooks/__tests__/code-clock-keeps-the-prompt-cache.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const clock = { minute: 0 }
vi.mock('../../lib/clock-share', () => ({
  agentClockLine: () => `Date and time at the start of this run: 2026-11-29 02:${String(clock.minute).padStart(2, '0')}`,
  clockShared: () => true,
}))
vi.mock('../../api/cloud/supabase', () => ({
  getAccessToken: async () => 'session-token-abc',
}))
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
import { useCodexStore } from '../../stores/codexStore'
import { useGenerationStore } from '../../stores/generationStore'
import { DEFAULT_SETTINGS } from '../../lib/constants'
import { __resetRunStopsForTests } from '../../lib/run-stop'
import { toolRegistry, registerBuiltinTools } from '../../api/mcp'

const MODEL = 'lu-cloud::zai-org/GLM-5.3'
const sse = (...payloads: object[]) =>
  payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`).join('') + 'data: [DONE]\n\n'

type Msg = { role: string; content: unknown }
const bodies: Array<{ messages: Msg[] }> = []
const isClock = (m: Msg) => typeof m.content === 'string' && m.content.includes('Date and time at the start of this run')

beforeEach(() => {
  registerBuiltinTools(toolRegistry)
  __resetRunStopsForTests()
  bodies.length = 0
  clock.minute = 1
  useChatStore.setState({ conversations: [], activeConversationId: null })
  useGenerationStore.setState({ generating: {}, aborters: {}, runs: {} })
  useCodexStore.setState({ modeByConversation: {}, lastPickedMode: null, parkedModeByConversation: {} })
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, appMode: 'cloud', cavemanMode: 'off' } })
  useProviderStore.setState((s) => ({
    providers: { ...s.providers, 'lu-cloud': { ...s.providers['lu-cloud'], enabled: true } },
  }))
  useModelStore.setState({ models: [], activeModel: MODEL })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).includes('/chat/completions')) return new Response('{}', { status: 200 })
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(sse({ choices: [{ delta: { content: `Answer ${bodies.length}.` }, finish_reason: 'stop' }] }), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  })
})
afterEach(() => vi.restoreAllMocks())

describe('a new minute in the Code tab', () => {
  it('leaves the system prompt byte for byte and puts the clock behind the newest instruction', async () => {
    const { result } = renderHook(() => useCodex())
    const convId = useChatStore.getState().createConversation(MODEL, '', 'codex')
    useChatStore.getState().setActiveConversation(convId)
    useCodexStore.getState().chooseCodexMode(convId, 'ask', false)

    await act(async () => { await result.current.sendInstruction('first instruction') })
    const firstCount = bodies.length
    expect(firstCount).toBeGreaterThanOrEqual(1)
    clock.minute = 7
    await act(async () => { await result.current.sendInstruction('second instruction') })
    expect(bodies.length).toBeGreaterThan(firstCount)

    const a = bodies[0].messages
    const b = bodies[firstCount].messages
    // The head every prefix cache matches: the same system prompt, and no
    // clock in it.
    expect(a[0].role).toBe('system')
    expect(b[0].content).toBe(a[0].content)
    expect(String(a[0].content)).not.toContain('Date and time at the start of this run')

    // The clock closes the newest user turn, with the minute of this send.
    // The note is a message of its own; the provider joins two user messages
    // in a row into one turn for strict templates (normalize-system.ts).
    const last = b[b.length - 1]
    expect(last.role).toBe('user')
    expect(String(last.content).startsWith('second instruction')).toBe(true)
    expect(String(last.content)).toContain('02:07')
    expect(b.filter(isClock)).toHaveLength(1)

    // Everything in front of the newest turn is what the first request sent,
    // minus its own note: only that last exchange is read again.
    expect(b.slice(1, 3).map((m) => `${m.role}:${String(m.content)}`)).toEqual(['user:first instruction', 'assistant:Answer 1.'])
    expect(String(a[1].content).startsWith('first instruction')).toBe(true)

    // The note is never stored with the chat.
    const stored = useChatStore.getState().conversations.find((c) => c.id === convId)!.messages
    expect(stored.some((m) => m.content.includes('Date and time at the start of this run'))).toBe(false)
    expect(stored.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['first instruction', 'second instruction'])
  })
})
