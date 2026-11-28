// C55 (phreaky_p, Discord 08.11.2026; pixelprincess6969, thirdorbital,
// 20.-22.11.2026): two or three trained characters in one picture. Loading
// both LoRAs on the whole model melts the faces into one person, so no pass
// ever runs two character LoRAs at once:
//
//   1. the composition: the scene, and each character's prompt in its own
//      area (ConditioningSetProperties with a mask), with no character LoRA;
//   2. per character, a paint-over of its area alone with only its LoRA
//      (LoraLoaderModelOnly, DifferentialDiffusion, SetLatentNoiseMask).
//
// That is the default ('refine'). The hooked modes ('areas', 'areas+refine')
// put each LoRA on its area inside one pass instead (CreateHookLoraModelOnly);
// they stay selectable, but one hooked Z-Image pass did not finish in 45
// minutes on a real run (10.11.2026). Only core ComfyUI nodes.
//
// On a Mac the engine (mflux) has no area prompt and no mask, so the same
// passes run there in pixels: castScenePrompt for the composition, castPasses
// for each character, put together in Rust (commands/image_mflux.rs).
import type { ComfyApiGraph, ComfyNodeInputs } from '../types/comfy-graph'

/** Where a character stands in the picture. */
export type CharacterArea = 'left' | 'center' | 'right'

export const CHARACTER_AREAS: readonly CharacterArea[] = ['left', 'center', 'right']

/** The most characters one picture takes. More areas get too narrow for a
 *  face at the sizes LU renders, and every one costs a model pass. */
export const MAX_CAST = 3

export interface CharacterRegion {
  /** The LoRA as ComfyUI's lora_name enum spells it. */
  lora: string
  strength: number
  /** The character's trigger word. */
  trigger: string
  /** What this character looks like or does, typed by the user. */
  prompt: string
  area: CharacterArea
}

/** Nodes the regional run needs, all in core ComfyUI. */
export const CHARACTER_REGION_NODES = [
  'ConditioningSetProperties', 'ConditioningCombine',
  'SolidMask', 'MaskComposite', 'FeatherMask', 'InvertMask',
] as const

/** Only the modes that hook a LoRA into an area need this one. */
export const CHARACTER_HOOK_NODES = ['CreateHookLoraModelOnly'] as const

/** How much the scene prompt still counts inside a character's area. Some,
 *  so light, style and the background stay one picture across the areas;
 *  little, so the plain model does not paint a face of its own there. */
export const SCENE_WEIGHT_IN_AREA = 0.2

/** The horizontal span of an area as fractions of the width. Two characters
 *  split the picture in halves, three in thirds; 'center' with two sits
 *  between them (an overlap is fine: the masks are blended by weight). */
export function areaSpan(area: CharacterArea, count: number): { x0: number; x1: number } {
  if (count >= 3) {
    return area === 'left' ? { x0: 0, x1: 1 / 3 } : area === 'center' ? { x0: 1 / 3, x1: 2 / 3 } : { x0: 2 / 3, x1: 1 }
  }
  return area === 'left' ? { x0: 0, x1: 0.5 } : area === 'center' ? { x0: 0.25, x1: 0.75 } : { x0: 0.5, x1: 1 }
}

/** The prompt of one character's area: its trigger word first (the LoRA
 *  was trained on captions that lead with it), its own part, then the scene
 *  so the area knows where it is. */
export function regionPrompt(trigger: string, part: string, scene: string): string {
  const own = part.trim()
  const head = own.toLowerCase().includes(trigger.toLowerCase()) ? own : [trigger, own].filter(Boolean).join(', ')
  return [head, scene.trim()].filter(Boolean).join('. ')
}

/** Where an area is, in words a prompt reads. */
const AREA_WORDS: Record<CharacterArea, string> = { left: 'On the left', center: 'In the middle', right: 'On the right' }

/**
 * The composition's prompt on a Mac, where one prompt has to place
 * everyone: the scene, then each character's own part at its place. No
 * trigger words: the composition runs without any character LoRA, and
 * there a trigger word is a made-up word.
 */
export function castScenePrompt(scene: string, regions: Pick<CharacterRegion, 'prompt' | 'area'>[]): string {
  const people = regions.map((r) => `${AREA_WORDS[r.area]}, ${r.prompt.trim() || 'a person'}`)
  // Without a trigger word the composition only knows clothes. Named that
  // way ("in a red coat") Turbo framed the coats and cut the heads off, and
  // a pass can only paint a face where the composition has one (C55 Mac run,
  // park, seed 303: "Every face fully in view" still cut at the forehead,
  // this sentence framed both heads).
  return [scene.trim(), ...people, FACES_IN_VIEW].filter(Boolean).join('. ')
}

