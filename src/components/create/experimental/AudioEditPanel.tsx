// Edit Audio, the third way of the Sound tab (GitHub #308): a recording and
// a wish in words become a new file with the parts that were asked for. The
// steps and the rules live in api/audio-edit and stores/audioEditStore.

import { useEffect, useState } from 'react'
import { FileAudio, FolderOpen, X } from 'lucide-react'
import { backendCall } from '../../../api/backend'
import { audioEditReady, clock, keepSpans, keptLength, modelRefusal } from '../../../api/audio-edit'
import type { AudioEditReadiness } from '../../../api/audio-edit'
import { useAudioEditStore } from '../../../stores/audioEditStore'
import { useModelStore } from '../../../stores/modelStore'
import { etaText, formatBytes, transferLine } from '../../../lib/formatters'
import { ProgressBar } from '../../ui/ProgressBar'
import { Button } from '../ui/Button'
import { useUIStore } from '../../../stores/uiStore'
import { TextArea } from '../../ui/TextArea'

const PLACEHOLDER = 'What should stay? For example: background noise out, only my questions and the chef’s answers.'

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

/** The line under a bar of the recording: "12:30 of 1:58:00 · ~4 min left". */
export function recordingLine(done: number, total: number, since: number, now: number): string {
  const parts = [total > 0 ? `${clock(done)} of ${clock(total)}` : clock(done)]
  const secs = (now - since) / 1000
  const eta = secs > 2 ? etaText(done, total, done / secs) : ''
  if (eta) parts.push(eta)
  return parts.join(' · ')
}

/** Speech recognition comes with Voice. Its setup lives there, with bar,
 *  size, speed and time left; the voice call client stays out of Create. */
function SpeechSetup() {
  const setView = useUIStore((s) => s.setView)
  return (
    <div className="flex flex-col items-center gap-2" data-testid="audio-edit-setup">
      <p className="t-control text-gray-500 text-center">Editing a recording needs the speech recognition that comes with Voice. It is set up once.</p>
      <Button size="sm" onClick={() => setView('voice')}>Set up Voice</Button>
    </div>
  )
}

function JobProgress() {
  const job = useAudioEditStore((s) => s.job)
  const since = useAudioEditStore((s) => s.phaseSince)
  const step = useAudioEditStore((s) => s.step)
  const choosing = useAudioEditStore((s) => s.choosing)
  const count = useAudioEditStore((s) => s.segments.length)
  const cancel = useAudioEditStore((s) => s.cancel)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  let title = 'Starting…'
  let fraction = 0
  let line = ''
  if (step === 'choosing' && choosing) {
    title = 'The chat model picks the parts'
    fraction = choosing.total > 0 ? choosing.done / choosing.total : 0
    const secs = (now - since) / 1000
    line = `${choosing.done} of ${choosing.total} parts read`
    const eta = choosing.done > 0 && secs > 2 ? etaText(choosing.done, choosing.total, choosing.done / secs) : ''
    if (eta) line += ` · ${eta}`
  } else if (job?.phase === 'download') {
    title = 'Getting the speech model, once'
    fraction = job.total > 0 ? job.done / job.total : 0
    line = transferLine({ progress: job.done, total: job.total, speed: job.bytesPerSecond })
  } else if (job?.phase === 'transcribe') {
    title = 'Writing down what is said'
    fraction = job.total > 0 ? job.done / job.total : 0
    line = recordingLine(job.done, job.total, since, now) + (count > 0 ? ` · ${count} lines` : '')
  } else if (job?.phase === 'render') {
    title = 'Writing the new file'
    fraction = job.total > 0 ? job.done / job.total : 0
    line = recordingLine(job.done, job.total, since, now)
  }
  return (
    <div className="space-y-1.5" data-testid="audio-edit-progress">
      <div className="flex items-center justify-between gap-2">
        <span className="t-control text-gray-300">{title}</span>
        <button type="button" onClick={cancel} className="t-micro text-gray-500 hover:text-gray-300 transition-colors">Cancel</button>
      </div>
      <ProgressBar progress={fraction * 100} showPercent={false} />
      <p className="t-micro text-gray-500 lu-hud-num">{line}</p>
    </div>
  )
}

