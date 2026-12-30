/**
 * What a picked level sends to Ollama, and that a refused one costs no answer.
 *
 * Run: npx vitest run src/api/providers/__tests__/ollama-effort-payload.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface Sent { think?: unknown }
const world = vi.hoisted(() => ({
  sent: [] as Sent[],
  shows: 0,
  show: {} as unknown,
  /** Status for a request whose think is a word, 200 to take it. */
  wordStatus: 200,
  refusal: '',
}))

const QWEN38 = { capabilities: ['thinking'], thinking: { values: [false, 'low', 'medium', 'xhigh'], default: 'medium' } }

vi.mock('../../backend', async (orig) => {
  const answer = (url: string, init?: { body?: string }) => {
    if (url.endsWith('/show')) { world.shows += 1; return new Response(JSON.stringify(world.show), { status: 200 }) }
    if (url.endsWith('/tags')) {
      return new Response(JSON.stringify({ models: [
        { name: 'my-finetune:8b', capabilities: ['completion', 'thinking'] },
        { name: 'plain:8b', capabilities: ['completion'] },
      ] }), { status: 200 })
    }
    if (!url.endsWith('/chat')) return new Response('{}', { status: 200 })
    const body = JSON.parse(init?.body ?? '{}') as Sent
    world.sent.push(body)
    if (typeof body.think === 'string' && world.wordStatus !== 200) return new Response(JSON.stringify({ error: world.refusal }), { status: world.wordStatus })
    return new Response(JSON.stringify({ message: { role: 'assistant', content: 'ok' }, done: true }) + '\n', { status: 200 })
  }
  return { ...((await orig()) as object), localFetch: async (u: string, i?: { body?: string }) => answer(u, i), localFetchStream: async (u: string, i?: { body?: string }) => answer(u, i) }
})
vi.mock('../../chat-room', () => ({ makeRoomForOllamaChat: async () => undefined }))
vi.mock('../../../lib/chat-backends-gate', () => ({ chatBackendsBack: async () => undefined }))

import { OllamaProvider } from '../ollama-provider'
import { forgetOllamaEffort } from '../../../lib/ollama-effort'

const provider = () => new OllamaProvider({ id: 'ollama', name: 'Ollama', apiKey: '', enabled: true, baseUrl: '', isLocal: true })
const hi = [{ role: 'user' as const, content: 'hi' }]
const picked = { thinking: true, localEffortChosen: true, effortLevels: ['low', 'medium', 'max'] }
async function stream(options: object) {
  for await (const _ of provider().chatStream('qwen3.8', hi, options)) { /* drain */ }
}

beforeEach(() => { world.sent = []; world.shows = 0; world.show = QWEN38; world.wordStatus = 200; forgetOllamaEffort() })
afterEach(() => vi.clearAllMocks())

describe('a level picked for an Ollama model', () => {
  it('goes out in the word of the model, asked once', async () => {
    await stream({ ...picked, reasoningEffort: 'low' })
    await stream({ ...picked, reasoningEffort: 'max' })
    expect(world.sent.map((b) => b.think)).toEqual(['low', 'xhigh'])
    expect(world.shows).toBeLessThanOrEqual(2) // the levels once, the window once
  })
  it('High on a model without it is the next lower one', async () => {
    await stream({ ...picked, reasoningEffort: 'high' })
    expect(world.sent[0].think).toBe('medium')
  })
  it('the tool turn sends the same', async () => {
    await provider().chatWithTools('qwen3.8', hi, [], { ...picked, reasoningEffort: 'low' })
    expect(world.sent[0].think).toBe('low')
  })
  it('nothing picked, no levels, or Think off: the request from before', async () => {
    await stream({ ...picked, localEffortChosen: false, reasoningEffort: 'low' })
    await stream({ thinking: true, localEffortChosen: true, reasoningEffort: 'low' })
    await stream({ ...picked, thinking: false, reasoningEffort: 'low' })
    expect(world.sent.map((b) => b.think)).toEqual([true, true, false])
  })
  // Both answers as Ollama 0.40.26 gave them for a Qwen 3.8 GGUF.
  it.each([
    [400, 'invalid think value: "xhigh" (must be "high", "medium", "low", "max", true, or false)'],
    [500, 'Error: Jinja Exception: Unexpected reasoning effort max. Supported types are xhigh (default), medium, and low.'],
  ])('a refused word (%i) falls back to plain on', async (status, refusal) => {
    world.wordStatus = status
    world.refusal = refusal
    await stream({ ...picked, reasoningEffort: 'low' })
    await provider().chatWithTools('qwen3.8', hi, [], { ...picked, reasoningEffort: 'low' })
    expect(world.sent.map((b) => b.think)).toEqual(['low', true, 'low', true])
  })
  it('a 500 about something else is not asked again', async () => {
    world.wordStatus = 500
    world.refusal = 'model failed to load, this may be due to resource limitations'
    await expect(stream({ ...picked, reasoningEffort: 'low' })).rejects.toThrow()
    expect(world.sent).toHaveLength(1)
  })
})

it('the list takes over that a model thinks, whatever its name', async () => {
  const models = await provider().listModels()
  expect(models.map((m) => m.thinkMode)).toEqual(['toggle', undefined])
})