/** The last sentence of every composition prompt on a Mac. */
export const FACES_IN_VIEW = 'Every head and face fully in the frame'

/** One character's pass on a Mac: its LoRA, the prompt of its area and the
 *  share of the width it stands in (the same areas as the ComfyUI masks). */
export interface CastPass {
  name: string
  strength: number
  prompt: string
  x0: number
  x1: number
}

export function castPasses(regions: CharacterRegion[], scene: string): CastPass[] {
  return regions.map((r) => ({
    name: r.lora,
    strength: r.strength,
    prompt: regionPrompt(r.trigger, r.prompt, scene),
    ...areaSpan(r.area, regions.length),
  }))
}

/** Why a cast cannot run, or null. Two characters on one area would paint
 *  one person with two LoRAs, which is the very melt this avoids. */
export function castProblem(regions: Pick<CharacterRegion, 'area' | 'lora'>[]): string | null {
  if (regions.length > MAX_CAST) return `One picture takes up to ${MAX_CAST} characters.`
  const areas = new Set(regions.map((r) => r.area))
  if (areas.size < regions.length) return 'Give every character its own place in the picture (left, center or right).'
  const loras = new Set(regions.map((r) => r.lora))
  if (loras.size < regions.length) return 'The same character is picked twice. Pick different characters.'
  return null
}

export interface RegionGraphInput {
  regions: CharacterRegion[]
  scene: string
  width: number
  height: number
  /** CLIP output for the text encodes (no hooks on it). */
  clip: [string, number]
  /** The scene's positive conditioning, already encoded. */
  scenePositive: [string, number]
  /** Next free node id. */
  n: number
  /** False: the areas get their prompts but no LoRA (the composition pass
   *  of the 'refine' mode). Default true. */
  hooks?: boolean
}

/** What one area left behind for a later pass. */
export interface PlacedRegion {
  mask: [string, number]
  /** The area's own prompt, encoded, without mask or hook. */
  text: [string, number]
}

/**
 * Adds the masks, hook LoRAs and per-area conditionings, and returns the
 * positive conditioning the sampler takes instead of the scene's. The
 * negative stays as it is: at CFG > 1 it runs on the plain model, which is
 * what a negative prompt is for.
 */
export function addCharacterRegions(workflow: ComfyApiGraph, input: RegionGraphInput): { positive: [string, number]; n: number; placed: PlacedRegion[] } {
  let n = input.n
  const add = (class_type: string, inputs: ComfyNodeInputs, title?: string): string => {
    const id = String(n++)
    workflow[id] = { class_type, inputs, ...(title ? { _meta: { title } } : {}) }
    return id
  }
  const { width: W, height: H } = input
  const count = input.regions.length
  // A soft seam, wide enough that the areas meet without a visible cut and
  // narrow enough that the faces stay apart: 6 % of the width.
  const feather = Math.max(8, Math.round(W * 0.06))
  const empty = add('SolidMask', { value: 0, width: W, height: H })

  let union: string | null = null
  const conds: string[] = []
  const placedRegions: PlacedRegion[] = []
  for (const [i, r] of input.regions.entries()) {
    const { x0, x1 } = areaSpan(r.area, count)
    const left = Math.round(x0 * W)
    const right = Math.round(x1 * W)
    const block = add('SolidMask', { value: 1, width: Math.max(8, right - left), height: H })
    // Feather the block's own edges, then place it: FeatherMask fades the
    // edges of the mask it is given (comfy_extras/nodes_mask.py), so on the
    // whole canvas it would fade the picture's edges and leave the seams
    // between the characters hard. Only the inner edges fade: an area on the
    // picture's edge keeps full weight up to that edge. The same mask the
    // Mac lays its passes with (cast_weight, image_mflux.rs).
    const soft = add('FeatherMask', {
      mask: [block, 0],
      left: left > 0 ? feather : 0, top: 0,
      right: right < W ? feather : 0, bottom: 0,
    })
    const mask = add('MaskComposite', { destination: [empty, 0], source: [soft, 0], x: left, y: 0, operation: 'add' })
    union = union === null ? mask : add('MaskComposite', { destination: [union, 0], source: [mask, 0], x: 0, y: 0, operation: 'add' })
    const text = add('CLIPTextEncode', { text: regionPrompt(r.trigger, r.prompt, input.scene), clip: input.clip })
    const props: ComfyNodeInputs = { cond_NEW: [text, 0], strength: 1, set_cond_area: 'default', mask: [mask, 0] }
    if (input.hooks !== false) {
      props.hooks = [add('CreateHookLoraModelOnly', { lora_name: r.lora, strength_model: r.strength }, `Character ${i + 1}: ${r.trigger}`), 0]
    }
    conds.push(add('ConditioningSetProperties', props, `Character ${i + 1} area`))
    placedRegions.push({ mask: [mask, 0], text: [text, 0] })
  }

  // The scene leads where no character stands and keeps a little weight
  // inside the areas.
  const outside = add('InvertMask', { mask: [union!, 0] })
  const floor = add('SolidMask', { value: SCENE_WEIGHT_IN_AREA, width: W, height: H })
  const sceneMask = add('MaskComposite', { destination: [outside, 0], source: [floor, 0], x: 0, y: 0, operation: 'add' })
  let positive = add('ConditioningSetProperties', {
    cond_NEW: input.scenePositive, strength: 1, set_cond_area: 'default', mask: [sceneMask, 0],
  }, 'Scene')
  for (const c of conds) {
    positive = add('ConditioningCombine', { conditioning_1: [positive, 0], conditioning_2: [c, 0] })
  }
  return { positive: [positive, 0], n, placed: placedRegions }
}

