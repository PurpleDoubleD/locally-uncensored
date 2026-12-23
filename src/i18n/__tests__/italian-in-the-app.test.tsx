// @vitest-environment jsdom
/**
 * GH #288: with Italian picked in Settings the translated parts speak Italian,
 * switch at once, and English stays the default without a look at the system.
 *
 * Run: npx vitest run src/i18n/__tests__/italian-in-the-app.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'

vi.mock('../../components/layout/DownloadBadge', () => ({ DownloadBadge: () => null }))
vi.mock('../../components/layout/UpdateBadge', () => ({ UpdateBadge: () => null }))
vi.mock('../../components/cloud/CloudSwitch', () => ({ CloudSwitch: () => null }))
vi.mock('../../hooks/useModels', () => ({
  useModels: () => ({
    pullModel: vi.fn().mockResolvedValue(undefined),
    isPullingModel: () => false,
    fetchModels: vi.fn().mockResolvedValue(undefined),
  }),
}))
vi.mock('../../api/ollama', () => ({
  loadModel: vi.fn().mockResolvedValue(undefined),
  checkModelCapability: vi.fn().mockResolvedValue({ ok: true }),
}))

import { getUiLanguage, setUiLanguage, t, translate } from '..'
import { bindUiLanguage } from '../bind-settings'
import { useSettingsStore } from '../../stores/settingsStore'
import { useUIStore } from '../../stores/uiStore'
import { DEFAULT_SETTINGS } from '../../lib/constants'
import { formatDate } from '../../lib/formatters'
import { composerPlaceholder } from '../../lib/enter-key'
import { ChatInput } from '../../components/chat/ChatInput'
import { Header } from '../../components/layout/Header'
import { ErrorBoundary } from '../../components/ui/ErrorBoundary'
import { sectionLabel } from '../../components/settings/settings-nav'
import { SettingsPage } from '../../components/settings/SettingsPage'

beforeEach(() => {
  useUIStore.setState({ currentView: 'chat' })
})

afterEach(() => {
  cleanup()
  setUiLanguage('en')
  useSettingsStore.getState().updateSettings({ language: 'en', appMode: 'local' })
  vi.restoreAllMocks()
})

describe('English is the default and is never guessed', () => {
  it('a new profile is English', () => {
    expect(DEFAULT_SETTINGS.language).toBe('en')
    expect(getUiLanguage()).toBe('en')
  })

  it('an Italian system does not switch the app', () => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('it-IT')
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['it-IT', 'it'])
    const unbind = bindUiLanguage()
    try {
      expect(getUiLanguage()).toBe('en')
      expect(document.documentElement.lang).toBe('en')
    } finally {
      unbind()
    }
  })

  it('an unknown stored value reads as English', () => {
    setUiLanguage('ru')
    expect(getUiLanguage()).toBe('en')
  })
})

describe('the setting reaches the text and <html lang>', () => {
  it('Italian in Settings: the app and <html lang> follow, and back', () => {
    const unbind = bindUiLanguage()
    try {
      act(() => useSettingsStore.getState().updateSettings({ language: 'it' }))
      expect(getUiLanguage()).toBe('it')
      expect(document.documentElement.lang).toBe('it')
      expect(t('nav.settings')).toBe('Impostazioni')
      act(() => useSettingsStore.getState().updateSettings({ language: 'en' }))
      expect(document.documentElement.lang).toBe('en')
      expect(t('nav.settings')).toBe('Settings')
    } finally {
      unbind()
    }
  })
})

describe('the picker sits in Settings, under Appearance', () => {
  it('Italiano switches the page at once, English switches it back', () => {
    localStorage.setItem('lu-settings-tab', 'general')
    const unbind = bindUiLanguage()
    try {
      render(<SettingsPage />)
      fireEvent.click(screen.getByRole('button', { name: 'Appearance' }))
      const italiano = screen.getByRole('radio', { name: 'Italiano' })
      expect(italiano.getAttribute('aria-checked')).toBe('false')
      act(() => { fireEvent.click(italiano) })
      expect(useSettingsStore.getState().settings.language).toBe('it')
      expect(document.documentElement.lang).toBe('it')
      expect(screen.getByRole('radio', { name: 'Italiano' }).getAttribute('aria-checked')).toBe('true')
      expect(screen.getByRole('button', { name: 'Aspetto' })).toBeTruthy()
      expect(screen.getByRole('radiogroup', { name: 'Lingua' })).toBeTruthy()
      expect(screen.getAllByText('Impostazioni').length).toBeGreaterThan(0)
      expect(screen.queryByRole('button', { name: 'Appearance' })).toBeNull()
      act(() => { fireEvent.click(screen.getByRole('radio', { name: 'English' })) })
      expect(screen.getByRole('button', { name: 'Appearance' })).toBeTruthy()
      expect(document.documentElement.lang).toBe('en')
    } finally {
      unbind()
    }
  })
})

describe('Italian in the translated parts', () => {
  it('chat input: field, placeholder and Send, and it switches while open', () => {
    act(() => setUiLanguage('it'))
    render(<ChatInput onSend={() => {}} onStop={() => {}} isGenerating={false} modelReady={() => true} />)
    const field = screen.getByRole('textbox', { name: 'Messaggio' }) as HTMLTextAreaElement
    expect(field.placeholder).toBe('Messaggio...')
    expect(screen.getByRole('button', { name: 'Invia messaggio' })).toBeTruthy()
    act(() => setUiLanguage('en'))
    expect(field.placeholder).toBe('Message...')
    expect(screen.getByRole('button', { name: 'Send message' })).toBeTruthy()
  })

  it('header: the main navigation', () => {
    act(() => setUiLanguage('it'))
    render(createElement(Header))
    expect(screen.getByRole('navigation', { name: 'Principale' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Impostazioni' }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('button', { name: 'Modelli' }).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
  })

  it('error card: what went wrong and Retry', () => {
    act(() => setUiLanguage('it'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const Boom = () => { throw new Error('boom') }
    render(<ErrorBoundary><Boom /></ErrorBoundary>)
    expect(screen.getByText('Qualcosa è andato storto')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Riprova' })).toBeTruthy()
  })

  it('sidebar dates, the Enter key hint and a settings heading', () => {
    setUiLanguage('it')
    expect(formatDate(Date.now() - 5 * 60_000)).toBe('5 min fa')
    expect(composerPlaceholder('newline', false)).toBe('Messaggio... (Ctrl+Invio per inviare)')
    expect(sectionLabel('Appearance', t)).toBe('Aspetto')
    expect(translate('en', 'section.appearance')).toBe('Appearance')
  })
})
