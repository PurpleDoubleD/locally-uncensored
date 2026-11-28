// Read a chat answer aloud through Kyutai Pocket TTS, the speech model of
// the voice loop, in the voice chosen in Voice (3.1.4).
//
// The answer goes to POST /speak of the voice loop piece by piece
// (lib/read-aloud.ts cuts it). While one piece plays the next is made, so
// after the first sentence there is no wait. Stop aborts the request in
// flight and the playback, and nothing after it is asked for.

import { detailOf } from '../lib/error-text'
import { getVoiceLoopRequirements, getVoiceLoopStatus } from './voice-loop'
import { voiceSessionActive, withVoiceEngine } from './voice-session'
import { playNeuralAudio } from './voice'
import type { PocketMiss } from '../lib/read-aloud'
import { SPEECH_MAX_CHARS } from '../lib/local-speech'

/** Pocket TTS could not read; `miss` says why, for the fallback notice. */
export class PocketSpeechMiss extends Error {
  miss: PocketMiss
  /** Pieces heard before it failed; the next voice reads from there. */
  played = 0
  constructor(miss: PocketMiss) {
    super(miss.kind)
    this.miss = miss
  }
}

/** What reading needs before it can start, read from the app (cheap, no download). */
export type PocketReadiness =
  | { ready: true }
  | { ready: false; miss: PocketMiss; offer?: PocketOffer }

/** A download the user is asked about before anything is fetched. */
export type PocketOffer =
  | { kind: 'engine'; bytes: number }
  | { kind: 'language'; language: string; bytes: number }

/**
 * Whether Pocket TTS can read `language` now. Nothing is installed or
 * started here. When something is missing, `offer` names what to install and
 * how much it downloads.
 */
export async function pocketReadiness(language: string): Promise<PocketReadiness> {
  const status = await getVoiceLoopStatus()
  if (!status.supported) {
    return { ready: false, miss: { kind: 'unsupported-machine', reason: status.unsupportedReason || 'Voice does not run on this computer.' } }
  }
  if (!status.installed || status.installing) {
    const need = await getVoiceLoopRequirements().catch(() => null)
    return { ready: false, miss: { kind: 'not-installed' }, offer: { kind: 'engine', bytes: need?.downloadBytes ?? 0 } }
  }
  if (language !== 'english') {
    const need = await getVoiceLoopRequirements()
    const entry = need.languages.find((l) => l.name === language)
    if (!entry) return { ready: false, miss: { kind: 'language-not-installed', language } }
    if (!entry.installed) {
      return { ready: false, miss: { kind: 'language-not-installed', language }, offer: { kind: 'language', language, bytes: entry.downloadBytes } }
    }
  }
  if (voiceSessionActive()) return { ready: false, miss: { kind: 'session' } }
  return { ready: true }
}

export interface PocketReadOptions {
  language: string
  signal: AbortSignal
  /** True once Stop was pressed or another read-aloud took over. */
  stopped: () => boolean
  /** Called when the first piece starts playing. */
  onFirstAudio?: () => void
}

async function fetchPiece(baseUrl: string, token: string, body: object, signal: AbortSignal): Promise<string> {
  return URL.createObjectURL(await (await speakResponse(baseUrl, token, body, signal)).blob())
}

/** POST /speak, answered with the WAV of one piece, or a PocketSpeechMiss. */
async function speakResponse(baseUrl: string, token: string, body: object, signal: AbortSignal): Promise<Response> {
  const response = await fetch(`${baseUrl}/speak`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) {
    const said = (await response.json().catch(() => null)) as { error?: string; code?: string } | null
    if (said?.code === 'session') throw new PocketSpeechMiss({ kind: 'session' })
    if (said?.code === 'language_missing') {
      throw new PocketSpeechMiss({ kind: 'language-not-installed', language: (body as { language: string }).language })
    }
    throw new PocketSpeechMiss({ kind: 'failed', detail: said?.error || `HTTP ${response.status}` })
  }
  return response
}

