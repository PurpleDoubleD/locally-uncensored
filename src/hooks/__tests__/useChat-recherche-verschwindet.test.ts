/**
 * @vitest-environment jsdom
 *
 * Mac 3.1.4, 02.12.2026 (uebergabe-315/MAC-RECHERCHE-VERSCHWINDET.md): a
 * local Qwen through Ollama. A first lookup ran through web_research. Then
 * "do a deep research to that topic" went out as a plain chat without tools,
 * the history held the result without its call, the model wrote the call as
 * text, the chat showed it for a moment and then nothing. Every later try
 * got that text back as its own earlier answer and wrote it again.
 *
 * The real send path of the chat (useChat), only the network replaced.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

vi.mock('../../api/cloud/supabase', () => ({ getAccessToken: async () => 'session-token-abc' }))
vi.mock('../../api/rag', () => ({
  retrieveContext: async () => ({ context: { chunks: [], query: '', documentIds: [] }, scoredChunks: [] }),
  generateEmbeddings: async () => [],
}))
vi.mock('../../lib/ragDB', () => ({ saveChunks: async () => {}, loadChunks: async () => [], deleteChunks: async () => {} }))
vi.mock('../../lib/ttsBridge', () => ({ autoSpeak: () => {} }))
vi.mock('../../api/vram-handoff', () => ({ requestGenerationCancel: () => {} }))
vi.mock('../useMemory', () => ({
  useMemory: () => ({ extractAndSave: async () => {} }),
  extractMemoriesFromPair: async () => {},
}))

import { useChat, useChatSendPending } from '../useChat'
import { useChatStore } from '../../stores/chatStore'
import { useModelStore } from '../../stores/modelStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useProviderStore } from '../../stores/providerStore'
import { useAgentModeStore } from '../../stores/agentModeStore'
import { useAgentTaskStore } from '../../stores/agentTaskStore'
import { useAgentLoopStore } from '../../stores/agentLoopStore'
import { useGenerationStore } from '../../stores/generationStore'
import { DEFAULT_SETTINGS } from '../../lib/constants'
import { __resetRunStopsForTests } from '../../lib/run-stop'
import { __resetRunLanesForTests } from '../../lib/run-lanes'
import { toolRegistry, registerBuiltinTools } from '../../api/mcp'
import { detectChatToolCapability, NO_TOOL_RAN_NOTE } from '../../lib/chat-tool-intent'
import { shownAnswer } from '../../lib/shown-answer'

const OLLAMA_MODEL = 'hf.co/test/Qwen3.8-27B-Test-GGUF:Q4_K_P.gguf'
const CLOUD_MODEL = 'lu-cloud::zai-org/GLM-5.3'

// The raw answer from David's stored chat (queries shortened).
const TEXT_CALL = '<tool_call>\n<function=web_search>\n<parameter=queries>\n["topic a", "topic b"]\n</parameter>\n<parameter=depth>\n3\n</parameter>\n</function>\n</tool_call>'
const PROSE = 'Here is a plain answer.'

type WireMsg = { role: string; content: string; tool_calls?: Array<{ id?: string }>; tool_call_id?: string }
type Req = { messages: WireMsg[]; tools?: Array<{ function: { name: string } }> }
let requests: Req[] = []
let plainReply = TEXT_CALL

const ndjson = (text: string) => new Response(
  [
    { message: { role: 'assistant', content: text }, done: false },
    { message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 3101, eval_count: 108 },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
)
const sse = (text: string) => new Response(
  `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
)

function useModel(model: string, provider: 'ollama' | 'cloud') {
  if (provider === 'cloud') {
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, appMode: 'cloud', cavemanMode: 'off' } })
    useProviderStore.setState((s) => ({ providers: { ...s.providers, 'lu-cloud': { ...s.providers['lu-cloud'], enabled: true } } }))
    useModelStore.setState({ models: [], activeModel: model })
  } else {
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, cavemanMode: 'off' } })
    useModelStore.setState({ models: [{ name: model, type: 'text', provider: 'ollama', supportsTools: true } as never], activeModel: model })
  }
}

beforeEach(() => {
  requests = []
  plainReply = TEXT_CALL
  registerBuiltinTools(toolRegistry)
  __resetRunStopsForTests()
  __resetRunLanesForTests()
  useChatSendPending.setState({ pending: {} })
  useChatStore.setState({ conversations: [], activeConversationId: null })
  useAgentTaskStore.setState({ byConv: {} })
  useAgentLoopStore.setState({ loops: {} })
  useGenerationStore.setState({ generating: {}, aborters: {}, runs: {} })
  useAgentModeStore.setState({ agentModeActive: {}, workspaces: {}, workspaceSlugs: {} })
  useModel(OLLAMA_MODEL, 'ollama')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/api/chat') || url.includes('/chat/completions')) {
      const body = JSON.parse(String(init?.body)) as Req
      requests.push(body)
      // A turn that carries tools gets prose, so the tool loop ends at once.
      const text = body.tools?.length ? PROSE : plainReply
      return url.endsWith('/api/chat') ? ndjson(text) : sse(text)
    }
    if (url.endsWith('/api/show')) return new Response(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: {} }), { status: 200 })
    if (url.endsWith('/api/ps')) return new Response(JSON.stringify({ models: [] }), { status: 200 })
    return new Response('{}', { status: 200 })
  })
})
afterEach(() => vi.restoreAllMocks())

/** The chat after the first, working lookup, in the shape of David's store. */
function seedAfterFirstResearch(model: string) {
  const id = useChatStore.getState().createConversation(model, '')
  useChatStore.getState().setActiveConversation(id)
  const add = (m: Record<string, unknown>) => useChatStore.getState().addMessage(id, { id: crypto.randomUUID(), timestamp: Date.now(), ...m } as never)
  add({ role: 'user', content: 'first question' })
  add({ role: 'assistant', content: 'first answer' })
  add({ role: 'user', content: 'look it up online please' })
  add({ role: 'assistant', content: '', hidden: true, tool_calls: [{ id: 'call-1', function: { name: 'web_research', arguments: { query: 'x', maxSources: 6 } } }] })
  add({ role: 'tool', content: 'Research for "x": [1] ... [6] ...', hidden: true, tool_call_id: 'call-1' })
  add({ role: 'assistant', content: 'Here is what I found [1] [2].' })
  return id
}

