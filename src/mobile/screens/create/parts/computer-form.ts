/**
 * The settings of a job on the user's computer: model, size, steps, seed,
 * count, what to leave out, the photos from the phone, a painted area, a
 * character, lyrics. The fields and their limits come from the computer
 * (`capabilities`, one simple JSON schema per kind); this file keeps what
 * the user picked and turns it into the body of a job.
 *
 * The prompt is the one of Create (create store), so switching between LU
 * Cloud and "My computer" keeps what was typed. The count is never kept
 * across a restart, like in the cloud form (draft.ts).
 */
import { create } from 'zustand'
import type { ImageRef } from '../../../../stores/createStore'
import { clampLoraStrength, defaultLoraStrength } from '../../../../lib/lora-strength'
import { framesOnRange } from '../../../../lib/video-length'
import { MAX_JOB_LORAS, type ComputerField, type ComputerJobBody, type ComputerKind, type ComputerKindInfo, type ComputerModel } from '../../../remote/desktopCreate'

export interface StartImage {
  bytes: Uint8Array
  /** A data URL for the preview tile. */
  preview: string
  width: number
  height: number
  /** The same picture as the mask editor takes it (kept, so a mask stays with its photo). */
  ref?: ImageRef
}

/** Lyrics the computer takes at most (CREATE-V2.md). */
export const MAX_LYRICS = 3000

interface FormStore {
  /** Picked model per kind. */
  models: Partial<Record<ComputerKind, string>>
  /** Numbers the user set (width, height, steps, seed, count, duration, factor). Unset: the computer's default. */
  values: Record<string, number | undefined>
  negative: string
  /** Photos from the phone, in order: the start image, or the references of an edit (1, 2, ...). */
  inputs: StartImage[]
  /** The painted area of reference 1 (Edit), a PNG of its size. */
  mask: StartImage | null
  /** A character of the computer (its id), for the tool Character. */
  character: string | null
  lyrics: string
  /** The first photo, the start image of image and video (3.0.7). */
  image: StartImage | null
  /** A76: the LoRAs picked, by the name the computer lists, with their strengths. Kept across models; a job takes those its model lists. */
  loras: LoraPick[]
  setModel: (kind: ComputerKind, id: string) => void
  setValue: (key: string, v: number | undefined) => void
  setNegative: (text: string) => void
  /** One start image or none (3.0.7). */
  setImage: (img: StartImage | null) => void
  addInputs: (imgs: StartImage[], max: number) => void
  removeInput: (index: number) => void
  setMask: (mask: StartImage | null) => void
  setCharacter: (id: string | null) => void
  setLyrics: (text: string) => void
  toggleLora: (name: string) => void
  setLoraStrength: (name: string, strength: number) => void
}

export interface LoraPick {
  name: string
  strength: number
}

const MODELS_KEY = 'lu-computer-create-models'

function readModels(): Partial<Record<ComputerKind, string>> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(MODELS_KEY) ?? '{}')
    return v && typeof v === 'object' ? (v as Partial<Record<ComputerKind, string>>) : {}
  } catch {
    return {}
  }
}

export const useComputerForm = create<FormStore>()((set, get) => ({
  models: readModels(),
  values: {},
  negative: '',
  inputs: [],
  mask: null,
  character: null,
  lyrics: '',
  image: null,
  loras: [],
  setModel: (kind, id) => {
    const models = { ...get().models, [kind]: id }
    try {
      localStorage.setItem(MODELS_KEY, JSON.stringify(models))
    } catch {
      /* the choice holds for this run */
    }
    set({ models })
  },
  setValue: (key, v) => set((s) => ({ values: { ...s.values, [key]: v } })),
  setNegative: (negative) => set({ negative: negative.slice(0, 2000) }),
  setImage: (image) => set({ image, inputs: image ? [image] : [], mask: null }),
  addInputs: (imgs, max) => {
    const inputs = [...get().inputs, ...imgs].slice(0, Math.max(1, max))
    // A new first photo makes the painted area of the old one meaningless.
    const keepMask = inputs[0] === get().inputs[0]
    set({ inputs, image: inputs[0] ?? null, ...(keepMask ? {} : { mask: null }) })
  },
  removeInput: (index) => {
    const inputs = get().inputs.filter((_, i) => i !== index)
    set({ inputs, image: inputs[0] ?? null, ...(index === 0 ? { mask: null } : {}) })
  },
  setMask: (mask) => set({ mask }),
  setCharacter: (character) => set({ character }),
  setLyrics: (lyrics) => set({ lyrics: lyrics.slice(0, MAX_LYRICS) }),
  // As the desktop's stack: a new pick starts at its usual strength (lib/lora-strength).
  toggleLora: (name) =>
    set((s) => ({
      loras: s.loras.some((l) => l.name === name)
        ? s.loras.filter((l) => l.name !== name)
        : s.loras.length >= MAX_JOB_LORAS ? s.loras : [...s.loras, { name, strength: defaultLoraStrength(name) }],
    })),
  setLoraStrength: (name, strength) => set((s) => ({ loras: s.loras.map((l) => (l.name === name ? { ...l, strength: clampLoraStrength(strength) } : l)) })),
}))

