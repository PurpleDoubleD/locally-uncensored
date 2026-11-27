// The microphone test of Settings, Voice & Remote (W52, 3.1.4).
//
// Opens the chosen microphone the way a voice session does (echo
// cancellation, noise suppression and gain control on, api/voice-media.ts)
// and reports its loudness on the scale of the threshold (lib/voice/mic-gate.ts),
// so the bar and the line of the threshold mean the same as in a session.
// Nothing is recorded or kept. The test ends by itself after MIC_TEST_MS.

import { openMicrophone } from './microphone'
import { blockLevel } from '../lib/voice/mic-gate'

/** A test never keeps the microphone open longer than this. */
export const MIC_TEST_MS = 20_000
/** How often the level is read. */
const READ_EVERY_MS = 50

export interface MicTest {
  stop(): void
}

/**
 * Start a test. `onLevel` gets the loudness 0 to 1 about 20 times a second,
 * `onEnd` is called once when it ends: by `stop()`, by the time limit or by
 * a lost device.
 */
export async function startMicTest(onLevel: (level: number) => void, onEnd: () => void): Promise<MicTest> {
  const Context: typeof AudioContext | undefined =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Context) throw new Error('This window cannot measure a microphone.')
  // Created before the await, inside the click.
  const context = new Context({ latencyHint: 'interactive' })
  void context.resume().catch(() => {})
  let stream: MediaStream
  try {
    stream = await openMicrophone({ channelCount: { ideal: 1 }, echoCancellation: true, noiseSuppression: true, autoGainControl: true })
  } catch (error) {
    void context.close().catch(() => {})
    throw error
  }
  const source = context.createMediaStreamSource(stream)
  const analyser = context.createAnalyser()
  analyser.fftSize = 2048
  source.connect(analyser)
  const buffer = new Float32Array(new ArrayBuffer(analyser.fftSize * 4))

  let over = false
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buffer)
    onLevel(blockLevel(buffer))
  }, READ_EVERY_MS)
  const limit = setTimeout(() => end(), MIC_TEST_MS)
  const end = () => {
    if (over) return
    over = true
    clearInterval(timer)
    clearTimeout(limit)
    try { source.disconnect() } catch { /* already */ }
    stream.getTracks().forEach((track) => track.stop())
    void context.close().catch(() => {})
    onLevel(0)
    onEnd()
  }
  stream.getAudioTracks()[0]?.addEventListener('ended', end)
  return { stop: end }
}
