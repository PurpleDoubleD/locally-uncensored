/**
 * 3.1.4: read-aloud speaks in the voice of Voice (Kyutai Pocket TTS). The
 * pure part: the language of a text, the pieces it is read in, and who reads
 * when Pocket TTS cannot.
 *
 * Run: npx vitest run src/lib/__tests__/read-aloud-pocket.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  PIECE_MAX,
  detectSpeechLanguage,
  fallbackAfterPocket,
  pocketFallbackReason,
  pocketLanguageFor,
  speakableText,
  speechPieces,
} from '../read-aloud'

describe('the language of an answer', () => {
  it('tells the languages Pocket TTS speaks', () => {
    expect(detectSpeechLanguage('The model is ready and you can ask it what you want.')).toBe('en')
    expect(detectSpeechLanguage('Das ist eine gute Frage, und ich kann dir auch sagen, wie es geht.')).toBe('de')
    expect(detectSpeechLanguage('Es una buena pregunta y te puedo decir cómo se hace con el modelo.')).toBe('es')
    expect(detectSpeechLanguage('É uma boa pergunta e você não precisa de mais nada para isso.')).toBe('pt')
    expect(detectSpeechLanguage('È una buona domanda e non serve altro per questo, anche se è molto lunga.')).toBe('it')
  })

  it('says French and other scripts are not one of them', () => {
    expect(detectSpeechLanguage('C’est une bonne question et vous pouvez aussi le faire avec le modèle dans la page.')).toBe('fr')
    expect(detectSpeechLanguage('これは日本語の文章です。モデルの準備ができました。')).toBe('other')
    expect(pocketLanguageFor('fr')).toBeNull()
    expect(pocketLanguageFor('other')).toBeNull()
    expect(pocketLanguageFor('de')).toBe('german')
  })

  it('reads text too short to tell as English', () => {
    expect(detectSpeechLanguage('OK')).toBe('en')
    expect(detectSpeechLanguage('42')).toBe('en')
  })
})

describe('the pieces an answer is read in', () => {
  it('starts with the first sentence alone, so the first sound comes quickly', () => {
    const pieces = speechPieces('Here is the plan. ' + 'Each step takes a few minutes and needs nothing else. '.repeat(12))
    expect(pieces[0]).toBe('Here is the plan. Each step takes a few minutes and needs nothing else.')
    expect(pieces.length).toBeGreaterThan(2)
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(PIECE_MAX)
  })

  it('a long first sentence is the first piece on its own', () => {
    const first = 'This first sentence is already long enough to be read on its own without waiting.'
    expect(speechPieces(`${first} Second one. Third one.`)[0]).toBe(first)
  })

  it('cuts a sentence longer than a piece at a comma or a space', () => {
    const long = Array.from({ length: 80 }, (_, i) => `part ${i}`).join(', ') + '.'
    const pieces = speechPieces(long)
    expect(pieces.length).toBeGreaterThan(1)
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(PIECE_MAX)
    expect(pieces.join(' ').replace(/\s+/g, ' ')).toContain('part 79')
  })

  it('leaves out what is written for the eye', () => {
    const text = '## Steps\n\nRun **this** command:\n\n```bash\nrm -rf build\n```\n\nSee [the guide](https://example.org/guide) for `more`.'
    const spoken = speakableText(text)
    expect(spoken).not.toContain('rm -rf')
    expect(spoken).not.toContain('**')
    expect(spoken).not.toContain('https://')
    expect(spoken).toContain('the guide')
    expect(spoken).toContain('Run this command')
    expect(speechPieces('```js\nconst a = 1\n```')).toEqual([])
  })
})

describe('who reads when Pocket TTS cannot', () => {
  it('Piper for English, then the system voice', () => {
    expect(fallbackAfterPocket({ language: 'en', piperReady: true, systemVoice: true })).toBe('piper')
    expect(fallbackAfterPocket({ language: 'en', piperReady: false, systemVoice: true })).toBe('system')
    expect(fallbackAfterPocket({ language: 'en', piperReady: false, systemVoice: false })).toBe('none')
  })

  it('never Piper for another language: its voices are English', () => {
    expect(fallbackAfterPocket({ language: 'fr', piperReady: true, systemVoice: true })).toBe('system')
    expect(fallbackAfterPocket({ language: 'other', piperReady: true, systemVoice: false })).toBe('none')
  })

  it('says why in one sentence, with who read instead', () => {
    expect(pocketFallbackReason({ kind: 'unsupported-language', code: 'fr' }, 'system')).toBe(
      'Pocket TTS does not speak French. The system voice read it instead.',
    )
    expect(pocketFallbackReason({ kind: 'not-installed' }, 'piper')).toBe('The voice of Voice is not installed. Piper read it instead.')
    expect(pocketFallbackReason({ kind: 'language-not-installed', language: 'german' }, 'system')).toBe(
      'German is not installed for Pocket TTS. The system voice read it instead.',
    )
    expect(pocketFallbackReason({ kind: 'failed', detail: 'HTTP 500' }, 'none')).toBe(
      'Pocket TTS failed (HTTP 500). No other voice is available, so nothing was read.',
    )
    expect(pocketFallbackReason({ kind: 'session' }, 'system')).toContain('Voice session')
  })
})
