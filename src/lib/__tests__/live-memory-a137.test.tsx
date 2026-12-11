// A137: the live memory meters of the Model Manager.
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'

const backendCall = vi.fn()
vi.mock('../../api/backend', () => ({ isTauri: () => true, backendCall: (...a: unknown[]) => backendCall(...a) }))

import { figure, meterRows, parseLiveMemory, useLiveMemory, LIVE_MEMORY_INTERVAL_MS } from '../live-memory'
import { LiveMemoryMeters } from '../../components/models/LiveMemoryMeters'

const G = 1024 ** 3

describe('meterRows', () => {
  it('a PC with a card shows graphics memory, then working memory', () => {
    const rows = meterRows(parseLiveMemory({ ram: { used: 12 * G, total: 32 * G }, gpus: [{ name: 'RTX 4070', used: 3 * G, total: 12 * G }], unified: false, gpuHeld: null, chip: null }))
    expect(rows.map((r) => r.kind)).toEqual(['vram', 'ram'])
    expect(rows[0].figure).toBe('3.0 / 12 GB')
    expect(rows[0].fill).toBeCloseTo(0.25)
    expect(rows[0].details).toEqual(['RTX 4070: 3.0 / 12 GB'])
  })

  it('two cards are one meter with one tooltip line per card', () => {
    const rows = meterRows(parseLiveMemory({ ram: { used: G, total: 16 * G }, gpus: [{ name: 'A', used: 2 * G, total: 8 * G }, { name: 'B', used: 6 * G, total: 24 * G }], unified: false }))
    expect(rows[0].figure).toBe('8.0 / 32 GB')
    expect(rows[0].details).toEqual(['A: 2.0 / 8 GB', 'B: 6.0 / 24 GB'])
  })

  it('without a measured card there is no graphics meter, not a 0', () => {
    const rows = meterRows(parseLiveMemory({ ram: { used: 4 * G, total: 16 * G }, gpus: [], unified: false }))
    expect(rows.map((r) => r.kind)).toEqual(['ram'])
  })

  it('a Mac shows one meter for the shared pool, the graphics part inside it', () => {
    const rows = meterRows(parseLiveMemory({ ram: { used: 20 * G, total: 48 * G }, gpus: [], unified: true, gpuHeld: 9 * G, chip: 'Apple M4 Pro' }))
    expect(rows).toHaveLength(1)
    expect(rows[0].kind).toBe('shared')
    expect(rows[0].gpuFill).toBeCloseTo(9 / 48)
    expect(rows[0].details[0]).toBe('Apple M4 Pro: 20.0 / 48 GB in use')
    expect(rows[0].details[1]).toContain('9.0 GB')
  })

  it('nothing to draw from a broken answer', () => {
    expect(meterRows(parseLiveMemory(null))).toEqual([])
    expect(meterRows(parseLiveMemory({ ram: { used: 1, total: 0 }, gpus: 'x' }))).toEqual([])
  })

  it('figures', () => {
    expect(figure(6.14 * G, 16 * G)).toBe('6.1 / 16 GB')
    expect(figure(120 * G, 128 * G)).toBe('120 / 128 GB')
  })
})

describe('useLiveMemory', () => {
  beforeEach(() => { vi.useFakeTimers(); backendCall.mockReset() })
  afterEach(() => { vi.useRealTimers() })

  function Probe() {
    const m = useLiveMemory()
    return <span data-testid="ram">{m?.ram ? String(m.ram.used / G) : 'none'}</span>
  }

  it('reads about once a second and the meter follows a load and an unload', async () => {
    let used = 4
    backendCall.mockImplementation(async () => ({ ram: { used: used * G, total: 32 * G }, gpus: [], unified: false }))
    render(<Probe />)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('ram').textContent).toBe('4')
    used = 12 // a model was loaded
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_MEMORY_INTERVAL_MS) })
    expect(screen.getByTestId('ram').textContent).toBe('12')
    used = 5 // and unloaded again
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_MEMORY_INTERVAL_MS) })
    expect(screen.getByTestId('ram').textContent).toBe('5')
    expect(backendCall).toHaveBeenCalledWith('memory_live')
  })

  it('stops asking once the page is closed', async () => {
    backendCall.mockResolvedValue({ ram: { used: G, total: 8 * G }, gpus: [], unified: false })
    const { unmount } = render(<Probe />)
    await act(async () => { await Promise.resolve() })
    unmount()
    const calls = backendCall.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * LIVE_MEMORY_INTERVAL_MS) })
    expect(backendCall.mock.calls.length).toBe(calls)
  })

  it('asks nothing while the window is hidden and resumes when it is back', async () => {
    backendCall.mockResolvedValue({ ram: { used: G, total: 8 * G }, gpus: [], unified: false })
    render(<Probe />)
    await act(async () => { await Promise.resolve() })
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_MEMORY_INTERVAL_MS) })
    const calls = backendCall.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * LIVE_MEMORY_INTERVAL_MS) })
    expect(backendCall.mock.calls.length).toBe(calls)
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await Promise.resolve() })
    expect(backendCall.mock.calls.length).toBe(calls + 1)
    hidden.mockRestore()
  })

  it('gives up after three failures (no such command)', async () => {
    backendCall.mockRejectedValue(new Error('Unknown backend command: memory_live'))
    render(<Probe />)
    await act(async () => { await vi.advanceTimersByTimeAsync(20 * LIVE_MEMORY_INTERVAL_MS) })
    expect(backendCall).toHaveBeenCalledTimes(3)
    expect(screen.getByTestId('ram').textContent).toBe('none')
  })
})

describe('LiveMemoryMeters', () => {
  beforeEach(() => { vi.useFakeTimers(); backendCall.mockReset() })
  afterEach(() => { vi.useRealTimers() })

  it('a PC without a card: the RAM meter only', async () => {
    backendCall.mockResolvedValue({ ram: { used: 6 * G, total: 16 * G }, gpus: [], unified: false })
    const { container } = render(<LiveMemoryMeters />)
    await act(async () => { await Promise.resolve() })
    expect(container.querySelector('[data-meter="ram"]')).not.toBeNull()
    expect(container.querySelector('[data-meter="vram"]')).toBeNull()
    expect(container.querySelector('[data-meter="ram"]')?.getAttribute('title')).toContain('6.0 / 16 GB')
  })

  it('shows the fallback until the first answer', () => {
    backendCall.mockReturnValue(new Promise(() => {}))
    render(<LiveMemoryMeters fallback={<p>48 GB memory</p>} />)
    expect(screen.getByText('48 GB memory')).toBeTruthy()
  })
})
