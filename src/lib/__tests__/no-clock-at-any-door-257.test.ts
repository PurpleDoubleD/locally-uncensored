/**
 * GH #257, the doors that were left. With "Share date and time with the
 * model" off, LU's own clock line stayed out of every prompt, but the date
 * still reached the model three ways:
 *
 *   1. the chat template of the model wrote it (Llama 3, gpt-oss, Mistral
 *      Small, Granite and others), in a plain chat too;
 *   2. the retired clock tool still answered a model that called it;
 *   3. session_search put the day in front of every hit.
 *
 * The engine half of 1 is src-tauri/src/commands/engine_clock.rs.
 *
 * Run: npx vitest run src/lib/__tests__/no-clock-at-any-door-257.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const backend = vi.hoisted(() => ({ calls: [] as string[], bodies: [] as Record<string, unknown>[] }))
vi.mock('../../api/backend', async (orig) => ({
  ...(await orig<typeof import('../../api/backend')>()),
  backendCall: async (cmd: string) => {
    backend.calls.push(cmd)
    return { iso_local: '2026-12-27 10:15:00', timezone: '+0000', iso_utc: '2026-12-27T10:15:00Z', unix: 1798366500 }
  },
  localFetchStream: async (_url: string, init?: { body?: string }) => {
    if (init?.body) backend.bodies.push(JSON.parse(init.body))
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  },
}))

import { useSettingsStore } from '../../stores/settingsStore'
import { DEFAULT_SETTINGS } from '../constants'
import { CLOCK_NOT_SHARED, noClockTemplateKwargs } from '../clock-share'
import { searchSessions } from '../session-search'
import { runRetiredTool } from '../../api/mcp/builtin-tools'
import { OpenAIProvider } from '../../api/providers/openai-provider'

const share = (on: boolean) =>
  useSettingsStore.setState({ settings: { ...useSettingsStore.getState().settings, shareClockWithModel: on } })

const NO_DATE = { date_string: '', datetime: '', lu_no_clock: true }

beforeEach(() => {
  backend.calls.length = 0
  backend.bodies.length = 0
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS } })
})
afterEach(() => vi.unstubAllGlobals())

async function sentBody(cfg: { id: string; baseUrl: string; isLocal: boolean }, thinking?: boolean) {
  vi.stubGlobal('fetch', async (_url: string, init?: { body?: string }) => {
    if (init?.body) backend.bodies.push(JSON.parse(init.body))
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const p = new OpenAIProvider({ name: 'x', enabled: true, apiKey: 'k', ...cfg } as ConstructorParameters<typeof OpenAIProvider>[0])
  for await (const _ of p.chatStream('m', [{ role: 'user', content: 'Quelle heure est-il?' }], { thinking })) { /* drain */ }
  return backend.bodies.find((b) => 'messages' in b)!
}
const LOCAL = { id: 'openai', baseUrl: 'http://127.0.0.1:18080/v1', isLocal: true }

describe('GH #257: the chat template', () => {
  it('off: a local server is told to write no date, next to the Think switch', async () => {
    share(false)
    expect((await sentBody(LOCAL)).chat_template_kwargs).toEqual(NO_DATE)
    backend.bodies.length = 0
    expect((await sentBody(LOCAL, true)).chat_template_kwargs).toEqual({ ...NO_DATE, enable_thinking: true })
  })

  it('on: the request is the one from before', async () => {
    expect(noClockTemplateKwargs()).toBeUndefined()
    expect('chat_template_kwargs' in (await sentBody(LOCAL))).toBe(false)
  })

  it('LU Cloud never gets the field', async () => {
    share(false)
    expect('chat_template_kwargs' in (await sentBody({ id: 'lu-cloud', baseUrl: 'https://cloud.example/v1', isLocal: false }))).toBe(false)
  })
})

describe('GH #257: tools', () => {
  it('the retired clock tool answers without a clock while it is off', async () => {
    expect(await runRetiredTool('get_current_time', {})).toContain('2026-12-27')
    share(false)
    backend.calls.length = 0
    expect(await runRetiredTool('get_current_time', {})).toBe(CLOCK_NOT_SHARED)
    expect(backend.calls).not.toContain('get_current_time')
  })

  it('session_search leaves the day out while it is off', () => {
    const chats = [{ id: 'a', title: 'Dragon', messages: [{ role: 'user', content: 'the dragon sleeps', timestamp: Date.UTC(2026, 11, 26) }] }]
    expect(searchSessions('dragon', chats)).toContain('(2026-12-26, user)')
    expect(searchSessions('dragon', chats, { dates: false })).toContain('"Dragon" (user): the dragon sleeps')
  })
})
