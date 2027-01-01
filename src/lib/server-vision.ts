import { asRecordArray, asString, asStringArray, prop } from '../types/json-guards'

/**
 * Which models of a local server read pictures, in the server's own words
 * (GitHub #501). LU never asked LM Studio: its plain /v1/models has no field
 * for it, so the name list in model-compatibility decided, and every vision
 * model that list does not know counted as blind for the agent.
 *
 * `undefined` always means "the server did not say", never "no".
 */

/** What LM Studio's two own listings say, by every id a model answers to. */
export interface LmStudioSight {
  /** Every id LM Studio listed, also those without an answer. */
  ids: Set<string>
  sight: Map<string, boolean>
}

/**
 * Read GET /api/v0/models and GET /api/v1/models together.
 *
 * v0 (LM Studio 0.3.6 and later) says it in the type "vlm". v1 dropped that
 * type and has `capabilities.vision` (LM Studio REST docs, read 01.01.2027).
 * The two can disagree, and one yes is enough: in #501 the type was "vlm"
 * while the capabilities left vision out. The only no is `vision: false`
 * without a yes elsewhere. The type "llm" alone is none: v1 calls every chat
 * model "llm", and the docs do not say that it means "text only".
 */
export function lmStudioSight(v0: unknown, v1: unknown): LmStudioSight {
  const ids = new Set<string>()
  const sight = new Map<string, boolean>()
  const say = (id: string | undefined, answer: boolean | undefined) => {
    if (!id) return
    ids.add(id)
    if (answer !== undefined) sight.set(id, sight.get(id) === true || answer)
  }
  for (const m of asRecordArray(prop(v0, 'data'))) {
    const yes = asString(m.type) === 'vlm' || asStringArray(m.capabilities).includes('vision')
    say(asString(m.id), yes || undefined)
  }
  for (const m of asRecordArray(prop(v1, 'models'))) {
    const flag = prop(m.capabilities, 'vision')
    const answer = typeof flag === 'boolean' ? flag : undefined
    const names = [asString(m.key), ...asRecordArray(m.loaded_instances).map((i) => asString(i.id)), ...asStringArray(m.variants)]
    // One model under several ids: what v0 said about one holds for all.
    const known = names.some((n) => n !== undefined && sight.get(n) === true) ? true : answer
    for (const n of names) say(n, known)
  }
  return { ids, sight }
}

/**
 * `modalities.vision` of GET /props: llama.cpp's server reports whether the
 * loaded model has its projector, KoboldCpp answers the same field. It speaks
 * for the one model that is loaded.
 */
export function propsVision(props: unknown): boolean | undefined {
  const flag = prop(prop(props, 'modalities'), 'vision')
  return typeof flag === 'boolean' ? flag : undefined
}
