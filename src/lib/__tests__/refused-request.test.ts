/**
 * A193: one rule for what a 400 or 422 allows, and everyone who can ask again
 * goes by it. The cases below run against the JavaScript of the app, the
 * phone app and the page a phone's browser gets; the voice mode runs the same
 * cases in tests/test_refused.py, from the same list.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnthropicProvider } from '../../api/providers/anthropic-provider'
import { REFUSED_FIELD, REFUSED_MESSAGES, REFUSED_ORDER, mayDropAField } from '../../../mobile-client/agent-core.js'
import { shouldDowngradeThinking } from '../../hooks/codex/thinking-downgrade'
import { declarationSource, loadFromClient } from '../../api/__tests__/mobile-client-shell'

const VOICE = resolve(__dirname, '../../../src-tauri/resources/voice_loop')
const cases = JSON.parse(readFileSync(resolve(VOICE, 'tests/fixtures/refused.json'), 'utf8')) as { answer: string; cloud: boolean; other: boolean }[]

afterEach(() => { vi.restoreAllMocks() })

describe('the rule', () => {
  it.each(cases)('$answer', ({ answer, cloud, other }) => {
    expect(mayDropAField(answer, true), 'LU Cloud').toBe(cloud)
    expect(mayDropAField(answer), 'another server').toBe(other)
  })

  it('the voice mode carries the same three patterns', () => {
    const py = readFileSync(resolve(VOICE, 'lu_voice_loop/refused.py'), 'utf8')
    for (const [name, pattern] of [['ORDER', REFUSED_ORDER], ['FIELD', REFUSED_FIELD], ['MESSAGES', REFUSED_MESSAGES]] as const) {
      expect(py, name).toContain(`\n${name} = r"${pattern.source}"\n`)
      expect(pattern.flags).toBe('i')
    }
  })
})

const NO_QUERY = '{"error":"No user query found in messages."}'
const NO_THINK = '{"error":"x does not support thinking"}'

describe('Anthropic', () => {
  const provider = () => new AnthropicProvider({ id: 'anthropic', name: 'Anthropic', enabled: true, baseUrl: 'https://api.example.com', apiKey: 'k', isLocal: false } as never)
  const ask = [{ role: 'user' as const, content: 'hi' }]
  it.each([
    ['chat', async () => { for await (const _ of provider().chatStream('claude-sonnet-4-5', ask, { thinking: true, maxTokens: 9000 })) void _ }],
    ['tools', () => provider().chatWithTools('claude-sonnet-4-5', ask, [], { thinking: true, maxTokens: 9000 })],
  ] as [string, () => Promise<unknown>][])('%s: a refusal of the chat goes out once', async (_name, run) => {
    for (const [answer, times] of [['prompt is too long: 210000 tokens > 200000 maximum', 1], ['thinking: Extra inputs are not permitted', 2]] as const) {
      const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: answer } }), { status: 400 }))
      post.mockClear()
      const err = await run().then(() => null, (e: unknown) => e)
      expect(post.mock.calls.length, answer).toBe(times)
      expect(shouldDowngradeThinking(true, err)).toBe(false)
    }
  })
})

describe("the page a phone's browser gets", () => {
  const refusing = (answer: string) => {
    const bodies: Record<string, unknown>[] = []
    const fetch = async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body))
      return new Response(answer, { status: 400 })
    }
    return { bodies, fetch }
  }
  const shared = { TOKEN: 't', abortCtrl: null, thinking: true, currentModel: 'qwen3', isThinkingCompatible: () => true, isPlainTextPlanner: () => false, absorbRefresh: (r: unknown) => r, clearAuthAndReload: () => {}, mayDropAField }

  it('agent: a refusal of the chat goes out once, a model that cannot think is asked without', async () => {
    for (const [answer, thinks] of [[NO_QUERY, [true]], [NO_THINK, [true, false]]] as const) {
      const { bodies, fetch } = refusing(answer)
      const { nativeToolChat } = loadFromClient<{ nativeToolChat: (m: unknown[], t: unknown[]) => Promise<unknown> }>(['nativeToolChat'], { ...shared, fetch })
      await expect(nativeToolChat([], [])).rejects.toThrow('HTTP 400')
      expect(bodies.map((b) => 'think' in b), answer).toEqual(thinks)
    }
  })

  it('chat: the same', async () => {
    // The request at the end of _doSend, cut out with everything it touches.
    const src = declarationSource('_doSend')
    const request = src.slice(src.indexOf('    abortCtrl = new AbortController();\n    fetch('), src.lastIndexOf('  }'))
    expect(request).toContain("fetch('/api/chat'")
    for (const [answer, thinks] of [[NO_QUERY, [true]], [NO_THINK, [true, false]]] as const) {
      const { bodies, fetch } = refusing(answer)
      const msgs = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '' }]
      const ended = await new Promise<string>((done) => {
        const scope = { ...shared, fetch, msgs, body: { model: 'x', think: true }, streamResponse: () => done('stream'), finishStream: () => done('end') }
        new Function(...Object.keys(scope), request)(...Object.values(scope))
      })
      expect(bodies.map((b) => 'think' in b), answer).toEqual(thinks)
      if (answer === NO_QUERY) {
        expect(ended).toBe('end')
        expect(msgs[1].content).toBe('Error: HTTP 400')
      }
    }
  })
})
