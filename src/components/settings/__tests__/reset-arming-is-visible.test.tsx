// @vitest-environment jsdom
/**
 * Resetting settings takes two clicks on ONE button (R9, 2026-08-30): the
 * first click says so in words, colour and weight, and disarms itself after
 * four seconds. Since 3.1.9 all resets stand together on Updates and help, so
 * one group's click must never confirm another group.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { armedScopeFor } from '../../../lib/reset-arming'
import { contrast } from '../../__tests__/wcag-contrast'
import { DEFAULT_SETTINGS } from '../../../lib/constants'
import { useSettingsStore } from '../../../stores/settingsStore'
import { useUIStore } from '../../../stores/uiStore'
import { SettingsPage } from '../SettingsPage'

Element.prototype.scrollIntoView = vi.fn()
const read = (rel: string) => readFileSync(join(__dirname, '../../..', rel), 'utf8')
const button = (name: string) => screen.getByRole('button', { name })
const settings = () => useSettingsStore.getState().settings

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })))
  useSettingsStore.getState().updateSettings({ temperature: 1.9, agentMaxToolCalls: 3 })
  useUIStore.getState().openSettingsAt({ page: 'help' })
  render(<SettingsPage />)
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('the reset of one group', () => {
  it('the first click only arms: other words, red, heavier, nothing reset', () => {
    fireEvent.click(button('Reset General to defaults'))
    const armed = button('Click again to reset General')
    expect(armed.className).toContain('text-red-600 dark:text-red-400 font-medium')
    expect(settings().temperature).toBe(1.9)
  })

  it('the second click resets that group and leaves the others', () => {
    fireEvent.click(button('Reset General to defaults'))
    fireEvent.click(button('Click again to reset General'))
    expect(settings().temperature).toBe(DEFAULT_SETTINGS.temperature)
    expect(settings().agentMaxToolCalls).toBe(3)
    expect(screen.getByText(/General/, { selector: '[role="status"]' })).toBeTruthy()
  })

  it('a click armed on General never confirms Agent', () => {
    fireEvent.click(button('Reset General to defaults'))
    fireEvent.click(button('Reset Agent to defaults'))
    expect(settings().agentMaxToolCalls).toBe(3)
    expect(button('Reset General to defaults')).toBeTruthy()
    expect(button('Click again to reset Agent')).toBeTruthy()
  })

  it('it disarms itself after four seconds', () => {
    fireEvent.click(button('Reset General to defaults'))
    act(() => { vi.advanceTimersByTime(4100) })
    expect(screen.queryByRole('button', { name: 'Click again to reset General' })).toBeNull()
  })

  it('every group of the rail has its reset', () => {
    for (const g of ['General', 'Models', 'Agent', 'Voice', 'Remote']) expect(button(`Reset ${g} to defaults`)).toBeTruthy()
  })
})

describe('Reset all settings', () => {
  it('looks more dangerous than the group resets, and needs two clicks too', () => {
    const all = button('Reset all settings')
    expect(all.className).toContain('border-red-600 text-red-600')
    expect(button('Reset General to defaults').className).not.toContain('red')
    fireEvent.click(all)
    expect(settings().temperature).toBe(1.9)
    const armed = button('Click again to reset everything')
    expect(armed.className).toContain('bg-red-600')
    fireEvent.click(armed)
    expect(settings().temperature).toBe(DEFAULT_SETTINGS.temperature)
    expect(settings().agentMaxToolCalls).toBe(DEFAULT_SETTINGS.agentMaxToolCalls)
  })

  it('its red is readable in both modes (Tailwind 4 red-600 and red-400 on the page)', () => {
    expect(contrast('#e7000b', '#ffffff')).toBeGreaterThanOrEqual(4.5)
    expect(contrast('#ff6467', '#1e1e1e')).toBeGreaterThanOrEqual(4.5)
    expect(contrast('#ffffff', '#e7000b')).toBeGreaterThanOrEqual(4.5)
  })
})

describe('the rule behind it', () => {
  it('an arm is only live on the group it was made on', () => {
    expect(armedScopeFor({ scope: 'section', tab: 'general' }, 'general')).toBe('section')
    expect(armedScopeFor({ scope: 'section', tab: 'general' }, 'agent')).toBeNull()
    expect(armedScopeFor(null, 'general')).toBeNull()
  })

  it('the Cloud switch arms the same way, and neither opens a dialog', () => {
    const cloudSwitch = read('components/cloud/CloudSwitch.tsx')
    expect(cloudSwitch).toMatch(/setArmed\(true\)/)
    expect(cloudSwitch).not.toMatch(/window\.confirm/)
    expect(read('components/settings/SettingsPage.tsx')).not.toMatch(/window\.confirm\(/)
  })

  it('the Models reset hands the slot back to the engine', () => {
    expect(read('lib/run-settings-reset.ts')).toContain("if (tab === 'backends') useProviderStore.getState().resetProvidersToDefaults()")
  })
})
