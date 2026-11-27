// A clip of scenes on the Mac (W46, 3.1.4). The Mac has no ComfyUI to
// continue a clip from its last frames, so every scene after the first is an
// image to video run whose start image is the last frame of the scene before.
// When all are done the clips are joined into one (Rust video_join_clips,
// which drops each later clip's first frame: it is that same last frame).
//
// Kept apart from the Create hook so the order of runs, frames and gallery
// entries can be tested without the engine.

import type { ImageRef } from './image-ref'

/** What the chain needs of a gallery entry. */
export interface MacClipItem {
  id: string
  type: string
  localPath?: string
  dataUrl?: string
}

export interface MacSceneDeps {
  /** One render through the hook's normal Mac path. */
  run: (override: Record<string, unknown>, opts: { stepLabel: string }) => Promise<void>
  gallery: () => readonly MacClipItem[]
  error: () => string | null
  /** The last frame of a clip, staged as a start image. */
  lastFrame: (item: MacClipItem) => Promise<ImageRef>
  /** The clips joined into one file; returns its path. */
  join: (paths: string[]) => Promise<string>
  /** Puts the joined clip into the gallery. */
  addJoined: (path: string) => Promise<void>
  remove: (id: string) => void
  aborted: () => boolean
  onStep?: (index: number) => void
}

export class MacScenesStopped extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MacScenesStopped'
  }
}

export const sceneLabel = (i: number, n: number) => `Scene ${i + 1} of ${n}`

/**
 * Runs the scenes (each at its own `frames` when given), joins them and
 * leaves the one clip in the gallery. A stop or a failed scene after two or more finished ones still joins those, so the
 * work so far is one playable clip; the reason is thrown after.
 */
export async function runMacScenes(prompts: readonly string[], deps: MacSceneDeps, frames?: readonly number[]): Promise<void> {
  const total = prompts.length
  const clips: MacClipItem[] = []
  let stop: string | null = null
  for (let i = 0; i < total; i++) {
    if (deps.aborted()) { stop = 'Stopped.'; break }
    let override: Record<string, unknown> = { prompt: prompts[i], ...(frames?.[i] ? { frames: frames[i] } : {}) }
    if (i > 0) {
      let frame: ImageRef
      try {
        frame = await deps.lastFrame(clips[i - 1])
      } catch (e) {
        stop = `The last frame of scene ${i} could not be read: ${e instanceof Error ? e.message : String(e)}`
        break
      }
      // The next scene animates that frame.
      override = { ...override, source: frame, videoSubMode: 'i2v', cloudOp: null, utilityOp: null }
    }
    deps.onStep?.(i)
    const before = new Set(deps.gallery().map((g) => g.id))
    await deps.run(override, { stepLabel: sceneLabel(i, total) })
    if (deps.aborted()) { stop = 'Stopped.'; break }
    const err = deps.error()
    if (err) { stop = err; break }
    const made = deps.gallery().find((g) => !before.has(g.id) && g.type === 'video')
    if (!made || !made.localPath) { stop = `${sceneLabel(i, total)} did not come out, so the clip stops here.`; break }
    clips.push(made)
  }
  if (clips.length >= 2) {
    const path = await deps.join(clips.map((c) => c.localPath!)).catch((e: unknown) => {
      // The scenes stay in the gallery one by one.
      throw new MacScenesStopped(`The scenes are in the gallery one by one; joining them failed: ${e instanceof Error ? e.message : String(e)}`)
    })
    await deps.addJoined(path)
    for (const c of clips) deps.remove(c.id)
  }
  if (stop) throw new MacScenesStopped(stop)
}
