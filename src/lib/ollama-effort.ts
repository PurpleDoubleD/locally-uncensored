/**
 * The thinking levels of an Ollama model, in the words of the composer.
 *
 * Ollama has no token budget for a thought, so a level exists only where the
 * model itself has one. `POST /api/show` names them (docs/capabilities/
 * thinking.mdx, read at v0.40.26):
 *
 *   thinking: { values: [false, "low", "medium", "xhigh"], default: "xhigh" }
 *
 * and `think` on /api/chat takes exactly those words. Booleans alone mean
 * on and off, and then the control says so instead of offering levels.
 *
 * A GGUF pulled from Hugging Face has no `thinking` block. Ollama renders its
 * own Jinja template and hands `think: "low"` to it as `reasoning_effort`
 * (llm/llama_server.go, llamaServerChatTemplateKwargs), but lets through only
 * low, medium, high and max (api/types.go, ValidateLegacyThinking). The
 * levels are then the ones the template checks against, read from that check.
 */
import { asString, asStringArray, prop } from '../types/json-guards'

/** What goes into `think`: a word of the model, or plain on. */
export type OllamaThink = string | true

export interface OllamaEffort {
  /** Composer level to the value Ollama takes. In ladder order, never empty. */
  wire: Partial<Record<'low' | 'medium' | 'high' | 'max', OllamaThink>>
}

export const OLLAMA_NO_LEVELS_NOTE = 'Ollama lists no thinking levels for this model.'

const LADDER = ['low', 'medium', 'high', 'max'] as const

/** The composer levels of these facts, ascending. */
export function ollamaEffortLevels(effort: OllamaEffort): string[] {
  return LADDER.filter((l) => effort.wire[l] !== undefined)
}

function asEffort(wire: OllamaEffort['wire']): OllamaEffort | null {
  // One level is no choice.
  return Object.keys(wire).length > 1 ? { wire } : null
}

function fromNamedValues(values: readonly unknown[]): OllamaEffort | null {
  const wire: OllamaEffort['wire'] = {}
  for (const level of LADDER) if (values.includes(level)) wire[level] = level
  // The top of Qwen 3.8 and Qwen 4 is called xhigh. Where both exist they are
  // the same level (Inkling 2) or max is the higher one (DeepSeek V4.1).
  if (!wire.max && values.includes('xhigh')) wire.max = 'xhigh'
  // Nemotron 3.5 names only its shorter level and calls the full one `true`.
  if (!wire.max && !wire.high && Object.keys(wire).length > 0 && values.includes(true)) wire.max = true
  return asEffort(wire)
}

/** The words a Jinja template accepts for `reasoning_effort`, and the one it
 *  uses when nothing is said. Null when it has no such check. */
function templateWords(template: string): { words: string[]; fallback: string } | null {
  const check = /reasoning_effort\s+(?:not\s+)?in\s*[([]([^)\]]*)[)\]](?:\s*else\s*'(\w+)')?/.exec(template)
  if (!check) return null
  const words = [...check[1].matchAll(/['"](\w+)['"]/g)].map((m) => m[1])
  const named = /reasoning_effort\s*\|\s*default\(\s*['"](\w+)['"]/.exec(template)
  return { words, fallback: check[2] ?? named?.[1] ?? '' }
}

function fromTemplate(template: string): OllamaEffort | null {
  const found = templateWords(template)
  if (!found) return null
  const wire: OllamaEffort['wire'] = {}
  for (const level of LADDER) if (found.words.includes(level)) wire[level] = level
  // Ollama refuses the word xhigh here. Plain on reaches it all the same where
  // the template falls back to it (Qwen 3.8); where it falls back to something
  // lower (Qwen 4) the top cannot be asked for and is not offered.
  if (!wire.max && (found.fallback === 'xhigh' || found.fallback === 'max')) wire.max = true
  return asEffort(wire)
}

/** Pure: the levels in a /api/show answer, null when the model has none. */
export function ollamaEffortFromShow(show: unknown): OllamaEffort | null {
  const values = prop(prop(show, 'thinking'), 'values')
  if (Array.isArray(values)) return fromNamedValues(values)
  if (!asStringArray(prop(show, 'capabilities')).includes('thinking')) return null
  // An Ollama from before the `thinking` block takes these three for gpt-oss.
  const family = asString(prop(prop(show, 'details'), 'family'))
  if (family === 'gptoss' || family === 'gpt-oss') return fromNamedValues(['low', 'medium', 'high'])
  return fromTemplate(asString(prop(show, 'template')) ?? '')
}

/* ---------- what Ollama said, per model ---------- */

const FACT_AGE_MS = 300_000
const facts = new Map<string, { at: number; effort: OllamaEffort | null }>()

/** The answer for this model, when it was asked in the last five minutes. */
export function rememberedOllamaEffort(model: string): OllamaEffort | null | undefined {
  const hit = facts.get(model)
  return hit && Date.now() - hit.at < FACT_AGE_MS ? hit.effort : undefined
}

export function rememberOllamaEffort(model: string, effort: OllamaEffort | null): void {
  facts.set(model, { at: Date.now(), effort })
}

/** For tests. */
export function forgetOllamaEffort(): void {
  facts.clear()
}