/**
 * Read `pieces` one after the other. Resolves when the last has played or
 * Stop was pressed. Rejects with a PocketSpeechMiss before the first piece
 * sounded (so the caller can let another voice read) and also later; then
 * `played` on the error says how many pieces were heard.
 */
export async function readWithPocket(pieces: string[], opts: PocketReadOptions): Promise<number> {
  if (pieces.length === 0) return 0
  let played = 0
  try {
    await withVoiceEngine(async (loop) => {
      const voice = loop.voice || 'alba'
      const make = (i: number) =>
        fetchPiece(loop.baseUrl, loop.token, { voice, language: opts.language, text: pieces[i] }, opts.signal)
      // A piece made ahead is a promise; a failure surfaces when it is awaited.
      let next: Promise<string> | null = make(0)
      next.catch(() => {})
      for (let i = 0; i < pieces.length; i++) {
        if (opts.stopped()) return
        const url = await next!
        if (opts.stopped()) {
          URL.revokeObjectURL(url)
          return
        }
        next = i + 1 < pieces.length ? make(i + 1) : null
        next?.catch(() => {})
        if (i === 0) opts.onFirstAudio?.()
        await playNeuralAudio(url)
        played++
      }
    })
  } catch (error) {
    if (opts.stopped() || (error instanceof DOMException && error.name === 'AbortError')) return played
    const miss = error instanceof PocketSpeechMiss ? error : new PocketSpeechMiss({ kind: 'failed', detail: detailOf(error) })
    miss.played = played
    throw miss
  }
  return played
}

/** The pause laid between two pieces of a spoken text, as between sentences. */
const PIECE_GAP_MS = 180

export interface SpokenText {
  wav: ArrayBuffer
  seconds: number
  /** The Pocket TTS language it was read in. */
  language: string
  /** The voice of Voice it was read with. */
  voice: string
}

/**
 * Turn `text` into one WAV in the voice chosen in Voice (W67, the local
 * "Speak text" of Create). The text is cut as for reading aloud, each piece
 * is made by POST /speak, and the pieces are joined. Rejects with a
 * PocketSpeechMiss when Pocket TTS cannot read it; `signal` stops it.
 */
export async function speakToWav(
  text: string,
  opts: { signal: AbortSignal; onPiece?: (done: number, total: number) => void },
): Promise<SpokenText> {
  const { detectSpeechLanguage, pocketLanguageFor, speechPieces } = await import('../lib/read-aloud')
  const { joinWavs, wavSeconds } = await import('../lib/wav-join')
  const code = detectSpeechLanguage(text)
  const language = pocketLanguageFor(code)
  if (!language) throw new PocketSpeechMiss({ kind: 'unsupported-language', code })
  const ready = await pocketReadiness(language)
  if (!ready.ready) throw new PocketSpeechMiss(ready.miss)
  const pieces = speechPieces(text.slice(0, SPEECH_MAX_CHARS))
  if (pieces.length === 0) throw new PocketSpeechMiss({ kind: 'failed', detail: 'there is nothing to say in the text' })
  try {
    return await withVoiceEngine(async (loop) => {
      const voice = loop.voice || 'alba'
      const made: ArrayBuffer[] = []
      for (const piece of pieces) {
        const response = await speakResponse(loop.baseUrl, loop.token, { voice, language, text: piece }, opts.signal)
        made.push(await response.arrayBuffer())
        opts.onPiece?.(made.length, pieces.length)
      }
      const wav = joinWavs(made, PIECE_GAP_MS)
      return { wav, seconds: wavSeconds(wav), language, voice }
    })
  } catch (error) {
    if (error instanceof PocketSpeechMiss || (error instanceof DOMException && error.name === 'AbortError')) throw error
    throw new PocketSpeechMiss({ kind: 'failed', detail: detailOf(error) })
  }
}
