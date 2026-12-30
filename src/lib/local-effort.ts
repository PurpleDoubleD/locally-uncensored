import { asRecordArray, asString, asStringArray, prop } from '../types/json-guards'
import { normalizeThinkBudget } from './think-budget'

/**
 * Reasoning effort for local backends (issue 176).
 *
 * The composer's effort control used to exist only for hosted models whose
 * catalogue declares rungs. A local server never declared any, so every local
 * request with Think on carried `reasoning_effort: 'high'` and nothing else,
 * whatever the user wanted. Each local server takes effort in its own way,
 * and each way below is read from that server's source or documentation
 * (checked 15.10.2026). A server we cannot place gets no rungs and the
 * control says so, in the same way the Think budget field does.
 *
 *  - LU Engine (llama-server b9949, commit 049326a0): the server itself has
 *    no `reasoning_effort` field (no match anywhere under tools/server).
 *    b11960 (the pin since 3.0.9, E1) reads a top-level one and writes it
 *    over the template variable; LU keeps it off the engine's wire
 *    (openai-provider.ts keepEffortOffEngineTopLevel), so what follows holds.
 *    It passes `chat_template_kwargs` into the model's Jinja template
 *    (tools/server/server-common.cpp), and the templates that know effort
 *    read a `reasoning_effort` variable there (models/templates/
 *    openai-gpt-oss-120b.jinja: "Reasoning: low|medium|high"; docs/preset.md
 *    shows `chat-template-kwargs = {"reasoning_effort": "high"}`). For every
 *    other thinking model the server's real control is the token budget
 *    `thinking_budget_tokens`, so Low, Medium and High also set a budget
 *    there, unless the user set a Think budget of their own, which always
 *    wins. Max sets none. So every thinking model has the same four rungs,
 *    whether or not its template knows a word for them (4.0.0).
 *  - Self-hosted llama.cpp that lists `reasoning_effort_levels` in /props
 *    (b11960 and later): the version that also reads the budget, so it is
 *    treated like the LU Engine as long as the loaded model thinks.
 *  - Older self-hosted llama.cpp: same template variable, but nothing says it
 *    reads the budget, so the budget is not claimed (see think-budget.ts).
 *    Rungs only when the template /props reports actually reads
 *    `reasoning_effort`, the same check llama.cpp's own web UI makes
 *    (tools/ui/src/lib/utils/chat-template-thinking-detector.ts).
 *  - Ollama has its own words per model, see lib/ollama-effort.ts.
 *  - LM Studio 0.4.8 and later: top-level `reasoning_effort` on
 *    /v1/chat/completions (LM Studio 0.4.8 release notes, 26.03.2026). The
 *    rungs per model come from GET /api/v1/models,
 *    `capabilities.reasoning.allowed_options` ("off" | "on" | "low" |
 *    "medium" | "high", LM Studio REST docs, List your models).
 *  - KoboldCpp (koboldcpp.py 1.123, commit e1c41e17): top-level
 *    `reasoning_effort`; "low", "medium" and "high" cap the thought at 25, 50
 *    and 75 percent of the reply length, any other value leaves it
 *    unrestricted, and the same field is handed to the Jinja template. Max
 *    therefore sends no `reasoning_effort` at all, which is KoboldCpp's
 *    unrestricted case, rather than a word the template does not know.
 *    Recognised by GET /api/extra/version answering `"result": "KoboldCpp"`.
 */

export type LocalEffortServer = 'engine' | 'llamacpp-budget' | 'llamacpp' | 'lmstudio' | 'kobold' | 'unknown'

export const ENGINE_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'max']
export const LLAMACPP_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']
export const KOBOLD_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'max']

/** The Think budget the LU Engine gets for a rung when the user set none.
 *  Max is absent on purpose: no limit, the same as with no rung picked. */
export const ENGINE_EFFORT_BUDGET: Readonly<Record<string, number>> = { low: 1024, medium: 4096, high: 16384 }

/** The greyed control of a model that does not think at all. */
export const NO_THINKING_NOTE = 'This model has no thinking to set a level for.'

/** KoboldCpp's /api/extra/version body. */
export function isKoboldVersion(body: unknown): boolean {
  return asString(prop(body, 'result')) === 'KoboldCpp'
}

/** LM Studio's /api/v1/models body: is it one at all. */
export function isLmStudioV1Models(body: unknown): boolean {
  return Array.isArray(prop(body, 'models'))
}

/**
 * The rungs LM Studio declares for one model, in our words, or undefined
 * when it declares none ("on" and "off" are the Think button, not rungs).
 * Matched on the model key, which is the id /v1/models lists, and on the
 * ids of loaded instances.
 */
