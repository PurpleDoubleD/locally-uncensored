// @vitest-environment jsdom
/**
 * 3.1.4: the Read aloud button speaks in the voice of Voice. When Pocket TTS
 * cannot (language, engine missing, failure), Piper reads English, then the
 * system voice, and the button says so. When the engine is missing the first
 * click installs it in sight, then reads.
 *
 * Run: npx vitest run src/hooks/__tests__/read-aloud-pocket-ladder.dom.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { standOn } from '../../test-support/devices'

const voice = vi.hoisted(() => ({
  synthesizeNeural: vi.fn(async () => 'blob:piper'),
  recheckTtsAvailable: vi.fn(async () => false),
  playNeuralAudio: vi.fn(async () => {}),
  stopNeuralAudio: vi.fn(),
  stopSpeaking: vi.fn(),
  isSpeechSynthesisSupported: vi.fn(() => true),
  speak: vi.fn(async () => {}),
  speakStreaming: vi.fn(async (_text: string, ..._rest: unknown[]) => {}),
  getVoicesAsync: vi.fn(async () => []),
}))
const pocket = vi.hoisted(() => ({
  pocketReadiness: vi.fn(),
  readWithPocket: vi.fn(async (_pieces: string[], _opts: { stopped: () => boolean }) => 1),
}))
const setup = vi.hoisted(() => ({ startReadAloudSetup: vi.fn(async () => {}), offerDeclined: vi.fn(() => false) }))
vi.mock('../../api/voice', async (orig) => ({ ...((await orig()) as object), ...voice }))
vi.mock('../../api/pocket-speech', async (orig) => ({ ...((await orig()) as object), ...pocket }))
vi.mock('../../stores/readAloudSetupStore', async (orig) => ({ ...((await orig()) as object), ...setup }))
vi.mock('../../api/backend', async (orig) => ({ ...((await orig()) as object), isTauri: () => true }))
// The desktop app's window events (useVoice listens for app:hidden there).
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('../../lib/logger', () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock('../../stores/cloudAuthStore', async (orig) => ({ ...((await orig()) as object), deriveCloudAvailable: () => false }))

import { useVoice, stopSpeechPlayback } from '../useVoice'
import { useVoiceStore } from '../../stores/voiceStore'
import { PocketSpeechMiss } from '../../api/pocket-speech'

beforeEach(() => {
  standOn('mac')
  for (const fn of [...Object.values(voice), ...Object.values(pocket), ...Object.values(setup)]) fn.mockClear()
  pocket.pocketReadiness.mockReset()
  pocket.pocketReadiness.mockResolvedValue({ ready: true })
  pocket.readWithPocket.mockReset()
  pocket.readWithPocket.mockResolvedValue(1)
  useVoiceStore.setState({ isSpeaking: false, ttsFallbackReason: 'old', ttsEnabled: true, ttsAvailable: false, ttsMode: 'pocket', externalTtsUrl: '' })
})
afterEach(() => {
  cleanup()
  stopSpeechPlayback()
})

async function read(text: string) {
  const { result } = renderHook(() => useVoice())
  await act(async () => { await result.current.speakTextStreaming(text) })
}

describe('read-aloud in the voice of Voice', () => {
  it('reads with Pocket TTS in the language of the answer, nobody else', async () => {
    await read('Das ist eine gute Frage, und ich kann dir sagen, wie es geht.')
    expect(pocket.pocketReadiness).toHaveBeenCalledWith('german')
    expect(pocket.readWithPocket).toHaveBeenCalledTimes(1)
    expect((pocket.readWithPocket.mock.calls[0] as unknown[])[1]).toMatchObject({ language: 'german' })
    expect(voice.synthesizeNeural).not.toHaveBeenCalled()
    expect(voice.speakStreaming).not.toHaveBeenCalled()
    expect(useVoiceStore.getState().ttsFallbackReason).toBeNull()
  })

  it('a missing engine is installed by the first click, in sight, and nothing else speaks', async () => {
    pocket.pocketReadiness.mockResolvedValue({ ready: false, miss: { kind: 'not-installed' }, offer: { kind: 'engine', bytes: 700 << 20 } })
    await read('Hello there, this is the answer.')
    expect(setup.startReadAloudSetup).toHaveBeenCalledWith({ kind: 'engine', bytes: 700 << 20 }, 'Hello there, this is the answer.', expect.any(Function))
    expect(pocket.readWithPocket).not.toHaveBeenCalled()
    expect(voice.speakStreaming).not.toHaveBeenCalled()
    expect(useVoiceStore.getState().isSpeaking).toBe(false)
  })

  it('after a cancelled install: Piper for English, and the button says so', async () => {
    setup.offerDeclined.mockReturnValueOnce(true)
    useVoiceStore.setState({ ttsAvailable: true })
    pocket.pocketReadiness.mockResolvedValue({ ready: false, miss: { kind: 'not-installed' }, offer: { kind: 'engine', bytes: 1 } })
    await read('Hello there, this is the answer.')
    expect(setup.startReadAloudSetup).not.toHaveBeenCalled()
    expect(voice.synthesizeNeural).toHaveBeenCalledTimes(1)
    expect(voice.speakStreaming).not.toHaveBeenCalled()
    expect(useVoiceStore.getState().ttsFallbackReason).toBe('The voice of Voice is not installed. Piper read it instead.')
  })

  it('a language Pocket TTS does not speak goes to the system voice, never to English Piper', async () => {
    useVoiceStore.setState({ ttsAvailable: true })
    await read('C’est une bonne question et vous pouvez aussi le faire avec le modèle dans la page.')
    expect(pocket.pocketReadiness).not.toHaveBeenCalled()
    expect(voice.synthesizeNeural).not.toHaveBeenCalled()
    expect(voice.speakStreaming).toHaveBeenCalledTimes(1)
    expect(useVoiceStore.getState().ttsFallbackReason).toBe('Pocket TTS does not speak French. The system voice read it instead.')
  })

  it('Pocket TTS failing: Piper, and when Piper fails too, the system voice', async () => {
    useVoiceStore.setState({ ttsAvailable: true })
    pocket.readWithPocket.mockRejectedValue(new PocketSpeechMiss({ kind: 'failed', detail: 'HTTP 500' }))
    voice.synthesizeNeural.mockRejectedValueOnce(new Error('piper gone'))
    await read('Hello there, this is the answer.')
    expect(voice.synthesizeNeural).toHaveBeenCalledTimes(1)
    expect(voice.speakStreaming).toHaveBeenCalledTimes(1)
    expect(useVoiceStore.getState().ttsFallbackReason).toBe('Pocket TTS failed (HTTP 500). The system voice read it instead.')
  })

  it('what was already heard is not read again in the next voice', async () => {
    const miss = new PocketSpeechMiss({ kind: 'failed', detail: 'x' })
    miss.played = 1
    pocket.readWithPocket.mockRejectedValue(miss)
    await read('First sentence is here and long enough. Second sentence follows now.')
    expect(voice.speakStreaming).toHaveBeenCalledTimes(1)
    expect(voice.speakStreaming.mock.calls[0][0]).toBe('Second sentence follows now.')
  })

  it('Stop during Pocket TTS hands nothing to another voice', async () => {
    pocket.readWithPocket.mockImplementation(async (_pieces: string[], opts: { stopped: () => boolean }) => {
      stopSpeechPlayback()
      expect(opts.stopped()).toBe(true)
      throw new PocketSpeechMiss({ kind: 'failed', detail: 'aborted' })
    })
    await read('Hello there, this is the answer.')
    expect(voice.synthesizeNeural).not.toHaveBeenCalled()
    expect(voice.speakStreaming).not.toHaveBeenCalled()
    expect(useVoiceStore.getState().isSpeaking).toBe(false)
  })

  it('a chosen external voice keeps its road', async () => {
    useVoiceStore.setState({ ttsMode: 'external', externalTtsUrl: 'http://127.0.0.1:1/v1/audio/speech' })
    await read('Hello there, this is the answer.')
    expect(pocket.pocketReadiness).not.toHaveBeenCalled()
  })
})
