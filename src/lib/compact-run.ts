/**
 * The written summary — the impure half (2.6.8, Compact-Schritt 3b).
 *
 * compact-summary.ts builds the request and reads the answer. This module is
 * the one round trip in between, and it exists as its own file for one reason:
 * every hazard of an internal model call in this app is a separate, measured
 * bug, and putting them in the same place as the prompt logic would mean every
 * prompt test needs a fake provider.
 *
 * ── THE SIX THINGS THAT GO WRONG, AND WHERE EACH WAS MEASURED ──────────────
 *
 *  1. NO TIMEOUT. `chatWithTools` carries only `options.signal`; the no-chunk
 *     watchdog (`idleAbortGuard`) lives in `chatStream` alone. A wedged
 *     backend hangs a `chatWithTools` caller forever. So this module streams
 *     and collects — the same shape useMemory.ts uses for extraction — and
 *     can put its own deadline on top of the built-in silence guard.
 *
 *  2. THINKING LEAKS INTO THE ANSWER. Qwen3's Ollama template pre-opens
 *     `<think>` in the PROMPT, so what comes back is reasoning, then a bare
 *     `</think>`, then the answer — with no opening tag for a naive stripper
 *     to find. Only `settleThinking` (via splitOrphanCloser) catches that
 *     shape. Without it the summary that goes into every future request opens
 *     with the model's private reasoning about how to summarise.
 *
 *  3. THE NATIVE THINKING CHANNEL. Reasoning also arrives on its own field,
 *     separate from the content. Reading only `content` is the whole fix, and
 *     it is what agents/architect.ts already does.
 *
 *  4. num_ctx CHURN. An Ollama call with no options makes Ollama throw away
 *     the KV allocation the chat just paid for and reload the model at its own
 *     default — measured on the ship exe, where the chat sent 32768, the
 *     extraction that follows every turn sent nothing, and `ollama ps` then
 *     reported 4096 while the UI still said 32K. Same model, same num_ctx:
 *     this call names no window, so the provider sends the one the model was
 *     last sent (`ollamaNumCtx` in api/ollama.ts).
 *
 *  5. STOP DOES NOT REACH IT. Passing `{}` as options means the abort can only
 *     be seen BETWEEN requests; the in-flight one keeps generating and keeps
 *     holding the GPU. The caller's signal is threaded through.
 *
 *  6. NO TOOLS, EVER. The summariser is a text call. Beyond costing nothing,
 *     this is what makes it identical on all three tool-calling strategies —
 *     native, hermes_xml and template_fix never enter the picture, so the one
 *     model class that most needs compaction is also the one this cannot
 *     break on.
 *
 * ── ON COST, AND WHY THIS IS NOT A "SILENT CALL" ───────────────────────────
 *
 * lib/silent-model-calls.ts gates hidden inference on lu-cloud behind an
 * opt-in, because "silent model calls are silent money". That policy is right
 * and this call is deliberately outside it, on both of its own terms:
 *
 *   - It is not silent. Every compaction leaves a visible block in the
 *     transcript saying what it replaced. The memory extraction it was written
 *     for leaves nothing.
 *   - The consent is explicit and specific. `/compact` is the user typing
 *     the command; auto-compact has its own switch (`autoCompact`, on by
 *     default since 3.0.7) that exists for nothing else, and it says in the
 *     transcript every time it ran. Asking a second time through
 *     `memoryCloudOptIn` — a switch about MEMORY — would gate this feature
 *     behind an unrelated one, and would silently make a typed `/compact` do
 *     nothing at all on a default cloud profile.
 *
 * The model is the chat's own, not the cheap catalogue model that
 * `pickSilentCallModel` would choose (owner decision, 2026-09-02). A summary
 * is read by the same model on every following turn, and a small model's
 * misreading of a long run is not cheaper than the tokens it saves.
 *
 * ── NEVER THROWS ───────────────────────────────────────────────────────────
 *
 * Every failure returns a reason and the caller falls back to the mechanical
 * trim. Compaction may not be the end of a run — the same rule the thinking
 * downgrade follows.
 */

