import { voiceLabel, voiceLoopInstallFraction } from '../../api/voice-loop'
import type { VoiceLoopInstallStatus, VoiceLoopVoice } from '../../api/voice-loop'
import { formatBytes } from '../../lib/formatters'
import { bytesLine } from '../../lib/voice/setup-view'
import { ModalButton } from '../ui/ModalActions'

interface Props {
  id: string
  voices: VoiceLoopVoice[]
  /** The chosen voice. */
  value: string
  onChange: (voice: string) => void
  disabled?: boolean
  /** The voice engine is on this computer: a voice that is not shows its size. */
  engineInstalled?: boolean
}

const selectCls =
  'w-full h-[var(--control-h-md)] px-2 rounded-md t-control bg-white dark:bg-white/[0.04] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-200 focus:outline-none focus:border-gray-400 dark:focus:border-white/25 disabled:opacity-50'

/** What picking a voice costs, in one sentence, from the sizes Rust reports. */
export function voiceDownloadHint(voices: VoiceLoopVoice[]): string {
  const largest = voices.reduce((most, voice) => Math.max(most, voice.bytes), 0)
  return `A voice that is not on this computer yet is downloaded after you say yes, up to ${formatBytes(largest)}.`
}

/** A voice in the list: its name, and its size while it is not on this computer. */
export function voiceOptionLabel(voice: VoiceLoopVoice, engineInstalled: boolean): string {
  const name = voiceLabel(voice.name)
  return engineInstalled && !voice.installed && voice.bytes > 0 ? `${name} · ${formatBytes(voice.bytes)}` : name
}

interface StripProps {
  ask: VoiceLoopVoice | null
  current: string
  download: VoiceLoopInstallStatus | null
  /** The name of the voice that is being fetched. */
  fetching: string | null
  onYes: () => void
  onNo: () => void
  onCancel: () => void
}

/**
 * The question before a voice is downloaded, then its bar: how much of how
 * much, how fast and how long still. Nothing while neither is the case.
 */
export function VoiceDownloadStrip({ ask, current, download, fetching, onYes, onNo, onCancel }: StripProps) {
  if (ask) {
    return (
      <div className="space-y-1.5" data-testid="voice-download-ask">
        <p role="alert" className="t-micro leading-relaxed text-gray-700 dark:text-gray-300">
          {voiceLabel(ask.name)} is not on this computer yet. Download it now? {formatBytes(ask.bytes)}.
        </p>
        <div className="flex gap-2">
          <ModalButton variant="primary" onClick={onYes}>Download</ModalButton>
          <ModalButton variant="quiet" onClick={onNo}>Keep {voiceLabel(current)}</ModalButton>
        </div>
      </div>
    )
  }
  if (!fetching) return null
  const fraction = download ? voiceLoopInstallFraction(download) : null
  const percent = fraction === null ? null : Math.round(fraction * 100)
  return (
    <div className="space-y-1.5" data-testid="voice-download-progress">
      <div
        role="progressbar"
        aria-label={`Downloading ${voiceLabel(fetching)}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        className="h-1.5 rounded-full bg-gray-200 dark:bg-white/[0.06] overflow-hidden"
      >
        {percent === null
          ? <div className="h-full w-1/3 rounded-full bg-gray-500 dark:bg-white/50 animate-pulse" />
          : <div className="h-full rounded-full bg-gray-700 dark:bg-white/70 transition-[width] duration-[var(--motion-base)]" style={{ width: `${percent}%` }} />}
      </div>
      <div className="flex items-center justify-between gap-3">
        <span role="status" className="min-w-0 truncate t-micro font-mono text-gray-500 dark:text-gray-400">
          {download && download.bytesTotal > 0 ? bytesLine(download) : `Downloading ${voiceLabel(fetching)}`}
        </span>
        <ModalButton variant="quiet" onClick={onCancel}>Cancel</ModalButton>
      </div>
    </div>
  )
}

/**
 * The list of voices, the same in the setup and in the voice settings. A
 * plain list of names: the voice says the rest when you listen to it.
 */
export function VoicePicker({ id, voices, value, onChange, disabled, engineInstalled = false }: Props) {
  return (
    <select
      id={id}
      data-testid="voice-picker"
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
      className={selectCls}
    >
      {voices.map((voice) => (
        <option key={voice.name} value={voice.name}>{voiceOptionLabel(voice, engineInstalled)}</option>
      ))}
    </select>
  )
}