/** Pure: the picks a job of this kind and model takes: only a picture, no character, only names the computer lists for the model. */
export function lorasOf(kind: ComputerKind, model: ComputerModel | null, picks: readonly LoraPick[], character?: string | null): LoraPick[] {
  if ((kind !== 'image' && kind !== 'image-to-image') || character || !model?.loras) return []
  return picks.filter((p) => model.loras!.includes(p.name)).slice(0, MAX_JOB_LORAS)
}

/** Pure: how a LoRA reads on the phone: the file without folder and ending. */
export function loraLabel(name: string): string {
  return name.replace(/^.*[\\/]/, '').replace(/\.safetensors$/i, '') || name
}

/** Keys the sheet never draws as a field: they have their own place (prompt, photos, model, mask, character, lyrics). */
const OWN_PLACE = new Set(['prompt', 'input_id', 'input_ids', 'mask_id', 'model', 'character', 'lyrics'])

/** The fields the settings sheet draws. */
export function settingFields(info: ComputerKindInfo | null): ComputerField[] {
  return (info?.fields ?? []).filter((f) => !OWN_PLACE.has(f.key))
}

/** Pure: the model in force for a kind: the picked one if the computer still has it, else its first. */
export function modelFor(info: ComputerKindInfo | null, picked: string | undefined): ComputerModel | null {
  if (!info || info.models.length === 0) return null
  return info.models.find((m) => m.id === picked) ?? info.models[0]
}

/** Pure: a number held to the field's limits and step, or undefined when it cannot be one. */
export function fitNumber(f: ComputerField, v: number | undefined): number | undefined {
  if (v === undefined || !Number.isFinite(v)) return undefined
  let n = Math.round(v)
  if (f.enumNumbers && f.enumNumbers.length > 0) return f.enumNumbers.includes(n) ? n : undefined
  if (f.multipleOf && f.multipleOf > 1) n = Math.round(n / f.multipleOf) * f.multipleOf
  if (f.minimum !== undefined) n = Math.max(f.minimum, n)
  if (f.maximum !== undefined) n = Math.min(f.maximum, n)
  return n
}

/**
 * Pure: the value a field shows: the user's, else for width and height the
 * size the model starts at on the computer (a change of model changes it,
 * as long as the user did not set a size), else the computer's default.
 * Only what the user set goes out with a job (jobBodyOf): without it the
 * computer takes the size of the model's family.
 */
export function shownValue(f: ComputerField, values: Record<string, number | undefined>, model?: ComputerModel | null): number | undefined {
  const own = fitNumber(f, values[f.key])
  if (own !== undefined) return own
  const size = model?.size
  if (size && (f.key === 'width' || f.key === 'height')) {
    const v = fitNumber(f, size[f.key])
    if (v !== undefined) return v
  }
  return typeof f.default === 'number' ? f.default : undefined
}

/**
 * Pure: the sentence of the computer about the size of this model ("SD 1.5
 * models are made for 512 x 512. ..."), once the size in force is above
 * its `recommended_max`. null otherwise.
 */
export function sizeNote(info: ComputerKindInfo | null, form: { models: Partial<Record<ComputerKind, string>>; values: Record<string, number | undefined> }, kind: ComputerKind): string | null {
  const model = modelFor(info, form.models[kind])
  const size = model?.size
  if (!size?.note || size.recommendedMax === undefined) return null
  const fields = new Map((info?.fields ?? []).map((f) => [f.key, f]))
  const w = fields.get('width')
  const h = fields.get('height')
  const wv = w ? shownValue(w, form.values, model) : undefined
  const hv = h ? shownValue(h, form.values, model) : undefined
  return (wv ?? 0) > size.recommendedMax || (hv ?? 0) > size.recommendedMax ? size.note : null
}

/**
 * Pure, GH #287: the length a clip runs at, in frames: the user's on the
 * model's grid and inside its range, else the one the computer makes. Undefined
 * when the model takes no length from the phone. The value is kept across
 * models; each one shows it on its own grid.
 */
