/**
 * A140: with every Agent Permission on Auto, the agent asked before every web
 * page it opened in the LU browser.
 *
 * The card is not the permission level: 'web' is on Auto and browser_open is
 * judged by it as 'auto'. It is the gate for web addresses the model put
 * together itself (lib/web-url-provenance.ts, P-L 3.1.0, on by default). Two
 * holes made it ask far more often than it has to:
 *
 *  1. a site the user called by its name ("die Seite von Spiegel") was not
 *     counted as named, only an address or a bare host ("spiegel.de") was;
 *  2. a yes on the card counted for that one address, so the next page of
 *     the same site asked again.
 *
 * The gate itself stays: an address on a site neither the user nor a web
 * result brought still asks once, because such an address can carry chat
 * text out.
 *
 * Run: npx vitest run src/lib/__tests__/opening-a-site-asks-once-a140.test.ts
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { guardWebUrl, judgeUrl, provenanceFrom, siteName } from '../web-url-provenance'
import { resolveApprovalLevel } from '../agent-approval-policy'
import { useWebUrlConfirmStore } from '../../stores/webUrlConfirmStore'
import { useChatStore } from '../../stores/chatStore'
import { useSettingsStore } from '../../stores/settingsStore'
import type { AgentRunContext } from '../../api/agent-context'

const run = (conversationId: string, toolCallId = 't1') => ({ conversationId, toolCallId } as unknown as AgentRunContext)

function seed(conversationId: string, userText: string) {
  useChatStore.setState({
    conversations: [
      { id: conversationId, title: 't', messages: [{ id: 'u1', role: 'user', content: userText, timestamp: 1 }], createdAt: 1, updatedAt: 1 },
    ],
  } as never)
}

afterEach(() => {
  vi.restoreAllMocks()
  useWebUrlConfirmStore.setState({ queue: [] })
})

describe('the permission level is not what asks', () => {
  it('browser_open on web = Auto resolves to auto', () => {
    expect(resolveApprovalLevel('browser_open', { categoryLevel: 'auto', codexMode: null, readOnlyRun: false })).toBe('auto')
  })
})

describe('a site the user called by its name', () => {
  it('reads the site name of a host', () => {
    expect(siteName('www.spiegel.de')).toBe('spiegel')
    expect(siteName('news.bbc.co.uk')).toBe('bbc')
    expect(siteName('spiegel.evil.example')).toBe('evil')
    expect(siteName('localhost')).toBe('')
  })

  it('opens without a card, also a deeper page of it', () => {
    const p = provenanceFrom(['Öffne die Seite von Spiegel und fasse die Schlagzeilen zusammen'], [])
    expect(judgeUrl('https://www.spiegel.de', p).ok).toBe(true)
    expect(judgeUrl('https://www.spiegel.de/politik/', p).ok).toBe(true)
  })

  it('NEGATIVE CONTROL: a site the model picked still asks, also one that only contains the name', () => {
    const p = provenanceFrom(['Öffne die Seite von Spiegel'], ['1. Result\n   https://found.org/article'])
    expect(judgeUrl('https://evil.example/collect?d=chat', p).ok).toBe(false)
    expect(judgeUrl('https://spiegel.evil.example/?d=chat', p).ok).toBe(false)
    expect(judgeUrl('https://spiegel-news.example/', p).ok).toBe(false)
    expect(judgeUrl('https://found.org/?leak=secret', p).ok).toBe(false)
  })

  it('short words name no site', () => {
    const p = provenanceFrom(['geh auf die web app'], [])
    expect(judgeUrl('https://web.example/', p).ok).toBe(false)
  })
})

describe('through the gate, as browser_open calls it', () => {
  it('before the fix this asked: the user named the site, now no card', async () => {
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, webStrictUrls: true } }))
    seed('c-a140-name', 'Schau auf der Seite von Wikipedia nach, wann Tetris erschien')
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask')
    const out = await guardWebUrl('https://en.wikipedia.org/wiki/Tetris', 'browser_open', run('c-a140-name'))
    expect(out).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })

  it('one yes counts for the site: the next page of it opens without a second card', async () => {
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, webStrictUrls: true } }))
    seed('c-a140-site', 'Find the weather for Berlin tomorrow')
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask').mockResolvedValue(true)
    expect(await guardWebUrl('https://forecasts.example/berlin', 'browser_open', run('c-a140-site'))).toBeNull()
    expect(ask).toHaveBeenCalledTimes(1)
    expect(await guardWebUrl('https://forecasts.example/berlin/tomorrow', 'browser_open', run('c-a140-site', 't2'))).toBeNull()
    expect(ask).toHaveBeenCalledTimes(1)
    // Another site the model picked asks again, and the yes stays in its chat.
    await guardWebUrl('https://other.example/x', 'browser_open', run('c-a140-site', 't3'))
    expect(ask).toHaveBeenCalledTimes(2)
    seed('c-a140-else', 'Find the weather')
    await guardWebUrl('https://forecasts.example/berlin', 'browser_open', run('c-a140-else', 't4'))
    expect(ask).toHaveBeenCalledTimes(3)
  })

  it('a no is not remembered as a yes', async () => {
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, webStrictUrls: true } }))
    seed('c-a140-no', 'Find a recipe')
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask').mockResolvedValue(false)
    expect(await guardWebUrl('https://recipes.example/a', 'browser_open', run('c-a140-no'))).toMatch(/did not allow/)
    expect(await guardWebUrl('https://recipes.example/b', 'browser_open', run('c-a140-no', 't2'))).toMatch(/did not allow/)
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('with the setting off nothing asks', async () => {
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, webStrictUrls: false } }))
    seed('c-a140-off', 'Find a recipe')
    const ask = vi.spyOn(useWebUrlConfirmStore.getState(), 'ask')
    expect(await guardWebUrl('https://recipes.example/a', 'browser_open', run('c-a140-off'))).toBeNull()
    expect(ask).not.toHaveBeenCalled()
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, webStrictUrls: true } }))
  })
})