export function lmStudioEffortLevels(body: unknown, modelId: string): string[] | undefined {
  for (const m of asRecordArray(prop(body, 'models'))) {
    const ids = [asString(m.key), ...asRecordArray(m.loaded_instances).map((i) => asString(i.id))]
    if (!ids.includes(modelId)) continue
    const reasoning = prop(prop(m, 'capabilities'), 'reasoning')
    const levels = asStringArray(prop(reasoning, 'allowed_options'))
      .filter((o) => o === 'low' || o === 'medium' || o === 'high')
    return levels.length > 0 ? levels : undefined
  }
  return undefined
}

/** Does the chat template llama.cpp reports in /props read `reasoning_effort`? */
export function templateReadsEffort(props: unknown): boolean {
  const tmpl = asString(prop(props, 'chat_template'))
  return !!tmpl && /\breasoning_effort\b/.test(tmpl)
}

/**
 * Does the chat template in /props know about thinking? Read from the engine
 * itself on 30.12.2026 over 63 templates of the catalogue: the seven without
 * any of these words are instruct models that write no thought (Phi-4 Mini,
 * Qwen3-Coder, Qwen3-Coder-Next, Qwen3-VL Instruct, Rocinante, Ministral 3
 * and Devstral 2 Instruct). Undefined when the server shows no template.
 */
export function templateThinks(props: unknown): boolean | undefined {
  const tmpl = asString(prop(props, 'chat_template'))
  if (!tmpl) return undefined
  return /think|reasoning_(?:content|effort)|<\|channel/i.test(tmpl)
}

/** A llama.cpp that lists its template's rungs also reads the token budget. */
export function reportsEffortLevels(props: unknown): boolean {
  return Array.isArray(prop(prop(props, 'chat_template_caps'), 'reasoning_effort_levels'))
}

/**
 * The levels of the model a llama.cpp with a token budget has loaded, [] for
 * one that does not think, undefined when the server says too little.
 *
 * Four for every model, by way of the budget, with one exception: gpt-oss has
 * the three OpenAI trained and nothing above them, and its thoughts ran past
 * the budget (nachweise/400/denkstufen.md), so a Max there would be High.
 */
export function budgetServerLevels(props: unknown): string[] | undefined {
  const thinks = templateThinks(props)
  if (thinks === undefined) return undefined
  if (!thinks) return []
  return printsAnyWord(templateEffortLevels(props) ?? []) ? ['low', 'medium', 'high'] : [...ENGINE_EFFORT_LEVELS]
}

/** gpt-oss prints whatever word it is given, so llama.cpp lists every one. */
function printsAnyWord(levels: readonly string[]): boolean {
  return ['minimal', 'xhigh', 'max'].every((l) => levels.includes(l))
}

/** Why a local model shows the effort control greyed out. */
export function localEffortNote(server: LocalEffortServer): string {
  switch (server) {
    case 'lmstudio': return 'LM Studio lists no effort levels for this model.'
    case 'llamacpp': return 'The chat template of this model has no effort setting.'
    default: return 'This backend does not take effort levels.'
  }
}

/** The fields of a chat body this module touches. */
export interface EffortBody {
  reasoning_effort?: string
  chat_template_kwargs?: Record<string, unknown>
  thinking_budget_tokens?: number
}

/**
 * Put the rung on the wire in the form this server reads. `body` already
 * carries the clamped rung as `reasoning_effort` (thinkingEffort in the
 * provider); this adds or reshapes what the server needs on top.
 * `ownBudget` is the user's Think budget, 0 for Auto.
 */
export function applyLocalEffort(body: EffortBody, server: LocalEffortServer, ownBudget: unknown): void {
  const rung = body.reasoning_effort
  if (!rung || rung === 'none' || rung === 'minimal') return
  switch (server) {
    // 'max' goes in as it is; templateRungFor turns it into a word this
    // template has before the request leaves.
    case 'engine':
    case 'llamacpp-budget': {
      body.chat_template_kwargs = { ...(body.chat_template_kwargs ?? {}), reasoning_effort: rung }
      const budget = ENGINE_EFFORT_BUDGET[rung]
      if (normalizeThinkBudget(ownBudget) === 0 && body.thinking_budget_tokens === undefined && budget) {
        body.thinking_budget_tokens = budget
      }
      return
    }
    case 'llamacpp':
      body.chat_template_kwargs = { ...(body.chat_template_kwargs ?? {}), reasoning_effort: rung === 'max' ? 'high' : rung }
      return
    case 'kobold':
      if (rung === 'max') delete body.reasoning_effort
      return
    default:
      return
  }
}

