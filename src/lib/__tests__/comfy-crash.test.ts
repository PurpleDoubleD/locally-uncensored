/**
 * GH #368: ComfyUI died in the middle of an edit run on a 6 GB card, and the
 * Create tab only ever said "ComfyUI stopped responding during generation".
 * Now it says how it ended, that LU starts it again, and what to change.
 */
import { describe, it, expect } from 'vitest'
import { comfyCrashText, comfyStoppedError, COMFY_STOPPED, type ComfyAfterCrash } from '../comfy-crash'

const exited = (kind: NonNullable<ComfyAfterCrash['exit']>['kind'], extra: Partial<ComfyAfterCrash> = {}, code: string | null = null): ComfyAfterCrash => ({
  state: 'exited',
  exit: { kind, code, line: null },
  restarted: true,
  limited: false,
  startError: null,
  ...extra,
})

describe('GH #368: the line after ComfyUI died during a run', () => {
  it('graphics memory: named, restarted, and a smaller version suggested', () => {
    const t = comfyCrashText(exited('graphicsMemory'))
    expect(t).toBe(
      'ComfyUI ran out of graphics memory and closed. LU is starting it again. This run needs more memory than is free. Pick a smaller version of this model (GGUF or fp8), make the picture smaller, or close other programs.',
    )
  })

  it('system memory and a kill from outside both point at memory', () => {
    expect(comfyCrashText(exited('systemMemory'))).toMatch(/^ComfyUI ran out of memory and closed\. LU is starting it again\. .*GGUF or fp8/)
    expect(comfyCrashText(exited('killed'))).toMatch(/^The system closed ComfyUI, most often because memory ran out\. .*GGUF or fp8/)
  })

  it('a crash carries its code and points at the ComfyUI log', () => {
    const t = comfyCrashText(exited('crash', {}, '0xC0000005'))
    expect(t).toMatch(/^ComfyUI crashed \(error 0xC0000005\)\. LU is starting it again\./)
    expect(t).toContain('Settings, General, Troubleshoot')
    expect(comfyCrashText(exited('crash'))).toMatch(/^ComfyUI crashed\. /)
  })

  it('an end without a reason says so and points at the log only', () => {
    expect(comfyCrashText(exited('ended'))).toBe(
      'ComfyUI closed during the run. LU is starting it again. The ComfyUI log under Settings, General, Troubleshoot shows its last lines.',
    )
  })

  it('safer memory settings are said, and only then the run is worth another try', async () => {
    const careful = exited('crash', {}, '0xC0000409')
    careful.exit!.careful = true
    expect(comfyCrashText(careful)).toMatch(/^ComfyUI crashed \(error 0xC0000409\)\. LU is starting it again with safer memory settings\./)
    expect((await comfyStoppedError(async () => careful)).again).toBe(true)
    expect((await comfyStoppedError(async () => ({ ...careful, restarted: false }))).again).toBe(false)
    expect((await comfyStoppedError(async () => exited('crash'))).again).toBe(false)
    expect((await comfyStoppedError(async () => null)).again).toBe(false)
  })

  it('a used up restart budget says LU leaves it off and how to start it', () => {
    const t = comfyCrashText(exited('graphicsMemory', { restarted: false, limited: true }))
    expect(t).toContain('three times within ten minutes, so LU leaves it off for now. Create starts it again.')
    expect(t).not.toContain('LU is starting it again')
  })

  it('a failed restart says where the reason is', () => {
    const t = comfyCrashText(exited('crash', { restarted: false, startError: 'Failed to start ComfyUI' }, '0xC0000409'))
    expect(t).toContain('LU could not start it again. Settings, Pictures and video shows why.')
  })

  it('no end of our own ComfyUI, or a living one, keeps the old sentence', () => {
    expect(comfyCrashText(null)).toBe(COMFY_STOPPED)
    expect(comfyCrashText({ state: 'alive' })).toBe(COMFY_STOPPED)
    expect(comfyCrashText({ state: 'unknown' })).toBe(COMFY_STOPPED)
  })

  it('no line ends on a stock closing phrase or uses a dash', () => {
    for (const kind of ['graphicsMemory', 'systemMemory', 'killed', 'crash', 'ended'] as const) {
      const t = comfyCrashText(exited(kind, {}, '0xC0000005'))
      expect(t).not.toMatch(/should work|hope|\u2013|\u2014| - /)
    }
  })

  it('a backend that cannot be asked falls back to the old sentence', async () => {
    const err = await comfyStoppedError(() => Promise.reject(new Error('Unknown backend command')))
    expect(err.message).toBe(COMFY_STOPPED)
    const told = await comfyStoppedError(() => Promise.resolve(exited('graphicsMemory')))
    expect(told.message).toMatch(/^ComfyUI ran out of graphics memory/)
  })
})
