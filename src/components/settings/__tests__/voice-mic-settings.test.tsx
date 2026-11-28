// @vitest-environment jsdom
/**
 * How a Voice session listens, in Settings, Voice & Remote (W52, 3.1.4):
 * push to talk, the microphone threshold with its test, echo protection.
 *
 * Run: npx vitest run src/components/settings/__tests__/voice-mic-settings.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const test = vi.hoisted(() => ({
  onLevel: null as ((level: number) => void) | null,
  onEnd: null as (() => void) | null,
  stop: vi.fn(),
  fail: null as unknown,
  /** Holds the start, like a permission prompt that is still up. */
  gate: null as Promise<void> | null,
}))
vi.mock('../../../api/mic-test', () => ({
  startMicTest: vi.fn(async (onLevel: (level: number) => void, onEnd: () => void) => {
    if (test.gate) await test.gate
    if (test.fail) throw test.fail
    test.onLevel = onLevel
    test.onEnd = onEnd
    return { stop: () => { test.stop(); onLevel(0); onEnd() } }
  }),
}))

import { VoiceMicSettings } from '../VoiceMicSettings'
import { useVoiceStore } from '../../../stores/voiceStore'
import { startMicTest } from '../../../api/mic-test'

beforeEach(() => {
  useVoiceStore.setState({ loopTalkMode: 'hands-free', loopMicThreshold: 0, loopEchoGuard: false })
  test.stop.mockClear()
  test.fail = null
  test.gate = null
  vi.mocked(startMicTest).mockClear()
})
afterEach(() => cleanup())

describe('the Voice rows in Settings', () => {
  it('start as Voice behaves today: hands-free, no threshold, no echo protection', () => {
    render(<VoiceMicSettings />)
    expect((screen.getByTestId('voice-talk-mode') as HTMLSelectElement).value).toBe('hands-free')
    expect(screen.getByRole('slider', { name: 'Voice: microphone threshold' }).getAttribute('aria-valuetext')).toBe('Off')
    expect(screen.getByRole('switch', { name: "Voice: don't listen while it speaks" }).getAttribute('aria-checked')).toBe('false')
    expect(screen.queryByTestId('voice-mic-threshold-line')).toBeNull()
  })

  it('every row writes its setting, and the hint follows the choice', () => {
    render(<VoiceMicSettings />)
    fireEvent.change(screen.getByTestId('voice-talk-mode'), { target: { value: 'push-to-talk' } })
    expect(useVoiceStore.getState().loopTalkMode).toBe('push-to-talk')
    expect(screen.getByTestId('voice-mic-settings').textContent).toContain('only while you hold Space or the microphone button')
    fireEvent.change(screen.getByRole('slider', { name: 'Voice: microphone threshold' }), { target: { value: '35' } })
    expect(useVoiceStore.getState().loopMicThreshold).toBe(35)
    fireEvent.click(screen.getByRole('switch', { name: "Voice: don't listen while it speaks" }))
    expect(useVoiceStore.getState().loopEchoGuard).toBe(true)
  })

  it('the test shows the level against the line, green over it and grey under it, and stops', async () => {
    useVoiceStore.setState({ loopMicThreshold: 50 })
    render(<VoiceMicSettings />)
    const line = screen.getByTestId('voice-mic-threshold-line')
    expect(line.style.left).toBe('25%')
    await act(async () => { fireEvent.click(screen.getByTestId('voice-mic-test')) })
    expect(startMicTest).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('voice-mic-test').textContent).toBe('Stop test')
    const meter = screen.getByRole('meter', { name: 'Microphone level' })
    const bar = meter.firstElementChild as HTMLElement
    act(() => test.onLevel!(0.1))
    expect(meter.getAttribute('aria-valuenow')).toBe('10')
    expect(bar.className).toContain('bg-gray-400')
    act(() => test.onLevel!(0.4))
    expect(bar.style.width).toBe('40%')
    expect(bar.className).toContain('bg-green-500')
    await act(async () => { fireEvent.click(screen.getByTestId('voice-mic-test')) })
    expect(test.stop).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('voice-mic-test').textContent).toBe('Test microphone')
    expect(meter.getAttribute('aria-valuenow')).toBe('0')
  })

  it('leaving Settings closes the microphone of a running test', async () => {
    const view = render(<VoiceMicSettings />)
    await act(async () => { fireEvent.click(screen.getByTestId('voice-mic-test')) })
    view.unmount()
    expect(test.stop).toHaveBeenCalledTimes(1)
  })

  it('a refused microphone says why, and the button is ready again', async () => {
    test.fail = Object.assign(new Error('no'), { name: 'NotAllowedError' })
    render(<VoiceMicSettings />)
    await act(async () => { fireEvent.click(screen.getByTestId('voice-mic-test')) })
    expect(screen.getByRole('alert').textContent).toBe('The microphone is blocked for this app.')
    expect(screen.getByTestId('voice-mic-test').textContent).toBe('Test microphone')
  })

  it('a click while the microphone is still opening calls it off: no second test, and it closes once open', async () => {
    let open!: () => void
    test.gate = new Promise<void>((resolve) => { open = resolve })
    render(<VoiceMicSettings />)
    await act(async () => { fireEvent.click(screen.getByTestId('voice-mic-test')) })
    expect(screen.getByTestId('voice-mic-test').textContent).toBe('Stop test')
    await act(async () => { fireEvent.click(screen.getByTestId('voice-mic-test')) })
    expect(startMicTest).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('voice-mic-test').textContent).toBe('Test microphone')
    await act(async () => { open() })
    expect(test.stop).toHaveBeenCalledTimes(1)
    expect(startMicTest).toHaveBeenCalledTimes(1)
  })

  it('leaving while the microphone is still opening closes it once open', async () => {
    let open!: () => void
    test.gate = new Promise<void>((resolve) => { open = resolve })
    const view = render(<VoiceMicSettings />)
    await act(async () => { fireEvent.click(screen.getByTestId('voice-mic-test')) })
    view.unmount()
    await act(async () => { open() })
    expect(test.stop).toHaveBeenCalledTimes(1)
  })
})