import { getProviderForModel } from '../api/providers'
import { getProviderIdFromModel } from '../api/providers/model-name'
import { settleThinking } from './thinking-stripper'
import { estimateTokens } from './context-compaction'
import { useModelStore } from '../stores/modelStore'
import { useSettingsStore } from '../stores/settingsStore'
import { chatFirstReplyMs } from './chat-reply-timeout'
import { httpStatusOf } from './http-status'
import { sendsToALanBackend } from './lan-openai-slot'
import {
  compactCallShape,
  targetCharsFor,
  answerCeilingFor,
  COMPACT_TARGET_CHARS,
  REASONING_EXTRA_TIMEOUT_MS,
  standInSummariser,
  type CompactModelMeta,
  type SummariserRow,
} from './compact-call'
import {
  lessRoom,
  moreRoom,
  ranOutOfRoom,
  refusesTheSize,
  rememberThoughtRoom,
  thinkingIsUnknown,
  thoughtRoomFor,
} from './thought-room'
import { splitTurns, transcriptLength } from './compact-parts'
import {
  buildCompactPrompt,
  cutOffRecord,
  recordInAnswer,
  MAX_SUMMARY_SHARE,
  buildMergePrompt,
  keepVerbatimFromPrevious,
  renderCompactSummary,
  parseCompactSummary,
  summaryFromLooseText,
  isEmptySummary,
  isUsableSummary,
  summaryCouldEverFit,
  summaryTokens,
  renderTranscript,
  EMPTY_SUMMARY,
  DEFAULT_TRANSCRIPT_CHARS,
  type CompactSummary,
  type TranscriptTurn,
  type UsabilityResult,
} from './compact-summary'

/**
 * Base deadline for the whole call. This bounds a stream that keeps sending
 * but never finishes. The provider's no-chunk guard handles silence.
 */
export const COMPACT_TIMEOUT_MS = 120_000

/** Sampling for the summariser. Low temperature: this is a record, not prose. */
export const COMPACT_TEMPERATURE = 0.2

/**
 * Answer ceiling of a first record at its full length (A103): twice the
 * tokens the prompt's length target needs at the densest text measured, so a
 * model that keeps to the target never meets it. Was a flat 1,200 with no
 * target in the prompt, and DeepSeek V4.1 Flash ran into it on every call.
 */
export const COMPACT_MAX_TOKENS = answerCeilingFor(COMPACT_TARGET_CHARS)

/** The least answer room any record gets, also a short one (the old ceiling). */
export const ANSWER_FLOOR_TOKENS = 1200

/** Hard output ceiling for a merged state, however long the old one is. */
export const MERGE_MAX_TOKENS = 4000

/** Room a merge needs beside the old record for what the new turns add. */
export const MERGE_NEW_ROOM_TOKENS = 600

/** `detail` of an answer stopped by its token limit (A83). */
export const CUT_OFF_DETAIL = 'cut-off'

/**
 * `detail` of a merge that was not asked for, because the old record alone
 * leaves no room under MERGE_MAX_TOKENS (A103). The model would have to copy
 * more than it may write, so the answer could only end cut off.
 */
export const STATE_TOO_LARGE_DETAIL = 'state-too-large'

/** `detail` of an answer that was reasoning only, up to the limit (GH #494). */
export const ONLY_REASONING_DETAIL = 'only reasoning'

/** At most this many parts per compaction; longer histories lose the middle of a part. */
export const MAX_PARTS = 8

/** Requests beyond one per part that a compaction may cost before it gives up. */
export const MAX_EXTRA_CALLS = 3

/** Refused requests on top of that. A refusal is quick and costs nothing. */
const MAX_REFUSALS = 5

/** An OPEN section longer than this in a cut off answer is not a list of open items. */
const OPEN_MAX_CHARS = 1000

/** A part shorter than this is not split again. */
const MIN_SPLIT_CHARS = 8000

/** The share of the window that reasoning and record may take together. */
const OUTPUT_WINDOW_SHARE = 0.5