async function send(text: string) {
  const { result } = renderHook(() => useChat())
  await act(async () => { await result.current.sendMessage(text) })
  const conv = useChatStore.getState().conversations.find((c) => c.id === useChatStore.getState().activeConversationId)!
  return conv.messages.at(-1)!
}

describe('the router takes "research" as a lookup', () => {
  for (const ask of ['do a deep research to that topic', 'do a normal research', 'research this topic', 'Deep research on solar panels']) {
    it(`"${ask}" goes to the web tools`, () => expect(detectChatToolCapability(ask)).toBe('web'))
  }
  for (const talk of ['my research paper is about bees', 'research shows that coffee is fine', 'I work in a research group']) {
    it(`Gegenprobe: "${talk}" stays a plain chat`, () => expect(detectChatToolCapability(talk)).toBeNull())
  }
})

describe('send path after the first lookup (Ollama)', () => {
  it('"do a deep research ..." carries the tools now', async () => {
    seedAfterFirstResearch(OLLAMA_MODEL)
    await send('do a deep research to that topic')
    expect(requests[0].tools?.map((t) => t.function.name)).toContain('web_research')
  })

  it('a plain turn sends the result WITH its call, under the real tool name', async () => {
    seedAfterFirstResearch(OLLAMA_MODEL)
    plainReply = PROSE
    await send('thanks, tell me more about the second point')
    const req = requests[0]
    expect(req.tools).toBeUndefined()
    const all = req.messages.map((m) => m.content).join('\n')
    expect(all).toContain('<tool_response>')
    expect(all).not.toContain('"name":"tool"')
    const callAt = req.messages.findIndex((m) => m.role === 'assistant' && m.content.includes('<tool_call>') && m.content.includes('web_research'))
    const resultAt = req.messages.findIndex((m) => m.content.includes('<tool_response>'))
    expect(callAt).toBeGreaterThan(-1)
    expect(callAt).toBeLessThan(resultAt)
  })

  it('an answer that was only a text call is not sent back next time', async () => {
    seedAfterFirstResearch(OLLAMA_MODEL)
    const answer = await send('and what about the first point')
    expect(answer.content).toBe(TEXT_CALL)
    plainReply = PROSE
    await send('please answer in prose')
    expect(requests).toHaveLength(2)
    expect(requests[1].messages.some((m) => m.content.includes('<parameter=queries>'))).toBe(false)
  })
})

