/**
 * GH #342: Cmd+, did not open the settings on a Mac, the key every Mac app
 * uses for them. Cmd+, on a Mac, Ctrl+, on Windows and Linux, the settings
 * view in this window.
 *
 * Run: npx vitest run src/hooks/__tests__/cmd-comma-opens-settings.test.ts
 */
import { describe, it, expect } from 'vitest'
import { SHORTCUT_ACTIONS, shortcutCommandFor, shortcutKeys } from '../useKeyboardShortcuts'
import { useUIStore } from '../../stores/uiStore'

const chord = (key: string, mods: { ctrl?: boolean; meta?: boolean; shift?: boolean } = {}) => ({
  key,
  ctrlKey: mods.ctrl ?? false,
  metaKey: mods.meta ?? false,
  shiftKey: mods.shift ?? false,
})
const MAC = true
const WIN = false

describe('Cmd+, opens the settings', () => {
  it('Cmd+, on a Mac, also from the chat field', () => {
    expect(shortcutCommandFor(chord(',', { meta: true }), true, MAC)).toBe('open-settings')
    expect(shortcutCommandFor(chord(',', { meta: true }), false, MAC)).toBe('open-settings')
  })

  it('Ctrl+, on Windows and Linux', () => {
    expect(shortcutCommandFor(chord(',', { ctrl: true }), true, WIN)).toBe('open-settings')
    expect(shortcutCommandFor(chord(',', { ctrl: true }), false, WIN)).toBe('open-settings')
  })

  it('a plain comma is still typed, and Ctrl+, in a Mac text field stays with the field', () => {
    expect(shortcutCommandFor(chord(','), true, MAC)).toBeNull()
    expect(shortcutCommandFor(chord(','), true, WIN)).toBeNull()
    expect(shortcutCommandFor(chord(',', { ctrl: true }), true, MAC)).toBeNull()
  })

  it('opens the settings view of this window', () => {
    useUIStore.getState().setView('chat')
    SHORTCUT_ACTIONS['open-settings']()
    expect(useUIStore.getState().currentView).toBe('settings')
  })

  it('is labelled the way the keyboard names it', () => {
    expect(shortcutKeys('open-settings', MAC)).toBe('⌘,')
    expect(shortcutKeys('open-settings', WIN)).toBe('Ctrl+,')
  })
})
