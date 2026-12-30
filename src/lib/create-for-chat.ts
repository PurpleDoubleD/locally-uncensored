// Chat to Create, both ways (3.2 / 4.0.0): what a picture or clip asked for in
// the chat takes over from Create, and how its result gets onto Create's shelf.
//
// One rule: what the chat names runs. What it does not name comes from Create,
// as far as the same model runs. A character, a prompt text and a fixed seed
// are not taken over: the first two are words the prompt check would have to
// see, and one seed would make every picture of a chat the same.

import {
  deriveIntent, imageLaneValues, useCreateStore, videoLaneValues,
  type CreateIntent, type GalleryItem,
} from '../stores/createStore'
import type { ModelType } from '../api/comfyui'
import { isCharacterLoraName, loraLaneKey, type LoraPick } from './render/lora-lanes'
import { clampLoraStrength, defaultLoraStrength } from './lora-strength'
import { lorasForRun, skippedLorasLine } from './lora-stack'

type State = ReturnType<typeof useCreateStore.getState>

/** The LoRAs ticked for this task and model, whichever tab is open. */
function picksOf(s: State, intent: CreateIntent, model: string): LoraPick[] {
  const key = loraLaneKey(intent, model)
  if (!key) return []
  const here = loraLaneKey(deriveIntent(s), s.mode === 'video' ? s.videoModel : s.imageModel)
  // A character's LoRA needs its trigger word in the prompt; `character` in
  // the call brings both.
  return ((key === here ? s.selectedLoras : s.loraLanes[key]) ?? []).filter((p) => !isCharacterLoraName(p.name))
}

/** Everything a picture takes from Create when `model` is the one picked there. */
export function imageFromCreate(editing: boolean) {
  const s = useCreateStore.getState()
  const lane = imageLaneValues(s)
  return {
    ...lane,
    loras: picksOf(s, editing ? 'edit' : 'image', s.imageModel),
    vae: s.selectedVae && s.selectedVae !== 'auto' ? s.selectedVae : undefined,
    clipSkip: s.clipSkip > 0 ? s.clipSkip : undefined,
    transparent: s.transparentBackground === true,
    // 0.7 is where the slider starts: untouched, the chat keeps the value that
    // was measured for it (0.75, A13).
    denoise: s.denoise !== 0.7 ? s.denoise : undefined,
    editStrength: s.editStrength < 1 ? s.editStrength : undefined,
    editShape: s.qwenEditShape,
    hires: s.hiresFixEnabled
      ? { scale: s.hiresScale, denoise: s.hiresDenoise, steps: s.hiresSteps, upscaleMethod: s.hiresUpscaleMethod }
      : null,
  }
}

/** Everything a clip takes from Create when `model` is the one picked there. */
export function videoFromCreate(fromImage: boolean) {
  const s = useCreateStore.getState()
  return { ...videoLaneValues(s, fromImage), loras: picksOf(s, fromImage ? 'animate' : 'video', s.videoModel) }
}

/**
 * The LoRAs of a run. Named in the call: those, a strength left out is the one
 * set for the file in Create. Not named: the ones ticked in Create, less what
 * is gone or made for another model, which `note` then says.
 */
export function lorasForChatRun(
  asked: { names: string[]; strengths: (number | undefined)[] },
  picks: LoraPick[],
  listed: string[] | null,
  type: ModelType,
): { loras: LoraPick[]; note: string | null } {
  if (asked.names.length > 0) {
    const set = useCreateStore.getState().loraStrengths
    return {
      loras: asked.names.map((name, i) => ({ name, strength: clampLoraStrength(asked.strengths[i] ?? set[name] ?? defaultLoraStrength(name)) })),
      note: null,
    }
  }
  const pick = lorasForRun(picks, listed, type)
  return { loras: pick.use, note: skippedLorasLine(pick.missing, pick.otherModel) }
}

/** What a finished render of the chat was made with. */
export type ChatMedia = Pick<GalleryItem,
  'type' | 'filename' | 'prompt' | 'negativePrompt' | 'model' | 'seed' | 'steps' | 'cfgScale' | 'sampler' | 'scheduler' | 'width' | 'height'>
  & Partial<Pick<GalleryItem, 'subfolder' | 'comfyType' | 'localPath' | 'dataUrl' | 'loras' | 'intent' | 'modelType' | 'runNote' | 'renderMs' | 'transparent'>>

/**
 * The result onto Create's shelf. mergeGallery, not addToGallery: a chat must
 * not move the tab's folder, clock or model picker.
 */
export function shelveChatMedia(made: ChatMedia): void {
  useCreateStore.getState().mergeGallery([{
    id: `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    subfolder: '', modelType: 'unknown', batchSize: 1, createdAt: Date.now(),
    ...made,
  } as GalleryItem])
}
