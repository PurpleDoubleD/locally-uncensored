// C55: two or three trained characters in one picture. The character on the
// chip leads; up to two more join it, each with a place (left, center, right)
// and a prompt of its own. The run puts every character's LoRA on its own
// area (api/character-regions.ts). With no second character nothing here is
// used and a run is the one-character run it always was.
import { CHARACTER_AREAS, MAX_CAST, castProblem, type CharacterArea, type CharacterRegion } from '../api/character-regions'
import { LOCAL_PREFIX, characterLoraFile, type CharacterRef } from './character-ref'

export interface CastSlot {
  area: CharacterArea
  prompt: string
}

export interface CastExtra extends CastSlot {
  character: CharacterRef
}

export const CAST_LEAD_DEFAULT: CastSlot = { area: 'left', prompt: '' }

/** The note under the cast while it cannot run, keyed by why. */
export const CAST_ONLY_IMAGE = 'Several characters in one picture work on the Image tab. Remove the others to use one character here.'
export const CAST_NEEDS_ZIMAGE = 'Several characters in one picture need a Z Image model, the one they were trained for.'
export const CAST_NOT_ON_MAC = 'Several characters in one picture need ComfyUI. On this Mac one character goes into a picture.'

/** Only ComfyUI characters: the Mac's mflux run takes one LoRA stack. */
export const castable = (c: CharacterRef | null | undefined): c is CharacterRef => !!c && c.id.startsWith(LOCAL_PREFIX)

/** The first place none of the others takes, in reading order. */
export function nextFreeArea(taken: CharacterArea[]): CharacterArea {
  // Two characters stand left and right; the center comes in with the third.
  const order: CharacterArea[] = taken.length < 2 ? ['left', 'right', 'center'] : [...CHARACTER_AREAS]
  return order.find((a) => !taken.includes(a)) ?? 'center'
}

/** The areas of a full cast, left to right, the way the picture reads. */
const AREA_ORDER: Record<CharacterArea, number> = { left: 0, center: 1, right: 2 }

/**
 * The regions of a run: the lead and the extras with their LoRA files and
 * strengths, left to right. Null when there is no cast (fewer than two
 * ComfyUI characters), which means: run as before.
 */
export function castRegions(
  lead: CharacterRef | null,
  leadSlot: CastSlot,
  extras: CastExtra[],
  strengthOf: (file: string) => number,
): CharacterRegion[] | null {
  if (!castable(lead) || extras.length === 0) return null
  const members = [{ character: lead, ...leadSlot }, ...extras.filter((e) => castable(e.character))]
  if (members.length < 2) return null
  return members
    .map((m) => {
      const file = characterLoraFile(m.character)!
      return { lora: file, strength: strengthOf(file), trigger: m.character.triggerWord, prompt: m.prompt, area: m.area }
    })
    .sort((a, b) => AREA_ORDER[a.area] - AREA_ORDER[b.area])
}

export interface CastRunInput {
  intent: string
  mac: boolean
  /** The type of the image model the run takes. */
  imageModelType: string
}

/** Why this cast cannot run here, or null. Said before the run, never a
 *  silent run with one character. */
export function castRunProblem(regions: CharacterRegion[], input: CastRunInput): string | null {
  if (input.mac) return CAST_NOT_ON_MAC
  if (input.intent !== 'image') return CAST_ONLY_IMAGE
  if (input.imageModelType !== 'zimage' && input.imageModelType !== 'unknown') return CAST_NEEDS_ZIMAGE
  return castProblem(regions)
}

export { MAX_CAST }
