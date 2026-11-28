// @vitest-environment jsdom
/**
 * The composer shows the live microphone trace while a take runs, and only
 * then (David, 14.11.2026). One composer serves Chat, Agent and Code.
 * Since 3.1.4 only once the take has real sound: before that the button
 * spins and the field says the microphone is starting.
 *
 * Run: npx vitest run src/components/chat/__tests__/mic-level-in-the-composer.test.tsx
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useVoiceStore } from '../../../stores/voiceStore'

vi.mock('../VoiceButton', () => ({
  VoiceButton: ({ onRecordingChange }: { onRecordingChange?: (r: boolean) => void }) => (
    <>
      <button type="button" onClick={() => onRecordingChange?.(true)}>fake start</button>
      <button type="button" onClick={() => onRecordingChange?.(false)}>fake stop</button>
    </>
  ),
}))

import { ChatInput } from '../ChatInput'

afterEach(() => {
  cleanup()
  useVoiceStore.getState().setMicLive(null)
})

describe('the composer and the microphone', () => {
  it('shows the trace only once the take has sound, and takes it away after', () => {
    const view = render(<ChatInput onSend={() => {}} onStop={() => {}} isGenerating={false} modelReady={() => true} />)
    const field = view.container.querySelector('textarea[data-lu-composer]') as HTMLTextAreaElement
    expect(screen.queryByTestId('mic-level-trace')).toBeNull()
    act(() => { fireEvent.click(screen.getByText('fake start')) })
    // Pressed, but no sound yet: no trace, the field says it is starting.
    expect(screen.queryByTestId('mic-level-trace')).toBeNull()
    expect(field.placeholder).toBe('Starting microphone...')
    act(() => { useVoiceStore.getState().setMicLive(Date.now()) })
    expect(screen.getByTestId('mic-level-trace')).toBeTruthy()
    expect(screen.getByTestId('mic-level-clock').textContent).toBe('0:00')
    expect(field.placeholder).toBe('Recording...')
    act(() => { fireEvent.click(screen.getByText('fake stop')) })
    expect(screen.queryByTestId('mic-level-trace')).toBeNull()
  })
})
