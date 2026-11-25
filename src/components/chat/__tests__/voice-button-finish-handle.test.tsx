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
  render(<VoiceButton ref={ref} onTranscript={onTranscript} onRecordingChange={onRecordingChange} />)
  return { ref, onTranscript, onRecordingChange }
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
    await act(async () => { fireEvent.click(button) })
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

  it('a keyboard press still starts through the click', async () => {
    voice.recording = false
    mount()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start voice input' })) })
    expect(voice.startRecording).toHaveBeenCalledTimes(1)
  })
})
