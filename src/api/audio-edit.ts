// Audio editing (GitHub #308): a long recording, an instruction in words,
// a new file with the parts that were asked for.
//
//   1. Transcript with times: the speech recognition of this computer
//      (src-tauri/src/commands/audio_edit.rs, resources/audio_edit.py).
//   2. The chat model picks the parts to keep. Only a model on this computer
//      or the local network: the transcript of an interview does not leave
//      for a cloud model through this. A long transcript goes in parts that
//      fit a small context window, each part answered on its own.
//   3. The user checks the list and switches parts on or off.
//   4. The kept parts are cut out of the original, cleaned of steady noise
//      when wanted, and written as a new file beside it. The original stays.

import { backendCall } from './backend'
import { getProviderForModel } from './providers'
import { isLocalModelByName } from './agents/model-locality'
import { settleThinking } from '../lib/thinking-stripper'

export interface AudioSegment {
  start: number
  end: number
  text: string
}

export type AudioJobPhase = 'idle' | 'download' | 'transcribe' | 'render' | 'done' | 'error' | 'cancelled'

export interface AudioJob {
  id: number
  phase: AudioJobPhase
  kind: string
  /** Download: bytes. Transcribe and render: seconds of the recording. */
  done: number
  total: number
  bytesPerSecond: number
  segmentCount: number
  language: string | null
  output: string | null
  error: string | null
  /** The segments after the ones already read. */
  segments: AudioSegment[]
}

export interface AudioEditReadiness {
  speech: boolean
  model: boolean
  modelBytes: number
}

export const audioEditReady = () => backendCall<AudioEditReadiness>('audio_edit_ready')
export const startTranscript = (path: string) => backendCall<number>('audio_edit_transcribe', { path })
export const startRender = (path: string, keep: Array<[number, number]>, denoise: boolean) =>
  backendCall<number>('audio_edit_render', { path, keep, denoise })
export const readAudioJob = (from: number) => backendCall<AudioJob>('audio_edit_job', { from })
export const cancelAudioJob = () => backendCall<void>('audio_edit_cancel')

