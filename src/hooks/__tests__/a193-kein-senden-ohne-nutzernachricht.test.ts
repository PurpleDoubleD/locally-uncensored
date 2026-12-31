/**
 * @vitest-environment jsdom
 *
 * A193: an LU Cloud chat with Qwen3.5-9B got "No user query found in messages"
 * six times within three seconds.
 *
 * Between saving the question and building the request a send waits (memory,
 * documents, an automatic summary, the queue of the local lane), and then
 * reads the chat again. A question deleted in that time was missing from the
 * request, which went out all the same, with nothing but the system prompt.
 * The refusal then walked the ladder for unknown fields twice: six posts.
 *
 * The server here is a stand-in with the rule of the Qwen3.5 chat template.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

vi.mock('../../api/cloud/supabase', () => ({ getAccessToken: async () => 'session-token-abc' }))
vi.mock('../../lib/ttsBridge', () => ({ autoSpeak: () => {} }))
vi.mock('../useMemory', () => ({
  useMemory: () => ({ extractAndSave: async () => {} }),
  extractMemoriesFromPair: async () => {},
}))

import { useChat } from '../useChat'
import { useAgentChat } from '../useAgentChat'
import { useCodex } from '../useCodex'
import { registerBuiltinTools, toolRegistry } from '../../api/mcp'
import { useAgentModeStore } from '../../stores/agentModeStore'
import { useChatStore } from '../../stores/chatStore'
import { useGenerationStore } from '../../stores/generationStore'
import { useMemoryStore } from '../../stores/memoryStore'
import { useModelStore } from '../../stores/modelStore'
import { useProviderStore } from '../../stores/providerStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { DEFAULT_SETTINGS } from '../../lib/constants'

const MODEL = 'lu-cloud::Qwen/Qwen3.5-9B'
/** As the LU Cloud list declares it: thinking can be switched, with rungs. */
const CATALOG_MODEL = { name: MODEL, provider: 'lu-cloud', thinkMode: 'toggle', effortLevels: ['low', 'medium', 'high'], effortDefault: 'high' } as never
type Wire = { role: string; content: unknown }

/** The Qwen3.5 template: some user message has to be more than a tool result. */
const hasQuery = (messages: Wire[]) => messages.some((m) => m.role === 'user'
  && !(typeof m.content === 'string' && m.content.trim().startsWith('<tool_response>') && m.content.trim().endsWith('</tool_response>')))

let sent: { messages: Wire[] }[]
let gate: () => void
let asked: Promise<void>
const originalMemory = useMemoryStore.getState().getMemoryContextAsync

beforeEach(() => {
  sent = []
  registerBuiltinTools(toolRegistry)
  useChatStore.setState({ conversations: [], activeConversationId: null })
  useGenerationStore.setState({ generating: {}, aborters: {}, runs: {} })
  useAgentModeStore.setState({ agentModeActive: {} } as never)
  useModelStore.setState({ models: [CATALOG_MODEL], activeModel: MODEL })
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, appMode: 'cloud', cavemanMode: 'off', thinkingEnabled: true } })
  useProviderStore.setState((s) => ({ providers: { ...s.providers, 'lu-cloud': { ...s.providers['lu-cloud'], enabled: true } } }))
  let reached: () => void
  asked = new Promise((r) => { reached = r })
  const open = new Promise<void>((r) => { gate = r })
  useMemoryStore.setState({
    getMemoryContextAsync: (async () => { reached(); await open; return { text: '', ids: [] } }) as never,
  })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (!String(input).includes('/chat/completions')) return new Response('{}', { status: 200 })
    const body = JSON.parse(String(init?.body))
    sent.push(body)
    if (!hasQuery(body.messages)) {
      return new Response(JSON.stringify({
        error: 'inference upstream error', status: 400,
        detail: '{"error":{"message":"No user query found in messages.","type":"invalid_request_error"}}',
      }), { status: 400, headers: { 'content-type': 'application/json' } })
    }
    return new Response('data: {"choices":[{"delta":{"content":"Hello."}}]}\n\ndata: [DONE]\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    })
  })
})
afterEach(() => {
  useMemoryStore.setState({ getMemoryContextAsync: originalMemory })
  vi.restoreAllMocks()
})

const chat = (id: string) => useChatStore.getState().conversations.find((c) => c.id === id)

type Surface = 'chat' | 'agent' | 'code'
async function sendAndMeanwhile(surface: Surface, convId: string, meanwhile: () => void) {
  const { result } = renderHook(() => ({ chat: useChat(), agent: useAgentChat(), code: useCodex() }))
  await act(async () => {
    const done = surface === 'chat' ? result.current.chat.sendMessage(QUESTION)
      : surface === 'agent' ? result.current.agent.sendAgentMessage(QUESTION)
        : result.current.code.sendInstruction(QUESTION)
    await asked
    meanwhile()
    gate()
    await done
  })
  return chat(convId)
}
const QUESTION = 'What is the capital of France?'

const open = () => {
  const id = useChatStore.getState().createConversation(MODEL, '')
  useChatStore.getState().setActiveConversation(id)
  return id
}
const question = (id: string) => chat(id)!.messages.find((m) => m.role === 'user')!

describe.each(['chat', 'agent', 'code'] as const)('%s: a question taken back before the request is built', (surface) => {
  const start = () => {
    const id = open()
    if (surface === 'agent') useAgentModeStore.getState().setAgentModeActive(id, true)
    return id
  }

  it('deleted: nothing is sent, and no empty answer is left behind', async () => {
    const id = start()
    const after = await sendAndMeanwhile(surface, id, () => useChatStore.getState().deleteMessage(id, question(id).id))
    expect(sent.length).toBe(0)
    expect(after!.messages).toEqual([])
    expect(useGenerationStore.getState().generating[id]).toBeFalsy()
  })

  it('the whole chat deleted: nothing is sent', async () => {
    const id = start()
    await sendAndMeanwhile(surface, id, () => useChatStore.getState().deleteConversation(id))
    expect(sent.length).toBe(0)
  })

  it('left alone: one request, with the question in it', async () => {
    const id = start()
    const after = await sendAndMeanwhile(surface, id, () => {})
    expect(sent.length).toBe(1)
    expect(hasQuery(sent[0].messages)).toBe(true)
    expect(JSON.stringify(sent[0].messages)).toContain('capital of France')
    expect(after!.messages.at(-1)!.content).toContain('Hello.')
  })
})

describe('group chat', () => {
  it('the line deleted while the first one talks: the second one is not asked', async () => {
    const id = open()
    const other = 'lu-cloud::zai-org/GLM-5.3'
    useModelStore.setState({ models: [CATALOG_MODEL, { name: other, provider: 'lu-cloud' } as never], activeModel: MODEL })
    useChatStore.setState((s) => ({ conversations: s.conversations.map((c) => ({ ...c, groupModels: [MODEL, other] })) }))
    const real = vi.mocked(globalThis.fetch).getMockImplementation()!
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (sent.length === 0 && String(input).includes('/chat/completions')) useChatStore.getState().deleteMessage(id, question(id).id)
      return real(input, init)
    })
    const { result } = renderHook(() => useChat())
    await act(async () => { await result.current.sendMessage(QUESTION) })
    expect(sent.length).toBe(1)
    expect(hasQuery(sent[0].messages)).toBe(true)
    expect(useGenerationStore.getState().generating[id]).toBeFalsy()
  })
})
