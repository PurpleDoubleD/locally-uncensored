// The seed of a cloud run: one number, sent to the server and shown in the
// gallery. The rule of #110 (lib/run-seed.ts), for the cloud.
//
// The server never says which seed a Studio run had: its job list hands out
// `params.seed` alone, not the one in `studio_options`, and the worker empties
// the params once a job is done. So a seed nobody set is rolled here and goes
// along, and the gallery reads it back out of what was sent.
import type { CloudJobParams } from '../../api/cloud/jobs'
import { resolveRunSeed } from '../run-seed'
import { bumpSeed } from './image-count'
import { STUDIO_MODELS_WITH_RETIRED, studioFields, supportsProviderField } from './studio-contract'

/** The classic runs whose request carries the seed for every model. */
const CLASSIC_WITH_SEED: ReadonlySet<string> = new Set(['generate', 'animate', 'edit'])

/** Does a run of this model take a seed? */
export function cloudTakesSeed(model: string, op: string): boolean {
  if (STUDIO_MODELS_WITH_RETIRED[model]) return studioFields(model).seed !== undefined
  return CLASSIC_WITH_SEED.has(op) || (op === 'music' && supportsProviderField(model, 'seed', op))
}

const isSeed = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

/** Midjourney takes "--seed 5" in the prompt. The server moves it into the
 *  option and refuses the run when the option already holds another number. */
function typedSeed(model: string, prompt: string): number | undefined {
  const m = model === 'midjourney' ? /(?:^|\s)(?:--|[\u2013\u2014])seed\s+(\d{1,10})(?=\s|$)/i.exec(prompt) : null
  return m ? Number(m[1]) : undefined
}

/** A seed out of the id of the booking (a random UUID). A second try under the
 *  same id gets the job of the first one, so it has to name the same seed. */
function seedOfBooking(id: string | undefined): number | undefined {
  const n = id ? parseInt(id.replace(/-/g, '').slice(-12), 16) : NaN
  return Number.isFinite(n) ? n % 2_147_483_647 : undefined
}

/** The params with the seed of the run in its place. A seed that is set stays.
 *  Unchanged where the model takes none. */
export function withRunSeed<P extends CloudJobParams>(model: string, prompt: string, params: P): P {
  if (!cloudTakesSeed(model, params.op)) return params
  const studio = !!STUDIO_MODELS_WITH_RETIRED[model]
  if (isSeed(studio ? params.studio_options?.seed : params.seed)) return params
  const seed = typedSeed(model, prompt) ?? seedOfBooking(params.client_request_id) ?? resolveRunSeed(-1)
  return studio ? { ...params, studio_options: { ...params.studio_options, seed } } : { ...params, seed }
}

/** The seed image `index` of a run was made with, read from what was sent; the
 *  server counts it up per image. 0: none was sent, and none is shown. */
export function sentSeed(params: Pick<CloudJobParams, 'op' | 'seed' | 'studio_options'>, index = 0): number {
  const seed = params.op === 'studio' ? params.studio_options?.seed : params.seed
  return isSeed(seed) ? (index === 0 ? seed : bumpSeed(seed, index)) : 0
}

/** The seed a gallery entry can name, or undefined. 0 is "not said", except
 *  next to steps: then a run really had the seed 0. */
export function knownSeed(item: { seed?: number; steps?: number }): number | undefined {
  return isSeed(item.seed) && (item.seed > 0 || (item.steps ?? 0) > 0) ? item.seed : undefined
}
