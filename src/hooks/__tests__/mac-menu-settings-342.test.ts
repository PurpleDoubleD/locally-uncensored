// @vitest-environment jsdom
/**
 * GH #342: the Mac app menu has "Settings…" (Cmd+,) after "About", and a
 * click on it opens the settings view (src-tauri/src/app_menu.rs, the Rust
 * half, has its own tests for the menu).
 *
 * Run: npx vitest run src/hooks/__tests__/mac-menu-settings-342.test.ts
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const heard = vi.hoisted(() => ({ handlers: new Map<string, () => void>() }))
vi.mock('../../api/in-tauri', () => ({ isTauri: () => true }))
vi.mock('../../lib/device-kind', async (orig) => ({ ...(await orig<typeof import('../../lib/device-kind')>()), isMobile: () => false }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, fn: () => void) => { heard.handlers.set(name, fn); return () => heard.handlers.delete(name) },
}))

import { renderHook, waitFor } from '@testing-library/react'
import { useAppMenu, OPEN_SETTINGS_EVENT } from '../useAppMenu'
import { useUIStore } from '../../stores/uiStore'

const root = resolve(__dirname, '../../..')
const rust = readFileSync(resolve(root, 'src-tauri/src/app_menu.rs'), 'utf8')

beforeEach(() => heard.handlers.clear())

describe('Settings… in the Mac app menu', () => {
  it('the menu item says Settings…, has Cmd+, and the event the page hears', () => {
    expect(rust).toContain('pub(crate) const SETTINGS_LABEL: &str = "Settings…";')
    expect(rust).toContain('pub(crate) const SETTINGS_ACCELERATOR: &str = "CmdOrCtrl+,";')
    expect(rust).toContain(`pub(crate) const OPEN_SETTINGS_EVENT: &str = "${OPEN_SETTINGS_EVENT}";`)
  })

  it('only a Mac build sets the menu, so Windows, Linux and Android are untouched', () => {
    const lib = readFileSync(resolve(root, 'src-tauri/src/lib.rs'), 'utf8')
    expect(lib).toMatch(/#\[cfg\(target_os = "macos"\)\]\s*let builder = builder\s*\.menu\(app_menu::build\)/)
    expect(lib).toMatch(/#\[cfg\(any\(target_os = "macos", test\)\)\]\s*mod app_menu;/)
  })

  it('a click opens the settings view', async () => {
    useUIStore.getState().setView('chat')
    renderHook(() => useAppMenu())
    await waitFor(() => expect(heard.handlers.has(OPEN_SETTINGS_EVENT)).toBe(true))
    heard.handlers.get(OPEN_SETTINGS_EVENT)!()
    expect(useUIStore.getState().currentView).toBe('settings')
  })

  it('the app shell listens', () => {
    const shell = readFileSync(resolve(root, 'src/components/layout/AppShell.tsx'), 'utf8')
    expect(shell).toContain('useAppMenu()')
  })
})
