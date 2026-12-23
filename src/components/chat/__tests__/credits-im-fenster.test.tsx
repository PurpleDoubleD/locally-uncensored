// @vitest-environment jsdom
/**
 * 3.1.7: the LU Cloud credits left in the prompt window, Chat, Agent and Code.
 * David, 12.12.2026: "wir haben mal gesagt das wir im prompt fenster bei chat
 * agent und code auch in cloud den nutzungskontingent anzeigen ... heute sehe
 * ich das nirgends".
 *
 * Rendered here: visible on LU Cloud, absent (no element at all) for a local
 * model, an own provider and signed out; red when short; "Out of credits"
 * with the way to plans when empty; a fresh figure after an answer and after
 * an agent step, without polling. The place in the bottom row of the prompt
 * window, and that nothing moves above the prompt field, is read from the
 * source below.
 *
 * Run: npx vitest run src/components/chat/__tests__/credits-im-fenster.test.tsx
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { CloudQuota } from '../../../lib/render/cloud-jobs'

const getQuota = vi.fn<() => Promise<CloudQuota>>()
vi.mock('../../../api/cloud/jobs', () => ({ getQuota: () => getQuota() }))

import { CloudCreditsLeft } from '../CloudCreditsLeft'
import { _resetCreditsRefresh, CREDITS_REFRESH_GAP_MS } from '../../../hooks/useComposerCredits'
import { CREDITS_EXHAUSTED_EVENT } from '../../../lib/credits-exhausted'
import { useChatStore } from '../../../stores/chatStore'
import { useCloudAuthStore } from '../../../stores/cloudAuthStore'
import { useGenerationStore } from '../../../stores/generationStore'
import { useModelStore } from '../../../stores/modelStore'
import { useSettingsStore } from '../../../stores/settingsStore'
import { useUIStore } from '../../../stores/uiStore'

const quota = (remaining: number, topup = 0, limit = 2_000_000): CloudQuota => ({
  tier: 'hosted-pro',
  period: '2026-12',
  limits: { credits: limit },
  costs: { image: 10, video: 100 },
  used: { credits_used: limit - remaining },
  remaining: { credits: remaining },
  topup: { credits: topup },
})

const CONV = 'conv-1'

function signIn(q: CloudQuota | null) {
  useCloudAuthStore.setState({ status: 'signed-in', user: { id: 'u1' }, licenseActive: true, access: true, quota: q })
}

function conversation(mode: 'chat' | 'codex', messages: unknown[]) {
  useChatStore.setState({
    activeConversationId: CONV,
    conversations: [{ id: CONV, title: 't', mode, messages, model: 'lu-cloud::kimi-k3', systemPrompt: '', createdAt: 0, updatedAt: 0 }] as never,
  })
}

beforeEach(() => {
  cleanup()
  _resetCreditsRefresh()
  getQuota.mockReset()
  useSettingsStore.getState().updateSettings({ appMode: 'cloud' })
  useModelStore.setState({ activeModel: 'lu-cloud::kimi-k3' })
  signIn(quota(900_000, 300_000))
  conversation('chat', [])
})

afterEach(() => {
  vi.useRealTimers()
})

describe('visible on LU Cloud, in Chat, Agent and Code', () => {
  it('a short figure with the full line as tooltip', () => {
    render(<CloudCreditsLeft />)
    const el = screen.getByTestId('composer-credits-left')
    expect(el.textContent).toBe('1.2M')
    expect(el.getAttribute('title')).toContain('1,200,000 credits left (incl. 300,000 top-up)')
    expect(el.getAttribute('data-tone')).toBe('normal')
    expect(el.className).toMatch(/lu-hud-num/)
    expect(el.className).toMatch(/whitespace-nowrap/)
  })

  it('the same element in an Agent and a Code conversation', () => {
    conversation('codex', [])
    render(<CloudCreditsLeft />)
    expect(screen.getByTestId('composer-credits-left').textContent).toBe('1.2M')
  })

  it('a cloud model picked in Local mode counts as cloud too', () => {
    useSettingsStore.getState().updateSettings({ appMode: 'local' })
    render(<CloudCreditsLeft />)
    expect(screen.getByTestId('composer-credits-left')).toBeTruthy()
  })

  it('a click opens the account in Settings, where the tray leads too', () => {
    useUIStore.setState({ settingsFocus: null })
    render(<CloudCreditsLeft />)
    fireEvent.click(screen.getByTestId('composer-credits-left'))
    expect(useUIStore.getState().settingsFocus).toEqual({ page: 'account' })
  })
})

describe('nothing at all outside LU Cloud', () => {
  it('local model', () => {
    useSettingsStore.getState().updateSettings({ appMode: 'local' })
    useModelStore.setState({ activeModel: 'llama3.2:3b' })
    const { container } = render(<CloudCreditsLeft />)
    expect(container.innerHTML).toBe('')
  })

  it('own provider with its own key', () => {
    useModelStore.setState({ activeModel: 'openai::gpt-5' })
    const { container } = render(<CloudCreditsLeft />)
    expect(container.innerHTML).toBe('')
  })

  it('signed out', () => {
    useCloudAuthStore.getState().setSignedOut()
    const { container } = render(<CloudCreditsLeft />)
    expect(container.innerHTML).toBe('')
  })
})

describe('short and empty', () => {
  it('red below 10 % of the pool with no top-up', () => {
    signIn(quota(150_000, 0))
    render(<CloudCreditsLeft />)
    const el = screen.getByTestId('composer-credits-left')
    expect(el.getAttribute('data-tone')).toBe('low')
    expect(el.className).toMatch(/text-red-600/)
    expect(el.textContent).toBe('150K')
  })

  it('red when the next request likely costs more than is left', () => {
    useModelStore.setState({
      activeModel: 'lu-cloud::kimi-k3',
      models: [{ name: 'lu-cloud::kimi-k3', creditRates: { inputPerMillion: 10_000_000, outputPerMillion: 10_000_000 } }] as never,
    })
    conversation('chat', [{ id: 'a', role: 'assistant', content: 'x', timestamp: 0, usage: { promptTokens: 90_000, completionTokens: 10_000, totalTokens: 100_000 } }])
    signIn(quota(500_000, 400_000))
    render(<CloudCreditsLeft />)
    expect(screen.getByTestId('composer-credits-left').getAttribute('data-tone')).toBe('low')
    useModelStore.setState({ models: [] })
  })

  it('"Out of credits" in words, the click opens the dialog with the way to plans and packs', () => {
    signIn(quota(0, 0))
    const seen = vi.fn()
    window.addEventListener(CREDITS_EXHAUSTED_EVENT, seen)
    render(<CloudCreditsLeft />)
    const el = screen.getByTestId('composer-credits-left')
    expect(el.textContent).toBe('Out of credits')
    expect(el.getAttribute('data-tone')).toBe('empty')
    fireEvent.click(el)
    expect(seen).toHaveBeenCalledTimes(1)
    window.removeEventListener(CREDITS_EXHAUSTED_EVENT, seen)
  })
})

describe('fresh after an answer and after an agent step, without polling', () => {
  it('asks nothing while nothing happens', async () => {
    vi.useFakeTimers()
    render(<CloudCreditsLeft />)
    await act(async () => { vi.advanceTimersByTime(60_000) })
    expect(getQuota).not.toHaveBeenCalled()
  })

  it('an ended answer brings the new figure', async () => {
    vi.useFakeTimers()
    getQuota.mockResolvedValue(quota(800_000, 300_000))
    render(<CloudCreditsLeft />)
    await act(async () => { useGenerationStore.getState().setGenerating(CONV, true) })
    await act(async () => { useGenerationStore.getState().setGenerating(CONV, false) })
    await act(async () => { vi.advanceTimersByTime(CREDITS_REFRESH_GAP_MS + 10) })
    await act(async () => { await Promise.resolve() })
    expect(getQuota).toHaveBeenCalled()
    expect(screen.getByTestId('composer-credits-left').textContent).toBe('1.1M')
  })

  it('agent steps in quick succession fold into one request per gap', async () => {
    vi.useFakeTimers()
    getQuota.mockResolvedValue(quota(700_000, 300_000))
    conversation('chat', [{ id: 'a', role: 'assistant', content: '', timestamp: 0, agentBlocks: [] }])
    render(<CloudCreditsLeft />)
    for (let step = 1; step <= 5; step++) {
      await act(async () => {
        conversation('chat', [{ id: 'a', role: 'assistant', content: '', timestamp: 0, agentBlocks: Array.from({ length: step }, (_, i) => ({ id: `b${i}` })), usage: { promptTokens: step * 100, completionTokens: 10, totalTokens: step * 100 + 10 } }])
      })
    }
    await act(async () => { vi.advanceTimersByTime(CREDITS_REFRESH_GAP_MS + 10) })
    await act(async () => { await Promise.resolve() })
    expect(getQuota).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('composer-credits-left').textContent).toBe('1M')
  })

  it('switching to another chat is no spend', async () => {
    vi.useFakeTimers()
    render(<CloudCreditsLeft />)
    await act(async () => { useChatStore.setState({ activeConversationId: 'other' }) })
    await act(async () => { vi.advanceTimersByTime(CREDITS_REFRESH_GAP_MS * 2) })
    expect(getQuota).not.toHaveBeenCalled()
  })
})

describe('the place: the bottom row of the prompt window, right after the Cloud mark', () => {
  const read = (rel: string) => readFileSync(resolve(__dirname, '..', rel), 'utf-8')
  const INPUT = read('ChatInput.tsx')
  const VIEW = read('ChatView.tsx')
  const CODEX = read('CodexView.tsx')
  const SELF = read('CloudCreditsLeft.tsx')

  it('in the action row under the field, which Chat, Agent and Code share', () => {
    const row = INPUT.indexOf('data-testid="composer-cloud-state"')
    const credits = INPUT.indexOf('<CloudCreditsLeft />')
    const spacer = INPUT.indexOf('<div className="flex-1 min-w-0" />')
    expect(row).toBeGreaterThan(-1)
    expect(credits).toBeGreaterThan(row)
    expect(credits).toBeLessThan(spacer)
    expect(VIEW).toContain('<ChatInput')
    expect(CODEX).toContain('<ChatInput')
  })

  it('once only: not in the session strip as well', () => {
    expect(VIEW).not.toContain('CloudCreditsLeft')
    expect(CODEX).not.toContain('CloudCreditsLeft')
  })

  it('nothing above the field: it stands after the textarea, not before it', () => {
    expect(INPUT.indexOf('<CloudCreditsLeft />')).toBeGreaterThan(INPUT.indexOf('<textarea'))
  })

  it('one line, no frame, no fill, no margin: it cannot make the row taller or wrap itself', () => {
    const root = SELF.slice(SELF.indexOf('return ('))
    expect(root).toMatch(/whitespace-nowrap/)
    expect(root).toMatch(/shrink-0/)
    expect(root).not.toMatch(/\bborder\b|\bbg-|\brounded|\bmb-\d|\bmt-\d|flex-col|\bpx-|\bpy-/)
  })
})
