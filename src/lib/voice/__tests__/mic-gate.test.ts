/**
 * What of the microphone a voice session hears (W52, 3.1.4): the threshold,
 * echo protection and push to talk, as a pure gate.
 *
 * Run: npx vitest run src/lib/voice/__tests__/mic-gate.test.ts
 */
import { describe, expect, it } from 'vitest'
import { pcmLevel } from '../../../api/voice'
import { ECHO_TAIL_SECS, GATE_HOLD_SECS, MAX_THRESHOLD_LEVEL, MicGate, blockLevel, thresholdLevel } from '../mic-gate'

const block = (amp: number, n = 512) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(i / 5))

describe('the scale', () => {
  it('is the scale of the trace, so the line in Settings means what the trace shows', () => {
    for (const amp of [0, 0.01, 0.05, 0.2, 0.6]) expect(blockLevel(block(amp))).toBeCloseTo(pcmLevel(block(amp)), 6)
  })

  it('maps the setting 0 to 100 onto 0 to the highest line, and clamps', () => {
    expect(thresholdLevel(0)).toBe(0)
    expect(thresholdLevel(100)).toBe(MAX_THRESHOLD_LEVEL)
    expect(thresholdLevel(50)).toBeCloseTo(MAX_THRESHOLD_LEVEL / 2)
    expect(thresholdLevel(-5)).toBe(0)
    expect(thresholdLevel(400)).toBe(MAX_THRESHOLD_LEVEL)
    expect(thresholdLevel(Number.NaN)).toBe(0)
  })
})

describe('the gate', () => {
  it('lets everything through by default', () => {
    const gate = new MicGate()
    expect(gate.reason(block(0.001), 1, 0)).toBeNull()
    expect(gate.reason(block(0.001), 1, 5)).toBeNull()
  })

  it('threshold: background stays out, a voice opens the gate and it stays open through a pause', () => {
    const gate = new MicGate()
    gate.set({ threshold: 40 })
    expect(gate.reason(block(0.01), 1, 0)).toBe('under-threshold')
    expect(gate.reason(block(0.3), 2, 0)).toBeNull()
    expect(gate.reason(block(0.01), 2 + GATE_HOLD_SECS - 0.05, 0)).toBeNull()
    expect(gate.reason(block(0.01), 2 + GATE_HOLD_SECS + 0.05, 0)).toBe('under-threshold')
  })

  it('echo protection: nothing while the answer plays and for its tail', () => {
    const gate = new MicGate()
    gate.set({ quietWhileSpeaking: true })
    expect(gate.reason(block(0.5), 3, 5)).toBe('answer-playing')
    expect(gate.reason(block(0.5), 5 + ECHO_TAIL_SECS - 0.01, 5)).toBe('answer-playing')
    expect(gate.reason(block(0.5), 5 + ECHO_TAIL_SECS + 0.01, 5)).toBeNull()
    // No answer queued (0), or one that was interrupted: the user is heard.
    expect(gate.reason(block(0.5), 3, 0)).toBeNull()
  })

  it('push to talk: only while held, and a hold only counts in that mode', () => {
    const gate = new MicGate()
    gate.hold(true)
    expect(gate.isHeld).toBe(false)
    gate.set({ talkMode: 'push-to-talk' })
    expect(gate.reason(block(0.5), 1, 0)).toBe('push-to-talk')
    gate.hold(true)
    expect(gate.reason(block(0.5), 1, 0)).toBeNull()
    gate.hold(false)
    expect(gate.reason(block(0.5), 1, 0)).toBe('push-to-talk')
    // Switching back to hands-free lets go of the key.
    gate.hold(true)
    gate.set({ talkMode: 'hands-free' })
    expect(gate.isHeld).toBe(false)
  })

  it('all three together: the key comes first, then the answer, then the threshold', () => {
    const gate = new MicGate()
    gate.set({ talkMode: 'push-to-talk', quietWhileSpeaking: true, threshold: 60 })
    expect(gate.reason(block(0.5), 1, 3)).toBe('push-to-talk')
    gate.hold(true)
    expect(gate.reason(block(0.5), 1, 3)).toBe('answer-playing')
    expect(gate.reason(block(0.01), 4, 3)).toBe('under-threshold')
    expect(gate.reason(block(0.5), 4, 3)).toBeNull()
  })

  it('a new press starts without the open gate of the last one', () => {
    const gate = new MicGate()
    gate.set({ talkMode: 'push-to-talk', threshold: 40 })
    gate.hold(true)
    expect(gate.reason(block(0.3), 1, 0)).toBeNull()
    gate.hold(false)
    gate.hold(true)
    expect(gate.reason(block(0.01), 1.1, 0)).toBe('under-threshold')
  })
})
