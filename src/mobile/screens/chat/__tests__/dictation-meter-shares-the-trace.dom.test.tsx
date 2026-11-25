// @vitest-environment jsdom
/**
 * The phone chat draws the same microphone trace as the desktop and web
 * composer (3.1.4): waveform, running time and "No sound from mic" after a
 * few silent seconds. Before, it had five bars of its own and said "Nothing
 * heard yet" only until the first sound.
 *
 * Run: npx vitest run src/mobile/screens/chat/__tests__/dictation-meter-shares-the-trace.dom.test.tsx
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const mic = vi.hoisted(() => ({ level: 0 }))
vi.mock('../../../../hooks/useVoice', async (orig) => ({
  ...(await orig<typeof import('../../../../hooks/useVoice')>()),
  voiceLevel: () => mic.level,
}))

import { DictationMeter } from '../parts/ComposerParts'
import { NO_SOUND_TEXT } from '../../../../lib/mic-level'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  mic.level = 0
})

describe('the dictation meter of the phone chat', () => {
  it('holds the shared trace while recording; a tap stops the take', () => {
    const onStop = vi.fn()
    render(<DictationMeter since={Date.now()} transcribing={false} onStop={onStop} />)
    const meter = screen.getByTestId('m-chat-dictation')
    expect(meter.querySelector('[data-testid="mic-level-trace"]')).toBeTruthy()
    expect(screen.getByTestId('mic-level-clock').textContent).toBe('0:00')
    fireEvent.click(meter)
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  it('moves with the voice and says nothing about silence while it hears', () => {
    vi.useFakeTimers()
    mic.level = 0.4
    render(<DictationMeter since={Date.now()} transcribing={false} onStop={() => {}} />)
    act(() => { vi.advanceTimersByTime(4000) })
    expect(Number(screen.getByTestId('mic-level-trace').getAttribute('data-peak'))).toBeGreaterThan(30)
    expect(screen.queryByTestId('mic-level-quiet')).toBeNull()
  })

  it('says "No sound from mic" after a few silent seconds', () => {
    vi.useFakeTimers()
    render(<DictationMeter since={Date.now()} transcribing={false} onStop={() => {}} />)
    act(() => { vi.advanceTimersByTime(3500) })
    expect(screen.getByTestId('mic-level-quiet').textContent).toBe(NO_SOUND_TEXT)
    expect(screen.getByTestId('mic-level-trace').getAttribute('data-peak')).toBe('0')
  })

  it('shows no trace while the words are written down', () => {
    render(<DictationMeter since={Date.now()} transcribing onStop={() => {}} />)
    expect(screen.getByTestId('m-chat-dictation').getAttribute('data-state')).toBe('transcribing')
    expect(screen.queryByTestId('mic-level-trace')).toBeNull()
  })
})
