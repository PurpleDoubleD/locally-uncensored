/**
 * A193: a refusal of the conversation is final. Only a refusal that can be
 * about an optional field is asked again, and then without that field.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAIProvider } from '../openai-provider'
import { OllamaProvider } from '../ollama-provider'
import { streamOllamaChatWithTools } from '../../../lib/ollama-stream-tools'
import { applyTemplateContract, hasUserQuery, userTurnFirst } from '../normalize-system'
import { shouldDowngradeThinking } from '../../../hooks/codex/thinking-downgrade'
import { mayDropAField } from '../../../lib/refused-request'

afterEach(() => { vi.restoreAllMocks() })

const upstream = (message: string) => JSON.stringify({ error: 'inference upstream error', status: 400, detail: JSON.stringify({ error: { message } }) })

let n = 0
async function ask(id: 'lu-cloud' | 'openai', answer: string, status = 400) {
  const bodies: Record<string, unknown>[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!String(url).includes('/chat/completions')) return new Response('{}', { status: 404 })
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(answer, { status })
  })
  const p = new OpenAIProvider({ id, name: 'Test', enabled: true, baseUrl: `https://a193-${++n}.example.com/v1`, apiKey: 'k', isLocal: false } as never)
  let err: unknown
  try {
    for await (const _ of p.chatStream('Qwen/Qwen3.5-9B', [{ role: 'user', content: 'hi' }], { thinking: true })) void _
  } catch (e) { err = e }
  return { bodies, err }
}

describe('how often a refused request goes out', () => {
  it.each([
    ['no user message', 'No user query found in messages.'],
    ['order of the roles', 'Conversation roles must alternate user/assistant/user/assistant/...'],
    ['a chat too long', "This model's maximum context length is 32768 tokens."],
    ['a reason LU does not know', 'The request was blocked.'],
  ])('LU Cloud, %s: once, and the chat does not ask again either', async (_name, message) => {
    const { bodies, err } = await ask('lu-cloud', upstream(message))
    expect(bodies).toHaveLength(1)
    expect(shouldDowngradeThinking(true, err)).toBe(false)
  })

  it('another server, no user message: once', async () => {
    const { bodies, err } = await ask('openai', JSON.stringify({ error: { message: 'No user query found in messages.' } }))
    expect(bodies).toHaveLength(1)
    expect(shouldDowngradeThinking(true, err)).toBe(false)
  })

  it('a named field is still left out, and no request goes out twice the same', async () => {
    const { bodies, err } = await ask('lu-cloud', upstream('reasoning_effort: value high is not supported by this model'))
    expect(bodies.length).toBeGreaterThan(1)
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(bodies.length)
    expect(bodies.at(-1)).not.toHaveProperty('reasoning_effort')
    expect(shouldDowngradeThinking(true, err)).toBe(false)
  })

  it('another server that gives no reason still gets the smaller request', async () => {
    const { bodies } = await ask('openai', 'Bad Request')
    expect(bodies.length).toBeGreaterThan(1)
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(bodies.length)
  })
})

describe('Ollama', () => {
  const question = [{ role: 'user' as const, content: 'hi' }]
  const ways: [string, () => Promise<unknown>][] = [
    ['chat', async () => { for await (const _ of new OllamaProvider({ id: 'ollama', name: 'Ollama', enabled: true, baseUrl: 'http://localhost:11434', isLocal: true } as never).chatStream('qwen3.5', question, { thinking: true })) void _ }],
    ['agent', () => streamOllamaChatWithTools('qwen3.5', question, [], { thinking: true }, () => {}, () => {})],
  ]
  it.each(ways)('%s: a refusal of the chat goes out once, a model that cannot think is asked without', async (_name, run) => {
    for (const [answer, times] of [['No user query found in messages.', 1], ['"qwen3.5" does not support thinking', 2]] as const) {
      let posts = 0
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        if (!String(url).includes('/api/chat')) return new Response('{}', { status: 200 })
        posts++
        return new Response(JSON.stringify({ error: answer }), { status: 400 })
      })
      const err = await run().then(() => null, (e: unknown) => e)
      expect(posts, answer).toBe(times)
      expect(shouldDowngradeThinking(true, err)).toBe(false)
    }
  })
})

it('an engine that quotes the template around the reason: still about the conversation', () => {
  expect(mayDropAField("{%- if enable_thinking %} {{- raise_exception('No user query found in messages.') }}")).toBe(false)
  expect(mayDropAField('"llama3" does not support thinking')).toBe(true)
  expect(mayDropAField("Input should be 'low', 'medium' or 'high'")).toBe(true)
})

describe('no request without a user message leaves LU', () => {
  const sys = { role: 'system', content: 's' }
  const result = '<tool_response>\n{"name":"file_read"}\n</tool_response>'
  const call = { id: 'c', function: { name: 'file_read', arguments: {} } }
  const cases: [string, { role: string; content: string; tool_calls?: (typeof call)[]; tool_call_id?: string }[]][] = [
    ['the system prompt alone', [sys]],
    ['a greeting', [sys, { role: 'assistant', content: 'Hello, traveller.' }]],
    ['a window that opens on a tool result', [sys, { role: 'tool', content: 'x', tool_call_id: 'c' }, { role: 'assistant', content: 'ok' }]],
    ['tool results written as user text', [sys, { role: 'user', content: result }, { role: 'assistant', content: 'ok' }, { role: 'user', content: result }]],
    ['a tool step without its question', [sys, { role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', content: 'x', tool_call_id: 'c' }]],
  ]
  it.each(cases)('%s', (_name, messages) => {
    for (const contract of [{ toolRole: 'native', alternate: false }, { toolRole: 'text', alternate: true }] as const) {
      const out = applyTemplateContract(messages, contract)
      expect(hasUserQuery(out)).toBe(true)
      expect(out[0]).toEqual(sys)
      expect(out[1].role).toBe('user')
    }
  })

  it('an ordinary chat goes out as it is, and nothing stays nothing', () => {
    const chat = [sys, { role: 'user', content: 'hi' }]
    expect(userTurnFirst(chat)).toBe(chat)
    const none: typeof chat = []
    expect(userTurnFirst(none)).toBe(none)
  })
})
