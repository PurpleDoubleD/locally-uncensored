import { describe, it, expect } from 'vitest'
import { speechFileName, speechMissLine } from '../local-speech'

describe('Speak text in Create (W67)', () => {
  it('says why nothing was spoken, and where to fix it', () => {
    expect(speechMissLine({ kind: 'not-installed' })).toBe('The voice of Voice is not installed. Install it in Settings > Voice, then speak the text again.')
    expect(speechMissLine({ kind: 'language-not-installed', language: 'german' })).toContain('German is not installed for Pocket TTS. Install it in Settings > Voice')
    expect(speechMissLine({ kind: 'unsupported-language', code: 'fr' })).toContain('does not speak French')
    expect(speechMissLine({ kind: 'unsupported-language', code: 'other' })).toContain('does not speak this language')
    expect(speechMissLine({ kind: 'session' })).toContain('End it')
    expect(speechMissLine({ kind: 'failed', detail: 'HTTP 500' })).toBe('Pocket TTS failed (HTTP 500).')
  })

  it('the voice track is named after its first words', () => {
    expect(speechFileName('Hello there')).toBe('Hello there.wav')
    expect(speechFileName('  a   b ')).toBe('a b.wav')
    expect(speechFileName('x'.repeat(50))).toBe(`${'x'.repeat(32)}….wav`)
    expect(speechFileName('')).toBe('Speech.wav')
  })
})
