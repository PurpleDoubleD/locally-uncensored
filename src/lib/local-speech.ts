// "Speak text" of the Create tab (W67): the words for the parts around the
// run in useCreate.speakText. Pocket TTS reads in the voice chosen in Voice;
// what it cannot do is said in one sentence with where to fix it.

import { languageLabel, type PocketMiss } from './read-aloud'
import { isTauri } from '../api/in-tauri'
import { isMobile } from './device-kind'

/** The ways of the Sound tab: speech from the prompt, sound for a silent
 *  clip (Add Sound), or a recording cut down to what the user asked for
 *  (Edit Audio, GitHub #308). */
export type SoundWay = 'speech' | 'video' | 'edit'

/** Edit Audio runs in the desktop app on every system (commands/audio_edit.rs). */
export function audioEditOffered(): boolean {
  return isTauri() && !isMobile()
}

/**
 * Speech in Create is not part of 3.1.4 (David, 28.11.2026: not fitting, not
 * to go in). The code stays and this is its one switch: with it off the
 * Sound tab offers no Speech, runs none and asks for no voice download.
 * Reading aloud in the chat, Voice mode and dictation do not pass here.
 */
export const CREATE_SPEECH: boolean = false

/** The ways the Sound tab has on this computer, in the order it shows them.
 *  Add Sound runs on the Mac's own video engine. None means no Sound tab. */
export function soundWays(mac: boolean, speech: boolean = CREATE_SPEECH, edit: boolean = audioEditOffered()): SoundWay[] {
  return [...(speech ? ['speech' as const] : []), ...(mac ? ['video' as const] : []), ...(edit ? ['edit' as const] : [])]
}

/** The way that is showing: the stored one where this computer has it, else
 *  the first it has, else none. */
export function soundWayShown(stored: SoundWay, mac: boolean, speech: boolean = CREATE_SPEECH, edit: boolean = audioEditOffered()): SoundWay | null {
  const ways = soundWays(mac, speech, edit)
  return ways.includes(stored) ? stored : (ways[0] ?? null)
}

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
