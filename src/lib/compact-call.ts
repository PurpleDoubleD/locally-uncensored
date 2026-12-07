/**
 * How the summary call asks the model to think, and how much room it gets
 * (A103, 07.12.2026). Pure, so the rules can be tested without a provider.
 *
 * ── WHAT WENT WRONG ────────────────────────────────────────────────────────
 *
 * The summary call always sent `thinking: false`. On a model that can switch
 * its reasoning off that is right, and it was measured right (Qwen3.5-9B,
 * 03.09.2026, see compact-run.ts). On a model that ALWAYS reasons it is not
 * a switch at all, and in LU Cloud it became the dearest request there is:
 *
 *  - GLM 5.3 (`think: 'always'`, rungs low to max, no off switch): the app
 *    sends `reasoning_effort: 'none'`, the proxy reads an off signal on a
 *    model without an off switch as the model's DEFAULT rung (lib/chat/
 *    effort.ts in the web repo) and sends 'high'. The whole budget of 1,200
 *    or 4,000 tokens went into reasoning, `content` stayed empty.
 *  - Abliterated Large V2 (`think: 'always'`, no rungs): 'none' is dropped by
 *    the proxy, the model reasons as long as it likes, same result.
 *
 * 37 of 37 summary calls in the web log of 07.12.2026 ended on `length`.
 *
 * ── THE RULE ───────────────────────────────────────────────────────────────
 *
 *  - Can switch it off (toggle, or a local model): off, as before.
 *  - Always reasons, has rungs: the LOWEST rung, asked for by name. That is
 *    the least reasoning the model can be told to do, and a named rung is
 *    clamped by the proxy instead of being read as "the default".
 *  - Always reasons, no rungs: no field at all. Nothing on the wire can make
 *    it think less, and 'none' only reaches servers that may print the
 *    monologue into the answer.
 *
 * Whatever the model reasons is paid from the same `max_tokens` as the
 * answer. So a model that always reasons gets REASONING_RESERVE_TOKENS on
 * top of the answer budget: without it the answer budget is the reasoning
 * budget, and the answer never starts.
 */
import { effortChoices } from './effort'

/** What the model list says about thinking, as far as this call needs it. */
export interface CompactModelMeta {
  thinkMode?: 'toggle' | 'always' | 'never'
  effortLevels?: string[]
  effortDefault?: string
}

export interface CompactCallShape {
  /** `false` = switch reasoning off; undefined = leave the field out. */
  thinking?: boolean
  /** The rung asked for, only when `thinking` is true. */
  reasoningEffort?: string
  effortLevels?: string[]
  effortDefault?: string
  /** Tokens added to `max_tokens` for reasoning the model cannot skip. */
  reasoningReserve: number
  /** Extra time the call may take for that reasoning. */
  extraTimeoutMs: number
}

/**
 * Tokens of reasoning a model that always reasons may spend before the
 * record, on top of the answer budget. Only what the model really writes is
 * billed; the reserve itself costs nothing.
 *
 * Measured on 07.12.2026 through the chat proxy with a coding run of 36
 * files (A103 report):
 *  - GLM 5.3 at its lowest rung: 0 to 191 reasoning tokens per summary.
 *  - Abliterated Large V2, no rungs: about 8,000 tokens (30,212 characters)
 *    of reasoning for one summary, and with a reserve of 8,000 the answer
 *    was still cut off.
 */
export const REASONING_RESERVE_TOKENS = 4000

/** The reserve of a model that always reasons and cannot be told to do less. */
export const UNBOUNDED_REASONING_RESERVE_TOKENS = 20000

/**
 * More time for that reasoning. Abliterated Large V2 wrote about 180 tokens
 * a second in the measurement, so 20,000 tokens take about two minutes; the
 * normal deadline is 120 s for the answer alone.
 */
export const REASONING_EXTRA_TIMEOUT_MS = 180_000

export function compactCallShape(meta: CompactModelMeta | undefined): CompactCallShape {
  if (meta?.thinkMode !== 'always') {
    return { thinking: false, reasoningReserve: 0, extraTimeoutMs: 0 }
  }
  const rungs = effortChoices(meta.effortLevels)
  if (rungs.length > 0) {
    return {
      thinking: true,
      reasoningEffort: rungs[0],
      effortLevels: meta.effortLevels,
      effortDefault: meta.effortDefault,
      reasoningReserve: REASONING_RESERVE_TOKENS,
      extraTimeoutMs: REASONING_EXTRA_TIMEOUT_MS,
    }
  }
  return { thinking: undefined, reasoningReserve: UNBOUNDED_REASONING_RESERVE_TOKENS, extraTimeoutMs: REASONING_EXTRA_TIMEOUT_MS }
}

// ── Length ─────────────────────────────────────────────────────────────────

/**
 * Characters the first record of a stretch may have. The prompt names it, and
 * the token ceiling is set well above it, so a model that keeps to it never
 * meets the ceiling.
 *
 * Measured on 07.12.2026: DeepSeek V4.1 Flash, asked with no length at all,
 * wrote 3,100 to 4,400 characters under a ceiling of 1,200 tokens and was cut
 * off every time; merges 12,600 to 13,100 under 4,000.
 */
export const COMPACT_TARGET_CHARS = 3000

/** Never ask for a record longer than this, merge included. */
export const MERGE_TARGET_MAX_CHARS = 8000

/** Room a merged record gets beside the old one for the new turns. */
export const MERGE_NEW_ROOM_CHARS = 2400

/** Below this a record cannot hold the seven headings and a line under each. */
export const MIN_TARGET_CHARS = 600

/**
 * Characters per token the ceiling assumes: denser than any record measured
 * (paths, hashes and code run at about 3), so a record at its target ends
 * well inside the ceiling.
 */
export const CEILING_CHARS_PER_TOKEN = 2

/** The rendered wrapper of a record (marker, preamble, headings). */
const WRAPPER_CHARS = 330

/**
 * The length the prompt asks for.
 *
 * Never above what the size check after the call accepts: a record over half
 * of what it replaces is refused as "not smaller" (isUsableSummary), so
 * asking for more only buys a refused answer. `allowance` is what that check
 * grants on top for a merge (the old record and the person's own words).
 */
export function targetCharsFor(opts: { replacedChars: number; allowance?: number; previousChars?: number; maxShare: number }): number {
  const cap = opts.previousChars
    ? Math.min(MERGE_TARGET_MAX_CHARS, Math.max(COMPACT_TARGET_CHARS, opts.previousChars + MERGE_NEW_ROOM_CHARS))
    : COMPACT_TARGET_CHARS
  const accepted = Math.floor((opts.allowance ?? 0) + opts.replacedChars * opts.maxShare) - WRAPPER_CHARS
  return Math.max(MIN_TARGET_CHARS, Math.min(cap, accepted))
}

/** The answer ceiling in tokens for a record of `targetChars`. */
export function answerCeilingFor(targetChars: number): number {
  return Math.ceil(targetChars / CEILING_CHARS_PER_TOKEN)
}