export interface CompactRunInput {
  /** The turns about to be dropped — what the summary must stand in for. */
  turns: TranscriptTurn[]
  /** The prefixed model name the conversation is running on. */
  activeModel: string
  /** Optional steer from `/compact <focus>`. */
  focus?: string
  /**
   * The structured state of the earlier compactions (issue #151). Given and
   * not empty, the call merges it with `turns` into one updated state instead
   * of summarising the turns alone.
   */
  previous?: CompactSummary
  /**
   * Do not ask for a merge whose old record leaves no room under
   * MERGE_MAX_TOKENS (A103). Only a running agent sets it: there the same
   * overflow came back every few steps. Between turns the record is the whole
   * chain, and a merge is the only thing that shortens it. A model that
   * condenses can still bring it under the cap, so it has to be asked.
   */
  skipOversizedMerge?: boolean
  /** The turn's abort signal, so Stop reaches this call too. */
  signal?: AbortSignal
  /**
   * The model's context window, when known. The summary call is a request of
   * its own and has to fit into it: on a small window the transcript it is
   * shown is cut to what fits beside the instructions and the answer
   * (transcriptCharsFor). Omitted or 0, the fixed default applies.
   */
  window?: number
  /** Override the deadline (tests). */
  timeoutMs?: number
  /**
   * What the model list says about the model's thinking. Omitted, it is read
   * from the model store; a model it does not know is treated as one that can
   * switch its reasoning off, which is every local model.
   */
  modelMeta?: CompactModelMeta
}

export type CompactRunReason =
  | 'ok'
  | 'no-model'      // nothing to call
  | 'empty-input'   // nothing to summarise
  | 'aborted'       // the user pressed Stop
  | 'call-failed'   // the provider errored or timed out
  | 'unusable'      // the model answered, but the answer is not a summary

export interface CompactRunResult {
  ok: boolean
  summary: CompactSummary
  reason: CompactRunReason
  /** Free text for the log; never shown as-is to the user. */
  detail?: string
  /** Present whenever the answer was judged. */
  usability?: UsabilityResult
  /** True when this result is a merged state of `previous` and the turns. */
  merged?: boolean
  /** Entries of `previous` the model dropped and the check put back. */
  restored?: number
  /**
   * The answer stopped at its token limit inside its last heading, OPEN, and
   * was kept without its unfinished last line (A103).
   */
  cutOff?: boolean
  /**
   * The server refused the call for its request limit, not for the call
   * itself: nothing was billed, and a later try may well go through. An empty
   * wallet (also 429) is not this.
   */
  throttled?: boolean
  /** HTTP status of a call the server refused. */
  status?: number
  /** The budget of the call was used up before the record was whole (GH #494). */
  outOfRoom?: boolean
  /** The model reasoned, whatever it was told (GH #494). */
  reasoned?: boolean
  /** The model that wrote the record, when it was not the chat model (A103). */
  summariser?: string
}

/** Tokens of instructions around the transcript, the merge prompt included. */
const PROMPT_OVERHEAD_TOKENS = 1000

/**
 * Characters of transcript the summary call may carry on this window. Three
 * characters per token rather than four: tool results and code tokenize
 * denser than prose, and an overflowing summary call is a failed compaction.
 * Never above DEFAULT_TRANSCRIPT_CHARS, never below a floor that still holds
 * a few steps.
 */
export function transcriptCharsFor(window: number | undefined, previousTokens = 0, outputTokens = COMPACT_MAX_TOKENS, most = DEFAULT_TRANSCRIPT_CHARS): number {
  if (!(typeof window === 'number' && Number.isFinite(window) && window > 0)) return DEFAULT_TRANSCRIPT_CHARS
  const room = (window - outputTokens - PROMPT_OVERHEAD_TOKENS - previousTokens) * 3
  return Math.max(4000, Math.min(most, Math.floor(room)))
}

/**
 * The most text one request shows this model. LU Cloud bills per request and
 * its models read far more than the default at once, so a long stretch goes
 * there in one request where the window allows it, not in parts.
 */
function mostTranscriptChars(model: string): number {
  return getProviderIdFromModel(model) === 'lu-cloud' ? 3 * DEFAULT_TRANSCRIPT_CHARS : DEFAULT_TRANSCRIPT_CHARS
}

/** A 429 for the request limit; the empty wallet carries its own code. */
function isThrottle(err: unknown): boolean {
  return httpStatusOf(err) === 429 && (err as { code?: unknown })?.code !== 'credits_exhausted'
}

const fail = (reason: CompactRunReason, detail?: string): CompactRunResult => ({
  ok: false, summary: { ...EMPTY_SUMMARY }, reason, detail,
})