/**
 * 3.0.11: the rungs this model's chat template really renders.
 *
 * llama.cpp b11960 (the LU Engine pin since 3.0.9) tries every rung on the
 * template once at load time and reports the ones that render distinctly in
 * /props, `chat_template_caps.reasoning_effort_levels`, lowest first
 * (common/jinja/caps.cpp, tools/server/README.md). A template that raises on
 * a rung leaves it out; rungs that render the same are aliases and only the
 * highest name is listed. Undefined when the server reports no such list
 * (an older llama.cpp, LM Studio, KoboldCpp) or the template has no rungs.
 */
export function templateEffortLevels(props: unknown): string[] | undefined {
  const levels = asStringArray(prop(prop(props, 'chat_template_caps'), 'reasoning_effort_levels'))
  return levels.length > 0 ? levels : undefined
}

/** The order llama.cpp tries the rungs in (common/jinja/caps.cpp, b11960). */
const TEMPLATE_RUNG_ORDER: readonly string[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * A rung, fitted onto the rungs the template renders (bug report 3.0.10:
 * a Qwen3.8 27B template knows only low, medium and xhigh and raises
 * "Unexpected reasoning effort high", so every message died).
 *
 *  - Listed: unchanged.
 *  - Not listed: the next listed rung ABOVE it. Aliases are listed under
 *    their highest name, so a rung that is an alias is always found above
 *    itself, and for a template that raised on it the next one up is the
 *    nearest rung the template has. 'minimal' is never a target, it is a
 *    way of saying off (lib/effort.ts).
 *  - Nothing above it, or a word llama.cpp does not try: undefined, the
 *    caller drops the field and the template keeps its own default. A
 *    template that falls back silently lists its default nowhere, because
 *    it renders like an unknown word, so dropping is what that rung meant.
 *
 * No list at all: unchanged, which is the request from before this fix.
 */
export function fitRungToTemplate(rung: string, levels: readonly string[] | undefined): string | undefined {
  if (!levels || levels.length === 0 || levels.includes(rung)) return rung
  const at = TEMPLATE_RUNG_ORDER.indexOf(rung)
  if (at < 0) return undefined
  return TEMPLATE_RUNG_ORDER.slice(at + 1).find((r) => r !== 'minimal' && levels.includes(r))
}

/** What the server says about the rungs of the loaded template. */
export interface TemplateRungs {
  levels: string[]
  /** The rungs the template raises on. Absent on a server older than the field. */
  rejected?: string[]
}

export function templateRungs(props: unknown): TemplateRungs | undefined {
  const levels = templateEffortLevels(props)
  if (!levels) return undefined
  const rejected = prop(prop(props, 'chat_template_caps'), 'reasoning_effort_rejected')
  return Array.isArray(rejected) ? { levels, rejected: asStringArray(rejected) } : { levels }
}

/**
 * The word for this rung in this template, or undefined to leave it out.
 *
 * Every rung but Max is fitRungToTemplate. Max means the most this model can
 * do, and where that sits differs (read from the templates, 30.12.2026):
 *  - Qwen 3.8 and Qwen 4 raise on max and end at xhigh, so the highest listed.
 *    For Qwen 4 leaving it out would mean high, its default, not the most.
 *  - GLM 5.3 and 5.2 take any unknown word as their own maximum, so max is
 *    not listed and not refused either: leave it out.
 *  - gpt-oss prints whatever word it gets, so every word is listed. OpenAI
 *    trained low, medium and high, so max is high there.
 */
export function templateRungFor(rung: string, rungs: TemplateRungs | undefined): string | undefined {
  // DeepSeek V4 Flash names low, high and max on its card, and low is the
  // prompt without any effort line: neither listed nor refused, while max is
  // listed. Rounding it up to high would ask for "absolute maximum".
  if (rung === 'low' && rungs?.rejected && !rungs.levels.includes('low')
    && !rungs.rejected.includes('low') && rungs.levels.includes('max')) return undefined
  if (rung !== 'max') return fitRungToTemplate(rung, rungs?.levels)
  if (!rungs) return 'high'
  const { levels, rejected } = rungs
  if (printsAnyWord(levels)) return 'high'
  if (levels.includes('max')) return 'max'
  if (!rejected) return fitRungToTemplate('high', levels)
  if (!rejected.includes('max')) return undefined
  return TEMPLATE_RUNG_ORDER.filter((l) => l !== 'minimal' && levels.includes(l)).pop()
}

/**
 * The one word that switches thinking on, for a template where the effort IS
 * the switch. Mistral Small 4 and Medium 3.5 know only none and high, print
 * none when nothing is said and do not read `enable_thinking`, so Think on
 * alone left them not thinking.
 */
export function effortThatSwitchesOn(rungs: TemplateRungs | undefined): string | undefined {
  if (!rungs?.rejected || rungs.rejected.length === 0 || !rungs.levels.includes('none')) return undefined
  const on = rungs.levels.filter((l) => l !== 'none' && l !== 'minimal')
  return on.length === 1 ? on[0] : undefined
}
