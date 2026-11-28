/**
 * Read-aloud in the voice of Voice (3.1.4).
 *
 * The Read aloud button of a chat answer speaks through Kyutai Pocket TTS, the
 * speech model of the voice loop, in the voice chosen in Voice. This file is
 * the part that decides, without touching anything:
 *
 *   - which language a text is in, as far as Pocket TTS cares,
 *   - how an answer is cut into pieces, so the first sentence sounds quickly
 *     and Stop drops what is not spoken yet,
 *   - who reads when Pocket TTS cannot: Piper, then the system voice, and the
 *     one sentence that says so.
 */

import markerWords from './read-aloud-markers.json'

/** ISO 639-1 codes Pocket TTS has a speech model for, to its language name. */
export const POCKET_LANGUAGES: Record<string, string> = {
  en: 'english',
  de: 'german',
  es: 'spanish',
  pt: 'portuguese',
  it: 'italian',
}

const LANGUAGE_LABEL: Record<string, string> = {
  english: 'English',
  german: 'German',
  spanish: 'Spanish',
  portuguese: 'Portuguese',
  italian: 'Italian',
  fr: 'French',
}

export function languageLabel(name: string): string {
  return LANGUAGE_LABEL[name] ?? name.charAt(0).toUpperCase() + name.slice(1)
}

// Short, frequent words that are typical of one language and rare in the
// others. Counting them is enough to tell a chat answer's language: it is
// prose of a few sentences at least.
// The word lists are data in their own file: they hold words of other
// languages on purpose, which is not text of the interface.
const MARKERS: Record<string, string[]> = markerWords

/**
 * The language of `text` as a two-letter code, 'other' for a text in none of
 * the languages above (Japanese, Russian, ...), and 'en' for text too short to
 * tell, since that is what Pocket TTS and Piper read by default.
 */
export function detectSpeechLanguage(text: string): string {
  const sample = text.slice(0, 4000)
  const letters = sample.match(/\p{L}/gu) ?? []
  if (letters.length === 0) return 'en'
  const latin = letters.filter((c) => /[A-Za-zÀ-ÖØ-öø-ÿ]/.test(c)).length
  if (latin / letters.length < 0.6) return 'other'
  const words = sample.toLowerCase().match(/[\p{L}']+/gu) ?? []
  if (words.length < 3) return 'en'
  const score: Record<string, number> = {}
  for (const code of Object.keys(MARKERS)) score[code] = 0
  const sets = Object.fromEntries(Object.entries(MARKERS).map(([code, list]) => [code, new Set(list)]))
  for (const word of words) {
    for (const code of Object.keys(sets)) if (sets[code].has(word)) score[code]++
  }
  // Letters only one language writes settle close calls.
  if (/[äöüß]/i.test(sample)) score.de += 2
  if (/[ñ¿¡]/i.test(sample)) score.es += 2
  if (/[ãõç]/i.test(sample)) score.pt += 2
  if (/[àèìòù]/i.test(sample) && !/[ç]/i.test(sample)) score.it += 1
  if (/[êëîïûœç]/i.test(sample)) score.fr += 1
  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1])
  const [best, bestScore] = ranked[0]
  if (bestScore === 0) return 'en'
  // A tie with English stays English.
  return bestScore > score.en ? best : 'en'
}

/** The Pocket TTS language for a code, or null when it has none. */
export function pocketLanguageFor(code: string): string | null {
  return POCKET_LANGUAGES[code] ?? null
}

/**
 * The text as it is spoken: code blocks, links, tables and Markdown marks
 * are written for the eye. A code block is left out, a link keeps its words.
 */
export function speakableText(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*\|?[-:| ]{3,}\|?\s*$/gm, ' ')
    .replace(/\|/g, ', ')
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim()
}

/** The longest piece the voice engine takes (MAX_SPEAK_CHARS in server.py is 1200). */
export const PIECE_MAX = 600
/** Later pieces gather sentences up to about this length: fewer requests, no gap. */
const PIECE_TARGET = 280
/** A first sentence shorter than this takes the next one along. */
const FIRST_MIN = 24

function cutLong(sentence: string, max: number): string[] {
  if (sentence.length <= max) return [sentence]
  const out: string[] = []
  let rest = sentence
  while (rest.length > max) {
    let at = rest.lastIndexOf(', ', max)
    if (at < max * 0.4) at = rest.lastIndexOf(' ', max)
    if (at < max * 0.4) at = max
    out.push(rest.slice(0, at + 1).trim())
    rest = rest.slice(at + 1)
  }
  if (rest.trim()) out.push(rest.trim())
  return out
}

/**
 * An answer cut for reading: the first piece is the first sentence alone, so
 * it is ready after a moment; the rest are a few sentences each, made while
 * the piece before plays.
 */
export function speechPieces(text: string): string[] {
  const clean = speakableText(text)
  if (!clean) return []
  const sentences = clean
    .split(/(?<=[.!?…:;])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => /[\p{L}\p{N}]/u.test(s))
    .flatMap((s) => cutLong(s, PIECE_MAX))
  const pieces: string[] = []
  let current = ''
  for (const sentence of sentences) {
    const first = pieces.length === 0
    const limit = first ? FIRST_MIN : PIECE_TARGET
    if (!current) {
      current = sentence
    } else if ((first && current.length < limit) || (!first && current.length + sentence.length + 1 <= PIECE_TARGET)) {
      current = `${current} ${sentence}`
    } else {
      pieces.push(current)
      current = sentence
    }
    if (first && current.length >= FIRST_MIN) {
      pieces.push(current)
      current = ''
    }
  }
  if (current) pieces.push(current)
  return pieces.flatMap((p) => cutLong(p, PIECE_MAX))
}

/** Who reads when Pocket TTS does not. */
export type ReadAloudFallback = 'piper' | 'system' | 'none'

/**
 * The order after Pocket TTS: Piper, then the system voice. LU's Piper voices
 * are English, so Piper reads only English text; anything else goes to the
 * system voice, which has voices for many languages.
 */
export function fallbackAfterPocket(opts: { language: string; piperReady: boolean; systemVoice: boolean }): ReadAloudFallback {
  if (opts.piperReady && opts.language === 'en') return 'piper'
  if (opts.systemVoice) return 'system'
  return 'none'
}

function readBy(next: ReadAloudFallback): string {
  if (next === 'piper') return 'Piper read it instead.'
  if (next === 'system') return 'The system voice read it instead.'
  return 'No other voice is available, so nothing was read.'
}

/** Why Pocket TTS did not read, in one short sentence with who did. */
export type PocketMiss =
  | { kind: 'unsupported-language'; code: string }
  | { kind: 'not-installed' }
  | { kind: 'language-not-installed'; language: string }
  | { kind: 'session' }
  | { kind: 'unsupported-machine'; reason: string }
  | { kind: 'failed'; detail: string }

export function pocketFallbackReason(miss: PocketMiss, next: ReadAloudFallback): string {
  const after = readBy(next)
  switch (miss.kind) {
    case 'unsupported-language':
      return `Pocket TTS does not speak ${miss.code === 'other' ? 'this language' : languageLabel(miss.code)}. ${after}`
    case 'not-installed':
      return `The voice of Voice is not installed. ${after}`
    case 'language-not-installed':
      return `${languageLabel(miss.language)} is not installed for Pocket TTS. ${after}`
    case 'session':
      return `A Voice session is using the voice. ${after}`
    case 'unsupported-machine':
      return `${miss.reason} ${after}`
    case 'failed':
      return `Pocket TTS failed (${miss.detail || 'no detail'}). ${after}`
  }
}
