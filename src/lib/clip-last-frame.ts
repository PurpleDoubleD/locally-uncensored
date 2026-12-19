/**
 * The last frame of a clip for Extend, wherever the window can or cannot play
 * it (issue #286).
 *
 * First the window itself: a video element, a seek, a canvas
 * (lib/video-frames lastFrame). That is how it works on Windows and the Mac.
 * On Linux the window is WebKitGTK, which plays video through GStreamer; the
 * AppImage brings its own GStreamer without an H.264 decoder, and a system
 * without gst-libav has none either. There an MP4 does not even load, and the
 * desktop app reads the frame with ffmpeg instead (api/video-last-frame,
 * src-tauri commands/video_last_frame.rs).
 */
import { lastFrame } from './video-frames'
import { lastFrameByFfmpeg, lastFrameByFfmpegPossible } from '../api/video-last-frame'

export interface ClipFrameDeps {
  /** The frame as the window reads it, from an object URL of the clip. */
  inWindow: (url: string) => Promise<Blob>
  /** The frame as the desktop app reads it, from the bytes of the clip. */
  outside: (clip: Blob) => Promise<Blob>
  /** False in a browser and on a phone: there is no desktop app to ask. */
  outsidePossible: () => boolean
}

const defaults: ClipFrameDeps = {
  inWindow: (url) => lastFrame(url),
  outside: lastFrameByFfmpeg,
  outsidePossible: lastFrameByFfmpegPossible,
}

/** The last frame of `clip` as a PNG. */
export async function clipLastFrame(clip: Blob, deps: ClipFrameDeps = defaults): Promise<Blob> {
  let windowError: unknown
  const url = URL.createObjectURL(clip)
  try {
    return await deps.inWindow(url)
  } catch (e) {
    windowError = e
  } finally {
    URL.revokeObjectURL(url)
  }
  if (!deps.outsidePossible()) throw windowError
  try {
    return await deps.outside(clip)
  } catch (e) {
    // A rejected Tauri call answers the message as a plain string.
    throw e instanceof Error ? e : new Error(String(e))
  }
}