export function shownFrames(model: ComputerModel | null | undefined, values: Record<string, number | undefined>): number | undefined {
  const range = model?.frames
  if (!range) return undefined
  const v = values.frames
  return v === undefined || !Number.isFinite(v) ? range.default : framesOnRange(v, range)
}

/** Pure: a length in frames as seconds at the model's rate, "5.2 s". */
export function framesAsSeconds(frames: number, fps: number): string {
  return `${(frames / Math.max(1, fps)).toFixed(1)} s`
}

/** The numbers a job may carry, when the computer names them. */
const NUMBER_KEYS = ['width', 'height', 'steps', 'seed', 'count', 'duration', 'factor']

export type JobBodyDraft = Omit<ComputerJobBody, 'client_request_id' | 'input_id' | 'input_ids' | 'mask_id'>

/**
 * Pure: the body of a job (without client_request_id and the ids of the
 * uploads, which the run adds). Only fields the computer named are sent,
 * each inside its limits.
 */
export function jobBodyOf(
  kind: ComputerKind,
  info: ComputerKindInfo | null,
  form: {
    models: Partial<Record<ComputerKind, string>>
    values: Record<string, number | undefined>
    negative: string
    character?: string | null
    lyrics?: string
    loras?: readonly LoraPick[]
  },
  prompt: string,
): JobBodyDraft {
  const body: JobBodyDraft = { kind, prompt: prompt.trim().slice(0, 4000) }
  const named = new Set((info?.fields ?? []).map((f) => f.key))
  const model = modelFor(info, form.models[kind])
  if (model) body.model = model.id
  if (named.has('negative') && form.negative.trim()) body.negative = form.negative.trim().slice(0, 2000)
  if (named.has('character') && form.character) {
    const field = info?.fields.find((f) => f.key === 'character')
    if (!field?.enum || field.enum.includes(form.character)) body.character = form.character
  }
  if (kind === 'music' && form.lyrics?.trim()) body.lyrics = form.lyrics.trim().slice(0, MAX_LYRICS)
  const loras = lorasOf(kind, model, form.loras ?? [], body.character)
  if (loras.length) body.loras = loras.map((l) => ({ name: l.name, strength: l.strength }))
  // GH #287: a length only when the user set one; unset, the computer makes its usual one.
  if ((kind === 'video' || kind === 'image-to-video') && form.values.frames !== undefined) {
    const frames = shownFrames(model, form.values)
    if (frames !== undefined) body.frames = frames
  }
  for (const f of info?.fields ?? []) {
    if (f.type !== 'integer' || !NUMBER_KEYS.includes(f.key)) continue
    const v = fitNumber(f, form.values[f.key])
    if (v !== undefined) (body as unknown as Record<string, number>)[f.key] = v
  }
  return body
}

/** Pure: the short line under the prompt: model, size, count, length. No price, no time. */
export function summaryOf(
  info: ComputerKindInfo | null,
  form: { models: Partial<Record<ComputerKind, string>>; values: Record<string, number | undefined>; loras?: readonly LoraPick[]; character?: string | null },
  kind: ComputerKind,
): string[] {
  const parts: string[] = []
  const model = modelFor(info, form.models[kind])
  if (model) parts.push(model.name)
  const loras = lorasOf(kind, model, form.loras ?? [], form.character).length
  if (loras) parts.push(loras === 1 ? '1 LoRA' : `${loras} LoRAs`)
  const fields = new Map((info?.fields ?? []).map((f) => [f.key, f]))
  const w = fields.get('width')
  const h = fields.get('height')
  const wv = w ? shownValue(w, form.values, model) : undefined
  const hv = h ? shownValue(h, form.values, model) : undefined
  if (wv && hv) parts.push(`${wv}x${hv}`)
  const c = fields.get('count')
  const cv = c ? shownValue(c, form.values) : undefined
  if (cv && cv > 1) parts.push(`${cv} images`)
  const frames = kind === 'video' || kind === 'image-to-video' ? shownFrames(model, form.values) : undefined
  if (frames !== undefined && model?.frames) parts.push(framesAsSeconds(frames, model.frames.fps))
  const d = fields.get('duration')
  const dv = d ? shownValue(d, form.values) : undefined
  if (dv) parts.push(`${dv} s`)
  const x = fields.get('factor')
  const xv = x ? shownValue(x, form.values) : undefined
  if (xv) parts.push(`${xv}x`)
  return parts
}

/** Test seam. */
export function __resetComputerFormForTests(): void {
  useComputerForm.setState({ models: {}, values: {}, negative: '', image: null, inputs: [], mask: null, character: null, lyrics: '', loras: [] })
}
