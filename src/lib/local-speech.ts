// "Speak text" of the Create tab (W67): the words for the parts around the
// run in useCreate.speakText. Pocket TTS reads in the voice chosen in Voice;
// what it cannot do is said in one sentence with where to fix it.

import { languageLabel, type PocketMiss } from './read-aloud'

/** The two ways of the Sound tab: speech from the prompt, or sound for a
 *  silent clip (Add Sound). */
export type SoundWay = 'speech' | 'video'

/** The longest text "Speak text" turns into one voice track: about four
 *  minutes of speech. */
export const SPEECH_MAX_CHARS = 4000

/** The line under the Sound tab's field: whose voice, which languages, where
 *  the track goes. */
export const SPEECH_LANGUAGES_LINE = 'Spoken on this computer in the voice you chose in Voice. English, German, Spanish, Portuguese or Italian. The track lands in the gallery and is ready as a voice for Talking Character.'

/** Why the text was not spoken, and where to fix it. */
export function speechMissLine(miss: PocketMiss): string {
  switch (miss.kind) {
    case 'unsupported-language':
      return `Pocket TTS does not speak ${miss.code === 'other' ? 'this language' : languageLabel(miss.code)}. It speaks English, German, Spanish, Portuguese and Italian.`
    case 'not-installed':
      return 'The voice of Voice is not installed. Install it in Settings > Voice, then speak the text again.'
    case 'language-not-installed':
      return `${languageLabel(miss.language)} is not installed for Pocket TTS. Install it in Settings > Voice, then speak the text again.`
    case 'session':
      return 'A Voice session is using the voice. End it, then speak the text again.'
    case 'unsupported-machine':
      return miss.reason
    case 'failed':
      return `Pocket TTS failed (${miss.detail || 'no detail'}).`
  }
}

/** The name the voice track carries in the Voice line: its first words. */
export function speechFileName(text: string): string {
  const words = text.trim().replace(/\s+/g, ' ').slice(0, 32).trim()
  return `${words || 'Speech'}${text.trim().length > 32 ? '…' : ''}.wav`
}