function Review() {
  const sections = useAudioEditStore((s) => s.sections)
  const total = useAudioEditStore((s) => s.job?.total ?? null)
  const denoise = useAudioEditStore((s) => s.denoise)
  const setDenoise = useAudioEditStore((s) => s.setDenoise)
  const toggle = useAudioEditStore((s) => s.toggle)
  const setAll = useAudioEditStore((s) => s.setAll)
  const render = useAudioEditStore((s) => s.render)
  const spans = keepSpans(sections, total)
  const kept = sections.filter((s) => s.keep).length
  return (
    <div className="space-y-2" data-testid="audio-edit-review">
      <div className="flex items-center justify-between gap-2 t-micro text-gray-500">
        <span>{kept} of {sections.length} parts kept · {clock(keptLength(spans))} of {clock(total ?? 0)}</span>
        <span className="flex gap-3">
          <button type="button" className="hover:text-gray-300" onClick={() => setAll(true)}>All</button>
          <button type="button" className="hover:text-gray-300" onClick={() => setAll(false)}>None</button>
        </span>
      </div>
      <ol className="max-h-64 overflow-y-auto scrollbar-thin rounded-md border border-white/[0.06] divide-y divide-white/[0.04]" aria-label="Parts of the recording">
        {sections.map((section, i) => (
          <li key={`${section.from}-${section.to}`}>
            <label className={`flex items-start gap-2 px-2.5 py-1.5 cursor-pointer hover:bg-white/[0.03] ${section.keep ? '' : 'opacity-50'}`}>
              <input type="checkbox" className="mt-0.5" checked={section.keep} onChange={() => toggle(i)} aria-label={`Keep ${clock(section.start)} to ${clock(section.end)}`} />
              <span className="shrink-0 w-24 t-micro lu-hud-num text-gray-500">{clock(section.start)}-{clock(section.end)}</span>
              <span className="min-w-0 t-micro text-gray-300 line-clamp-2">{section.text}</span>
            </label>
          </li>
        ))}
      </ol>
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-1.5 t-control text-gray-400 cursor-pointer">
          <input type="checkbox" checked={denoise} onChange={(e) => setDenoise(e.target.checked)} />
          Reduce background noise
        </label>
        <Button size="sm" onClick={() => { void render() }} disabled={spans.length === 0}>
          Save the new file
        </Button>
      </div>
    </div>
  )
}

export function AudioEditPanel() {
  const path = useAudioEditStore((s) => s.path)
  const instruction = useAudioEditStore((s) => s.instruction)
  const step = useAudioEditStore((s) => s.step)
  const error = useAudioEditStore((s) => s.error)
  const output = useAudioEditStore((s) => s.output)
  const setPath = useAudioEditStore((s) => s.setPath)
  const setInstruction = useAudioEditStore((s) => s.setInstruction)
  const begin = useAudioEditStore((s) => s.begin)
  const reset = useAudioEditStore((s) => s.reset)
  const model = useModelStore((s) => s.activeModel)
  const [ready, setReady] = useState<AudioEditReadiness | null>(null)

  useEffect(() => {
    let alive = true
    audioEditReady().then((r) => { if (alive) setReady(r) }).catch(() => { if (alive) setReady({ speech: false, model: false, modelBytes: 0 }) })
    return () => { alive = false }
  }, [])

  const busy = step === 'transcribing' || step === 'choosing' || step === 'rendering'
  const refusal = modelRefusal(model)
  const pick = async () => {
    const picked = await backendCall<string | null>('audio_edit_pick').catch(() => null)
    if (picked) setPath(picked)
  }

  if (ready && !ready.speech && !busy) return <SpeechSetup />

  return (
    <div className="space-y-2.5" data-testid="audio-edit">
      <div className="flex items-center gap-2">
        <Button size="sm" variant="secondary" icon={FileAudio} onClick={() => { void pick() }} disabled={busy}>
          {path ? 'Other recording' : 'Choose a recording'}
        </Button>
        {path && <span className="min-w-0 truncate t-control text-gray-300" title={path}>{fileName(path)}</span>}
        {path && !busy && (
          <button type="button" onClick={reset} aria-label="Start over" className="ml-auto text-gray-500 hover:text-gray-300"><X size={13} /></button>
        )}
      </div>

      {(step === 'pick' || step === 'review') && (
        <TextArea
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder={PLACEHOLDER}
          rows={2}
          disabled={step === 'review'}
          className="w-full resize-none rounded-md bg-white/[0.03] border border-white/[0.06] focus:border-white/15 px-3 py-2 t-body text-gray-200 placeholder:text-gray-500 outline-none disabled:opacity-60"
          aria-label="What should stay"
        />
      )}

      {step === 'pick' && (
        <div className="flex items-center justify-between gap-2">
          <span className="t-micro text-gray-500">
            {refusal ?? (ready && !ready.model ? `The first run gets the speech model (${formatBytes(ready.modelBytes)}).` : 'Everything runs on this computer. The original stays as it is.')}
          </span>
          <Button size="sm" onClick={() => { void begin() }} disabled={!path || !instruction.trim() || !!refusal}>
            Find the parts
          </Button>
        </div>
      )}

      {busy && <JobProgress />}
      {step === 'review' && <Review />}

      {step === 'finished' && output && (
        <div className="flex items-center justify-between gap-2" data-testid="audio-edit-done">
          <span className="min-w-0 truncate t-control text-gray-300" title={output}>Saved as {fileName(output)}</span>
          <span className="flex gap-2 shrink-0">
            <Button size="sm" variant="secondary" icon={FolderOpen} onClick={() => { void backendCall('audio_edit_reveal').catch(() => {}) }}>
              Show
            </Button>
            <Button size="sm" variant="secondary" onClick={reset}>New edit</Button>
          </span>
        </div>
      )}

      {error && <p role="alert" className="t-micro text-red-400">{error}</p>}
    </div>
  )
}
