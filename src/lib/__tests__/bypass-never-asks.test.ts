/**
 * David, 13.12.2026: „Ja, Bypass = nie fragen“ (lib/bypass-stage.ts).
 *
 * Unter Bypass kommt weder die Karte vor einer unbekannten Webadresse
 * (lib/web-url-provenance.ts, A140) noch die vor einer heiklen Aktion im
 * LU-Browser (lib/browser-tools.ts, C53). In Ask und Auto bleiben beide.
 * Ein Zug vom gekoppelten Handy kennt kein Bypass, ein Telefon auch nicht.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const calls: { cmd: string; body: Record<string, unknown> }[] = []
vi.mock('../../api/backend', () => ({
  backendCall: vi.fn(async (cmd: string, body: Record<string, unknown>) => {
    calls.push({ cmd, body })
    if (cmd === 'browser_plan') {
      return { token: 'tok-1', action: 'submit', describe: 'Submit the login form', host: 'example.com', url: 'https://example.com/', ask: 'This sends a login form.' }
    }
    return { url: 'https://example.com/', title: 'Example', text: 'ok', links: [], controls: [], done: 'Submit the login form' }
  }),
}))
vi.mock('../host-platform', () => ({ hostPlatform: () => 'macos' }))
vi.mock('../../api/in-tauri', () => ({ isTauri: () => true }))
const where = vi.hoisted(() => ({ mobile: false }))
vi.mock('../device-kind', () => ({ isMobile: () => where.mobile }))

const perm = vi.hoisted(() => ({ bypass: false, level: 'auto' as 'auto' | 'confirm' }))
vi.mock('../../stores/permissionStore', () => ({
  usePermissionStore: { getState: () => ({ agentBypass: perm.bypass, getEffectivePermissionForTool: () => perm.level }) },
}))

import { guardWebUrl } from '../web-url-provenance'
import { BROWSER_EXECUTORS } from '../browser-tools'
import { bypassFor } from '../bypass-stage'
import { setTurnCaps, clearTurnCaps } from '../remote-turn-caps'
import { useWebUrlConfirmStore } from '../../stores/webUrlConfirmStore'
import { useChatStore } from '../../stores/chatStore'
import { useSettingsStore } from '../../stores/settingsStore'
import type { AgentRunContext } from '../../api/agent-context'

const run = (conversationId: string, mode: string | null = null) =>
  ({ conversationId, toolCallId: 't1', token: 'r1', mode } as unknown as AgentRunContext)

function seed(conversationId: string) {
  useChatStore.setState({
    conversations: [{ id: conversationId, title: 't', messages: [{ id: 'u1', role: 'user', content: 'Find a recipe', timestamp: 1 }], createdAt: 1, updatedAt: 1 }],
  } as never)
}

beforeEach(() => {
  // First: a spy on the store's `ask` is copied into every new store state.
  vi.restoreAllMocks()
  calls.length = 0
  perm.bypass = false
  perm.level = 'auto'
  where.mobile = false
  useWebUrlConfirmStore.setState({ queue: [] })
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, webStrictUrls: true } }))
})

describe('wer unter Bypass laeuft', () => {
  it('Agent-Chat: der Schalter; Code-Tab: das Preset des Laufs', async () => {
    expect(await bypassFor(run('c1'))).toBe(false)
    perm.bypass = true
    expect(await bypassFor(run('c1'))).toBe(true)
    // Im Code-Tab zaehlt das Preset, nicht der Schalter des Agent-Chats.
    expect(await bypassFor(run('c1', 'ask'))).toBe(false)
    perm.bypass = false
    expect(await bypassFor(run('c1', 'bypass'))).toBe(true)
  })

  it('nie fuer einen Zug vom Handy, nie auf dem Telefon, nie ohne Lauf', async () => {
    perm.bypass = true
    setTurnCaps('c-phone', { agent: true, files: true, terminal: true, create: true })
    expect(await bypassFor(run('c-phone'))).toBe(false)
    expect(await bypassFor(run('c-phone', 'bypass'))).toBe(false)
    clearTurnCaps('c-phone')
    where.mobile = true
    expect(await bypassFor(run('c1'))).toBe(false)
    where.mobile = false
    expect(await bypassFor(undefined)).toBe(false)
  })
})

describe('die Karte vor einer unbekannten Webadresse', () => {
  it('Bypass: keine Karte, die Seite geht auf', async () => {
    perm.bypass = true
    seed('c-web-b')
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask')
    expect(await guardWebUrl('https://recipes.example/a', 'browser_open', run('c-web-b'))).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })

  it('Code-Tab mit Bypass: ebenso', async () => {
    seed('c-web-code')
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask')
    expect(await guardWebUrl('https://recipes.example/a', 'web_fetch', run('c-web-code', 'bypass'))).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })

  it('NEGATIVKONTROLLE: Ask und Auto fragen weiter wie in A140', async () => {
    seed('c-web-a')
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask').mockResolvedValue(false)
    expect(await guardWebUrl('https://recipes.example/a', 'browser_open', run('c-web-a'))).toMatch(/did not allow/)
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('ein Zug vom Handy unter Bypass: keine Karte am PC und nicht geoeffnet', async () => {
    perm.bypass = true
    seed('c-web-p')
    setTurnCaps('c-web-p', { agent: true, files: true, terminal: true, create: true })
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask')
    expect(await guardWebUrl('https://recipes.example/a', 'browser_open', run('c-web-p'))).toMatch(/was not given by the user/)
    expect(ask).not.toHaveBeenCalled()
    clearTurnCaps('c-web-p')
  })
})

describe('eine heikle Aktion im LU-Browser', () => {
  it('Bypass: keine Karte, Rust bekommt das Ja', async () => {
    perm.bypass = true
    const out = await BROWSER_EXECUTORS.browser_submit({ element: 'e1' }, run('c-act-b'))
    expect(out).toMatch(/^Done: Submit the login form/)
    expect(useWebUrlConfirmStore.getState().queue).toHaveLength(0)
    expect(calls.find((c) => c.cmd === 'browser_act')?.body).toEqual({ token: 'tok-1', approved: true })
  })

  it('NEGATIVKONTROLLE: unter Auto kommt die Karte fuer die heikle Aktion', async () => {
    const pending = BROWSER_EXECUTORS.browser_submit({ element: 'e1' }, run('c-act-a'))
    for (let i = 0; i < 50 && !useWebUrlConfirmStore.getState().queue[0]; i++) await new Promise((r) => setTimeout(r, 1))
    const w = useWebUrlConfirmStore.getState().queue[0]
    expect(w?.req.reason).toMatch(/login form/)
    useWebUrlConfirmStore.getState().answer(w!.req.id, false)
    expect(await pending).toMatch(/The user said no/)
    expect(calls.some((c) => c.cmd === 'browser_act')).toBe(false)
  })
})