describe('send path after the first lookup (native tool role, OpenAI shape)', () => {
  it('the tool message follows the assistant call with the same id', async () => {
    useModel(CLOUD_MODEL, 'cloud')
    seedAfterFirstResearch(CLOUD_MODEL)
    plainReply = PROSE
    await send('thanks, tell me more about the second point')
    const msgs = requests[0].messages
    const toolAt = msgs.findIndex((m) => m.role === 'tool')
    expect(toolAt).toBeGreaterThan(0)
    expect(msgs[toolAt].tool_call_id).toBe('call-1')
    expect(msgs[toolAt - 1].role).toBe('assistant')
    expect(msgs[toolAt - 1].tool_calls?.[0]?.id).toBe('call-1')
  })
})

describe('what the chat shows', () => {
  it('neither a half nor a whole text call shows as text', () => {
    expect(shownAnswer({ content: TEXT_CALL.slice(0, 70) } as never, false).content.trim()).toBe('')
    expect(shownAnswer({ content: TEXT_CALL } as never, false).content.trim()).toBe('')
  })
  it('Gegenprobe: prose before a call stays', () => {
    expect(shownAnswer({ content: `${PROSE}\n${TEXT_CALL.slice(0, 40)}` } as never, false).content.trim()).toBe(PROSE)
  })
})

// Mac 3.1.4, a new chat: "Research Tool", and three times the model said LU
// has no research tool, no browser, nothing at all.
describe('a plain turn about tools', () => {
  for (const ask of ['Research Tool', 'use the web search tool', 'can you use the browser tool', 'search for the topic of food']) {
    it(`"${ask}" carries the tools`, async () => {
      useChatStore.getState().setActiveConversation(useChatStore.getState().createConversation(OLLAMA_MODEL, ''))
      await send(ask)
      expect(requests[0].tools?.map((t) => t.function.name)).toContain('web_research')
    })
  }

  // Review 02.12.2026: the note rides behind the question with the other
  // notes of a turn. The system prompt stays byte for byte what an ordinary
  // message gets, so a local model keeps its prompt cache.
  const systemOf = (r: Req) => r.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n')
  const afterSystem = (r: Req) => r.messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n')

  it('a question about tools that does not route tells the model that tools exist, behind the question', async () => {
    useChatStore.getState().setActiveConversation(useChatStore.getState().createConversation(OLLAMA_MODEL, ''))
    plainReply = PROSE
    await send('tell me a joke about cats')
    const ordinary = requests[0]
    requests = []
    useChatStore.getState().setActiveConversation(useChatStore.getState().createConversation(OLLAMA_MODEL, ''))
    await send('which tools do you have?')
    const asked = requests[0]
    expect(asked.tools).toBeUndefined()
    expect(systemOf(asked)).toBe(systemOf(ordinary))
    expect(systemOf(asked)).not.toContain(NO_TOOL_RAN_NOTE)
    const rest = afterSystem(asked)
    expect(rest).toContain(NO_TOOL_RAN_NOTE)
    expect(rest.indexOf(NO_TOOL_RAN_NOTE)).toBeGreaterThan(rest.indexOf('which tools do you have?'))
  })

  it('Gegenprobe: an ordinary message gets no note', async () => {
    useChatStore.getState().setActiveConversation(useChatStore.getState().createConversation(OLLAMA_MODEL, ''))
    plainReply = PROSE
    await send('tell me a joke about cats')
    expect(requests[0].messages.map((m) => m.content).join('\n')).not.toContain(NO_TOOL_RAN_NOTE)
  })

  it('Gegenprobe: an everyday "web app" message gets no note and the same system prompt', async () => {
    useChatStore.getState().setActiveConversation(useChatStore.getState().createConversation(OLLAMA_MODEL, ''))
    plainReply = PROSE
    await send('write me a small web app in React')
    expect(requests[0].messages.map((m) => m.content).join('\n')).not.toContain(NO_TOOL_RAN_NOTE)
  })

  it('Gegenprobe: a model that cannot call tools gets no note', async () => {
    // Only a hosted model can be one: a local one always has the prompt path.
    useModel(CLOUD_MODEL, 'cloud')
    useModelStore.setState({ models: [{ name: CLOUD_MODEL, type: 'text', supportsTools: false } as never], activeModel: CLOUD_MODEL })
    useChatStore.getState().setActiveConversation(useChatStore.getState().createConversation(CLOUD_MODEL, ''))
    plainReply = PROSE
    await send('which tools do you have?')
    expect(requests[0].messages.map((m) => m.content).join('\n')).not.toContain(NO_TOOL_RAN_NOTE)
  })
})
