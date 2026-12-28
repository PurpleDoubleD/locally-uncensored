// @vitest-environment jsdom
/**
 * GH #381, seen in the Mac test build: 64K chosen, the engine started with the
 * app and could only take 16K, and the counter said "21.2K/64K" until the next
 * change of the picker. The load at app start goes through
 * `swapBundledModel`, which told nobody that the engine now runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const backendCall = vi.hoisted(() => vi.fn())
vi.mock('../backend', async (original) => ({ ...(await original<typeof import('../backend')>()), backendCall }))

import { startBundledEngine, swapBundledModel } from '../engine'

describe.each([
  ['start', startBundledEngine],
  ['swap', swapBundledModel],
])('a %s of the LU Engine is said to the counter (GH #381)', (_name, run) => {
  let said = 0
  const onReloaded = () => { said += 1 }
  beforeEach(() => {
    said = 0
    backendCall.mockReset()
    window.addEventListener('lu-context-reloaded', onReloaded)
  })
  afterEach(() => window.removeEventListener('lu-context-reloaded', onReloaded))

  it('after the engine came up, not before', async () => {
    let up!: (v: unknown) => void
    backendCall.mockReturnValue(new Promise((r) => { up = r }))
    const started = run('/m/a.gguf')
    await Promise.resolve()
    expect(said).toBe(0)
    up({ port: 8127 })
    await started
    expect(said).toBe(1)
  })

  it('and not when the start failed', async () => {
    backendCall.mockRejectedValue(new Error('no room'))
    await expect(run('/m/a.gguf')).rejects.toThrow('no room')
    expect(said).toBe(0)
  })
})
