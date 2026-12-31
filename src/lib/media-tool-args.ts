// What a chat model sent for image_generate and video_generate, checked and
// brought into the form the render paths read (A201, Discord 30.12.2026).

import { askedLoraNames } from './mac-tool-loras'
import { formatValidationErrors, validateToolArgs, type JsonSchema } from '../api/agents/args-validator'

/**
 * The type of every key the open `settings` object takes. The schema on the
 * wire names the keys in words only, so the general argument check cannot see
 * them: a number sent as text ("30") is turned into one here, and anything
 * else is refused with the key it is about.
 */
export const MEDIA_SETTINGS_TYPES: Readonly<Record<string, JsonSchema>> = {
  steps: { type: 'number' },
  cfg: { type: 'number' },
  sampler: { type: 'string' },
  scheduler: { type: 'string' },
  seed: { type: 'number' },
  width: { type: 'number' },
  height: { type: 'number' },
  aspectRatio: { type: 'string' },
  negativePrompt: { type: 'string' },
  denoise: { type: 'number' },
  lora: { type: ['string', 'array'], items: { type: 'string' } },
  loraStrength: { type: ['number', 'array'], items: { type: 'number' } },
  vae: { type: 'string' },
  seconds: { type: 'number' },
  frames: { type: 'number' },
  fps: { type: 'number' },
}

/** The `settings` of a call with their types put right, or the line for the model. */
export function checkedMediaSettings(raw: unknown): Record<string, unknown> | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const { valid, errors, coerced } = validateToolArgs({ ...raw }, { type: 'object', properties: { ...MEDIA_SETTINGS_TYPES } })
  if (!valid) return `Error: settings: ${formatValidationErrors(errors)}. Call the tool again with these values corrected.`
  return { ...coerced }
}

/** A list written as text, '["a", "b"]': what an engine hands on when a
 *  parameter may be a string or a list. Anything else comes back as it is. */
function listFromText(value: unknown): unknown {
  if (typeof value !== 'string' || !value.trim().startsWith('[')) return value
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : value
  } catch {
    return value
  }
}

/**
 * `lora` and `loraStrength` of a call as the render paths read them. Only the
 * keys that change are in the answer. A list of one strength counts for every
 * LoRA, as the tool says of a single number: read by position, the second
 * LoRA got the default instead.
 */
export function loraToolArgs(args: Record<string, unknown>): { lora?: unknown; loraStrength?: unknown } {
  const out: { lora?: unknown; loraStrength?: unknown } = {}
  const lora = listFromText(args.lora)
  if (lora !== args.lora) out.lora = lora
  const strength = listFromText(args.loraStrength)
  const one = Array.isArray(strength) && strength.length === 1 ? strength[0] : strength
  if (one !== args.loraStrength) out.loraStrength = one
  return out
}

/**
 * True when `model` names no model but the wish for the usual one ("default",
 * "auto", "none"). Matched as a file name it was refused, or hit a file by
 * chance; the call means what leaving it out means (A204).
 */
export function modelIsTheDefault(model: unknown): boolean {
  return typeof model === 'string'
    && /^\s*(?:default|auto(?:matic|-?select)?|none|null|undefined|any|current|(?:the )?(?:last|recently)[ _-]used)(?:[ _-](?:image|video))?(?:[ _-]model)?\s*$/i.test(model)
}

const stem = (name: string) => name.trim().replace(/^.*[\\/]/, '').replace(/\.safetensors$/i, '').toLowerCase()

/**
 * True when `model` only repeats a LoRA of the same call. Qwen3 writes the
 * file into both. A LoRA is no image model, so the render would be refused
 * over a model nobody asked for; without it LU picks as on any other call.
 */
export function modelIsTheLora(args: Record<string, unknown>): boolean {
  const { model } = args
  return typeof model === 'string' && model.trim() !== '' && askedLoraNames(args.lora).some((name) => stem(name) === stem(model))
}
