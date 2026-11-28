// @vitest-environment jsdom
/**
 * The live trace of the microphone while a dictation records (David,
 * 14.11.2026): flat in silence, moving with the voice, the running time next
 * to it. Since 3.1.4 it says nothing about silence (David, 25.11.2026).
 *
 * Run: npx vitest run src/components/voice/__tests__/mic-level-trace.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

const mic = vi.hoisted(() => ({ level: 0 }))
vi.mock('../../../hooks/useVoice', () => ({
  LEVEL_INTERVAL_MS: 90,
  voiceLevel: () => mic.level,
}))

import { MicLevelTrace } from '../MicLevelTrace'
import { BAR_FLOOR, LEVEL_HISTORY } from '../../../lib/mic-level'

function heights(): number[] {
  return [...screen.getByTestId('mic-level-bars').querySelectorAll('i')].map((bar) =>
    Number(/scaleY\(([\d.]+)\)/.exec((bar as HTMLElement).style.transform)?.[1]),
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-14T16:00:00Z'))
  mic.level = 0
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('MicLevelTrace', () => {
  it('is a flat line in silence and moves when the voice comes', () => {
    render(<MicLevelTrace since={Date.now()} />)
    expect(heights()).toHaveLength(LEVEL_HISTORY)
    act(() => { vi.advanceTimersByTime(900) })
    expect(heights().every((h) => h === BAR_FLOOR)).toBe(true)

    mic.level = 0.4
    act(() => { vi.advanceTimersByTime(450) })
    const now = heights()
    expect(now[now.length - 1]).toBeGreaterThan(0.6)
    // the newest readings stand, the older ones are still the flat line
    expect(now[0]).toBe(BAR_FLOOR)
  })

  it('shows the running time', () => {
    render(<MicLevelTrace since={Date.now()} />)
    expect(screen.getByTestId('mic-level-clock').textContent).toBe('0:00')
    act(() => { vi.advanceTimersByTime(7_050) })
    expect(screen.getByTestId('mic-level-clock').textContent).toBe('0:07')
  })

  it('says no word about silence, not even after a long quiet stretch', () => {
    const view = render(<MicLevelTrace since={Date.now()} />)
    act(() => { vi.advanceTimersByTime(30_000) })
    expect(view.container.textContent).toBe('0:30')
    expect(view.container.textContent).not.toMatch(/sound|heard|quiet/i)
    expect(screen.getByTestId('mic-level-trace').getAttribute('data-peak')).toBe('0')
  })
})
