/**
 * English source strings. Keys are stable identifiers, not sentences: the
 * English text may change without touching call sites.
 *
 * Scope of this proof of concept: main navigation, the shortcuts dialog title
 * and the language selector itself. Later phases add the remaining surfaces.
 */
export const en: Record<string, string> = {
  'nav.chat': 'Chat',
  'nav.create': 'Create',
  'nav.voice': 'Voice',
  'nav.compare': 'Compare',
  'nav.benchmark': 'Benchmark',
  'nav.models': 'Models',
  'nav.settings': 'Settings',

  'shortcuts.title': 'Keyboard Shortcuts',

  'settings.language': 'Language',
  'settings.languageHelp': 'Language of the interface. Model answers keep the language you ask them in.',

  'language.en': 'English',
  'language.it': 'Italiano',
}
