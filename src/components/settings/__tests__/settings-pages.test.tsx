// @vitest-environment jsdom
/**
 * The settings as pages (3.1.9): one page per topic, nothing folded, every
 * setting reachable from the rail and from the search. Rendered for real, on
 * both kinds of computer, in Local and in Cloud mode.
 */
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'

const host = vi.hoisted(() => ({ mac: false }))
vi.mock('../../../api/mlx-image', async (orig) => ({ ...(await orig<object>()), isMlxImageHost: () => host.mac }))
// Without an account the app leaves Cloud mode by itself; here the mode is given.
vi.mock('../../../hooks/useCloudAuth', async (orig) => ({
  ...(await orig<object>()),
  useCloudAuth: () => ({ status: 'signed-out', user: null, login: vi.fn(), signup: vi.fn(), logout: vi.fn(), refresh: vi.fn() }),
}))

import { SettingsPage, storedPage } from '../SettingsPage'
import { SETTINGS_GROUPS, SETTINGS_PAGE_IDS, pagesOf, sectionAnchorId, sectionsFor, type SettingsPageId, type SettingsSectionFlags } from '../settings-nav'
import { searchSettings } from '../settings-search'
import { SETTINGS_INDEX } from '../settings-search-index'
import { FEATURE_FLAGS } from '../../../lib/constants'
import { useSettingsStore } from '../../../stores/settingsStore'
import { useProviderStore } from '../../../stores/providerStore'
import { useUIStore } from '../../../stores/uiStore'

Element.prototype.scrollIntoView = vi.fn()

const HOSTS = [
  { name: 'Windows or Linux, Local', mac: false, cloud: false },
  { name: 'Windows or Linux, Cloud', mac: false, cloud: true },
  { name: 'Mac, Local', mac: true, cloud: false },
  { name: 'Mac, Cloud', mac: true, cloud: true },
]

function flagsFor(h: { mac: boolean; cloud: boolean }): SettingsSectionFlags {
  const slot = useProviderStore.getState().providers.openai
  return {
    gpuPicker: !h.mac, comfyui: !h.mac, local: !h.cloud, desktop: false,
    builtinExpert: !!slot?.enabled && slot?.managed === true,
    agentMode: FEATURE_FLAGS.AGENT_MODE, agentWorkflows: FEATURE_FLAGS.AGENT_WORKFLOWS,
  }
}

function open(page: SettingsPageId, h: { mac: boolean; cloud: boolean }) {
  host.mac = h.mac
  useSettingsStore.getState().updateSettings({ appMode: h.cloud ? 'cloud' : 'local' })
  useUIStore.getState().openSettingsAt({ page })
  return render(<SettingsPage />)
}
/** The text of an element with a gap between its parts, as it is read. */
function texts(el: Element): string {
  const out: string[] = []
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  while (walk.nextNode()) out.push(walk.currentNode.textContent ?? '')
  return out.join(' ')
}
const shown = () => screen.getByTestId('settings-page')

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe.each(HOSTS)('$name', (h) => {
  it('every page renders exactly the sections the list names, in that order', async () => {
    for (const page of SETTINGS_PAGE_IDS) {
      const want = sectionsFor(page, flagsFor(h))
      if (want.length === 0) continue
      open(page, h)
      await act(async () => {})
      expect(shown().dataset.page, page).toBe(page)
      expect([...shown().querySelectorAll('section[id^="set-"]')].map((s) => s.id), page).toEqual(want.map(sectionAnchorId))
      cleanup()
    }
  })

  it('the search finds every setting a page shows, by its name and by every longer word of its description', async () => {
    const missed: string[] = []
    for (const page of SETTINGS_PAGE_IDS) {
      if (sectionsFor(page, flagsFor(h)).length === 0) continue
      open(page, h)
      await act(async () => {})
      for (const more of shown().querySelectorAll<HTMLElement>('[data-settings-more]')) fireEvent.click(more)
      await act(async () => {})
      const found = (q: string) => searchSettings(q, flagsFor(h)).some((hit) => hit.page === page)
      for (const row of shown().querySelectorAll('.set-row, .set-block')) {
        const label = row.querySelector('.t-body')?.textContent?.trim()
        if (label && !found(label)) missed.push(`${page}: name "${label}"`)
        for (const hint of row.querySelectorAll('.t-micro')) {
          const words = texts(hint).match(/[A-Za-z]{6,}/g) ?? []
          for (const w of new Set(words)) if (!found(w)) missed.push(`${page}: "${label}" word "${w}"`)
        }
      }
      cleanup()
    }
    expect([...new Set(missed)].join('\n')).toBe('')
  })

  it('no two sections share an anchor, and each anchor is a plain fragment', () => {
    const ids = SETTINGS_PAGE_IDS.flatMap((p) => sectionsFor(p, flagsFor(h))).map(sectionAnchorId)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^set-[a-z0-9]+(-[a-z0-9]+)*$/)
  })
})

