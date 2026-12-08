/**
 * A103: what the summary call of the auto-compaction puts on the wire to
 * LU Cloud, per kind of model, and the app version header.
 *
 * The proxy (lib/chat/effort.ts of the web repo) reads `reasoning_effort:
 * 'none'` on a model without an off switch as that model's default rung.
 * For GLM 5.3 that is 'high', and the summary call spent its whole budget
 * reasoning. The call now names the lowest rung, and its budget carries a
 * reserve for the reasoning.
 *
 * Run: npx vitest run src/api/providers/__tests__/lu-cloud-compact-a103.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ChatStreamChunk } from '../types'
import type { FetchArgs } from '../../__tests__/provider-test-support'
import { compactCallShape, REASONING_RESERVE_TOKENS, UNBOUNDED_REASONING_RESERVE_TOKENS, type CompactModelMeta } from '../../../lib/compact-call'

interface Sent { body: Record<string, unknown>; headers: Record<string, string> }
let sent: Sent[] = []

function sse(): Response {
  const lines = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'TASK\nx' } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
    'data: [DONE]',
  ].join('\n\n') + '\n\n'
  return new Response(lines, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

async function makeCloud() {
  vi.resetModules()
  vi.doMock('../../backend', () => ({
    localFetch: vi.fn(async () => sse()),
    localFetchStream: vi.fn(async () => sse()),
    backendCall: vi.fn(),
    isPrivateOrLanHost: () => false,
    isDirectFetchAllowed: () => true,
    hostnameOf: (url: string) => new URL(url).hostname,
    ensureProxyAllowsHost: vi.fn(),
    isTauri: () => false,
  }))
  vi.doMock('../../cloud/supabase', () => ({ getAccessToken: vi.fn(async () => 'token') }))
  vi.doMock('../../../lib/cloud-outage-watch', () => ({ outageAfterFailure: vi.fn(async () => null) }))
  const mod = await import('../lu-cloud-provider')
  return { mod, cloud: new mod.LuCloudProvider({ id: 'lu-cloud', name: 'LU Cloud', apiKey: '', enabled: true, baseUrl: '', isLocal: false }) }
}

async function drain(gen: AsyncGenerator<ChatStreamChunk>) {
  for await (const _ of gen) { /* collect nothing */ }
}

/** The options compact-run.ts hands the provider for a model with this meta. */
function compactOptions(meta: CompactModelMeta, answerTokens = 1500) {
  const s = compactCallShape(meta)
  return {
    temperature: 0.2,
    maxTokens: answerTokens + s.reasoningReserve,
    thinking: s.thinking,
    ...(s.reasoningEffort ? { reasoningEffort: s.reasoningEffort, effortLevels: s.effortLevels, effortDefault: s.effortDefault } : {}),
  }
}

beforeEach(() => {
  sent = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_u: FetchArgs[0], init: FetchArgs[1]) => {
    sent.push({ body: JSON.parse(String(init?.body ?? '{}')), headers: { ...(init?.headers as Record<string, string>) } })
    return sse()
  })
})
afterEach(() => {
  vi.doUnmock('../../backend')
  vi.doUnmock('../../cloud/supabase')
  vi.doUnmock('../../../lib/cloud-outage-watch')
  vi.restoreAllMocks()
  vi.resetModules()
})

describe('A103: the summary call on the wire to LU Cloud', () => {
  it('GLM 5.3 (always reasons, rungs low to max): the lowest rung by name, budget with reserve', async () => {
    const { cloud } = await makeCloud()
    await drain(cloud.chatStream('zai-org/GLM-5.3', [{ role: 'user', content: 'summarise' }],
      compactOptions({ thinkMode: 'always', effortLevels: ['low', 'medium', 'high', 'max'], effortDefault: 'high' })))
    expect(sent).toHaveLength(1)
    // Was 'none', which the proxy turns into 'high' on this model.
    expect(sent[0].body.reasoning_effort).toBe('low')
    expect(sent[0].body.max_tokens).toBe(1500 + REASONING_RESERVE_TOKENS)
  })

  it('Abliterated Large V2 (always reasons, no rungs): no reasoning field, budget with reserve', async () => {
    const { cloud } = await makeCloud()
    await drain(cloud.chatStream('direct/abliterated-large-v2', [{ role: 'user', content: 'summarise' }],
      compactOptions({ thinkMode: 'always' })))
    expect(sent[0].body.reasoning_effort).toBeUndefined()
    expect(sent[0].body.max_tokens).toBe(1500 + UNBOUNDED_REASONING_RESERVE_TOKENS)
  })

  it('DeepSeek V4.1 Flash (switch): reasoning off, no reserve', async () => {
    const { cloud } = await makeCloud()
    await drain(cloud.chatStream('direct/deepseek-v4.1-flash', [{ role: 'user', content: 'summarise' }],
      compactOptions({ thinkMode: 'toggle', effortLevels: ['low', 'medium', 'high'], effortDefault: 'high' })))
    expect(sent[0].body.reasoning_effort).toBe('none')
    expect(sent[0].body.max_tokens).toBe(1500)
  })
})

describe('A103: the app version header', () => {
  it('is not sent while the server does not allow it in its preflight', async () => {
    const { mod, cloud } = await makeCloud()
    expect(mod.SEND_APP_VERSION_HEADER).toBe(false)
    await drain(cloud.chatStream('direct/deepseek-v4.1-flash', [{ role: 'user', content: 'hi' }], {}))
    const names = Object.keys(sent[0].headers).map((h) => h.toLowerCase())
    expect(names).not.toContain('x-lu-app-version')
    // Exactly the headers the live preflight allows (07.12.2026):
    // authorization, content-type, x-lu-origin.
    expect(names.every((h) => ['authorization', 'content-type', 'x-lu-origin'].includes(h))).toBe(true)
  })

  it('carries the version of this build once switched on', async () => {
    const { mod } = await makeCloud()
    const { APP_VERSION } = await import('../../../lib/app-version')
    expect(mod.cloudClientHeaders(true)).toEqual({ 'x-lu-app-version': APP_VERSION })
    const { OpenAIProvider } = await import('../openai-provider')
    const p = new OpenAIProvider({ id: 'lu-cloud', name: 'LU Cloud', apiKey: 't', enabled: true, baseUrl: 'https://lu-labs.ai/api/inference/v1', isLocal: false, clientHeaders: mod.cloudClientHeaders(true) })
    await drain(p.chatStream('direct/deepseek-v4.1-flash', [{ role: 'user', content: 'hi' }], {}))
    expect(sent[0].headers['x-lu-app-version']).toBe(APP_VERSION)
  })
})
