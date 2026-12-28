import { t, type MessageKey, type Translate } from '../i18n'
import { en } from '../i18n/en'

/** What the system says in English (src-tauri, hooks/useRAG) and the panel
 *  shows. `__tests__/in-words.test.ts` holds them against their source. */
export const SAID: MessageKey[] = [
  'panel.docsNotSearched', 'panel.noEmbedBackend', 'panel.noTextInFile', 'panel.smallContext',
  'panel.sys.noFolder', 'panel.sys.manyTerminals', 'panel.sys.refused', 'panel.sys.driveRoot', 'panel.sys.homeRoot', 'panel.sys.systemRoot', 'panel.sys.notPicked',
  'panel.sys.noFile', 'panel.sys.notAFolder', 'panel.sys.tooLarge',
]

const matchers = SAID.map((key) => {
  const names: string[] = []
  const parts = en[key].split(/\{(\w+)\}/).map((part, i) => {
    if (i % 2 === 0) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    names.push(part)
    return '([\\s\\S]+)'
  })
  return { key, names, sentence: new RegExp(`^${parts.join('')}$`) }
})

/** A sentence of the system in the language of the app. One nobody knows, such
 *  as the reason of an operating system, stays as it came. */
export function inWords(text: string, tr: Translate = t): string {
  for (const { key, names, sentence } of matchers) {
    const hit = sentence.exec(text)
    if (hit) return tr(key, Object.fromEntries(names.map((name, i) => [name, hit[i + 1]])))
  }
  return text
}
