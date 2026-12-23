// The studio models of the Create tab: the web's rules (studio-rules.ts, which
// holds no data) bound to the models the app ships with (studio-models.json and
// its schemas, written by scripts/studio-snapshot.mjs from one web commit).
import definitions from './studio-models.json'
import schemas from './provider-schemas.json'
import endpoints from './provider-endpoints.json'
import { isRetiredMediaModel } from './retired-models'
import { carriedValue } from './renamed-values'
import { studioRules, type Schema, type StudioModel as RulesModel } from './studio-rules'

export * from './studio-rules'

/** A model of the register, with the path its schema is filed under. */
export type StudioModel = RulesModel & { endpoint?: string; baselineUsd?: number }
type RegisterModel = StudioModel

const SNAPSHOT = definitions as Record<string, RegisterModel>
const SNAPSHOT_SCHEMAS = schemas as Record<string, Schema>
const CLASSIC = endpoints as Record<string, Record<string, string>>

/** Every studio model, the retired ones included (retired-models.ts, from the
 *  web): their schema, price and name stay resolvable for old runs and saved
 *  picks. */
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
