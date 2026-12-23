/**
 * GH #288: a component's source with its translated text read back in English.
 *
 * Many tests read a component's source and look for a label there
 * (`aria-label="Send message"`). Since the label lives once, in i18n/en.ts,
 * the source says `aria-label={tr('chat.send')}`. This puts the English text
 * back where the key stands, so such a test still checks the same label at the
 * same place. A key that en.ts does not know stays as it is, and the test that
 * looks for its text fails as it should.
 *
 *   attr={tr('key')}   ->  attr="English"
 *   {tr('key')}        ->  English          (a JSX child)
 *   tr('key')          ->  'English'        (an expression)
 *   'key'              ->  'English'        (a key kept in data, `label: 'nav.chat'`)
 *
 * `t` and `tr` are the names the app uses for the translator. A call with
 * slots (`tr('key', { name })`) is left alone: its text is not the same
 * string at every call.
 */
import { readFileSync } from 'node:fs'
import { en, type MessageKey } from '../i18n/en'

const CALL = String.raw`\b(?:tr|t|translateNow)\('([\w.]+)'\)`

function english(key: string): string | null {
  return Object.prototype.hasOwnProperty.call(en, key) ? en[key as MessageKey] : null
}

export function inlineEnglish(src: string): string {
  return src
    .replace(new RegExp(String.raw`=\{${CALL}\}`, 'g'), (whole, key: string) => {
      const text = english(key)
      return text === null ? whole : `="${text}"`
    })
    .replace(new RegExp(String.raw`\{${CALL}\}`, 'g'), (whole, key: string) => english(key) ?? whole)
    .replace(new RegExp(CALL, 'g'), (whole, key: string) => {
      const text = english(key)
      return text === null ? whole : `'${text}'`
    })
    // Not the key of a call with slots: that one stays a call.
    .replace(/(?<!\b(?:tr|t|translateNow)\()'(\w+\.[\w.]+)'/g, (whole, key: string) => {
      const text = english(key)
      return text === null ? whole : `'${text}'`
    })
}

/** `readFileSync(path, 'utf8')`, with the translated text in English. */
export function readEnglishSource(path: string): string {
  return inlineEnglish(readFileSync(path, 'utf8'))
}
