// What Lip sync with Wan 2.2 S2V is known to need of the graphics card
// (GitHub #463), for the catalogue, the line before the start and the message
// after a run that did not fit.
//
// The catalogue called the Q4 file "the pick for 12 GB cards". No run stood
// behind that. The only numbers there are come from one report: RX 7900 XTX
// with 24 GB, ROCm, ComfyUI 0.50.0, LU's own graph.
//   Q4_K_M  480x832 at 113 and 51 frames, 368x640 at 51     out of memory
//   Q3_K_M  480x832 at 51 and 33 frames, 368x640 at 51      out of memory
//   Q3_K_M  368x640 at 33 and 17 frames                     done
// NVIDIA is not measured. ComfyUI's own estimate (memory_required of WAN22_S2V)
// comes to 4 GB for 480x832 at 51 frames next to 12.9 GB of weights, so it
// would call these runs a fit. It therefore cannot decide anything here, and
// no size is worked out for other cards: this file warns and never refuses.
import { cardGb } from './vram-fit'

/** What the bundles and the setup card say instead of a card size. */
export const S2V_MEMORY_FACT = 'Size and voice length decide how much graphics memory it takes: a 24 GB AMD card ran out at 480p.'

/** ComfyUI's two ways to run out of graphics memory, as comfyErrorHint tells them. */
export const GPU_MEMORY_HINT = 'Ran out of GPU memory. Try a shorter clip / lower resolution, set VRAM hand-off to "always" in Settings so the chat model is evicted first, or pick a lighter model.'
export const AIMDO_MEMORY_HINT = 'ComfyUI ran out of graphics memory while it compiled the model for this run. Use fewer images or a smaller size, or pick a lighter model. If it keeps failing at a size that worked before, restart ComfyUI under Settings, Pictures and video to free the memory it holds.'

/** Whether an error text with its hint is a graphics card out of memory. */
export function isGraphicsMemoryError(raw: string): boolean {
  return raw.includes(GPU_MEMORY_HINT) || raw.includes(AIMDO_MEMORY_HINT)
}

const MIN_FRAMES = 25
const MAX_FRAMES = 121
/** The short side of the smallest Size in Create. */
const SMALLEST_SIDE = 320

/** The largest run on record that went through, and its card. */
const MEASURED = { cardGb: 24, pixels: 368 * 640, frames: 33 }

/** Frames of a run, sized to the voice: a fixed 77 would cut it mid-sentence.
 *  121 (7.5 s at 16 fps) keeps a long narration from queueing a very long
 *  render. Null when the length of the voice could not be read. */
export function lipsyncFrames(voiceSeconds: number | undefined, fps: number): number | null {
  if (!voiceSeconds || !Number.isFinite(voiceSeconds) || voiceSeconds < 0) return null
  return Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, Math.round(voiceSeconds * (fps || 16)) + 1))
}

/** The line before the start, or null where nothing is known against the run:
 *  no card detected, a card above the measured one, or a run no larger than
 *  the one that went through. `frames` null (no voice yet) counts as the
 *  shortest. */
export function lipsyncMemoryNote(run: { width: number; height: number; frames: number | null; cardGb: number | null }): string | null {
  const card = cardGb(run.cardGb)
  if (card === null || card > MEASURED.cardGb) return null
  const load = run.width * run.height * (run.frames ?? MIN_FRAMES)
  if (card === MEASURED.cardGb && load <= MEASURED.pixels * MEASURED.frames) return null
  return `This can run out of graphics memory on your ${card} GB card. ${SMALLEST_SIDE}p and a voice of up to 2 seconds need the least.`
}

export interface LipsyncRun {
  width: number
  height: number
  frames: number
  fps: number
  model: string
}

/** What the user reads instead of torch's line: what the run was, and what is
 *  still left to lower. */
export function lipsyncMemoryFailure(run: LipsyncRun): string {
  const seconds = Math.round(((run.frames - 1) / (run.fps || 16)) * 10) / 10
  const ways = [
    ...(Math.min(run.width, run.height) > SMALLEST_SIDE ? [`a smaller size (${SMALLEST_SIDE}p)`] : []),
    ...(run.frames > MIN_FRAMES ? ['a shorter voice'] : []),
    ...(/q[23]_/i.test(run.model) ? [] : ['a smaller model file (Q3_K_M)']),
  ]
  const list = ways.length > 1 ? `${ways.slice(0, -1).join(', ')} or ${ways[ways.length - 1]}` : ways[0]
  return `the graphics card ran out of memory. This run was ${run.width} x ${run.height} with ${seconds} seconds of voice. `
    + (list ? `Try ${list}.` : 'That is already the smallest run. Close other programs that use the graphics card.')
}
