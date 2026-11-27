// Add Sound on a Mac (3.1.4, W67): what a run needs and which model it takes.
// The run is src-tauri video_add_sound (commands/video_foley.rs): an LTX-2.3
// pack with its full transformer and the Foley LoRA of Lightricks. Kept free
// of the engine's commands, so the rules are tested on their own.

import type { ClassifiedModel } from '../api/comfyui'

export const ADD_SOUND_ID = 'ltx-2.3-foley'
export const ADD_SOUND_MB = 227
/** The longest stretch that gets sound (MAX_FRAMES in video_foley.rs). */
export const ADD_SOUND_MAX_SECONDS = 10

/** What is missing before a run can start, in the order it is offered. */
export type AddSoundNeed =
  | { kind: 'pack' }
  | { kind: 'full'; name: string; gb: number | undefined }
  | { kind: 'lora' }

type Lane = Pick<ClassifiedModel, 'name' | 'mlxVideo'>

/** The model a run takes: an LTX-2.3 pack (the packs that follow a motion
 *  video), the one with its full transformer on disk first. */
export function addSoundModel<T extends Lane>(list: readonly T[] | null | undefined): T | undefined {
  const packs = (list ?? []).filter((m) => m.mlxVideo?.motion === true)
  return packs.find((m) => m.mlxVideo?.talking === 'ready') ?? packs[0]
}

/** The first thing missing, or null when a run can start. */
export function addSoundNeed(list: readonly Lane[] | null | undefined, loraInstalled: boolean): AddSoundNeed | null {
  const model = addSoundModel(list)
  if (!model) return { kind: 'pack' }
  if (model.mlxVideo?.talking !== 'ready') return { kind: 'full', name: model.name, gb: model.mlxVideo?.talkingGB }
  if (!loraInstalled) return { kind: 'lora' }
  return null
}

/** The line that says what is missing and where it comes from. */
export function addSoundNeedLine(need: AddSoundNeed): string {
  switch (need.kind) {
    case 'pack':
      return 'Add Sound runs on LTX-2.3 Distilled. Get it in the Model Manager under Video, then come back here.'
    case 'full':
      return `Add Sound needs the full transformer of ${need.name}${need.gb ? ` (${need.gb} GB)` : ''}, the download Talking Character uses too.`
    case 'lora':
      return `Add Sound needs its sound model from Lightricks (${ADD_SOUND_MB} MB). Its page on Hugging Face asks you to accept the terms: add a free token under Hugging Face token in Settings, AI Backends, accept the terms with the same account, then get it here.`
  }
}

/** The clip as the Sound tab holds it: a gallery clip by its path, or a
 *  picked file, staged on disk when the run starts. */
export interface SoundClip {
  name: string
  path?: string
  blob?: Blob
}

/** The line under the field when Add Sound is ready. */
export const ADD_SOUND_LINE = `Sound for a silent clip, made from what the clip shows, the first ${ADD_SOUND_MAX_SECONDS} seconds. The picture stays as it is. Describe what should be heard, or leave the field empty.`
