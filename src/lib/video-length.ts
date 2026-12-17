// Discord D4 (2026-10-05/07): MiniMax H3 can make clips far longer than the
// Frames slider allowed. The slider ran 1 to 120 for every local video model,
// while three families start above it (MiniMax H3 at 124, LTX 2.5 and Cosmos
// at 121), so their own default could not even be shown. Each family now gets
// its own range, on the grid its graph snaps to anyway (lib dynamic-workflow
// `snapMiniMaxH3Length`, `snapLtx25Length`), so what the slider says is what
// the run makes.
import type { ModelType } from '../api/comfyui'

export interface FrameRange {
  min: number
  max: number
  step: number
}

/** The longest LTX 2.5 clip LU makes in one run: 241 frames, ten seconds at
 *  24 fps, the last point of its grid of eight under the frame cap the run
 *  checks (api/comfyui-nodes, api/vram-handoff videoFrameReject). The slider
 *  used to go on to 257, and every length past 241 was refused. The desktop
 *  slider, the phone over LU Remote, the run and the sections of a long clip
 *  (lib/long-video) all read it here. */
export const LTX25_MAX_FRAMES = 241

/** The families with a range of their own. Every other family has 1 to 121. */
const OWN_RANGE: Partial<Record<ModelType, FrameRange>> = {
  // 17 frames a step from 5, the length the encode node takes. 362 frames are
  // 15 seconds at 24 fps, the length asked for on Discord.
  minimaxh3: { min: 5, max: 362, step: 17 },
  // 8 frames a step from 9, as the official templates count.
  ltx25: { min: 9, max: LTX25_MAX_FRAMES, step: 8 },
  // W58: 4 frames a step from 1, the length ComfyUI's Wan and Hunyuan video
  // nodes take (lib/comfy-video-grid); 81 and 121 are on it.
  wan: { min: 1, max: 121, step: 4 },
  hunyuan: { min: 1, max: 121, step: 4 },
}

/** 121, not 120: Cosmos starts at 121, and Wan's grid of four from 1 ends
 *  there too. The test checks every family default against this. */
const PLAIN: FrameRange = { min: 1, max: 121, step: 1 }

/** The longest clip any local family may ask for; the store clamps to it. */
export const MAX_LOCAL_FRAMES = Math.max(PLAIN.max, ...Object.values(OWN_RANGE).map((r) => r!.max))

/** The Frames slider of a local video model of this family. */
export function frameRangeFor(type: ModelType | string): FrameRange {
  return OWN_RANGE[type as ModelType] ?? PLAIN
}

/** A frame count moved onto the slider's grid and inside its range. */
export function framesOnRange(frames: number, range: FrameRange): number {
  const f = Number.isFinite(frames) ? frames : range.min
  const k = Math.round((f - range.min) / range.step)
  return Math.min(range.max, Math.max(range.min, range.min + k * range.step))
}

/** Wan 2.1 learned its clips at 81 frames. The slider goes on to 121, but
 *  past 81 the motion turns restless and repeats, so a longer clip is better
 *  made in steps with Extend Video. */
export const WAN_STEADY_FRAMES = 81

/** A Frames range as LU Remote sends it to the phone, with the length a run
 *  makes when the phone sets none and the rate the clip plays at. */
export interface RemoteFrames extends FrameRange {
  default: number
  fps: number
}

/**
 * GH #287: the Frames range a phone may ask for with a local video model.
 * The desktop slider's range and grid, cut to what a run from the phone can
 * make: `cap`, the most frames the generation takes for this model, and
 * for Wan the length it holds steady in one piece, since the sections that make longer Wan clips
 * exist only in Create on the desktop. The top is the last grid point under
 * the cut, so every value is one the desktop slider shows too.
 */
export function remoteFrameRange(type: ModelType | string, o: { defaultFrames: number; fps: number; cap?: number | null }): RemoteFrames {
  const r = frameRangeFor(type)
  let top = r.max
  if (type === 'wan') top = Math.min(top, WAN_STEADY_FRAMES)
  if (typeof o.cap === 'number' && o.cap > 0) top = Math.min(top, o.cap)
  const range = { min: r.min, max: Math.max(r.min, r.min + Math.floor((top - r.min) / r.step) * r.step), step: r.step }
  return { ...range, default: framesOnRange(o.defaultFrames, range), fps: o.fps }
}

/** The line under the Frames slider when the length is past what the family
 *  holds steady, or null. */
export function lengthHint(type: ModelType | string, frames: number): string | null {
  if (type !== 'wan' || !(frames > WAN_STEADY_FRAMES)) return null
  return `Wan holds steady up to ${WAN_STEADY_FRAMES} frames. Longer clips tend to turn restless; for more, set Length in seconds below and LU makes it in sections.`
}
