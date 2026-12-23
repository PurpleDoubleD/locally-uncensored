// Audio editing (GitHub #308) as the Sound tab shows it. The work runs in
// Rust and in the chat model; this store follows it, so a switch to another
// tab and back finds the job where it is. Not persisted: a transcript of a
// private recording is not written into the app's storage.

import { create } from 'zustand'
import {
  AudioEditModelError, cancelAudioJob, chooseParts, keepSpans, readAudioJob, startRender, startTranscript, toSections, wantsDenoise,
} from '../api/audio-edit'
import type { AudioJob, AudioSection, AudioSegment, SelectionProgress } from '../api/audio-edit'
import { useModelStore } from './modelStore'
import { detailOf } from '../lib/error-text'

export type AudioEditStep = 'pick' | 'transcribing' | 'choosing' | 'review' | 'rendering' | 'finished'

/** How often a running job is read. */
export const POLL_MS = 500

interface AudioEditState {
  path: string | null
  instruction: string
  step: AudioEditStep
  /** The job as Rust last reported it, without its segments. */
  job: Omit<AudioJob, 'segments'> | null
  /** When the current phase of the job began, for the time left. */
  phaseSince: number
  segments: AudioSegment[]
  sections: AudioSection[]
  choosing: SelectionProgress | null
  denoise: boolean
  error: string | null
  output: string | null

  setPath: (path: string | null) => void
  setInstruction: (text: string) => void
  setDenoise: (on: boolean) => void
  toggle: (index: number) => void
  setAll: (keep: boolean) => void
  /** Transcribe, then let the chat model choose. */
  begin: () => Promise<void>
  render: () => Promise<void>
  cancel: () => void
  /** Back to an empty form. */
  reset: () => void
}

const EMPTY = {
  path: null, instruction: '', step: 'pick' as AudioEditStep, job: null, phaseSince: 0, segments: [], sections: [],
  choosing: null, denoise: false, error: null, output: null,
}

let choosing: AbortController | null = null
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export const useAudioEditStore = create<AudioEditState>((set, get) => {
  /** Follows the Rust job until it ends. Returns its last state. */
  async function follow(id: number): Promise<Omit<AudioJob, 'segments'> | null> {
    for (;;) {
      let job: AudioJob
      try {
        job = await readAudioJob(get().segments.length)
      } catch (e) {
        set({ error: detailOf(e) })
        return null
      }
      if (job.id !== id) return null
      const { segments: fresh, ...view } = job
      const before = get().job
      set({
        job: view,
        segments: fresh.length > 0 ? [...get().segments, ...fresh] : get().segments,
        phaseSince: before?.phase === view.phase && before?.id === view.id ? get().phaseSince : Date.now(),
      })
      if (view.phase !== 'download' && view.phase !== 'transcribe' && view.phase !== 'render') return view
      await wait(POLL_MS)
    }
  }

  return {
    ...EMPTY,
    setPath: (path) => set({ ...EMPTY, path, instruction: get().instruction }),
    setInstruction: (instruction) => set({ instruction }),
    setDenoise: (denoise) => set({ denoise }),
    toggle: (index) => set({ sections: get().sections.map((s, i) => (i === index ? { ...s, keep: !s.keep } : s)) }),
    setAll: (keep) => set({ sections: get().sections.map((s) => ({ ...s, keep })) }),

    begin: async () => {
      const { path, instruction } = get()
      if (!path || !instruction.trim()) return
      set({ step: 'transcribing', error: null, segments: [], sections: [], output: null, job: null, denoise: wantsDenoise(instruction) })
      let id: number
      try {
        id = await startTranscript(path)
      } catch (e) {
        set({ step: 'pick', error: detailOf(e) })
        return
      }
      const end = await follow(id)
      if (!end || end.phase !== 'done') {
        set({ step: 'pick', error: end?.phase === 'cancelled' ? null : end?.error ?? get().error ?? 'The recording could not be transcribed.' })
        return
      }
      const segments = get().segments
      if (segments.length === 0) {
        set({ step: 'pick', error: 'No speech was found in this recording.' })
        return
      }
      set({ step: 'choosing', choosing: { done: 0, total: 1 } })
      choosing = new AbortController()
      try {
        const model = useModelStore.getState().activeModel ?? ''
        const kept = await chooseParts(model, get().instruction, segments, (p) => set({ choosing: p }), choosing.signal)
        set({ step: 'review', choosing: null, sections: toSections(segments, kept) })
      } catch (e) {
        if (choosing?.signal.aborted) {
          set({ step: 'pick', choosing: null })
          return
        }
        // The list is still worth having: every part on, for the user to switch off.
        const message = e instanceof AudioEditModelError ? e.message : `The chat model did not answer: ${detailOf(e)}`
        set({ step: 'review', choosing: null, sections: toSections(segments, new Set(segments.map((_, i) => i))), error: message })
      } finally {
        choosing = null
      }
    },

    render: async () => {
      const { path, sections, denoise, job } = get()
      const spans = keepSpans(sections, job?.total || null)
      if (!path || spans.length === 0) return
      set({ step: 'rendering', error: null, output: null })
      let id: number
      try {
        id = await startRender(path, spans, denoise)
      } catch (e) {
        set({ step: 'review', error: detailOf(e) })
        return
      }
      const end = await follow(id)
      if (end?.phase === 'done' && end.output) {
        set({ step: 'finished', output: end.output })
        return
      }
      set({ step: 'review', error: end?.phase === 'cancelled' ? null : end?.error ?? get().error ?? 'The new file could not be written.' })
    },

    cancel: () => {
      choosing?.abort()
      void cancelAudioJob().catch(() => {})
    },

    reset: () => {
      get().cancel()
      set({ ...EMPTY })
    },
  }
})
