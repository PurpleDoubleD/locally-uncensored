// A guide track for the Mac's music engine (W68): a track the new one is led
// by. ACE-Step 1.5 Turbo takes three ways (src-tauri/src/commands/music.rs,
// GuideMode), and the Music tab offers them under these names:
//
//   - Follow: the new track keeps the structure and the melody of the guide
//     and takes its style from the prompt. The strength is how close it stays.
//   - Style: a new song from the prompt that sounds like the guide.
//   - Redo seconds: the seconds From to To are made again from the prompt,
//     the rest of the guide stays. The result can be the next guide, so a
//     song is led section by section.
//
// Kept free of the store and the engine's commands, so the rules are tested
// on their own.

export type MusicGuideMode = 'follow' | 'style' | 'redo'

/** The guide as the Music tab holds it: a gallery track by its path, or a
 *  file the user picked, staged on disk when the run starts. */
export interface MusicGuide {
  name: string
  /** A track on this Mac (the gallery's `localPath`). */
  path?: string
  /** A picked file, written to disk at the start of the run. */
  blob?: Blob
}

export interface MusicGuideSettings {
  mode: MusicGuideMode
  /** Follow: 0.1 to 1. */
  strength: number
  /** Redo: the seconds made again. */
  from: number
  to: number
}

export const MUSIC_GUIDE_DEFAULTS: MusicGuideSettings = { mode: 'follow', strength: 0.7, from: 0, to: 15 }

export const MUSIC_GUIDE_MODES: { value: MusicGuideMode; label: string; title: string }[] = [
  { value: 'follow', label: 'Follow', title: 'Keep the structure and melody of the guide, in the style of your prompt' },
  { value: 'style', label: 'Style', title: 'A new song from your prompt that sounds like the guide' },
  { value: 'redo', label: 'Redo seconds', title: 'Make the seconds you set again from your prompt, keep the rest' },
]

/** The formats the engine reads a guide in (GUIDE_FORMATS in music.rs). */
export const MUSIC_GUIDE_ACCEPT = '.wav,.flac,.ogg,.mp3,.aif,.aiff'

/** The shortest stretch Redo makes again (REDO_MIN_SECONDS in music.rs). */
export const MUSIC_REDO_MIN_SECONDS = 1

/** The longest second Redo may name (GUIDE_MAX_SECONDS in music.rs). */
export const MUSIC_REDO_MAX_SECONDS = 600

/** Whether the run's length comes from the guide: Follow and Redo are as
 *  long as the guide, so the length slider stands aside. */
export function guideSetsLength(guide: MusicGuide | null, mode: MusicGuideMode): boolean {
  return !!guide && mode !== 'style'
}

/** Why the run cannot start with this guide, or null. Said before anything
 *  is staged or loaded. */
export function musicGuideProblem(guide: MusicGuide | null, s: MusicGuideSettings): string | null {
  if (!guide) return null
  if (!guide.path && !guide.blob) return 'The guide track is gone. Pick it again.'
  if (s.mode === 'redo') {
    if (!Number.isFinite(s.from) || !Number.isFinite(s.to) || s.from < 0 || s.to > MUSIC_REDO_MAX_SECONDS || s.to - s.from < MUSIC_REDO_MIN_SECONDS) {
      return 'Set the seconds to make again: From has to be at least one second before To.'
    }
  }
  return null
}

export interface MusicGuideRequest {
  path: string
  mode: MusicGuideMode
  strength?: number
  from?: number
  to?: number
}

/** What the run sends for the guide, once its file is on disk. */
export function musicGuideRequest(path: string, s: MusicGuideSettings): MusicGuideRequest {
  if (s.mode === 'follow') return { path, mode: 'follow', strength: Math.round(Math.min(1, Math.max(0.1, s.strength)) * 100) / 100 }
  if (s.mode === 'redo') return { path, mode: 'redo', from: s.from, to: s.to }
  return { path, mode: 'style' }
}

/** 75.5 → "1:15.5". */
export function fmtSeconds(v: number): string {
  const tenths = Math.round(Math.max(0, v) * 10)
  const whole = Math.floor(tenths / 10)
  const tenth = tenths % 10
  const m = Math.floor(whole / 60)
  const s = String(whole % 60).padStart(2, '0')
  return tenth ? `${m}:${s}.${tenth}` : `${m}:${s}`
}

/** "1:15.5", "75.5" or "75" → seconds; null for anything else. */
export function parseSeconds(text: string): number | null {
  const t = text.trim().replace(',', '.')
  const clock = /^(\d+):([0-5]?\d(?:\.\d+)?)$/.exec(t)
  if (clock) return Math.round((Number(clock[1]) * 60 + Number(clock[2])) * 10) / 10
  if (/^\d+(?:\.\d+)?$/.test(t)) return Math.round(Number(t) * 10) / 10
  return null
}
