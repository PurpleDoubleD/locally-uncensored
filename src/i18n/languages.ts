/**
 * The languages of the app's own text (GH #288). English is the source and
 * the default; a new language is one entry here plus one dictionary file.
 *
 * No store and no React in this file: the Settings type imports it.
 */
export const UI_LANGUAGES = ['en', 'it'] as const

export type UiLanguage = (typeof UI_LANGUAGES)[number]

export const DEFAULT_UI_LANGUAGE: UiLanguage = 'en'

/** Each language in its own words, for the picker in Settings. */
export const UI_LANGUAGE_NAMES: Record<UiLanguage, string> = {
  en: 'English',
  it: 'Italiano',
}

/** A stored value as a language; anything else is English. Never read from the system. */
export function uiLanguage(value: unknown): UiLanguage {
  return (UI_LANGUAGES as readonly unknown[]).includes(value) ? (value as UiLanguage) : DEFAULT_UI_LANGUAGE
}
