// GitHub #463: Lip sync with Wan 2.2 S2V ran out of graphics memory on a 24 GB
// card, while the catalogue called the same file "the pick for 12 GB cards".
import { describe, it, expect } from 'vitest'
import { getLipsyncBundles } from '../../api/model-bundles'
import { comfyErrorHint } from '../../api/vram-handoff'
import { vramFit } from '../vram-fit'
import { isGraphicsMemoryError, lipsyncFrames, lipsyncMemoryFailure, lipsyncMemoryNote } from '../lipsync-memory'

const BIG = { width: 832, height: 480 }

describe('the S2V bundles claim no card size nobody measured', () => {
  it.each(getLipsyncBundles().map((b) => [b.name, b] as const))('%s', (_name, b) => {
    expect(`${b.description} ${b.vramRequired}`).not.toMatch(/pick for 12 GB|10-12 GB|16 GB best/)
    expect(b.description).toContain('24 GB AMD card ran out at 480p')
    for (const card of [8, 12, 16, 24]) expect(vramFit(b, card)).toBe('unknown')
  })
})

describe('the length of a run follows the voice', () => {
  it('on the frame rate, between 25 and 121 frames', () => {
    expect(lipsyncFrames(7, 16)).toBe(113)
    expect(lipsyncFrames(2, 16)).toBe(33)
    expect(lipsyncFrames(0.5, 16)).toBe(25)
    expect(lipsyncFrames(60, 16)).toBe(121)
  })
  it('unread length: null, the caller keeps its own', () => {
    for (const s of [0, NaN, Infinity, undefined]) expect(lipsyncFrames(s, 16)).toBeNull()
  })
})

describe('the line before the start', () => {
  // The reporter's table, RX 7900 XTX with 24 GB.
  it.each([
    [480, 832, 113, true], [480, 832, 51, true], [480, 832, 33, true], [368, 640, 51, true],
    [368, 640, 33, false], [368, 640, 17, false],
  ])('24 GB, %i x %i, %i frames: warns %s', (width, height, frames, warns) => {
    expect(!!lipsyncMemoryNote({ width, height, frames, cardGb: 24 })).toBe(warns)
  })
  it('names the card and what needs the least', () => {
    expect(lipsyncMemoryNote({ ...BIG, frames: 113, cardGb: 12 }))
      .toBe('This can run out of graphics memory on your 12 GB card. 320p and a voice of up to 2 seconds need the least.')
  })
  it('a smaller card has no run on record, so the line stays', () => {
    expect(lipsyncMemoryNote({ width: 544, height: 320, frames: 25, cardGb: 16 })).toContain('your 16 GB card')
  })
  it('silent without a known card and above the measured one', () => {
    expect(lipsyncMemoryNote({ ...BIG, frames: 113, cardGb: null })).toBeNull()
    expect(lipsyncMemoryNote({ ...BIG, frames: 113, cardGb: 32 })).toBeNull()
  })
})

describe('the message after it ran out', () => {
  const shown = (msg: string, type = 'RuntimeError') => `${msg} (KSampler)\n\n${comfyErrorHint('KSampler', type, msg)}`

  it.each([
    shown('CUDA out of memory. Tried to allocate 1.20 GiB. GPU 0 has a total capacity of 23.98 GiB'),
    shown('HIP out of memory. Tried to allocate 1.20 GiB'),
    shown('Allocation on device', 'torch.OutOfMemoryError'),
    shown('aimdo memory compile error'),
  ])('knows it: %s', (raw) => expect(isGraphicsMemoryError(raw)).toBe(true))

  it.each([
    'ComfyUI ran out of memory and closed. LU is starting it again.',
    shown('CUDA error: device-side assert triggered'),
    'Value not in list',
  ])('COUNTER-CHECK, not that: %s', (raw) => expect(isGraphicsMemoryError(raw)).toBe(false))

  it('says what the run was and the three things that help', () => {
    expect(lipsyncMemoryFailure({ ...BIG, frames: 113, fps: 16, model: 'Wan2.2-S2V-14B-Q4_K_M.gguf' })).toBe(
      'the graphics card ran out of memory. This run was 832 x 480 with 7 seconds of voice. '
      + 'Try a smaller size (320p), a shorter voice or a smaller model file (Q3_K_M).')
  })
  it('names only what is still left to lower', () => {
    expect(lipsyncMemoryFailure({ width: 544, height: 320, frames: 113, fps: 16, model: 'Wan2.2-S2V-14B-Q3_K_M.gguf' }))
      .toMatch(/Try a shorter voice\.$/)
    expect(lipsyncMemoryFailure({ width: 544, height: 320, frames: 25, fps: 16, model: 'Wan2.2-S2V-14B-Q3_K_M.gguf' }))
      .toMatch(/already the smallest run\. Close other programs that use the graphics card\.$/)
  })
})