describe('the rail', () => {
  it('shows every page as a button, no fold, and the account at its foot', () => {
    open('appearance', HOSTS[0])
    const rail = screen.getByRole('navigation')
    const want = SETTINGS_GROUPS.flatMap((g) => pagesOf(g.id, flagsFor(HOSTS[0])))
    expect([...rail.querySelectorAll<HTMLElement>('[data-settings-page]')].map((b) => b.dataset.settingsPage)).toEqual(want)
    expect(rail.querySelector('[aria-expanded]')).toBeNull()
    expect(rail.contains(screen.getAllByTestId('account-strip')[0])).toBe(false)
  })

  it('one click opens a page, marks it, and shows only that page', () => {
    open('appearance', HOSTS[0])
    const rail = screen.getByRole('navigation')
    fireEvent.click(within(rail).getByRole('button', { name: 'Storage' }))
    expect(shown().dataset.page).toBe('storage')
    expect(rail.querySelectorAll('[aria-current="page"]')).toHaveLength(1)
    expect(document.getElementById('set-appearance')).toBeNull()
  })

  it('the narrow list offers the same pages and the account', () => {
    open('appearance', HOSTS[0])
    const select = screen.getByTestId('settings-page-select') as HTMLSelectElement
    expect([...select.options].map((o) => o.value)).toEqual(['account', ...SETTINGS_GROUPS.flatMap((g) => pagesOf(g.id, flagsFor(HOSTS[0])))])
    fireEvent.change(select, { target: { value: 'memory' } })
    expect(shown().dataset.page).toBe('memory')
  })

  it('a page that goes away in Cloud mode hands over to one that is there', () => {
    open('voice-calls', HOSTS[1])
    expect(shown().dataset.page).toBe('dictation')
  })

  it('what an older version remembered still opens something sensible', () => {
    expect(storedPage('general')).toBe('appearance')
    expect(storedPage('backends')).toBe('providers')
    expect(storedPage('agent')).toBe('permissions')
    expect(storedPage('voice-remote')).toBe('dictation')
    expect(storedPage(null)).toBe('appearance')
    expect(storedPage('nonsense')).toBe('appearance')
  })
})

describe('a link into the settings', () => {
  const marked = () => document.querySelector('.set-hit')
  // Whatever stands under the same anchor after the settings are gone.
  const leaveSomethingBehind = (id: string) => {
    const el = document.createElement('div')
    el.id = id
    document.body.append(el)
    return el
  }
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers(); document.body.replaceChildren() })

  const openAt = (strict = false) => {
    host.mac = false
    useSettingsStore.getState().updateSettings({ appMode: 'local' })
    const section = sectionsFor('storage', flagsFor(HOSTS[0]))[0]
    useUIStore.getState().openSettingsAt({ page: 'storage', section })
    const view = render(strict ? <StrictMode><SettingsPage /></StrictMode> : <SettingsPage />)
    return { ...view, id: sectionAnchorId(section) }
  }

  it.each([false, true])('marks its section for a moment (StrictMode: %s)', (strict) => {
    const { id } = openAt(strict)
    act(() => { vi.advanceTimersByTime(100) })
    expect(marked()?.id).toBe(id)
    act(() => { vi.advanceTimersByTime(2000) })
    expect(marked()).toBeNull()
  })

  it('closing the page ends the wait: nothing is marked afterwards', () => {
    const { id, unmount } = openAt()
    unmount()
    const other = leaveSomethingBehind(id)
    act(() => { vi.advanceTimersByTime(100) })
    expect(other.className).toBe('')
  })

  it('the same for a link that comes while the page is open', () => {
    const { unmount } = openAt()
    act(() => { vi.advanceTimersByTime(5000) })
    const section = sectionsFor('memory', flagsFor(HOSTS[0]))[0]
    act(() => { useUIStore.getState().openSettingsAt({ page: 'memory', section }) })
    unmount()
    const other = leaveSomethingBehind(sectionAnchorId(section))
    act(() => { vi.advanceTimersByTime(100) })
    expect(other.className).toBe('')
  })
})

describe('the search box', () => {
  const type = (q: string) => fireEvent.change(screen.getAllByRole('searchbox')[0], { target: { value: q } })

  it('lists what it finds and a click opens the page', () => {
    open('appearance', HOSTS[0])
    type('halted')
    const list = screen.getByTestId('settings-search-results')
    fireEvent.click(within(list).getByRole('button', { name: /Loop guard/ }))
    expect(shown().dataset.page).toBe('limits')
    expect(screen.queryByTestId('settings-search-results')).toBeNull()
  })

  it('says so when nothing fits', () => {
    open('appearance', HOSTS[0])
    type('zzzzqq')
    expect(shown().textContent).toContain('zzzzqq')
    expect(screen.queryByTestId('settings-search-results')).toBeNull()
  })

  it('names nothing that is not on this computer', () => {
    expect(searchSettings('node packs', flagsFor(HOSTS[2])).some((r) => r.section === 'ComfyUI node packs')).toBe(false)
    expect(searchSettings('voice calls', flagsFor(HOSTS[1])).some((r) => r.page === 'voice-calls')).toBe(false)
  })

  it('every entry of the index stands under a section that exists somewhere', () => {
    const all = new Set([true, false].flatMap((on) => SETTINGS_PAGE_IDS.flatMap((p) =>
      sectionsFor(p, { gpuPicker: on, comfyui: on, builtinExpert: true, agentMode: true, agentWorkflows: true, local: true, desktop: true }).map((s) => `${p}/${s}`))))
    expect(SETTINGS_INDEX.filter((e) => !all.has(`${e.page}/${e.section}`))).toEqual([])
  })
})