/** The thinking facts of `activeModel` from the model list, if it is listed. */
/** The rows of the model list, as standInSummariser reads them. */
function storeRows(): SummariserRow[] {
  return useModelStore.getState().models as unknown as SummariserRow[]
}

/** Answered before any model was asked: the same for every model. */
function settledWithoutCall(r: CompactRunResult): boolean {
  return r.reason === 'aborted' || r.reason === 'empty-input' || r.reason === 'no-model'
    || (r.reason === 'unusable' && !r.usability && (r.detail === 'not-smaller' || r.detail === STATE_TOO_LARGE_DETAIL))
}

function metaFromStore(activeModel: string): CompactModelMeta | undefined {
  const row = useModelStore.getState().models.find((m) => m.name === activeModel)
  if (!row) return undefined
  return {
    thinkMode: 'thinkMode' in row ? row.thinkMode : undefined,
    effortLevels: 'effortLevels' in row ? row.effortLevels : undefined,
    effortDefault: 'effortDefault' in row ? row.effortDefault : undefined,
  }
}

/**
 * Ask the conversation's own model to summarise the turns being dropped.
 *
 * Resolves to a result, always. The caller checks `ok` and falls back to the
 * mechanical trim when it is false.
 */
export async function runCompactSummary(input: CompactRunInput): Promise<CompactRunResult> {
  if (!input.activeModel) return fail('no-model')
  // A103: a chat model of LU Cloud that always reasons and has no rungs does
  // not write its own record; a fast model of its group does, with reasoning
  // off. Only when that one fails (error, cut off, refused) does the chat
  // model write it, with its reserve. Nothing of this is shown.
  const stand = standInSummariser(input.activeModel, storeRows())
  if (stand) {
    const meta: CompactModelMeta = { thinkMode: stand.thinkMode, effortLevels: stand.effortLevels, effortDefault: stand.effortDefault }
    // One request per part here: when it fails, the chat model is the next step.
    const r = await summariseInParts({ ...input, activeModel: stand.name, modelMeta: meta }, 0)
    if ((r.ok && !r.cutOff) || settledWithoutCall(r)) return { ...r, summariser: stand.name }
  }
  // Every further request is billed there, and the cloud says how its models
  // think: one more try, not three.
  return summariseInParts(input, getProviderIdFromModel(input.activeModel) === 'lu-cloud' ? 1 : MAX_EXTRA_CALLS)
}

/** Room for the reasoning of this call, inside the window it has to fit. */
function roomInWindow(reserve: number, answerTokens: number, window: number | undefined): number {
  if (!(typeof window === 'number' && Number.isFinite(window) && window > 0)) return reserve
  return Math.max(0, Math.min(reserve, Math.floor(window * OUTPUT_WINDOW_SHARE) - answerTokens))
}

/** The first reserve to try, before the window is looked at. */
function firstReserve(input: CompactRunInput, meta: CompactModelMeta | undefined): number {
  return Math.max(compactCallShape(meta).reasoningReserve, meta?.thinkMode === 'always' ? 0 : thoughtRoomFor(input.activeModel, meta?.thinkMode))
}

/**
 * The whole stretch, in as many requests as it takes (GH #494).
 *
 * Usually one. A stretch longer than one request may carry goes in parts, each
 * merged into the record of the parts before it, so its middle is read and not
 * left out. An answer that ran out of room is asked for again with more of it,
 * and when there is no more, with half of the text: a model reasons less about
 * less. A server that refuses the size gets a smaller request. `extra` bounds
 * all of that together; a part that then still fails ends the attempt, and
 * nothing of it is stored.
 */
