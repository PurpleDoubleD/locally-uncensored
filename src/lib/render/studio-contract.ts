// The studio models of the Create tab: the web's rules (studio-rules.ts, which
// holds no data) bound to the models the app knows.
//
// Two sources fill the one register every picker, role, price and run reads:
//
//  1. The snapshot shipped with the app (studio-models.json and its schemas,
//     written by scripts/studio-snapshot.mjs from one web commit). It works
//     without a network and for old runs and saved picks.
//  2. The live catalogue (GET /api/jobs/catalog). Its price is the truth for
//     a model the app knows, and a model the app does not know yet joins the
//     register when the server describes it fully (registerLiveStudioModels).
//     So a new cloud model appears without a new app (David, 22.12.2026).
//     A model the server does not describe fully, or that takes an input the
//     app cannot send, stays out: not shown beats sent wrong.
import definitions from './studio-models.json'
import schemas from './provider-schemas.json'
import endpoints from './provider-endpoints.json'
import { isRetiredMediaModel } from './retired-models'
import { carriedValue } from './renamed-values'
import { studioRules, type Schema, type StudioModel as RulesModel } from './studio-rules'

export * from './studio-rules'

/** A model of the register. The snapshot's entries also carry the path their
 *  schema is filed under and what a run costs the cloud; a model from the
 *  live catalogue carries neither. */
export type StudioModel = RulesModel & { endpoint?: string; baselineUsd?: number }
type RegisterModel = StudioModel

const SNAPSHOT = definitions as Record<string, RegisterModel>
const SNAPSHOT_SCHEMAS = schemas as Record<string, Schema>
const CLASSIC = endpoints as Record<string, Record<string, string>>

/** Every studio model, the retired ones included (retired-models.ts, from the
 *  web): their schema, price and name stay resolvable for old runs and saved
 *  picks. Grows with the live catalogue (registerLiveStudioModels). */
export const STUDIO_MODELS_WITH_RETIRED: Record<string, RegisterModel> = { ...SNAPSHOT }
/** The studio models on offer. Every picker, role and list reads this. */
export const STUDIO_MODELS: Record<string, RegisterModel> = Object.fromEntries(
  Object.entries(STUDIO_MODELS_WITH_RETIRED).filter(([id]) => !isRetiredMediaModel(id)),
)
/** The field schema of each model, by model id. */
const SCHEMA_OF: Record<string, Schema> = Object.fromEntries(
  Object.entries(SNAPSHOT).map(([id, m]) => [id, SNAPSHOT_SCHEMAS[m.endpoint ?? '']]),
)

export const { studioSchema, studioFields, studioOptions, studioTextProblem, studioCredits, studioBaseCredits, studioPreviewCredits } =
  studioRules(STUDIO_MODELS_WITH_RETIRED, (id) => {
    const schema = SCHEMA_OF[id]
    if (!schema) throw new Error('Unknown studio model')
    return schema
  }, (id, key, value, schema) => carriedValue(id, key, value, schema).value)

/** A studio model the catalogue marks `unmeasured` (14.11.2026, 3.1.0): its
 *  price and filter are not checked by a paid run yet, so no picker, role or
 *  list shows it. Unless the live catalogue entry carries `unmeasured: true`:
 *  the server sends that only while its switch for the paid measurement is on.
 *  An older server that lists such a model without the mark does not put it in
 *  front of anyone. */
export function unmeasuredHidden(entry: { id: string; unmeasured?: boolean }): boolean {
  return STUDIO_MODELS_WITH_RETIRED[entry.id]?.unmeasured === true && entry.unmeasured !== true
}

/** Does the model take this field at the upstream? A studio model has one
 *  schema; a classic model has one per variant, picked by op and character. */
export function supportsProviderField(id: string, field: string, op = 'generate', lora = false): boolean {
  if (STUDIO_MODELS_WITH_RETIRED[id]) return !!SCHEMA_OF[id]?.properties?.[field]
  const m = CLASSIC[id]
  const key = op === 'animate' || op === 'edit' ? 'i2' : 't2'
  const path = (lora ? m?.[key + 'Lora'] : undefined) ?? m?.[key] ?? m?.i2
  return !!path && !!SNAPSHOT_SCHEMAS[path]?.properties?.[field]
}

/** Does the upstream refuse a run of this studio model without words? */
export function studioNeedsPrompt(id: string): boolean {
  const m = STUDIO_MODELS_WITH_RETIRED[id]
  return !!m && (SCHEMA_OF[id]?.required ?? []).includes(m.promptField ?? 'prompt')
}

// ── The live catalogue ─────────────────────────────────────────────────────

/** The job parameters the app can stage and send for an input of a studio
 *  model: every one the snapshot uses. A new kind of input needs an app that
 *  knows how to fill it, so a model with another one stays out. */
export const KNOWN_INPUT_PARAMS: ReadonlySet<string> = new Set(
  Object.values(SNAPSHOT).flatMap((m) => Object.values(m.inputs)),
)
/** The ways a price is worked out that the rules know (studio-rules.ts). */
export const KNOWN_PRICE_MODES: ReadonlySet<string> = new Set(['output', 'flat', 'input', 'both', 'inout', 'characters'])
const KINDS: ReadonlySet<string> = new Set(['image', 'video', 'audio', '3d'])
const TIERS: ReadonlySet<string> = new Set(['best', 'standard', 'older'])
const WEIGHTS: ReadonlySet<string> = new Set(['open', 'open-family', 'closed'])