/** How a cast is painted (C55 box run 09.11.2026 compared them).
 *  - 'areas': one pass, every LoRA as a hook on its own area.
 *  - 'refine': a pass with the areas' prompts and no LoRA, then every
 *    character painted over in its area with only its own LoRA.
 *  - 'areas+refine': the hooked pass, then the same paint-over. */
export type CastMode = 'areas' | 'refine' | 'areas+refine'

/** How much of the picture each paint-over repaints. Enough for the face
 *  and figure to become the character, little enough that the pose, the
 *  clothes and the light of the first pass stay. */
export const REFINE_DENOISE = 0.55

/** Nodes the paint-over adds. */
export const CHARACTER_REFINE_NODES = ['LoraLoaderModelOnly', 'DifferentialDiffusion', 'SetLatentNoiseMask', 'KSampler'] as const

export interface RefineInput {
  regions: CharacterRegion[]
  placed: PlacedRegion[]
  /** The model before any character LoRA (the stack's LoRAs on it). */
  model: [string, number]
  negative: [string, number]
  latent: [string, number]
  seed: number
  steps: number
  cfg: number
  sampler: string
  scheduler: string
  denoise?: number
  n: number
}

/**
 * Paints every character over in its own area with only its own LoRA, one
 * after the other, and returns the final latent. DifferentialDiffusion turns
 * the soft mask edge into a soft repaint edge, so no seam shows.
 */
export function addCharacterRefine(workflow: ComfyApiGraph, input: RefineInput): { latent: [string, number]; n: number } {
  let n = input.n
  const add = (class_type: string, inputs: ComfyNodeInputs, title?: string): string => {
    const id = String(n++)
    workflow[id] = { class_type, inputs, ...(title ? { _meta: { title } } : {}) }
    return id
  }
  let latent = input.latent
  for (const [i, r] of input.regions.entries()) {
    const place = input.placed[i]
    const lora = add('LoraLoaderModelOnly', { model: input.model, lora_name: r.lora, strength_model: r.strength }, `Character ${i + 1}: ${r.trigger}`)
    const model = add('DifferentialDiffusion', { model: [lora, 0] })
    const masked = add('SetLatentNoiseMask', { samples: latent, mask: place.mask })
    const pass = add('KSampler', {
      model: [model, 0], positive: place.text, negative: input.negative, latent_image: [masked, 0],
      seed: input.seed + i + 1, steps: input.steps, cfg: input.cfg,
      sampler_name: input.sampler, scheduler: input.scheduler, denoise: input.denoise ?? REFINE_DENOISE,
    }, `Character ${i + 1} paint-over`)
    latent = [pass, 0]
  }
  return { latent, n }
}

/** The mode a cast runs in unless a run asks for another. 'refine' is the
 *  only mode without hook LoRAs: in the real run of 10.11.2026 one hooked
 *  Z-Image pass did not finish in 45 minutes, and ComfyUI's hooks still have
 *  open bugs with quantized models and low VRAM
 *  (uebergabe-310/P-P-MULTI-CHARACTER.md). The plain LoRA loader runs at
 *  normal speed. */
export const DEFAULT_CAST_MODE: CastMode = 'refine'
