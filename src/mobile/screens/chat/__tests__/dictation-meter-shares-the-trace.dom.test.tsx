// @vitest-environment jsdom
/**
 * The phone chat draws the same microphone trace as the desktop and web
 * composer (3.1.4): waveform and running time, no word about silence. Before
 * the take has real sound the line says the microphone is starting, so
 * nobody talks into it too early.
 *
 * Run: npx vitest run src/mobile/screens/chat/__tests__/dictation-meter-shares-the-trace.dom.test.tsx
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useVoiceStore } from '../../../../stores/voiceStore'

const mic = vi.hoisted(() => ({ level: 0 }))
vi.mock('../../../../hooks/useVoice', async (orig) => ({
  ...(await orig<typeof import('../../../../hooks/useVoice')>()),
  voiceLevel: () => mic.level,
}))

import { DictationMeter } from '../parts/ComposerParts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  mic.level = 0
  useVoiceStore.getState().setMicLive(null)
})

describe('the dictation meter of the phone chat', () => {
  it('says the microphone is starting until the first sound, then holds the shared trace', () => {
    const onStop = vi.fn()
    render(<DictationMeter since={Date.now()} transcribing={false} onStop={onStop} />)
    const meter = screen.getByTestId('m-chat-dictation')
    expect(meter.querySelector('[data-testid="mic-level-trace"]')).toBeNull()
    expect(screen.getByRole('progressbar', { name: 'Starting microphone' })).toBeTruthy()
    act(() => { useVoiceStore.getState().setMicLive(Date.now()) })
    expect(meter.querySelector('[data-testid="mic-level-trace"]')).toBeTruthy()
    expect(screen.getByTestId('mic-level-clock').textContent).toBe('0:00')
    fireEvent.click(meter)
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  it('moves with the voice', () => {
    vi.useFakeTimers()
    mic.level = 0.4
    useVoiceStore.getState().setMicLive(Date.now())
    render(<DictationMeter since={Date.now()} transcribing={false} onStop={() => {}} />)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(Number(screen.getByTestId('mic-level-trace').getAttribute('data-peak'))).toBeGreaterThan(30)
  })

  it('stays flat in silence and says nothing about it', () => {
    vi.useFakeTimers()
    useVoiceStore.getState().setMicLive(Date.now())
    render(<DictationMeter since={Date.now()} transcribing={false} onStop={() => {}} />)
    act(() => { vi.advanceTimersByTime(5000) })
    expect(screen.getByTestId('mic-level-trace').getAttribute('data-peak')).toBe('0')
    expect(screen.getByTestId('m-chat-dictation').textContent).not.toMatch(/sound|heard/i)
  })

  it('shows no trace while the words are written down', () => {
    useVoiceStore.getState().setMicLive(Date.now())
    render(<DictationMeter since={Date.now()} transcribing onStop={() => {}} />)
    expect(screen.getByTestId('m-chat-dictation').getAttribute('data-state')).toBe('transcribing')
    expect(screen.queryByTestId('mic-level-trace')).toBeNull()
  })
})
