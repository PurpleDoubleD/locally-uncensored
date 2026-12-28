/** The sentences of the system that the panel says in the language of the app. */
import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SAID, inWords } from '../in-words'
import { en } from '../../i18n/en'
import { setUiLanguage } from '../../i18n'
import { PLATFORM_TEXTS } from '../platform-text'
import { RETRIEVAL_FAILED_MESSAGE } from '../rag-prompt'
import { workspacePickRefusedMessage } from '../workspace-rejected'

afterEach(() => setUiLanguage('en'))
const src = (path: string) => readFileSync(resolve(__dirname, '../../..', path), 'utf8')

describe('what the system says', () => {
  it('is known word for word: a sentence changed at its source has to change here', () => {
    const rust = (src('src-tauri/src/commands/filesystem.rs') + src('src-tauri/src/commands/pty.rs') + src('src-tauri/src/agent_approval.rs')).replace(/\\\n\s*/g, '')
    for (const key of SAID.filter((k) => k.startsWith('panel.sys.'))) {
      const text = en[key]
      const refused = /^Not an allowed workspace folder \((.+)\): \{path\}$/.exec(text)
      expect(rust, key).toContain(refused ? refused[1] : text.replace(/\{\w+\}/g, '{}'))
    }
    expect(en['panel.docsNotSearched']).toBe(RETRIEVAL_FAILED_MESSAGE)
    expect(en['panel.noEmbedBackend']).toBe(PLATFORM_TEXTS.ragNoEmbedBackend.desktop)
    expect(en['panel.smallContext']).toBe(PLATFORM_TEXTS.ragContextSmall.desktop)
    expect(src('src/hooks/useRAG.ts')).toContain(en['panel.noTextInFile'])
  })
  it('reads the same in English and is said in the language of the app', () => {
    const said = ['This folder does not exist: /a/b', "Not an allowed workspace folder (only a folder you chose in LU's folder picker can be a workspace, pick it again to allow it): /a", RETRIEVAL_FAILED_MESSAGE, 'File is too large to preview: 12 bytes (limit 3)']
    for (const text of said) expect(inWords(text)).toBe(text)
    setUiLanguage('it')
    expect(inWords(said[0])).toBe('Questa cartella non esiste: /a/b')
    for (const text of said) expect(inWords(text)).not.toBe(text)
    expect(inWords('Permission denied (os error 13)')).toBe('Permission denied (os error 13)')
    expect(workspacePickRefusedMessage('Not an allowed workspace folder (system or credential directory): /etc')).not.toMatch(/allowed|directory/)
  })
})