/** The kinds of file the picker offers. PyAV reads them all, video files for their sound. */
export const AUDIO_EXTENSIONS = ['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'webm', 'mp4', 'mov', 'mkv']

/** "1:02:03" or "2:03". */
export function clock(secs: number): string {
  const s = Math.max(0, Math.floor(secs))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const rest = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`
}

/** Did the user ask for the noise to go? English and German words. */
export function wantsDenoise(instruction: string): boolean {
  return /\b(noise|noisy|hiss|hum|buzz|rumble|background)\b|rausch|brumm|st(ö|oe)rger(ä|ae)usch|hintergrund/i.test(instruction)
}

// ── the model's choice ─────────────────────────────────────────────────────

/** A part of the transcript the model reads at once: about 2500 tokens. */
export const WINDOW_CHARS = 10_000

/** The numbered lines of the transcript, cut into parts of at most `maxChars`. */
export function transcriptWindows(segments: AudioSegment[], maxChars = WINDOW_CHARS): number[][] {
  const windows: number[][] = []
  let current: number[] = []
  let size = 0
  segments.forEach((segment, i) => {
    const line = segment.text.length + 24
    if (current.length > 0 && size + line > maxChars) {
      windows.push(current)
      current = []
      size = 0
    }
    current.push(i)
    size += line
  })
  if (current.length > 0) windows.push(current)
  return windows
}

/** What the model is asked for one part. Lines are numbered from 1 for all of the recording. */
export function selectionPrompt(instruction: string, segments: AudioSegment[], ids: number[], part: number, parts: number): string {
  const lines = ids.map((i) => `[${i + 1}] ${clock(segments[i].start)} ${segments[i].text}`).join('\n')
  return [
    'You help edit an audio recording. Below is ' + (parts > 1 ? `part ${part} of ${parts} of ` : '') + 'its transcript, one numbered line per piece, with the time it starts.',
    '',
    `What the user wants from the recording: ${instruction.trim()}`,
    '',
    'Decide for every line whether it belongs in the edited recording. Answer only with the numbers of the lines to keep, as a list with ranges, for example: 3-7, 12, 15-18',
    'If the wish is only about the sound (for example less noise), keep every line. If nothing here should be kept, answer: none',
    '',
    lines,
  ].join('\n')
}

/**
 * The line numbers the model named, as indices into the segments, limited to
 * the lines of its part. "none" and an answer without numbers keep nothing.
 */
export function parseKeep(answer: string, ids: number[]): Set<number> {
  const allowed = new Set(ids)
  const kept = new Set<number>()
  if (/^\W*(all|alle)\b/i.test(answer)) return new Set(ids)
  // Times the model copied from the lines are not line numbers.
  const text = answer.replace(/\d+:\d+(?::\d+)?/g, ' ').replace(/\[|\]/g, ' ')
  for (const match of text.matchAll(/(\d+)\s*(?:-|\u2013|to|bis)\s*(\d+)|(\d+)/g)) {
    const from = Number(match[1] ?? match[3])
    const to = Number(match[2] ?? match[3])
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue
    const [lo, hi] = from <= to ? [from, to] : [to, from]
    // A range much longer than the part is not a list of lines (a year, a time).
    if (hi - lo > ids.length) continue
    for (let n = lo; n <= hi; n++) if (allowed.has(n - 1)) kept.add(n - 1)
  }
  return kept
}

export interface SelectionProgress {
  done: number
  total: number
}

export class AudioEditModelError extends Error {}

/** Why the chat model cannot pick the parts, or null when it can. */
export function modelRefusal(model: string | null): string | null {
  if (!model) return 'Pick a chat model in Chat first. It decides which parts to keep.'
  if (!isLocalModelByName(model)) return 'Pick a model that runs on this computer in Chat. The transcript stays here.'
  return null
}

/** The model's choice over the whole transcript, part by part. */
export async function chooseParts(
  model: string,
  instruction: string,
  segments: AudioSegment[],
  onProgress: (p: SelectionProgress) => void,
  signal?: AbortSignal,
): Promise<Set<number>> {
  const refusal = modelRefusal(model)
  if (refusal) throw new AudioEditModelError(refusal)
  const { provider, modelId } = getProviderForModel(model)
  const windows = transcriptWindows(segments)
  const kept = new Set<number>()
  onProgress({ done: 0, total: windows.length })
  for (let w = 0; w < windows.length; w++) {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError')
    const prompt = selectionPrompt(instruction, segments, windows[w], w + 1, windows.length)
    let raw = ''
    const stream = provider.chatStream(modelId, [{ role: 'user', content: prompt }], { temperature: 0, thinking: false, maxTokens: 600, signal })
    for await (const chunk of stream) {
      if (chunk.content) raw += chunk.content
      if (chunk.done) break
    }
    const answer = settleThinking(raw, '', false).content
    for (const i of parseKeep(answer, windows[w])) kept.add(i)
    onProgress({ done: w + 1, total: windows.length })
  }
  return kept
}

// ── the list the user checks ───────────────────────────────────────────────

export interface AudioSection {
  /** First and last segment index. */
  from: number
  to: number
  start: number
  end: number
  keep: boolean
  text: string
}

/** A pause this short between two kept pieces does not make two sections. */
const JOIN_GAP_SECS = 2

/** Neighbouring segments with the same decision, as one section each. */
export function toSections(segments: AudioSegment[], kept: Set<number>): AudioSection[] {
  const out: AudioSection[] = []
  segments.forEach((segment, i) => {
    const keep = kept.has(i)
    const last = out[out.length - 1]
    if (last && last.keep === keep && segment.start - last.end <= JOIN_GAP_SECS) {
      last.to = i
      last.end = segment.end
      last.text = `${last.text} ${segment.text}`
    } else {
      out.push({ from: i, to: i, start: segment.start, end: segment.end, keep, text: segment.text })
    }
  })
  return out
}

/** A little air around every kept section, so no word is clipped at a cut. */
export const PAD_SECS = 0.25

const round = (secs: number) => Math.round(secs * 100) / 100

/** The stretches of the recording to write, from the sections that are switched on. */
export function keepSpans(sections: AudioSection[], length: number | null = null): Array<[number, number]> {
  const spans = sections
    .filter((s) => s.keep)
    .map((s): [number, number] => [round(Math.max(0, s.start - PAD_SECS)), round(length ? Math.min(length, s.end + PAD_SECS) : s.end + PAD_SECS)])
  const merged: Array<[number, number]> = []
  for (const span of spans.sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1]
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1])
    else merged.push([...span])
  }
  return merged
}

/** Seconds of the new recording. */
export function keptLength(spans: Array<[number, number]>): number {
  return spans.reduce((sum, [a, b]) => sum + (b - a), 0)
}
