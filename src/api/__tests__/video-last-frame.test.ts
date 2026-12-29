/**
 * Issue #286: the clip goes to the desktop app as the raw body of
 * `video_last_frame`, and the answer comes back as a PNG.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest'

const invoke = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...a) }))

import { lastFrameByFfmpeg } from '../video-last-frame'

// The raw body of Windows; the other desktops are in invoke-bytes.test.ts.
beforeEach(() => { vi.stubGlobal('navigator', { platform: 'Win32', userAgent: 'Windows NT 10.0' }) })

describe('lastFrameByFfmpeg', () => {
  it('sends the bytes of the clip and makes the answer a PNG', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])
    invoke.mockResolvedValueOnce(png.buffer)
    const frame = await lastFrameByFfmpeg(new Blob([new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])], { type: 'video/mp4' }))
    const [cmd, body] = invoke.mock.calls[0]
    expect(cmd).toBe('video_last_frame')
    expect(body).toBeInstanceOf(Uint8Array)
    expect(Array.from(body as Uint8Array)).toEqual([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])
    expect(frame.type).toBe('image/png')
    expect(Array.from(new Uint8Array(await frame.arrayBuffer()))).toEqual(Array.from(png))
  })

  it('takes the answer as a plain list of numbers too', async () => {
    invoke.mockResolvedValueOnce([0x89, 0x50])
    const frame = await lastFrameByFfmpeg(new Blob(['x']))
    expect(Array.from(new Uint8Array(await frame.arrayBuffer()))).toEqual([0x89, 0x50])
  })
})
