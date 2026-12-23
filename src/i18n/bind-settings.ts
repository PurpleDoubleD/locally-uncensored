/**
 * Ties the language setting to the app's text and to `<html lang>` (GH #288).
 *
 * Called once by the main window, after the onboarding handover (main.tsx):
 * the settings store may only load from then on. A screen reader and the
 * spell check of a text field read `<html lang>`, so it follows the setting.
 */
import { useSettingsStore } from '../stores/settingsStore'
import { setUiLanguage, getUiLanguage } from './index'

let unbind: (() => void) | null = null

function apply(value: unknown): void {
  setUiLanguage(value)
  if (typeof document !== 'undefined') document.documentElement.lang = getUiLanguage()
}

export function bindUiLanguage(): () => void {
  if (unbind) return unbind
  apply(useSettingsStore.getState().settings.language)
  const stop = useSettingsStore.subscribe((state, prev) => {
    if (state.settings.language !== prev.settings.language) apply(state.settings.language)
  })
  unbind = () => {
    stop()
    unbind = null
  }
  return unbind
}
