/**
 * Still frames of a clip, wherever the window can or cannot play it (issue
 * #286, the rest). Extend already does this for the last frame
 * (lib/clip-last-frame); here the same for every other place that takes
 * frames out of a video: the 3D tab's "From video", "Use frames for a
 * character", and the first frame of a clip for Swap Character and Scene.
 *
 * First the window itself: a video element, a seek, a canvas
 * (lib/video-frames). That is how it works on Windows and the Mac. On Linux
 * the window is WebKitGTK, which plays video through GStreamer; the AppImage
 * brings its own GStreamer without an H.264 decoder, and a system without
 * gst-libav has none either. There an MP4 does not even load, and the
 * desktop app reads the frames with ffmpeg instead (api/video-frames-ffmpeg).
 * Its PNGs are turned into the same JPEGs the window makes, so nothing after
 * this can tell the two ways apart.
 */
import { clampFrameCount, framesAcrossVideo } from './video-frames'
import { blobFromUrl } from './render/data-url'
import { framesByFfmpeg, type FfmpegPick } from '../api/video-frames-ffmpeg'
import { lastFrameByFfmpegPossible } from '../api/video-last-frame'

export interface JpegFrame {
  blob: Blob
  width: number
  height: number
}

export interface ClipFramesDeps {
  /** The bytes of the clip behind its URL (a blob: URL of the app). */
  fetchClip: (url: string) => Promise<Blob>
  /** The frames as the desktop app reads them, as PNGs. */
  outside: (clip: Blob, pick: FfmpegPick) => Promise<Blob[]>
  /** False in a browser and on a phone: there is no desktop app to ask. */
  outsidePossible: () => boolean
  /** A PNG from the desktop app as a JPEG, at most `maxSide` on its long side. */
  toJpeg: (png: Blob, maxSide?: number) => Promise<JpegFrame>
}

/** A picture drawn again as a JPEG, as lib/video-frames grabFrame makes one. */
export async function pictureAsJpeg(picture: Blob, maxSide = Infinity, quality = 0.92): Promise<JpegFrame> {
  const bitmap = await createImageBitmap(picture)
  try {
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height))
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Could not read this frame.')
    ctx.drawImage(bitmap, 0, 0, width, height)
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not read this frame.'))), 'image/jpeg', quality))
    return { blob, width, height }
  } finally {
    bitmap.close?.()
  }
}

const defaults: ClipFramesDeps = {
  fetchClip: blobFromUrl,
  outside: framesByFfmpeg,
  outsidePossible: lastFrameByFfmpegPossible,
  toJpeg: pictureAsJpeg,
}

/** A rejected Tauri call answers its message as a plain string. */
const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)))

async function fromOutside(url: string, pick: FfmpegPick, deps: ClipFramesDeps): Promise<Blob[]> {
  try {
    return await deps.outside(await deps.fetchClip(url), pick)
  } catch (e) {
    throw asError(e)
  }
}

/**
 * `count` frames spread evenly over the clip at `url`, as JPEGs, in order,
 * as lib/video-frames framesAcrossVideo gives them. When the window cannot
 * play the clip and gave no frame yet, the desktop app reads them.
 */
export async function clipFramesAcross(
  url: string,
  count: number,
  opts: { signal?: AbortSignal; onFrame?: (frame: Blob, index: number) => void } = {},
  deps: ClipFramesDeps = defaults,
  inWindow: typeof framesAcrossVideo = framesAcrossVideo,
): Promise<Blob[]> {
  let given = 0
  try {
    return await inWindow(url, count, { ...opts, onFrame: (frame, index) => { given++; opts.onFrame?.(frame, index) } })
  } catch (e) {
    // Frames already on screen mean the window plays the clip: its error stays.
    if (given > 0 || opts.signal?.aborted || !deps.outsidePossible()) throw e
  }
  const pngs = await fromOutside(url, { even: clampFrameCount(count) }, deps)
  const frames: Blob[] = []
  for (const [index, png] of pngs.entries()) {
    if (opts.signal?.aborted) break
    const { blob } = await deps.toJpeg(png)
    frames.push(blob)
    opts.onFrame?.(blob, index)
  }
  return frames
}

/**
 * The frame at `seconds` of the clip at `url` as a JPEG, read by the desktop
 * app: for "Add this frame" when the window's player shows no picture.
 * Rejects with `windowError` where there is no desktop app.
 */
export async function clipFrameAt(url: string, seconds: number, windowError: unknown, deps: ClipFramesDeps = defaults): Promise<Blob> {
  if (!deps.outsidePossible()) throw windowError
  const [png] = await fromOutside(url, { at: Number.isFinite(seconds) && seconds > 0 ? seconds : 0 }, deps)
  return (await deps.toJpeg(png)).blob
}

/**
 * The first frame of the clip at `url` as a JPEG data URL, at most `maxSide`
 * on its long side: the window's own reading first (`inWindow`), the
 * desktop app's when the window cannot play the clip.
 */
export async function clipFirstFrame(
  url: string,
  maxSide: number,
  inWindow: (url: string, maxSide: number) => Promise<{ url: string; width: number; height: number }>,
  deps: ClipFramesDeps = defaults,
): Promise<{ url: string; width: number; height: number }> {
  try {
    return await inWindow(url, maxSide)
  } catch (e) {
    if (!deps.outsidePossible()) throw e
  }
  const [png] = await fromOutside(url, { at: 0 }, deps)
  const { blob, width, height } = await deps.toJpeg(png, maxSide)
  return { url: await dataUrlOf(blob), width, height }
}

function dataUrlOf(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('Could not read the first frame of your video.'))
    reader.readAsDataURL(blob)
  })
}