async function summariseInParts(input: CompactRunInput, extra: number): Promise<CompactRunResult> {
  const turns = input.turns.filter(
    (t) => typeof t?.content === 'string' && t.content.trim() !== '',
  )
  if (turns.length === 0) return fail('empty-input')
  const meta = input.modelMeta ?? metaFromStore(input.activeModel)
  const previous = input.previous && !isEmptySummary(input.previous) ? input.previous : undefined

  let reserve = firstReserve(input, meta)
  /** A server that refused a budget is not asked for that much again. */
  let reserveCap = Infinity
  let budget = extra
  let refusals = extra > 0 ? MAX_REFUSALS : 0
  const begin = reserve
  let state = previous
  let restored = 0
  let cutOff = false
  let usability: UsabilityResult | undefined

  /** Transcript characters one request can carry with the reserve as it stands. */
  const roomFor = (record: CompactSummary | undefined) => {
    const recordTokens = record ? estimateTokens(renderCompactSummary(record)) : 0
    const answer = record ? Math.min(MERGE_MAX_TOKENS, recordTokens + COMPACT_MAX_TOKENS) : COMPACT_MAX_TOKENS
    return transcriptCharsFor(input.window, recordTokens, answer + roomInWindow(reserve, answer, input.window), mostTranscriptChars(input.activeModel))
  }

  const queue = splitTurns(turns, roomFor(previous), MAX_PARTS)
  let first = true
  while (queue.length > 0) {
    const part = queue[0]
    const r = await summariseWith({
      ...input, turns: part, previous: state, modelMeta: meta,
      skipOversizedMerge: first && input.skipOversizedMerge,
    }, reserve)

    if (r.ok) {
      queue.shift()
      first = false
      if (reserve !== begin) rememberThoughtRoom(input.activeModel, reserve)
      state = r.summary
      restored += r.restored ?? 0
      cutOff = Boolean(r.cutOff)
      usability = r.usability
      continue
    }

    const next = Math.min(reserveCap, moreRoom(reserve))
    const grows = roomInWindow(next, MERGE_MAX_TOKENS, input.window) > roomInWindow(reserve, MERGE_MAX_TOKENS, input.window)
    const split = () => {
      if (transcriptLength(part) < 2 * MIN_SPLIT_CHARS) return false
      queue.splice(0, 1, ...splitTurns(part, Math.ceil(transcriptLength(part) / 2), 2))
      return true
    }
    if (refusals > 0 && r.reason === 'call-failed' && refusesTheSize(r.status)) {
      refusals--
      // First the room we added: many servers allow only so long an answer.
      if (reserve > 0) { reserve = reserveCap = lessRoom(reserve); continue }
      if (split()) continue
    }
    if (budget > 0 && r.outOfRoom && worthMoreRoom(input.activeModel, meta, r)) {
      if (grows) {
        reserve = next
        budget--
        continue
      }
      if (split()) { budget--; continue }
    }
    // A later part that will not merge: its own record beside the one so far.
    if (!first && state && r.reason === 'unusable' && budget > 0) {
      budget--
      const alone = await summariseWith({ ...input, turns: part, previous: undefined, modelMeta: meta }, reserve)
      if (alone.ok) {
        queue.shift()
        state = joinRecords(state, alone.summary)
        cutOff = Boolean(alone.cutOff)
        continue
      }
    }
    return r
  }

  return {
    ok: true, summary: state ?? { ...EMPTY_SUMMARY }, reason: 'ok', usability,
    ...(previous ? { merged: true, restored } : {}),
    ...(cutOff ? { cutOff: true } : {}),
  }
}

/**
 * Would more room help? Only where reasoning can be what used it up: it was
 * seen, or nobody said how this model thinks. A model that is known to have
 * its reasoning off and still ran into the limit wrote too much, and asking
 * again would only buy the same answer twice (A103).
 */
function worthMoreRoom(model: string, meta: CompactModelMeta | undefined, r: CompactRunResult): boolean {
  return r.reasoned === true || meta?.thinkMode === 'always' || thinkingIsUnknown(model, meta?.thinkMode)
}

/** Two records of neighbouring stretches, section by section. */
function joinRecords(a: CompactSummary, b: CompactSummary): CompactSummary {
  const out = { ...a }
  for (const key of Object.keys(out) as Array<keyof CompactSummary>) {
    // The task was asked once; the older record has it first hand.
    if (key === 'task' && out.task.trim()) continue
    out[key] = [out[key], b[key]].map((t) => (t ?? '').trim()).filter(Boolean).join('\n')
  }
  return out
}