/** A catalogue entry as the server sends it, as far as the register reads it. */
export interface LiveStudioEntry {
  id: string
  label?: unknown
  kind?: unknown
  quote_required?: unknown
  api_schema?: unknown
  pricing?: unknown
  /** What the register needs beyond the price and the schema to run a model
   *  it does not know: which field takes which input (`inputs`), the values
   *  the model starts from (`defaults`), and its rules. */
  studio?: unknown
  adult?: unknown
  tier?: unknown
  weights?: unknown
  typical_s?: unknown
  unmeasured?: unknown
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** A price formula the rules can work with: a known mode and numbers. */
function readPrice(v: unknown): StudioModel['price'] | null {
  if (!isRecord(v) || typeof v.mode !== 'string' || !KNOWN_PRICE_MODES.has(v.mode) || !isRecord(v.rates)) return null
  const rates = Object.values(v.rates)
  if (!rates.length || !rates.every((r) => typeof r === 'number' && Number.isFinite(r) && r >= 0)) return null
  return v as StudioModel['price']
}

/** A field schema with properties. */
function readSchema(v: unknown): Schema | null {
  return isRecord(v) && isRecord(v.properties) ? (v as Schema) : null
}

/** A model the app does not know, built from its catalogue entry, or null
 *  where something is missing or unknown. */
function liveModel(entry: LiveStudioEntry, price: StudioModel['price'], schema: Schema): RegisterModel | null {
  const s = entry.studio
  if (!isRecord(s) || !isRecord(s.inputs)) return null
  if (typeof entry.label !== 'string' || !entry.label.trim()) return null
  if (typeof entry.kind !== 'string' || !KINDS.has(entry.kind)) return null
  const inputs = s.inputs as Record<string, unknown>
  // Every input goes to a job parameter the app fills, from a field the
  // schema has. Anything else and the run would go out without it.
  for (const [field, param] of Object.entries(inputs)) {
    if (typeof param !== 'string' || !KNOWN_INPUT_PARAMS.has(param) || !schema.properties?.[field]) return null
  }
  const defaults = s.defaults === undefined ? {} : s.defaults
  if (!isRecord(defaults)) return null
  const model: RegisterModel = {
    label: entry.label.trim(),
    kind: entry.kind as StudioModel['kind'],
    adult: entry.adult === true,
    tier: typeof entry.tier === 'string' && TIERS.has(entry.tier) ? entry.tier as StudioModel['tier'] : 'standard',
    weights: typeof entry.weights === 'string' && WEIGHTS.has(entry.weights) ? entry.weights as StudioModel['weights'] : 'closed',
    inputs: inputs as Record<string, string>,
    defaults,
    price,
  }
  if (typeof s.promptField === 'string') model.promptField = s.promptField
  if (typeof s.promptMax === 'number') model.promptMax = s.promptMax
  if (typeof s.maxSide === 'number') model.maxSide = s.maxSide
  if (typeof s.sourceModel === 'string') model.sourceModel = s.sourceModel
  if (s.fewFilters === true) model.fewFilters = true
  if (isRecord(s.optionMax)) model.optionMax = s.optionMax as Record<string, number>
  if (isRecord(s.lyrics)) model.lyrics = s.lyrics as StudioModel['lyrics']
  if (typeof entry.typical_s === 'number') model.typical_s = entry.typical_s
  if (entry.unmeasured === true) model.unmeasured = true
  // The defaults must be values the schema takes, else every run fails.
  try {
    STUDIO_MODELS_WITH_RETIRED[entry.id] = model
    SCHEMA_OF[entry.id] = schema
    studioOptions(entry.id, '', {}, false)
    studioBaseCredits(entry.id)
    return model
  } catch {
    return null
  } finally {
    delete STUDIO_MODELS_WITH_RETIRED[entry.id]
    delete SCHEMA_OF[entry.id]
  }
}

/** Ids the live catalogue added to the register, so a later answer that no
 *  longer lists one takes it out again. */
const LIVE_IDS = new Set<string>()
/** The snapshot's price and schema of a model the catalogue overrode. */
const SNAPSHOT_PRICE: Record<string, StudioModel['price']> = {}

/**
 * Takes the studio entries of the live catalogue into the register.
 *
 * - A model the app knows takes the catalogue's price (what the server books)
 *   where it is a formula the rules can work with. Its fields stay those of
 *   the snapshot: the app's controls were built for them.
 * - A model the app does not know joins when its entry carries a price, a
 *   schema and `studio` (inputs, defaults, rules), every input is one the app
 *   can send and its defaults pass its own schema. Otherwise it stays out.
 *
 * Returns the ids that joined.
 */
export function registerLiveStudioModels(entries: readonly LiveStudioEntry[]): string[] {
  for (const id of LIVE_IDS) {
    delete STUDIO_MODELS_WITH_RETIRED[id]
    delete STUDIO_MODELS[id]
    delete SCHEMA_OF[id]
  }
  LIVE_IDS.clear()
  for (const [id, price] of Object.entries(SNAPSHOT_PRICE)) STUDIO_MODELS_WITH_RETIRED[id].price = price
  const joined: string[] = []
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || entry.quote_required !== true) continue
    const price = readPrice(entry.pricing)
    if (!price) continue
    const known = STUDIO_MODELS_WITH_RETIRED[entry.id]
    if (known) {
      SNAPSHOT_PRICE[entry.id] ??= known.price
      known.price = price
      continue
    }
    const schema = readSchema(entry.api_schema)
    if (!schema) continue
    const model = liveModel(entry, price, schema)
    if (!model) continue
    STUDIO_MODELS_WITH_RETIRED[entry.id] = model
    SCHEMA_OF[entry.id] = schema
    if (!isRetiredMediaModel(entry.id)) STUDIO_MODELS[entry.id] = model
    LIVE_IDS.add(entry.id)
    joined.push(entry.id)
  }
  return joined
}
