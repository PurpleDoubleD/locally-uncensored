/**
 * A81 (Discord, 25.11.2026): "The LU Engine is not answering on
 * 127.0.0.1:8127" and nothing more. The engine is checked right before a
 * send; when it goes away after that check, LU now starts it again once and
 * sends the same request. A second failure, or someone else's server, keeps
 * the plain message.
 *
 * Run: npx vitest run src/api/providers/__tests__/engine-starts-again-a81.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const transport = vi.hoisted(() => ({ fetch: vi.fn() }))
const engine = vi.hoisted(() => ({ ensure: vi.fn(async () => {}) }))
vi.mock('../../backend', () => ({
  localFetch: vi.fn(async () => new Response('{}', { status: 404 })),
  localFetchStream: (...args: unknown[]) => transport.fetch(...args),
  isPrivateOrLanHost: () => true,
  isDirectFetchAllowed: () => true,
  hostnameOf: (url: string) => new URL(url).hostname,
  ensureProxyAllowsHost: vi.fn(), backendCall: vi.fn(), isTauri: () => false,
  isLinux: () => false, isMacOS: () => false,
}))
vi.mock('../../builtin-ensure', async (original) => ({
  ...(await original<typeof import('../../builtin-ensure')>()),
  ensureBuiltinEngineAlive: engine.ensure,
  isManagedBuiltinSlot: () => true,
}))
vi.mock('../../../lib/device-kind', async (original) => ({
  ...(await original<typeof import('../../../lib/device-kind')>()),
  isMobile: () => false,
}))

import { OpenAIProvider } from '../openai-provider'

const DEAD = 'proxy_localhost_stream_chunked: error sending request for url (http://127.0.0.1:8127/v1/chat/completions)'
const answer = () => new Response(new ReadableStream({
  start(c) {
    c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello again.' } }] })}\n\ndata: [DONE]\n\n`))
    c.close()
  },
}))

const provider = (managed: boolean) => new OpenAIProvider({
  id: 'openai', name: 'Built-in Engine', enabled: true, apiKey: '',
  baseUrl: 'http://127.0.0.1:8127/v1', isLocal: true, managed,
})

async function read(p: OpenAIProvider): Promise<string> {
  let text = ''
  for await (const chunk of p.chatStream('test-local-model', [{ role: 'user', content: 'hi' }])) text += chunk.content
  return text
}

afterEach(() => { vi.clearAllMocks() })

describe('A81: the engine went away between the check and the send', () => {
  it('starts the engine again once and the answer arrives', async () => {
    transport.fetch.mockRejectedValueOnce(new Error(DEAD)).mockResolvedValueOnce(answer())
    await expect(read(provider(true))).resolves.toBe('Hello again.')
    // Once before the send as always, once more after the failure.
    expect(engine.ensure).toHaveBeenCalledTimes(2)
    expect(transport.fetch).toHaveBeenCalledTimes(2)
  })

  it('a second failure keeps the plain message, no loop', async () => {
    transport.fetch.mockRejectedValue(new Error(DEAD))
    await expect(read(provider(true))).rejects.toThrow('The LU Engine is not answering on 127.0.0.1:8127')
    expect(transport.fetch).toHaveBeenCalledTimes(2)
  })

  it('a start that fails says its own reason', async () => {
    transport.fetch.mockRejectedValueOnce(new Error(DEAD))
    engine.ensure.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('llama-server exited: out of memory'))
    await expect(read(provider(true))).rejects.toThrow('out of memory')
  })

  it('NEGATIVE CONTROL: someone else\'s server is not started by LU', async () => {
    transport.fetch.mockRejectedValue(new Error(DEAD))
    await expect(read(provider(false))).rejects.toThrow()
    expect(engine.ensure).not.toHaveBeenCalled()
    expect(transport.fetch).toHaveBeenCalledTimes(1)
  })
})
