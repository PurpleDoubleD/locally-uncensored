// @vitest-environment jsdom
/**
 * Issue #286: on Linux, Extend said "Could not read the clip: could not read
 * the video" for every MP4. The window there is WebKitGTK, which plays video
 * through GStreamer, and the AppImage brings a GStreamer without an H.264
 * decoder: the video element fires "error" before it knows the clip. The
 * last frame then comes from ffmpeg in the desktop app instead.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import { clipLastFrame } from '../clip-last-frame'
import { lastFrame } from '../video-frames'

beforeAll(() => {
  // jsdom has no object URLs.
  if (!URL.createObjectURL) URL.createObjectURL = () => 'blob:clip'
  if (!URL.revokeObjectURL) URL.revokeObjectURL = () => {}
})
afterEach(() => vi.restoreAllMocks())

/** A video element as WebKitGTK gives it on Linux without an H.264 decoder:
 *  setting the source ends in "error", never in "loadedmetadata". */
function videoWithoutDecoder(): HTMLVideoElement {
  const target = new EventTarget()
  return {
    muted: false, preload: '',
    addEventListener: target.addEventListener.bind(target),
    set src(_url: string) { queueMicrotask(() => target.dispatchEvent(new Event('error'))) },
  } as unknown as HTMLVideoElement
}

const clip = new Blob([new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])], { type: 'video/mp4' })
const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' })

describe('Extend on Linux (issue #286)', () => {
  it('the window alone fails the way the issue reports it', async () => {
    await expect(lastFrame('blob:clip', videoWithoutDecoder)).rejects.toThrow('could not read the video')
  })

  it('a clip the window cannot decode gets its last frame from the desktop app', async () => {
    const outside = vi.fn(async () => png)
    const frame = await clipLastFrame(clip, {
      inWindow: (url) => lastFrame(url, videoWithoutDecoder),
      outside,
      outsidePossible: () => true,
    })
    expect(frame).toBe(png)
    expect(outside).toHaveBeenCalledWith(clip)
  })

  it('a clip the window plays never goes to the desktop app', async () => {
    const outside = vi.fn(async () => png)
    const own = new Blob(['frame'], { type: 'image/png' })
    expect(await clipLastFrame(clip, { inWindow: async () => own, outside, outsidePossible: () => true })).toBe(own)
    expect(outside).not.toHaveBeenCalled()
  })

  it('without the desktop app the window error stays', async () => {
    const outside = vi.fn(async () => png)
    await expect(clipLastFrame(clip, {
      inWindow: (url) => lastFrame(url, videoWithoutDecoder),
      outside,
      outsidePossible: () => false,
    })).rejects.toThrow('could not read the video')
    expect(outside).not.toHaveBeenCalled()
  })

  it('when the desktop app cannot read it either, its own reason is shown', async () => {
    await expect(clipLastFrame(clip, {
      inWindow: (url) => lastFrame(url, videoWithoutDecoder),
      // A rejected Tauri call answers a plain string, not an Error.
      outside: () => Promise.reject('no ffmpeg was found to read this video. Install ffmpeg, then pick the clip again.'),
      outsidePossible: () => true,
    })).rejects.toThrow('Install ffmpeg, then pick the clip again.')
  })

  it('a video element that never answers counts as stuck instead of hanging forever', async () => {
    vi.useFakeTimers()
    try {
      const target = new EventTarget()
      const silent = { muted: false, preload: '', addEventListener: target.addEventListener.bind(target), src: '' } as unknown as HTMLVideoElement
      const got = lastFrame('blob:clip', () => silent)
      const seen = expect(got).rejects.toThrow('could not read the video')
      await vi.advanceTimersByTimeAsync(16_000)
      await seen
    } finally {
      vi.useRealTimers()
    }
  })
})