/** One request: the turns, and the record they are merged into if there is one. */
async function summariseWith(input: CompactRunInput, reserve: number): Promise<CompactRunResult> {
  const turns = input.turns.filter(
    (t) => typeof t?.content === 'string' && t.content.trim() !== '',
  )
  if (turns.length === 0) return fail('empty-input')

  // Measured against the transcript AS THE MODEL SEES IT, capped and with any
  // earlier summary already stripped — not against the raw turns. Judging a
  // summary "not smaller" against material that was never sent would reject
  // good summaries of very long histories.
  const transcript = renderTranscript(turns, mostTranscriptChars(input.activeModel))
  const replacedChars = transcript.length
  const previous = input.previous && !isEmptySummary(input.previous) ? input.previous : undefined
  const previousChars = previous ? renderCompactSummary(previous).length : 0
  // Was ein Stand woertlich tragen MUSS und deshalb nicht schrumpfen kann: der
  // alte Stand und die neuen Bitten des Nutzers (USER REQUESTS verlangt sie
  // Wort fuer Wort). Beides zaehlt nicht gegen den erlaubten Anteil der neuen
  // Zuege; gemessen wird nur, was das Modell darueber hinaus schreibt.
  const verbatimAllowance = previous
    ? previousChars + renderTranscript(turns.filter((t) => t.role === 'user')).length
    : 0

  // Die Frage vor dem Aufruf, nicht danach: kann eine Zusammenfassung dieser
  // Textmenge ueberhaupt kleiner sein als das, was sie ersetzt? Ist sie es
  // nicht, wuerde `isUsableSummary` unten in JEDEM Fall ablehnen — nach einem
  // vollen Roundtrip. Ein lokales Modell rechnet dann eine Sekunde fuer nichts.
  // Der Grund ist derselbe, den die spaete Pruefung vergeben haette, also
  // liest der Nutzer denselben Satz — nur ohne die Wartezeit davor.
  //
  // Das ist ein enges Tor (unter rund 538 ersetzten Zeichen, siehe die
  // Rechnung bei summaryCouldEverFit) und faengt bewusst nur die Faelle, in
  // denen die Ablehnung SICHER ist. Ein weiteres Tor waere geraten, und
  // geratene Tore lehnen gute Zusammenfassungen ab.
  //
  // Gilt auch fuer eine Zusammenfuehrung (Box-Lauf 3, Befund H3): sind die
  // neuen Zuege so kurz, spart auch ein zusammengefuehrter Stand nichts. Ohne
  // dieses Tor rief ein zweites /compact direkt nach zwei kurzen Zuegen das
  // Modell zweimal umsonst auf und meldete danach doch "already short".
  if (!summaryCouldEverFit(replacedChars)) {
    return { ok: false, summary: { ...EMPTY_SUMMARY }, reason: 'unusable', detail: 'not-smaller' }
  }

  const previousTokens = previous ? estimateTokens(renderCompactSummary(previous)) : 0
  // A103: copied as it is, an old record this large does not fit inside the
  // cap. In a run that was a paid request cut off again every few steps, so
  // the run skips it and falls back to a summary of the new steps alone.
  // Between turns the merge is still asked for (see skipOversizedMerge).
  if (input.skipOversizedMerge && previous && previousTokens + MERGE_NEW_ROOM_TOKENS > MERGE_MAX_TOKENS) {
    return { ok: false, summary: { ...EMPTY_SUMMARY }, reason: 'unusable', detail: STATE_TOO_LARGE_DETAIL }
  }
  // A103: the prompt names a length, and the ceiling sits well above it. The
  // length is never more than the size check below accepts, so a model that
  // keeps to it is not refused afterwards as "not smaller". A merged state
  // carries the old record too, so its length grows with it, up to a cap.
  const targetChars = targetCharsFor({
    replacedChars,
    allowance: verbatimAllowance,
    previousChars,
    maxShare: MAX_SUMMARY_SHARE,
  })
  const answerTokens = Math.min(MERGE_MAX_TOKENS, Math.max(ANSWER_FLOOR_TOKENS, answerCeilingFor(targetChars)))
  // A model that always reasons pays its reasoning from the same budget.
  const shape = compactCallShape(input.modelMeta)
  const maxTokens = answerTokens + roomInWindow(reserve, answerTokens, input.window)
  const maxTranscriptChars = transcriptCharsFor(input.window, previousTokens, maxTokens, mostTranscriptChars(input.activeModel))
  const prompt = previous
    ? buildMergePrompt(previous, turns, { focus: input.focus, maxTranscriptChars, maxSummaryChars: targetChars })
    : buildCompactPrompt(turns, { focus: input.focus, maxTranscriptChars, maxSummaryChars: targetChars })

  // One deadline for the whole call, chained to the caller's signal so Stop
  // still wins. AbortSignal.any is not assumed present — a manual link works
  // on every runtime this app ships to.
  const providerId = getProviderIdFromModel(input.activeModel)
  const localReplyMs = providerId === 'ollama' || sendsToALanBackend(providerId, input.activeModel)
    ? chatFirstReplyMs(useSettingsStore.getState().settings)
    : undefined
  // The whole call must allow at least the local first-reply budget (#279).
  // Off leaves the provider's idle watchdog and Stop in charge.
  const timeoutMs = input.timeoutMs ?? (localReplyMs === 0
    ? undefined
    : Math.max(localReplyMs ?? 0, COMPACT_TIMEOUT_MS + shape.extraTimeoutMs))
  const deadline = new AbortController()
  let timer = timeoutMs === undefined ? undefined : setTimeout(() => deadline.abort(), timeoutMs)
  const startedAt = Date.now()
  // #494: a model that reasons although nobody said so needs the time of one
  // that is known to. Granted once, when its reasoning shows up.
  let reasoned = false
  const sawReasoning = () => {
    if (reasoned) return
    reasoned = true
    if (timeoutMs === undefined || input.timeoutMs !== undefined || shape.extraTimeoutMs > 0) return
    clearTimeout(timer)
    timer = setTimeout(() => deadline.abort(), Math.max(0, timeoutMs + REASONING_EXTRA_TIMEOUT_MS - (Date.now() - startedAt)))
  }
  const onOuterAbort = () => deadline.abort()
  input.signal?.addEventListener('abort', onOuterAbort)

  try {
    if (input.signal?.aborted) return fail('aborted')

    const { provider, modelId } = getProviderForModel(input.activeModel)
    let raw = ''
    let finishReason: string | undefined
    // chatStream, not chatWithTools: the no-chunk watchdog only exists here
    // (hazard 1). No `tools` field at all (hazard 6).
    const stream = provider.chatStream(modelId, [{ role: 'user', content: prompt }], {
      temperature: COMPACT_TEMPERATURE,
      maxTokens,
      // Denken AUS, und zwar gemessen (03.09.2026, Qwen3.5-9B, genau diese
      // Werte): das Modell verbrauchte alle 1200 Token im Denk-Kanal — 4553
      // Zeichen Ueberlegung — und schrieb KEINE EINZIGE ZEILE Antwort. In der
      // App landet das eine Zeile weiter unten in `fail('unusable', 'empty
      // answer')`. Auf einem Denkmodell war die Verdichtung damit nicht
      // langsam, sondern unmoeglich.
      //
      // Das ist kein Sparen an der Qualitaet: eine Verdichtung ist eine
      // Umschreibung dessen, was schon dasteht, keine Ueberlegung. Die
      // Stripper unten bleiben trotzdem — als Absicherung fuer Modelle, die
      // `think: false` ignorieren oder ihre Ueberlegung in den Text schreiben.
      // Der Anbieter nimmt `think` bei einem 400 selbst wieder heraus, aeltere
      // Ollama-Staende und Nicht-Denkmodelle bleiben also unberuehrt.
      //
      // A103: ein Modell, das IMMER denkt, hat keinen Schalter. Dort fragt der
      // Aufruf nach der niedrigsten Stufe oder nach gar nichts, und das Budget
      // traegt eine Reserve fuer das Denken (compact-call.ts).
      thinking: shape.thinking,
      ...(shape.reasoningEffort ? {
        reasoningEffort: shape.reasoningEffort,
        effortLevels: shape.effortLevels,
        effortDefault: shape.effortDefault,
      } : {}),
      signal: deadline.signal,
    })
    for await (const chunk of stream) {
      if (chunk.thinking) sawReasoning()
      if (chunk.content) {
        raw += chunk.content
        if (!reasoned && /^\s*<(?:think|thought|reasoning)>/i.test(raw.slice(0, 40))) sawReasoning()
      }
      if (chunk.done) { finishReason = chunk.finishReason; break }
    }

    if (input.signal?.aborted) return fail('aborted')
    if (deadline.signal.aborted) return fail('call-failed', 'timed out')
    // A136: the providers end a stream that broke off (idle watchdog, dropped
    // connection, a restarted engine) with finishReason 'disconnect' and keep
    // what arrived. Read as a finished answer, a summary cut off mid-sentence
    // replaced twelve turns on the Mac (11.12.2026: "...der Assistent ergaenzte
    // jeweils"). A broken call is a failed call; the caller tries once more.
    if (finishReason === 'disconnect') return fail('call-failed', 'connection dropped')

    // Hazards 2 and 3: strip the reasoning that rides inside the content, and
    // never read the separate reasoning channel at all.
    const settled = settleThinking(raw, '', false).content.trim()
    if (settled !== raw.trim()) reasoned = true
    // #494: reasoning without any marks stands in front of the record.
    const content = recordInAnswer(settled, finishReason === 'length').trim()
    if (content !== settled && settled.length - content.length > 200) reasoned = true
    const outOfRoom = ranOutOfRoom({ answer: content, finishReason, reasoned })
    if (!content) {
      return { ...fail('unusable', settled ? CUT_OFF_DETAIL : reasoned ? ONLY_REASONING_DETAIL : 'empty answer'), outOfRoom, reasoned }
    }
    // A83 (GH #275): stopped by its token limit, the summary misses its tail
    // and would still stand in for every turn it replaces. A merge that fails
    // here is retried by the caller as a summary of the new part only.
    //
    // A103: one exception, and it costs no second request. An answer that was
    // stopped inside its LAST heading has every section but the end of OPEN;
    // without its unfinished last line it is a complete record of everything
    // before. Anything cut off earlier is refused as before.
    let summary: CompactSummary
    let cutOff = false
    if (finishReason === 'length') {
      const kept = cutOffRecord(content)
      // #494: a long OPEN section of a model nobody knows is its thinking,
      // going on behind a draft of the record.
      const lostLine = content.length - content.lastIndexOf('\n')
      const thinksOn = kept !== null && kept.open.length + lostLine > OPEN_MAX_CHARS
        && thinkingIsUnknown(input.activeModel, input.modelMeta?.thinkMode)
      if (!kept || thinksOn) return { ...fail('unusable', CUT_OFF_DETAIL), outOfRoom, reasoned }
      summary = kept
      cutOff = true
    } else {
      // The forgiving read first; a model that ignored the headings still
      // said something, and keeping it is the whole point of the loose
      // fallback.
      summary = parseCompactSummary(content)
      if (isEmptySummary(summary)) summary = summaryFromLooseText(content)
    }

    // The room for reasoning is not room for a longer record: a state stays
    // under the ceiling it always had.
    if (reserve > 0 && summaryTokens(summary) > Math.max(MERGE_MAX_TOKENS, previousTokens + MERGE_NEW_ROOM_TOKENS)) {
      return fail('unusable', 'too-long')
    }

    // Gemessen wird die Antwort des MODELLS, vor dem Wiederanhaengen. Was die
    // Pruefung danach aus dem alten Stand zurueckholt, stand schon im alten
    // Stand und ist im erlaubten Anteil enthalten; es doppelt zu zaehlen liess
    // genau die Staende scheitern, die am treuesten waren.
    const usability = isUsableSummary({ summary, replacedChars, baseChars: verbatimAllowance })
    if (!usability.usable) {
      return { ok: false, summary, reason: 'unusable', detail: usability.reason, usability }
    }

    let restored: number | undefined
    if (previous) {
      const kept = keepVerbatimFromPrevious(previous, summary, transcript)
      summary = kept.summary
      restored = kept.restored
    }
    return {
      ok: true, summary, reason: 'ok', usability,
      ...(previous ? { merged: true, restored } : {}),
      ...(cutOff ? { cutOff: true } : {}),
    }
  } catch (err) {
    if (input.signal?.aborted) return fail('aborted')
    const msg = err instanceof Error ? err.message : String(err)
    const failed = fail('call-failed', deadline.signal.aborted ? `timed out (${msg})` : msg)
    const status = httpStatusOf(err)
    return { ...failed, ...(status > 0 ? { status } : {}), ...(isThrottle(err) ? { throttled: true } : {}) }
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener('abort', onOuterAbort)
  }
}
