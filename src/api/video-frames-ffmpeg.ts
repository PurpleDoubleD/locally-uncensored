/**
 * Still frames of a clip, read by ffmpeg in the desktop app, for a clip the
 * window cannot play (issue #286, lib/clip-frames).
 * Rust: `video_frames` in src-tauri/src/commands/video_last_frame.rs.
 *
 * The clip goes to Rust as the raw body of the call and the header
 * `x-lu-frames` says which frames: `even:N`, N frames spread evenly over the
 * clip, or `at:T`, the frame at T seconds. The PNGs come back in one answer,
 * each after its length as four bytes, big endian.
 */

export type FfmpegPick = { even: number } | { at: number }

/** The header value Rust reads (FramePick there). */
export function pickHeader(pick: FfmpegPick): string {
  if ('even' in pick) return `even:${Math.max(1, Math.round(pick.even))}`
  return `at:${Math.max(0, Number.isFinite(pick.at) ? pick.at : 0).toFixed(3)}`
}

/** The PNGs of one answer, in order. */
export function unpackFrames(bytes: Uint8Array): Blob[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const frames: Blob[] = []
  let at = 0
  while (at + 4 <= bytes.length) {
    const size = view.getUint32(at)
    const start = at + 4
    if (start + size > bytes.length) break
    frames.push(new Blob([bytes.slice(start, start + size)], { type: 'image/png' }))
    at = start + size
  }
  if (at !== bytes.length || frames.length === 0) throw new Error('The app sent back frames it could not read.')
  return frames
}

export async function framesByFfmpeg(clip: Blob, pick: FfmpegPick): Promise<Blob[]> {
  const core = await import('@tauri-apps/api/core')
  const body = new Uint8Array(await clip.arrayBuffer())
  const out = await core.invoke<ArrayBuffer | Uint8Array | number[]>('video_frames', body, { headers: { 'x-lu-frames': pickHeader(pick) } })
  return unpackFrames(out instanceof Uint8Array ? out : new Uint8Array(out instanceof ArrayBuffer ? out : Uint8Array.from(out)))
}
