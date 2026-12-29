/**
 * Issue #286: the clip goes to the desktop app as the raw body of
 * `video_frames`, the header says which frames, and the PNGs come back in one
 * answer, each after its length.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest'

const invoke = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...a) }))

import { framesByFfmpeg, pickHeader, probeByFfmpeg, unpackFrames } from '../video-frames-ffmpeg'

const packed = (...frames: number[][]) => new Uint8Array(frames.flatMap((f) => [0, 0, 0, f.length, ...f]))
const bytesOf = async (b: Blob) => Array.from(new Uint8Array(await b.arrayBuffer()))

// The raw body of Windows; the other desktops are in invoke-bytes.test.ts.
beforeEach(() => { vi.stubGlobal('navigator', { platform: 'Win32', userAgent: 'Windows NT 10.0' }) })

describe('video_frames', () => {
  it('says which frames in the words Rust reads', () => {
    expect(pickHeader({ even: 8 })).toBe('even:8')
    expect(pickHeader({ even: 0 })).toBe('even:1')
    expect(pickHeader({ at: 2.5 })).toBe('at:2.500')
    expect(pickHeader({ at: -1 })).toBe('at:0.000')
    expect(pickHeader({ at: Number.NaN })).toBe('at:0.000')
  })

  it('sends the bytes of the clip with the pick and splits the answer into PNGs', async () => {
    invoke.mockResolvedValueOnce(packed([0x89, 0x50], [0x89, 0x50, 0x4e]).buffer)
    const frames = await framesByFfmpeg(new Blob([new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])]), { even: 2 })
    const [cmd, body, opts] = invoke.mock.calls[0]
    expect(cmd).toBe('video_frames')
    expect(Array.from(body as Uint8Array)).toEqual([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])
    expect(opts).toEqual({ headers: { 'x-lu-frames': 'even:2' } })
    expect(frames.map((f) => f.type)).toEqual(['image/png', 'image/png'])
    expect(await bytesOf(frames[0])).toEqual([0x89, 0x50])
    expect(await bytesOf(frames[1])).toEqual([0x89, 0x50, 0x4e])
  })

  it('takes the answer as a plain list of numbers too', async () => {
    invoke.mockResolvedValueOnce(Array.from(packed([7])))
    const [frame] = await framesByFfmpeg(new Blob(['x']), { at: 0 })
    expect(await bytesOf(frame)).toEqual([7])
  })

  it('refuses an answer cut short or empty instead of handing on half a picture', () => {
    expect(() => unpackFrames(new Uint8Array([0, 0, 0, 5, 1, 2]))).toThrow('could not read')
    expect(() => unpackFrames(new Uint8Array([]))).toThrow('could not read')
  })

  it('video_probe: sends the clip and hands on length and size', async () => {
    invoke.mockResolvedValueOnce({ seconds: 6.5, width: 1080, height: 1920 })
    expect(await probeByFfmpeg(new Blob([new Uint8Array([1, 2])]))).toEqual({ seconds: 6.5, width: 1080, height: 1920 })
    const [cmd, body] = invoke.mock.calls.at(-1)!
    expect(cmd).toBe('video_probe')
    expect(Array.from(body as Uint8Array)).toEqual([1, 2])
    invoke.mockResolvedValueOnce({ seconds: 0, width: 0, height: 0 })
    await expect(probeByFfmpeg(new Blob(['x']))).rejects.toThrow('could not tell how long')
  })
})
