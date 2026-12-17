/**
 * The last frame of a clip, read by ffmpeg in the desktop app, for a clip the
 * window cannot play (issue #286, lib/clip-last-frame).
 * Rust: src-tauri/src/commands/video_last_frame.rs.
 *
 * The clip goes to Rust as the raw body of the call, the PNG comes back as
 * raw bytes. Rust tells the container from the bytes and only ever runs an
 * ffmpeg it found itself.
 */
import { isTauri } from './in-tauri'
import { isMobile } from '../lib/device-kind'

/** True where the desktop app can be asked: not in a browser, not on a phone. */
export function lastFrameByFfmpegPossible(): boolean {
  return isTauri() && !isMobile()
}

export async function lastFrameByFfmpeg(clip: Blob): Promise<Blob> {
  const core = await import('@tauri-apps/api/core')
  const body = new Uint8Array(await clip.arrayBuffer())
  const out = await core.invoke<ArrayBuffer | Uint8Array | number[]>('video_last_frame', body)
  return new Blob([out instanceof ArrayBuffer ? out : Uint8Array.from(out)], { type: 'image/png' })
}
