/**
 * One context window for the two local engines LU starts itself: Ollama and
 * the LU Engine.
 *
 * WHAT WENT WRONG (A168, GH #381, 3.1.8). The setting "Context window" lived
 * in two fields. `contextWindowOverride` was Ollama's num_ctx and the LU Engine
 * never read it; the engine read `builtinEngine.ctx`, which only its expert
 * panel and the context button in the chat wrote. A person on the LU Engine
 * set 64K in Settings, the engine went on starting with what its plan picked
 * (8192 on a 16 GB card with a larger model), and from about 7K tokens on the
 * chat left older turns out. Nachgestellt im Mac-Testbau v3.1.8: with the
 * field at 65536 the engine started with `--ctx-size 8192`, the counter read
 * "6.9K/8K", and the person's 64K was nowhere.
 *
 * THE RULE. A context the person chooses for one of the two is chosen for
 * both: a write of either field writes the other one in the same update. LM
 * Studio keeps its own choice per model (`contextWindowByModel`, GH #168),
 * because LU loads LM Studio's models one by one and each has its own size.
 *
 * Only a CHOICE travels. The agent mode raises the engine on its own
 * (`ensureBuiltinAgentCtx`), and the engine plan may raise an unchosen
 * context; neither is the person's word, and neither may become Ollama's
 * num_ctx. A choice is a builtinEngine write whose `ctxChosen` changes or
 * whose chosen ctx changes.
 */
import type { BuiltinEngineTuning, Settings } from '../types/settings'
import { ENGINE_DEFAULT_CTX } from './builtin-ctx'

/** The engine's chosen context, 0 for automatic. */
export function chosenEngineContext(t: Pick<BuiltinEngineTuning, 'ctx' | 'ctxChosen'> | undefined): number {
  return t && t.ctxChosen === true && t.ctx > 0 ? t.ctx : 0
}

/** The engine tuning that says "this context, chosen" (0 = automatic). */
function engineWithContext(t: BuiltinEngineTuning, value: number): BuiltinEngineTuning {
  return value > 0 ? { ...t, ctx: value, ctxChosen: true } : { ...t, ctx: ENGINE_DEFAULT_CTX, ctxChosen: false }
}

/**
 * The update `updateSettings` really applies: `partial`, plus the other
 * engine's field when `partial` chooses a context for one of them. Pure.
 */
export function withLocalContext(current: Settings, partial: Partial<Settings>): Partial<Settings> {
  const hasOverride = Object.prototype.hasOwnProperty.call(partial, 'contextWindowOverride')
  const hasEngine = Object.prototype.hasOwnProperty.call(partial, 'builtinEngine')
  if (hasOverride === hasEngine) return partial

  if (hasOverride) {
    const raw = Number(partial.contextWindowOverride)
    const value = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
    const engine = current.builtinEngine
    if (!engine || chosenEngineContext(engine) === value) return partial
    return { ...partial, builtinEngine: engineWithContext(engine, value) }
  }

  const before = current.builtinEngine
  const after = partial.builtinEngine
  if (!after) return partial
  const was = chosenEngineContext(before)
  const now = chosenEngineContext(after)
  if (was === now) return partial
  if ((current.contextWindowOverride ?? 0) === now) return partial
  return { ...partial, contextWindowOverride: now }
}

/**
 * A profile from before 3.1.10 whose Ollama field holds a size and whose
 * engine never had one chosen: the engine takes the size the person typed.
 * Undefined when nothing moves. The other direction does not move: an
 * engine size chosen in its expert panel was never meant for Ollama.
 */
export function engineContextFromOldProfile(s: Pick<Settings, 'contextWindowOverride' | 'builtinEngine'>): BuiltinEngineTuning | undefined {
  const value = Number(s.contextWindowOverride)
  if (!(Number.isFinite(value) && value > 0) || !s.builtinEngine) return undefined
  if (s.builtinEngine.ctxChosen === true) return undefined
  // An unmarked size other than the default was a choice already (GH #129).
  if (s.builtinEngine.ctx > 0 && s.builtinEngine.ctx !== ENGINE_DEFAULT_CTX) return undefined
  return engineWithContext(s.builtinEngine, Math.floor(value))
}
