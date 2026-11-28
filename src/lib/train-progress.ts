// D23 (the Zentrale, 27.11.2026): every download and training step of a
// character run shows how far it is, how fast it goes and how long is left:
// "MB of MB" or "step of steps", the speed, the time left. The trainers say
// how far they are; the speed is measured here, between two polls.

import { downloadSuffix, formatEta } from './formatters'

/** The speed of one counter (bytes, steps), measured from the first value it
 *  was seen at. A counter that goes back or changes its total starts over:
 *  that is the next phase, not a slower one. */
export class RunRate {
  private start: { value: number; total: number; at: number } | null = null
  private last = 0

  /** Units per second since the first sample, 0 until two samples apart. */
  sample(value: number, total: number, at: number = Date.now()): number {
    const s = this.start
    const back = value < this.last
    this.last = value
    if (!s || back || total !== s.total) {
      this.start = { value, total, at }
      return 0
    }
    const seconds = (at - s.at) / 1000
    if (seconds <= 0 || value <= s.value) return 0
    return (value - s.value) / seconds
  }

  reset(): void {
    this.start = null
    this.last = 0
  }
}

/** "Downloading Krea 2 Raw 4-bit (one time) (3.2 GB of 14.7 GB, 1.9 MB/s,
 *  ~1 h 40 min left)": the phase with the bytes, the speed and the time left. */
export function trainDownloadLine(phase: string, done: number, total: number, bytesPerSec: number): string {
  return `${phase}${downloadSuffix({ progress: done, total, speed: bytesPerSec })}`
}

/** "Training 12/100, 9.8 s per step, ~14 min left...". Before a second poll
 *  has measured a step, only the count. */
export function trainStepLine(step: number, steps: number, stepsPerSec: number): string {
  if (!(stepsPerSec > 0)) return `Training ${step}/${steps}...`
  const perStep = 1 / stepsPerSec
  const pace = perStep >= 1 ? `${perStep.toFixed(1)} s per step` : `${stepsPerSec.toFixed(1)} steps per s`
  return `Training ${step}/${steps}, ${pace}, ~${formatEta(Math.max(0, steps - step) / stepsPerSec)} left...`
}
