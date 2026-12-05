import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { en } from './en'
import { it } from './it'

export type Language = 'en' | 'it'

type Dict = Record<string, string>

const DICTS: Record<Language, Dict> = { en, it }
const STORAGE_KEY = 'lu.language'

function detectLanguage(): Language {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved === 'en' || saved === 'it') return saved
  } catch {
    // localStorage can throw in private mode; fall through to the browser language.
  }
  const nav = typeof navigator !== 'undefined' ? navigator.language : 'en'
  return nav.toLowerCase().startsWith('it') ? 'it' : 'en'
}

export interface I18nValue {
  language: Language
  setLanguage: (language: Language) => void
  /** Translate a key. Falls back to English, then to `fallback`, then to the key. */
  t: (key: string, fallback?: string) => string
}

const I18nContext = createContext<I18nValue | null>(null)

let activeLanguage: Language = detectLanguage()

/**
 * Translation for code that cannot use hooks (class components such as
 * ErrorBoundary, stores, non-React helpers). It follows the language the
 * provider last applied.
 */
export function translate(key: string, fallback?: string): string {
  return DICTS[activeLanguage][key] ?? en[key] ?? fallback ?? key
}

/**
 * Used when a component renders outside an `I18nProvider` (tests, isolated
 * previews). English is the source language, so this keeps the previous
 * behaviour instead of throwing.
 */
const FALLBACK: I18nValue = {
  language: 'en',
  setLanguage: () => {},
  t: (key: string, fallback?: string) => en[key] ?? fallback ?? key,
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [language, setLanguageState] = useState<Language>(detectLanguage)

  const setLanguage = useCallback((next: Language) => {
    setLanguageState(next)
    try {
      localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // Persisting the choice is best effort.
    }
  }, [])

  useEffect(() => {
    activeLanguage = language
    document.documentElement.lang = language
  }, [language])

  const t = useCallback(
    (key: string, fallback?: string) => DICTS[language][key] ?? en[key] ?? fallback ?? key,
    [language],
  )

  const value = useMemo(() => ({ language, setLanguage, t }), [language, setLanguage, t])

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nValue {
  return useContext(I18nContext) ?? FALLBACK
}
