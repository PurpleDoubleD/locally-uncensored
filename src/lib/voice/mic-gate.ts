// What of the microphone reaches a voice session (W52, 3.1.4).
//
// Three choices in Settings, Voice & Remote, each one a reason to send
// silence in place of the sound:
//
//   - Microphone threshold: sound under it is background. A block at or over
//     it opens the gate, which stays open for GATE_HOLD_SECS, so the quiet
//     ends of words and the pauses in a sentence still get through.
//   - Echo protection: while the answer plays, and for ECHO_TAIL_SECS after
//     it, the session hears nothing. The echo cancellation of the webview
//     stays on; this is for speakers loud enough to get through it. Speaking
//     over the answer is not possible then.
//   - Push to talk: the session hears only while Space or the microphone
//     button is held.
//
// Silence, not nothing: the voice loop keeps getting its steady stream, so
// its clock and its voice detection run on as before.

/** Seconds the gate stays open after the last block over the threshold. */
export const GATE_HOLD_SECS = 0.6
/** Seconds after the last sound of the answer that still count as its echo. */
export const ECHO_TAIL_SECS = 0.35
/** The level scale of the trace and the threshold: rms times 4, at most 1 (api/voice.ts pcmLevel). */
export const LEVEL_SCALE = 4
/** The highest threshold the setting offers, on that scale. Speech close to the microphone reads 0.3 to 0.8. */
export const MAX_THRESHOLD_LEVEL = 0.5

export type VoiceTalkMode = 'hands-free' | 'push-to-talk'

export interface MicGateOptions {
  /** 0 to 100 from Settings; 0 lets everything through. */
  threshold: number
  /** Echo protection: nothing is heard while the answer plays. */
  quietWhileSpeaking: boolean
  talkMode: VoiceTalkMode
}

export const MIC_GATE_DEFAULTS: MicGateOptions = { threshold: 0, quietWhileSpeaking: false, talkMode: 'hands-free' }

/** The setting, 0 to 100, as a level on the scale of the trace. */
export function thresholdLevel(threshold: number): number {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(threshold) ? threshold : 0))
  return (clamped / 100) * MAX_THRESHOLD_LEVEL
}

/** Loudness of a block on the scale of the trace. */
export function blockLevel(block: ArrayLike<number>): number {
  const n = block.length
  if (!n) return 0
  let sum = 0
  for (let i = 0; i < n; i++) sum += block[i] * block[i]
  const value = Math.sqrt(sum / n) * LEVEL_SCALE
  return Number.isFinite(value) ? Math.min(1, value) : 0
}

/** Why a block is kept back, or null when it goes through. */
export type GateReason = 'push-to-talk' | 'answer-playing' | 'under-threshold' | null

export class MicGate {
  private options: MicGateOptions = { ...MIC_GATE_DEFAULTS }
  private held = false
  private openUntil = -Infinity

  set(options: Partial<MicGateOptions>): void {
    this.options = { ...this.options, ...options }
    if (this.options.talkMode !== 'push-to-talk') this.held = false
  }

  get current(): MicGateOptions { return { ...this.options } }

  /** Push to talk: the key or the button is down. */
  hold(down: boolean): void {
    this.held = down && this.options.talkMode === 'push-to-talk'
    // A new press starts fresh, without the open gate of the last one.
    if (!down) this.openUntil = -Infinity
  }

  get isHeld(): boolean { return this.held }

  /**
   * Whether this block is kept back.
   * @param now the clock of the audio context, in seconds
   * @param answerUntil when the queued answer stops sounding on that clock, 0 without one
   */
  reason(block: ArrayLike<number>, now: number, answerUntil: number): GateReason {
    const { talkMode, quietWhileSpeaking, threshold } = this.options
    if (talkMode === 'push-to-talk' && !this.held) return 'push-to-talk'
    if (quietWhileSpeaking && answerUntil > 0 && now < answerUntil + ECHO_TAIL_SECS) return 'answer-playing'
    const floor = thresholdLevel(threshold)
    if (floor <= 0) return null
    if (blockLevel(block) >= floor) {
      this.openUntil = now + GATE_HOLD_SECS
      return null
    }
    return now < this.openUntil ? null : 'under-threshold'
  }
}
