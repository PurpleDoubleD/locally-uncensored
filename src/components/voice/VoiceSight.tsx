import { useEffect, useRef } from 'react'
import { Camera, CameraOff, MonitorUp, MonitorOff } from 'lucide-react'
import { useModelStore } from '../../stores/modelStore'
import { modelSeesImages, sightUnavailable, startSight, stopSight, useVoiceSightStore } from '../../api/voice-sight'
import type { SightKind } from '../../api/voice-sight'

const WORDS: Record<SightKind, { on: string; off: string; live: string }> = {
  camera: { on: 'Turn camera off', off: 'Show your camera', live: 'Camera on' },
  screen: { on: 'Stop sharing the screen', off: 'Share your screen', live: 'Sharing your screen' },
}

/** Whether the chat model Voice answers with takes pictures. */
export function useVoiceSeesImages(): boolean {
  return useModelStore((s) => modelSeesImages(s.activeModel, s.models.find((m) => m.name === s.activeModel)))
}

interface ButtonProps {
  kind: SightKind
  className: string
}

/** Camera or screen, on and off. The click itself opens the source: the system only asks inside it. */
export function VoiceSightButton({ kind, className }: ButtonProps) {
  const sees = useVoiceSeesImages()
  const on = useVoiceSightStore((s) => s.kind === kind)
  const opening = useVoiceSightStore((s) => s.opening === kind)
  const blocked = on ? null : sightUnavailable(kind, sees)
  const Icon = kind === 'camera' ? (on ? CameraOff : Camera) : (on ? MonitorOff : MonitorUp)
  const label = on ? WORDS[kind].on : WORDS[kind].off
  return (
    <button
      type="button"
      data-testid={`voice-sight-${kind}`}
      className={`${className} ${on ? '!bg-gray-900 !text-white dark:!bg-white dark:!text-gray-900' : ''}`}
      onClick={() => { if (on) stopSight(); else void startSight(kind) }}
      disabled={!!blocked || opening}
      aria-pressed={on}
      aria-label={label}
      title={blocked ?? label}
    >
      <Icon size={15} />
    </button>
  )
}

/**
 * The small picture of what Voice sees, and the word that it does. Shown for
 * as long as a source is on; a source that cannot be opened says why here.
 */
export function VoiceSightPreview() {
  const kind = useVoiceSightStore((s) => s.kind)
  const stream = useVoiceSightStore((s) => s.stream)
  const error = useVoiceSightStore((s) => s.error)
  const video = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    const element = video.current
    if (!element) return
    element.srcObject = stream
    if (stream) void element.play?.()?.catch?.(() => {})
    return () => { element.srcObject = null }
  }, [stream])

  if (!kind) {
    return error ? <p role="alert" data-testid="voice-sight-error" className="mb-2 text-center t-micro text-red-600 dark:text-red-400">{error}</p> : null
  }
  return (
    <div data-testid="voice-sight-preview" className="mx-auto mb-2 flex flex-col items-center gap-1">
      <video ref={video} muted playsInline aria-label={WORDS[kind].live} className="h-24 max-w-[12rem] rounded-md bg-black object-contain" />
      <span role="status" className="flex items-center gap-1.5 t-micro text-gray-600 dark:text-gray-300">
        <span aria-hidden="true" className="inline-block w-1.5 h-1.5 rounded-full bg-red-500" />
        {WORDS[kind].live}. Voice sees a picture each time you speak.
      </span>
    </div>
  )
}
