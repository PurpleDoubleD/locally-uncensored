/**
 * GH #494, the rest of the class: every short hidden call with a fixed answer
 * budget. A model that reasons although nobody announced it spent the 800
 * tokens of a memory, the 600 of a closing line, on its thinking.
 *
 * Run: npx vitest run src/lib/__tests__/short-calls-that-think-anyway-494.test.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../api/providers', async (orig) => ({
  ...(await orig<typeof import('../../api/providers')>()),
  getProviderForModel: vi.fn(),
}))

import { getProviderForModel } from '../../api/providers'
import { ProviderError } from '../../api/providers/types'
import { chooseParts } from '../../api/audio-edit'
import { askExecutor } from '../../api/computer-executor'
import { finishWithoutTools } from '../agent-core/finish'
import { improvePrompt } from '../render/improve-prompt-run'
import { forgetThoughtRoom, shortAnswer, thinkingIsUnknown, thoughtRoomFor } from '../thought-room'
import { useModelStore } from '../../stores/modelStore'
import { useProviderStore } from '../../stores/providerStore'

const OWN = 'openai::own-reasoner'
let budgets: number[] = []

/** Reasons for `think` tokens, then answers; both come out of the budget. */
function reasoner(think: number, answer: string, as: 'field' | 'tags' = 'field', limit = Infinity) {
  const reply = (max: number) => {
    budgets.push(max)
    if (max > limit) throw new ProviderError('max_tokens is too large', 'openai', undefined, 400)
    if (think >= max) {
      return { content: as === 'tags' ? '<think>hmm hmm' : '', thinking: as === 'field' ? 'hmm hmm' : undefined, finish: 'length' }
    }
    return { content: as === 'tags' ? `<think>hmm</think>${answer}` : answer, thinking: as === 'field' && think ? 'hmm' : undefined, finish: 'stop' }
  }
  const provider = {
    chatStream: async function* (_m: string, _x: unknown, o: { maxTokens: number }) {
      const r = reply(o.maxTokens)
      if (r.thinking) yield { content: '', thinking: r.thinking, done: false }
      if (r.content) yield { content: r.content, done: false }
      yield { content: '', done: true, finishReason: r.finish }
    },
    chatWithTools: async (_m: string, _x: unknown, _t: unknown, o: { maxTokens: number }) => ({ ...reply(o.maxTokens), toolCalls: [] }),
  }
  vi.mocked(getProviderForModel).mockImplementation(() => ({ provider, modelId: 'own-reasoner' }) as never)
  return provider
}

beforeEach(() => {
  budgets = []
  forgetThoughtRoom()
  useModelStore.setState({ models: [{ name: OWN }] as never, activeModel: OWN })
  useProviderStore.getState().setProviderConfig('openai', { baseUrl: 'http://127.0.0.1:8080/v1', isLocal: true, managed: false })
})

describe('#494: whose thinking is unknown', () => {
  it('a model on the user\'s own server, until the list says how it thinks', () => {
    expect(thinkingIsUnknown(OWN)).toBe(true)
    expect(thinkingIsUnknown(OWN, 'toggle')).toBe(false)
    expect(thinkingIsUnknown('openai-groq::some-model')).toBe(true)
  })

  it('not Ollama, not LU Cloud, not the engine LU brings along', () => {
    expect(thinkingIsUnknown('qwen3:8b')).toBe(false)
    expect(thinkingIsUnknown('lu-cloud::some/model')).toBe(false)
    useProviderStore.getState().setProviderConfig('openai', { managed: true })
    expect(thinkingIsUnknown(OWN)).toBe(false)
    expect(thoughtRoomFor(OWN)).toBe(0)
  })
})

describe('#494: the short calls get an answer', () => {
  it.each(['field', 'tags'] as const)('improve prompt, reasoning as %s', async (as) => {
    reasoner(9000, 'a red fox in deep snow, morning light', as)
    const r = await improvePrompt('fox', { kind: 'image' })
    expect(r).toMatchObject({ status: 'improved', prompt: 'a red fox in deep snow, morning light' })
  })

  it('the parts of a recording to keep', async () => {
    reasoner(2500, '{"keep":[1]}')
    const kept = await chooseParts('ollama::local-reasoner', 'keep the first', [{ start: 0, end: 1, text: 'one' }, { start: 1, end: 2, text: 'two' }] as never, () => {})
    expect(kept.size).toBe(1)
  })

  it('a step on the screen', async () => {
    reasoner(2000, '{"action":"done"}')
    expect(await askExecutor({ model: OWN, label: 'x', format: 'json', sees: false } as never, [])).toBe('{"action":"done"}')
    // Known from now on: the next step is one request.
    budgets = []
    await askExecutor({ model: OWN, label: 'x', format: 'json', sees: false } as never, [])
    expect(budgets).toHaveLength(1)
  })

  it('the closing lines of a run', async () => {
    const provider = reasoner(2000, 'Done: median.')
    expect(await finishWithoutTools({ provider, model: 'own-reasoner', messages: [] })).toBe('Done: median.')
  })
})

describe('#494: shortAnswer', () => {
  const ask = (model: string, provider: ReturnType<typeof reasoner>) =>
    shortAnswer(model, 800, (maxTokens) => provider.chatStream('', [], { maxTokens }))

  it('a server with a low limit for answers gets the request it got before', async () => {
    expect(await ask(OWN, reasoner(0, 'fine', 'field', 1024))).toBe('fine')
    expect(budgets.at(-1)).toBe(800)
  })

  it('a model that does not think: one request, on Ollama with the old budget', async () => {
    expect(await ask('qwen3:8b', reasoner(0, 'fine'))).toBe('fine')
    expect(budgets).toEqual([800])
  })

  it('a model that never stops thinking costs two requests', async () => {
    expect(await ask(OWN, reasoner(1_000_000, 'never'))).toBe('')
    expect(budgets).toHaveLength(2)
  })

  it('an answer that is only too long is not asked for twice', async () => {
    const long = { chatStream: async function* (_m: string, _x: unknown, o: { maxTokens: number }) {
      budgets.push(o.maxTokens)
      yield { content: 'words', done: false }
      yield { content: '', done: true, finishReason: 'length' }
    } }
    expect(await ask('qwen3:8b', long as never)).toBe('words')
    expect(budgets).toEqual([800])
  })
})
