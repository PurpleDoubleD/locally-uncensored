/**
 * Nebenbefund 3 of the R8 re-measure (2026-08-30, Windows box, installed
 * build). The ComfyUI-is-down hint in the Model Manager reads:
 *
 *   "Open Settings, go to Models, and press Start under ComfyUI
 *    (Image & Video), then come back."
 *
 * Every station of that route exists, and the last one was hidden: the Start
 * button sits inside a collapsed section, so it only appears after a click on
 * the section header that the hint never mentions. Measured on both routes,
 * through the "Open Settings" button and through normal Settings navigation.
 *
 * The button is the fix, not the sentence: it already knew the tab, now it
 * carries the section as well. These hold that route from end to end.
 *
 * Run: npx vitest run src/components/models/__tests__/settings-deeplink-comfyui.test.ts
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { useUIStore } from '../../../stores/uiStore'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../../..')
const read = (rel: string) => readFileSync(resolve(repo, rel), 'utf8')

describe('uiStore settings deep link', () => {
  beforeEach(() => {
    useUIStore.setState({ currentView: 'models', sidebarOpen: true, settingsFocus: null })
  })

  it('openSettingsAt lands on Settings and says which section to show', () => {
    useUIStore.getState().openSettingsAt({ page: 'media', section: 'ComfyUI (Image & Video)' })
    const s = useUIStore.getState()
    expect(s.currentView).toBe('settings')
    expect(s.settingsFocus).toEqual({ page: 'media', section: 'ComfyUI (Image & Video)' })
  })

  it('a tab without a section is still a valid landing', () => {
    useUIStore.getState().openSettingsAt({ page: 'permissions' })
    expect(useUIStore.getState().settingsFocus).toEqual({ page: 'permissions' })
  })

  it('plain navigation afterwards drops the focus instead of firing it late', () => {
    useUIStore.getState().openSettingsAt({ page: 'media', section: 'ComfyUI (Image & Video)' })
    useUIStore.getState().setView('chat')
    expect(useUIStore.getState().settingsFocus).toBeNull()
  })

  it('clearSettingsFocus is what SettingsPage uses to consume it', () => {
    useUIStore.getState().openSettingsAt({ page: 'media', section: 'ComfyUI (Image & Video)' })
    useUIStore.getState().clearSettingsFocus()
    expect(useUIStore.getState().settingsFocus).toBeNull()
    // Consuming the focus must not bounce the user off the page.
    expect(useUIStore.getState().currentView).toBe('settings')
  })

  it('the focus is never persisted, it describes one navigation', () => {
    const uiStore = read('src/stores/uiStore.ts')
    const partialize = uiStore.slice(uiStore.indexOf('partialize:'))
    expect(partialize).not.toMatch(/settingsFocus/)
  })
})

it('Open Settings in the Model Manager asks for the ComfyUI section', () => {
  const modelManager = read('src/components/models/ModelManager.tsx')
  expect(modelManager).toContain("openSettingsAt({ page: 'media', section: 'ComfyUI (Image & Video)' })")
  // What the page does with it: settings-pages.test.tsx.
  expect(modelManager).not.toMatch(/onClick=\{\(\) => setView\('settings'\)\}/)
})
