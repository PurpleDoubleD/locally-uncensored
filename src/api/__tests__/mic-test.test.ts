// The microphone test of Settings (W52, 3.1.4): the session's own way of
// opening the microphone, the level on the threshold's scale, and never an
// open microphone after the test.
//
// Run: npx vitest run src/api/__tests__/mic-test.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const opened = vi.hoisted(() => ({ constraints: [] as unknown[], track: { stop: vi.fn(), addEventListener: vi.fn() } }))
vi.mock('../microphone', () => ({
  openMicrophone: vi.fn(async (audio: unknown) => {
    opened.constraints.push(audio)
    return { getTracks: () => [opened.track], getAudioTracks: () => [opened.track] }
  }),
}))

import { MIC_TEST_MS, startMicTest } from '../mic-test'
import { openMicrophone } from '../microphone'

let contexts: Array<{ state: string }> = []
let wave = 0
class FakeContext {
  state = 'running'
  constructor() { contexts.push(this) }
  resume() { return Promise.resolve() }
  close() { this.state = 'closed'; return Promise.resolve() }
  createMediaStreamSource() { return { connect() {}, disconnect() {} } }
  createAnalyser() {
    return { fftSize: 0, getFloatTimeDomainData(buffer: Float32Array) { buffer.fill(wave) } }
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  contexts = []
  wave = 0
  opened.constraints = []
  opened.track.stop.mockClear()
  vi.stubGlobal('window', { AudioContext: FakeContext })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the microphone test', () => {
  it('opens like a session, reports the level, and ends by itself after the limit', async () => {
    const levels: number[] = []
    const onEnd = vi.fn()
    await startMicTest((level) => levels.push(level), onEnd)
    expect(opened.constraints[0]).toMatchObject({ echoCancellation: true, noiseSuppression: true, autoGainControl: true })
    wave = 0.1
    vi.advanceTimersByTime(100)
    expect(levels.at(-1)).toBeCloseTo(0.4)
    vi.advanceTimersByTime(MIC_TEST_MS)
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(levels.at(-1)).toBe(0)
    expect(opened.track.stop).toHaveBeenCalled()
    expect(contexts[0].state).toBe('closed')
  })

  it('stop() ends it once, and a refused microphone leaves no context behind', async () => {
    const onEnd = vi.fn()
    const test = await startMicTest(() => {}, onEnd)
    test.stop()
    test.stop()
    expect(onEnd).toHaveBeenCalledTimes(1)
    vi.mocked(openMicrophone).mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'NotAllowedError' }))
    await expect(startMicTest(() => {}, () => {})).rejects.toThrow('no')
    expect(contexts[1].state).toBe('closed')
  })
})
