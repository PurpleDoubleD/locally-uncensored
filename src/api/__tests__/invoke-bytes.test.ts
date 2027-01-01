// @vitest-environment jsdom
/**
 * A191: the bytes of a clip reach Rust on every desktop. Raw over Tauri's ipc
 * address on Windows; as base64 where the CSP blocks that address, because
 * Tauri's message fallback turns raw bytes into a JSON list Rust turned down.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'

const invoke = vi.fn(async (..._args: unknown[]) => null)
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }))
const { invokeWithBytes } = await import('../invoke-bytes')

afterEach(() => { vi.unstubAllGlobals(); invoke.mockClear() })
const clip = new Blob([new Uint8Array([0, 0, 0, 24, 255])], { type: 'video/mp4' })
const on = (platform: string, userAgent: string) => vi.stubGlobal('navigator', { platform, userAgent })

describe('a file handed to the desktop app', () => {
  it('goes raw on Windows, with its headers', async () => {
    on('Win32', 'Windows NT 10.0')
    await invokeWithBytes('video_frames', clip, { 'x-lu-frames': 'even:8' })
    expect(invoke).toHaveBeenCalledWith('video_frames', new Uint8Array([0, 0, 0, 24, 255]), { headers: { 'x-lu-frames': 'even:8' } })
  })

  it.each([['MacIntel', 'Macintosh'], ['Linux x86_64', 'X11; Linux x86_64']])('goes as base64 on %s', async (platform, ua) => {
    on(platform, ua)
    await invokeWithBytes('video_frames', clip, { 'x-lu-frames': 'at:0' })
    expect(invoke).toHaveBeenCalledWith('video_frames', { b64: 'AAAAGP8=' }, { headers: { 'x-lu-frames': 'at:0' } })
  })
})
