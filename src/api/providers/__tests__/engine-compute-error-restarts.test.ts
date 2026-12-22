/**
 * Compute error (22.12.2026): the LU Engine answers HTTP 500
 * `{"error":{"code":500,"message":"Compute error.","type":"server_error"}}`.
 *
 * `tools/server/server-context.cpp` says that when `llama_process` returns
 * below -1: a failed allocation or a failed backend compute. On Metal that
 * state is sticky (llama.cpp issue #32759) - `/health` still says 200 and
 * every later request gets the same 500 until the process is replaced. LU
 * used to show "Error: Compute error." to every message and stay there.
 *
 * The send path now stops that process, starts the engine again and sends
 * the same request once more. These tests pin: one recovery and one retry,
 * the engine's context carried through the restart, nothing for somebody
 * else's server, and no restart for an ordinary 500.
 *
 * Run: npx vitest run src/api/providers/__tests__/engine-compute-error-restarts.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const transport = vi.hoisted(() => ({ fetch: vi.fn() }))
const nonStream = vi.hoisted(() => ({ fetch: vi.fn() }))
const engine = vi.hoisted(() => ({
  ensure: vi.fn(async () => {}),
  recover: vi.fn(async () => true),
}))
vi.mock('../../backend', () => ({
  // chatStream goes through localFetchStream and chatWithTools through
  // localFetch; each has its own stub because the stream path also probes
  // /props through localFetch.
  localFetch: (...args: unknown[]) => nonStream.fetch(...args),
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
  recoverBuiltinEngineFromComputeError: engine.recover,
  isManagedBuiltinSlot: () => true,
}))
vi.mock('../../../lib/device-kind', async (original) => ({
  ...(await original<typeof import('../../../lib/device-kind')>()),
  isMobile: () => false,
}))

import { OpenAIProvider } from '../openai-provider'

/** What llama.cpp `send_error(slot, "Compute error.")` answers. */
function computeError(): Response {
  return new Response(
    JSON.stringify({ error: { code: 500, message: 'Compute error.', type: 'server_error' } }),
    { status: 500, headers: { 'content-type': 'application/json' } },
  )
}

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

afterEach(() => { vi.clearAllMocks(); nonStream.fetch.mockReset() })

describe('llama.cpp answered "Compute error." to the LU Engine', () => {
  it('restarts the engine once and the retried request is answered', async () => {
    transport.fetch.mockResolvedValueOnce(computeError()).mockResolvedValueOnce(answer())
    await expect(read(provider(true))).resolves.toBe('Hello again.')
    expect(engine.recover).toHaveBeenCalledTimes(1)
    expect(engine.recover).toHaveBeenCalledWith('test-local-model')
    // The engine was already checked before the send; only the recovery runs.
    expect(engine.ensure).toHaveBeenCalledTimes(1)
    expect(transport.fetch).toHaveBeenCalledTimes(2)
  })

  it('ONE recovery per send: a second compute error is the error, not a loop', async () => {
    transport.fetch.mockImplementation(async () => computeError())
    await expect(read(provider(true))).rejects.toThrow(/Compute error/)
    expect(engine.recover).toHaveBeenCalledTimes(1)
    expect(transport.fetch).toHaveBeenCalledTimes(2)
    // After the one restart that did not help, say what is wrong and what
    // to change instead of two bare words.
    await expect(read(provider(true))).rejects.toThrow(/does not fit in the memory/)
  })

  it('NEGATIVE CONTROL: another server\'s "Compute error." is never restarted', async () => {
    transport.fetch.mockImplementation(async () => computeError())
    await expect(read(provider(false))).rejects.toThrow('Compute error.')
    expect(engine.recover).not.toHaveBeenCalled()
    expect(transport.fetch).toHaveBeenCalledTimes(1)
  })

  it('NEGATIVE CONTROL: an ordinary 500 is not a compute error', async () => {
    transport.fetch.mockImplementation(async () => new Response(
      JSON.stringify({ error: { code: 500, message: 'Internal server error', type: 'server_error' } }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    ))
    await expect(read(provider(true))).rejects.toThrow('Internal server error')
    expect(engine.recover).not.toHaveBeenCalled()
    expect(transport.fetch).toHaveBeenCalledTimes(1)
  })

  it('NEGATIVE CONTROL: an over-long prompt keeps its own message and no restart', async () => {
    transport.fetch.mockImplementation(async () => new Response(
      JSON.stringify({ error: { code: 500, message: 'Context size has been exceeded.', type: 'server_error' } }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    ))
    await expect(read(provider(true))).rejects.toThrow('Context size has been exceeded.')
    expect(engine.recover).not.toHaveBeenCalled()
  })

  it('a restart that fails says its own reason instead of "Compute error."', async () => {
    transport.fetch.mockResolvedValueOnce(computeError())
    engine.recover.mockRejectedValueOnce(new Error('llama-server exited: out of memory'))
    await expect(read(provider(true))).rejects.toThrow(/out of memory/)
    expect(transport.fetch).toHaveBeenCalledTimes(1)
  })

  it('covers the tool-call path too: it goes through the same sendChat', async () => {
    nonStream.fetch.mockResolvedValueOnce(computeError()).mockResolvedValueOnce(new Response(
      JSON.stringify({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    const out = await provider(true).chatWithTools('test-local-model', [{ role: 'user', content: 'hi' }], [])
    expect(out.content).toBe('done')
    expect(engine.recover).toHaveBeenCalledTimes(1)
    expect(nonStream.fetch).toHaveBeenCalledTimes(2)
  })
})
