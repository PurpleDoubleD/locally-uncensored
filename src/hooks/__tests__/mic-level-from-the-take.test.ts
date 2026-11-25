/**
 * The trace measures the samples that go into the take (3.1.4).
 *
 * Before, the level came from an analyser on a second AudioContext of its
 * own, reached by wrapping getUserMedia. Where a webview keeps that context
 * suspended, or does not let getUserMedia be wrapped, the trace stayed flat
 * and said "No sound from mic" while the take itself had the voice. Now the
 * recorder measures each block it keeps, so the trace moves exactly when
 * something is recorded, and stays flat exactly when the take is silent.
 *
 * Run: npx vitest run src/hooks/__tests__/mic-level-from-the-take.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAudioRecorder, pcmLevel } from '../../api/voice'
import { LEVEL_INTERVAL_MS, levelFromSamples, meterFor, startRecorderMeter, voiceLevel } from '../useVoice'

class FakeNode { connect() {} disconnect() {} }
let processor: { onaudioprocess: ((e: unknown) => void) | null } | null = null
class FakeContext {
  sampleRate = 48000
  state = 'running'
  destination = new FakeNode()
  createMediaStreamSource() { return new FakeNode() }
  createScriptProcessor() { processor = Object.assign(new FakeNode(), { onaudioprocess: null }); return processor }
  createGain() { return Object.assign(new FakeNode(), { gain: { value: 1 } }) }
  close() { return Promise.resolve() }
}

function feed(samples: Float32Array) {
  processor!.onaudioprocess!({ inputBuffer: { getChannelData: () => samples } })
}

const tone = (amp: number, n = 4096) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(i / 7))

beforeEach(() => {
  processor = null
  vi.stubGlobal('window', { AudioContext: FakeContext })
  const track = { stop: () => {} }
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }), enumerateDevices: async () => [] } })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('pcmLevel', () => {
  it('is 0 for silence and nothing, and grows with the voice', () => {
    expect(pcmLevel([])).toBe(0)
    expect(pcmLevel(new Float32Array(512))).toBe(0)
    const quiet = pcmLevel(tone(0.02))
    const loud = pcmLevel(tone(0.2))
    expect(quiet).toBeGreaterThan(0)
    expect(loud).toBeGreaterThan(quiet)
    expect(pcmLevel(tone(1))).toBe(1)
  })

  it('reads the same as the analyser scale for the same sound', () => {
    const floats = tone(0.1, 256)
    const bytes = Array.from(floats, (v) => Math.round(128 + v * 128))
    expect(Math.abs(pcmLevel(floats) - levelFromSamples(bytes))).toBeLessThan(0.02)
  })
})

describe('the recorder measures what it keeps', () => {
  it('level follows the blocks while recording, and is 0 after', async () => {
    const recorder = createAudioRecorder()
    await recorder.start()
    expect(recorder.level!()).toBe(0)
    feed(tone(0.15))
    expect(recorder.level!()).toBeGreaterThan(0.3)
    feed(new Float32Array(4096))
    expect(recorder.level!()).toBe(0)
    feed(tone(0.15))
    await recorder.stop()
    expect(recorder.level!()).toBe(0)
  })
})

describe('the meter of the hook', () => {
  it('reports the recorder reading to the trace and drops to 0 when stopped', () => {
    vi.useFakeTimers()
    let reading = 0.5
    const meter = startRecorderMeter({ level: () => reading })!
    expect(meter).not.toBeNull()
    vi.advanceTimersByTime(LEVEL_INTERVAL_MS)
    expect(voiceLevel()).toBeCloseTo(0.5)
    reading = 0
    vi.advanceTimersByTime(LEVEL_INTERVAL_MS * 10)
    expect(voiceLevel()).toBeLessThan(0.06) // falls slowly, but falls
    meter.stop()
    expect(voiceLevel()).toBe(0)
  })

  it('prefers the recorder; without a reading and without a stream there is no meter', () => {
    vi.useFakeTimers()
    const own = meterFor({ level: () => 0.4 }, null)
    expect(own).not.toBeNull()
    own!.stop()
    expect(meterFor({}, null)).toBeNull()
    expect(startRecorderMeter({})).toBeNull()
  })
})
