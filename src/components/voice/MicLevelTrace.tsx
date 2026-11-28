import { useEffect, useState } from 'react'
import { LEVEL_INTERVAL_MS, voiceLevel } from '../../hooks/useVoice'
import { barHeight, emptyHistory, formatClock, pushLevel } from '../../lib/mic-level'

export interface MicActivity {
  /** The last readings, oldest first, 0 to 1. */
  history: number[]
  /** Running time of the take, "0:07". */
  clock: string
}

/**
 * The microphone's activity since `since` (ms epoch). One reading per meter
 * tick, also in silence, so the trace runs on as a flat line instead of
 * standing still. Only the component that draws it repaints.
 */
export function useMicActivity(since: number): MicActivity {
  const [state, setState] = useState<MicActivity>(() => ({
    history: emptyHistory(), clock: formatClock(0),
  }))

  useEffect(() => {
    const tick = () => {
      setState((prev) => ({
        history: pushLevel(prev.history, voiceLevel()),
        clock: formatClock(Date.now() - since),
      }))
    }
    const timer = window.setInterval(tick, LEVEL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [since])

  return state
}

/**
 * The live trace while a dictation records: a slim waveform from the real
 * microphone level and the running time. Neutral grey; the bars take
 * `currentColor`, so the host decides the tone. One trace for every
 * dictation: the desktop and web composer (Chat, Agent, Code all use
 * ChatInput) and the phone chat (DictationMeter) since 3.1.4.
 *
 * No words about silence (David, 25.11.2026): the trace alone shows whether
 * sound arrives, and it is drawn only once the take has real sound, so a
 * flat line means a quiet room, not a microphone that is still starting.
 */
export function MicLevelTrace({ since, className = '' }: { since: number; className?: string }) {
  const { history, clock } = useMicActivity(since)
  return (
    <div
      data-testid="mic-level-trace"
      // The loudest reading on the trace, 0 to 100: for checks, not for show.
      data-peak={Math.round(Math.max(0, ...history) * 100)}
      className={`flex min-w-0 items-center gap-2 t-micro tabular-nums text-gray-500 dark:text-gray-400 ${className}`}
    >
      <span
        aria-hidden="true"
        data-testid="mic-level-bars"
        className="flex h-4 shrink-0 items-center gap-[2px] text-gray-600 dark:text-gray-300"
      >
        {history.map((level, i) => (
          <i
            key={i}
            className="block h-full w-[2px] rounded-full bg-current transition-transform duration-75"
            style={{ transform: `scaleY(${barHeight(level).toFixed(2)})` }}
          />
        ))}
      </span>
      <span data-testid="mic-level-clock">{clock}</span>
    </div>
  )
}
