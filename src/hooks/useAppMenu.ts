// GH #342: "Settings…" (Cmd+,) in the Mac app menu (src-tauri/src/app_menu.rs).
// A click there arrives as `lu-open-settings`; it opens the settings view the
// same way Cmd+, does in the page (useKeyboardShortcuts).
import { useEffect } from 'react'
import { isTauri } from '../api/in-tauri'
import { isMobile } from '../lib/device-kind'
import { SHORTCUT_ACTIONS } from './useKeyboardShortcuts'

export const OPEN_SETTINGS_EVENT = 'lu-open-settings'

export function useAppMenu(): void {
  useEffect(() => {
    if (!isTauri() || isMobile()) return
    let alive = true
    let off: (() => void) | null = null
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const stop = await listen(OPEN_SETTINGS_EVENT, () => SHORTCUT_ACTIONS['open-settings']())
      if (alive) off = stop
      else stop()
    }).catch(() => {})
    return () => {
      alive = false
      off?.()
    }
  }, [])
}
