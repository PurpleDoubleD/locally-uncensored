// The size of a picture asked for in the chat (A205, Discord 30.12.2026).
//
// Create stood on 1440 x 2560 and the chat's image tool made 1024 x 1024: it
// took steps, CFG, sampler and scheduler from Create (A44) but never the size.
// One rule for ComfyUI and for the Mac, pure, so it can be tested as one.

import { aspectFrame } from './aspect-frame'

export interface Frame { width: number; height: number }

/** What Create's image tab holds, as `imageLaneValues` (createStore) reads it. */
export interface CreateFrame extends Frame {
  /** The size its model starts on: any other size was set by the user. */
  own: Frame
  /** Create runs in LU Cloud: its size was set for a cloud model. */
  cloud: boolean
}

const side = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 64 && v <= 4096

/**
 * Create's size for a run of this model, or null when it has nothing to say.
 *
 * The same model, or one of the same family, takes the size as it stands. A
 * model of another family was trained on another pixel count (SD 1.5 at
 * 1440 x 2560 repeats the subject), so it takes Create's shape at its own
 * pixel count. A size nobody set, the start size of another model, says
 * nothing about this one.
 */
export function createFrameFor(
  create: CreateFrame,
  run: { own: Frame; sameModel: boolean; sameFamily: boolean },
): (Frame & { setByUser: boolean }) | null {
  if (!side(create.width) || !side(create.height)) return null
  const setByUser = create.width !== create.own.width || create.height !== create.own.height
  if (!create.cloud && run.sameModel) return { width: create.width, height: create.height, setByUser }
  if (!setByUser) return null
  if (!create.cloud && run.sameFamily) return { width: create.width, height: create.height, setByUser }
  return { ...aspectFrame(create.width / create.height, run.own.width, run.own.height), setByUser }
}
