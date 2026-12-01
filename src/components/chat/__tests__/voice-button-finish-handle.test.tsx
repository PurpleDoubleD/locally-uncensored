// @vitest-environment jsdom
/**
 * The microphone hands the composer the same end as a click (3.1.4): finish()
 * stops the take, writes the words through onTranscript and gives them back;
 * cancel() drops the take. Enter and Escape in the composer use these.
 *
 * Run: npx vitest run src/components/chat/__tests__/voice-button-finish-handle.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { useVoiceStore } from '../../../stores/voiceStore'

const voice = vi.hoisted(() => ({
  stopRecording: vi.fn(async () => '  spoken words  '),
  cancelRecording: vi.fn(async () => {}),
  startRecording: vi.fn(async () => true),
  recording: true,
}))
vi.mock('../../../api/voice', () => ({ warmAudio: vi.fn(() => null) }))
vi.mock('../../../hooks/useVoice', () => ({
  useVoice: () => ({
    isRecording: voice.recording, isTranscribing: false, sttSupported: true, sttError: null,
    clearSttError: () => {}, startRecording: voice.startRecording,
    stopRecording: voice.stopRecording, cancelRecording: voice.cancelRecording,
    recheckStt: async () => true, maxRecordingMs: 0,
  }),
}))

import { VoiceButton, type VoiceButtonHandle } from '../VoiceButton'

beforeEach(() => {
  voice.stopRecording.mockClear()
  voice.cancelRecording.mockClear()
  voice.startRecording.mockClear()
  voice.recording = true
})
afterEach(() => {
  cleanup()
  useVoiceStore.setState({ isRecording: false, micLiveAt: null })
})

function mount() {
  const ref = createRef<VoiceButtonHandle>()
  const onTranscript = vi.fn()
  const onRecordingChange = vi.fn()
  const ui = () => <VoiceButton ref={ref} onTranscript={onTranscript} onRecordingChange={onRecordingChange} />
  const view = render(ui())
  return { ref, onTranscript, onRecordingChange, rerender: () => view.rerender(ui()) }
}

describe('the handle of the microphone', () => {
  it('finish() ends the running take and hands back its words', async () => {
    useVoiceStore.setState({ isRecording: true })
    const { ref, onTranscript, onRecordingChange } = mount()
    let words: string | null = null
    await act(async () => { words = await ref.current!.finish() })
    expect(words).toBe('spoken words')
    expect(onTranscript).toHaveBeenCalledWith('spoken words')
    expect(onRecordingChange).toHaveBeenCalledWith(false)
    expect(voice.stopRecording).toHaveBeenCalledTimes(1)
    expect(voice.cancelRecording).not.toHaveBeenCalled()
  })

  it('finish() without a take does nothing and says so with null', async () => {
    const { ref, onTranscript } = mount()
    let words: string | null = 'x'
    await act(async () => { words = await ref.current!.finish() })
    expect(words).toBeNull()
    expect(voice.stopRecording).not.toHaveBeenCalled()
    expect(onTranscript).not.toHaveBeenCalled()
  })

  it('cancel() drops the take without words', () => {
    useVoiceStore.setState({ isRecording: true })
    const { ref, onTranscript, onRecordingChange } = mount()
    act(() => { ref.current!.cancel() })
    expect(voice.cancelRecording).toHaveBeenCalledTimes(1)
    expect(voice.stopRecording).not.toHaveBeenCalled()
    expect(onTranscript).not.toHaveBeenCalled()
    expect(onRecordingChange).toHaveBeenCalledWith(false)
  })
})

describe('the start of a take (3.1.4)', () => {
  it('starts on pointer down, spins until the first sound, and the click of the same press does not start again', async () => {
    voice.recording = false
    const { onRecordingChange } = mount()
    const button = screen.getByRole('button', { name: 'Start voice input' })
    await act(async () => { fireEvent.pointerDown(button, { button: 0 }) })
    expect(voice.startRecording).toHaveBeenCalledTimes(1)
    expect(onRecordingChange).toHaveBeenCalledWith(true)
    await act(async () => { fireEvent.click(button, { detail: 1 }) })
    expect(voice.startRecording).toHaveBeenCalledTimes(1)
    // Pressed, no sound yet: a spinner, no pulse.
    const starting = screen.getByRole('button', { name: 'Starting microphone' })
    expect(starting.getAttribute('aria-busy')).toBe('true')
    expect(starting.querySelector('.animate-spin')).toBeTruthy()
    expect(starting.querySelector('.lu-control__pulse')).toBeNull()
    // The first sound: the spinner goes, and the start time is kept for checks.
    act(() => { useVoiceStore.getState().setMicLive(Date.now()) })
    const live = screen.getByRole('button', { name: 'Start voice input' })
    expect(live.getAttribute('aria-busy')).toBeNull()
    expect(live.querySelector('.animate-spin')).toBeNull()
    expect(Number(live.getAttribute('data-start-ms'))).toBeGreaterThanOrEqual(0)
  })

  it('a start the microphone refuses stops the spinner', async () => {
    voice.recording = false
    voice.startRecording.mockResolvedValueOnce(false)
    const { onRecordingChange } = mount()
    await act(async () => { fireEvent.pointerDown(screen.getByRole('button', { name: 'Start voice input' }), { button: 0 }) })
    expect(onRecordingChange).toHaveBeenLastCalledWith(false)
    expect(screen.queryByRole('button', { name: 'Starting microphone' })).toBeNull()
  })

  // 01.12.2026: the press swaps the icon under the pointer, so the browser
  // sends no click for it. The next click, on Stop within 1.5 s, was taken for
  // the missing one and the take went on. Seen 6 of 6 times in Chromium.
  it('a stop right after the start ends the take, also when the first press sent no click', async () => {
    voice.recording = false
    const { rerender } = mount()
    await act(async () => { fireEvent.pointerDown(screen.getByRole('button', { name: 'Start voice input' }), { button: 0 }) })
    expect(voice.startRecording).toHaveBeenCalledTimes(1)
    voice.recording = true
    useVoiceStore.getState().setMicLive(Date.now())
    rerender()
    const stop = screen.getByRole('button', { name: 'Stop recording' })
    await act(async () => { fireEvent.pointerDown(stop, { button: 0 }) })
    await act(async () => { fireEvent.click(stop, { detail: 1 }) })
    expect(voice.stopRecording).toHaveBeenCalledTimes(1)
  })

  it('a stop with the keyboard right after a press that sent no click ends the take', async () => {
    voice.recording = false
    const { rerender } = mount()
    await act(async () => { fireEvent.pointerDown(screen.getByRole('button', { name: 'Start voice input' }), { button: 0 }) })
    voice.recording = true
    useVoiceStore.getState().setMicLive(Date.now())
    rerender()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop recording' }), { detail: 0 }) })
    expect(voice.stopRecording).toHaveBeenCalledTimes(1)
  })

  it('a keyboard press still starts through the click', async () => {
    voice.recording = false
    mount()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start voice input' })) })
    expect(voice.startRecording).toHaveBeenCalledTimes(1)
  })
})
