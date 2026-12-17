/**
 * The app's own text in the language picked in Settings (GH #288).
 *
 * English lives once, in `en.ts`. Every key there is a type, so `t('nav.chatt')`
 * does not compile. Another language has to carry every key of `en.ts` and no
 * other (`it.ts`, held by the compiler and by `__tests__/dictionaries.test.ts`).
 * Text that has no key yet is plain English in its component, which is the
 * fallback for every language.
 *
 * The language is a setting (`settings.language`), never guessed from the
 * system. This module holds no store: the main window binds the setting to it
 * once (`bind-settings.ts`), so a component rendered on its own, in a test or
 * in the onboarding window, is English.
 */
import { useSyncExternalStore } from 'react'
import { en, type MessageKey } from './en'
import { it } from './it'
import { DEFAULT_UI_LANGUAGE, uiLanguage, type UiLanguage } from './languages'

export type { MessageKey } from './en'
export { UI_LANGUAGES, UI_LANGUAGE_NAMES, DEFAULT_UI_LANGUAGE, uiLanguage, type UiLanguage } from './languages'

/** Values for the `{name}` slots of a text. */
export type MessageVars = Readonly<Record<string, string | number>>

const DICTIONARIES: Record<UiLanguage, Readonly<Record<MessageKey, string>>> = { en, it }

let active: UiLanguage = DEFAULT_UI_LANGUAGE
const listeners = new Set<() => void>()

/** The language the app speaks right now. */
export function getUiLanguage(): UiLanguage {
  return active
}

/** Switch the language. Components that use `useT()` render again. */
export function setUiLanguage(next: unknown): void {
  const lang = uiLanguage(next)
  if (lang === active) return
  active = lang
  for (const l of listeners) l()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function fill(text: string, vars?: MessageVars): string {
  if (!vars) return text
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name]) : whole))
}

/** A text in a given language. */
export function translate(lang: UiLanguage, key: MessageKey, vars?: MessageVars): string {
  return fill(DICTIONARIES[lang][key] ?? en[key], vars)
}

/**
 * A text in the current language, for code outside a component (helpers,
 * class components). A component uses `useT()` so it renders again on a switch.
 */
export function t(key: MessageKey, vars?: MessageVars): string {
  return translate(active, key, vars)
}

export type Translate = (key: MessageKey, vars?: MessageVars) => string

/** `t` for a component: renders again when the language changes. */
export function useT(): Translate {
  const lang = useSyncExternalStore(subscribe, getUiLanguage, getUiLanguage)
  return (key, vars) => translate(lang, key, vars)
}
