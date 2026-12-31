// @vitest-environment jsdom
/**
 * GH #368, A209: Rust says when ComfyUI ended and what became of it
 * (commands/comfy_alive.rs). One listener for the window, and a run ends once,
 * on the outcome.
 *
 * Run: npx vitest run src/lib/__tests__/comfy-ended.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const sent = vi.hoisted(() => ({ handlers: [] as Array<(e: { payload: unknown }) => void> }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_name: string, cb: (e: { payload: unknown }) => void) => { sent.handlers.push(cb); return () => {} }),
}))

const end = { state: 'exited', exit: { kind: 'crash', code: '0xC0000409' }, restarted: false, limited: false }
const emit = (payload: unknown) => { for (const h of sent.handlers) h({ payload }) }

async function fresh() {
  vi.resetModules()
  sent.handlers.length = 0
  return import('../comfy-ended')
}

describe('the end of ComfyUI reaches everybody who shows or waits for it', () => {
  beforeEach(() => { (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {} })
  afterEach(() => { delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ })

  it('one listener in the window, both messages to everybody, none after leaving', async () => {
    const { onComfyEnded, COMFY_ENDED_EVENT } = await fresh()
    const a = vi.fn(); const b = vi.fn()
    const offA = onComfyEnded(a); onComfyEnded(b)
    await vi.waitFor(() => expect(sent.handlers).toHaveLength(1))
    expect(COMFY_ENDED_EVENT).toBe('lu-comfyui-ended')
    emit({ ...end, restarting: true })
    offA()
    emit({ ...end, restarted: true, restarting: false })
    expect(a).toHaveBeenCalledTimes(1)
    expect(b.mock.calls.map(([p]) => [p.restarting, p.restarted])).toEqual([[true, false], [false, true]])
  })

  it('a run is ended once, on the outcome and not on the first message', async () => {
    const { onComfyEndedInRun } = await fresh()
    const run = vi.fn()
    onComfyEndedInRun(run)
    await vi.waitFor(() => expect(sent.handlers).toHaveLength(1))
    emit({ ...end, restarting: true })
    expect(run).not.toHaveBeenCalled()
    emit({ ...end, restarted: true, restarting: false })
    emit({ ...end, restarted: false, restarting: false })
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0].restarted).toBe(true)
  })

  it('NEGATIVE CONTROL: without the desktop app nothing listens and nothing breaks', async () => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
    const { onComfyEnded } = await fresh()
    onComfyEnded(() => {})()
    await Promise.resolve()
    expect(sent.handlers).toHaveLength(0)
  })
})
