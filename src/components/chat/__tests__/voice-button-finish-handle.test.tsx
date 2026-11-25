// @vitest-environment jsdom
/**
 * The microphone hands the composer the same end as a click (3.1.4): finish()
 * stops the take, writes the words through onTranscript and gives them back;
 * cancel() drops the take. Enter and Escape in the composer use these.
 *
 * Run: npx vitest run src/components/chat/__tests__/voice-button-finish-handle.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { createRef } from 'react'
import { useVoiceStore } from '../../../stores/voiceStore'

const voice = vi.hoisted(() => ({
  stopRecording: vi.fn(async () => '  spoken words  '),
  cancelRecording: vi.fn(async () => {}),
}))
vi.mock('../../../hooks/useVoice', () => ({
  useVoice: () => ({
    isRecording: true, isTranscribing: false, sttSupported: true, sttError: null,
    clearSttError: () => {}, startRecording: async () => true,
    stopRecording: voice.stopRecording, cancelRecording: voice.cancelRecording,
    recheckStt: async () => true, maxRecordingMs: 0,
  }),
}))

import { VoiceButton, type VoiceButtonHandle } from '../VoiceButton'

beforeEach(() => {
  voice.stopRecording.mockClear()
  voice.cancelRecording.mockClear()
})
afterEach(() => {
  cleanup()
  useVoiceStore.setState({ isRecording: false })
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
