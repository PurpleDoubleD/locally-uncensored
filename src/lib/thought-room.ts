/**
 * Room for reasoning nobody announced (GH #494).
 *
 * A reasoning model pays its thinking from the same `max_tokens` as its
 * answer. LU Cloud says in its model list how a model thinks (`think`); that
 * field is ours, no other server sends it. So on the user's own server LU
 * took every model for one that can switch its reasoning off, sized its short
 * calls for the answer alone, and a model that reasons anyway spent that on
 * its thinking: the record of a compaction ended in the middle, every time.
 *
 * What a server ignores cannot be asked, only allowed for. So a model on a
 * server that says nothing gets room on top from the start, and a model that
 * was seen reasoning although it was told not to is remembered for the
 * session. Only what a model really writes is billed; the room costs nothing.
 */
import { getProviderIdFromModel } from '../api/providers/model-name'
import { isCompatProviderId } from '../api/providers/compat-id'
import { openaiConfigOfModel } from './lan-openai-slot'
import { useModelStore } from '../stores/modelStore'
import { settleThinking } from './thinking-stripper'
import { httpStatusOf } from './http-status'

/** Room for reasoning of a usual length. Measured with A103, see compact-call.ts. */
export const REASONING_RESERVE_TOKENS = 4000

/** Room for a model that reasons as long as it likes. */
export const UNBOUNDED_REASONING_RESERVE_TOKENS = 20000

/** The reserve that worked for a model, by model name. */
const needed = new Map<string, number>()

/** Remember the reserve that worked for this model on its server. */
export function rememberThoughtRoom(model: string, reserve: number): void {
  needed.set(model, reserve)
}

/** The next larger room, or the same number when there is none. */
export function moreRoom(reserve: number): number {
  return reserve < REASONING_RESERVE_TOKENS ? REASONING_RESERVE_TOKENS : UNBOUNDED_REASONING_RESERVE_TOKENS
}

/** The next smaller room for a server that allows only shorter answers, down to none. */
export function lessRoom(reserve: number): number {
  return [10_000, REASONING_RESERVE_TOKENS, 2_000, 0].find((r) => r < reserve) ?? 0
}

/** A status that can mean "more tokens than I allow". */
export function refusesTheSize(status: number | undefined): boolean {
  return status === 400 || status === 413 || status === 422
}

/** For tests. */
export function forgetThoughtRoom(): void {
  needed.clear()
}

function declaredThinkMode(model: string): string | undefined {
  const row = useModelStore.getState().models.find((m) => m.name === model)
  return row && 'thinkMode' in row ? row.thinkMode : undefined
}

/**
 * A model on an OpenAI-compatible server that is not LU's own engine, with
 * nothing in the model list on how it thinks.
 */
export function thinkingIsUnknown(model: string, thinkMode = declaredThinkMode(model)): boolean {
  if (thinkMode) return false
  const id = getProviderIdFromModel(model)
  if (id !== 'openai' && !isCompatProviderId(id)) return false
  return openaiConfigOfModel(model)?.managed !== true
}

/** Tokens to add to the answer budget of a short call on this model. */
export function thoughtRoomFor(model: string, thinkMode = declaredThinkMode(model)): number {
  const learned = needed.get(model)
  if (learned !== undefined) return learned
  return thinkMode === 'always' || thinkingIsUnknown(model, thinkMode) ? REASONING_RESERVE_TOKENS : 0
}

/**
 * The budget went into reasoning: the answer was stopped at its limit, or
 * reasoning came and no answer did.
 */
export function ranOutOfRoom(o: { answer: string; finishReason?: string; reasoned: boolean }): boolean {
  return o.finishReason === 'length' || (o.reasoned && !o.answer.trim())
}

interface ShortChunk { content?: string; thinking?: string; done?: boolean; finishReason?: string }

/**
 * One short text call with room for reasoning, its answer without the
 * reasoning. When a model on a server that says nothing used all of it up,
 * the call is made once more with the larger room.
 *
 * `start` opens the stream for the given budget. `keepGoing` false ends the
 * call at once and returns what is there.
 */
export async function shortAnswer(
  model: string,
  answerTokens: number,
  start: (maxTokens: number) => AsyncIterable<ShortChunk>,
  keepGoing: () => boolean = () => true,
): Promise<string> {
  const begin = thoughtRoomFor(model)
  let room = begin
  let cap = Infinity
  for (;;) {
    let raw = ''
    let reasoned = false
    let finishReason: string | undefined
    try {
      for await (const chunk of start(answerTokens + room)) {
        if (!keepGoing()) return ''
        if (chunk.thinking) reasoned = true
        if (chunk.content) raw += chunk.content
        if (chunk.done) { finishReason = chunk.finishReason; break }
      }
    } catch (err) {
      // Refused with the room we added: the request without it is the one that
      // went out before there was any.
      if (room === 0 || raw || !refusesTheSize(httpStatusOf(err))) throw err
      room = cap = lessRoom(room)
      continue
    }
    const answer = settleThinking(raw, '', false).content
    if (answer.trim() !== raw.trim()) reasoned = true
    const next = Math.min(cap, moreRoom(room))
    // Only a model that was seen reasoning, or whose server says nothing, is
    // asked again: an answer that is simply too long stays as it is.
    if (next > room && keepGoing()
        && ranOutOfRoom({ answer, finishReason, reasoned })
        && (reasoned || thinkingIsUnknown(model))) {
      room = next
      continue
    }
    if (room !== begin && answer.trim()) rememberThoughtRoom(model, room)
    return answer
  }
}

/**
 * The same for a call that answers in one piece. It says no reason for its
 * end, so only an answer that was all reasoning is asked for again. The first
 * request goes out as before unless the model is known to need room: these
 * calls are short on purpose, one step on the screen or six lines.
 */
export async function shortReply(
  model: string,
  answerTokens: number,
  call: (maxTokens: number) => Promise<{ content: string; thinking?: string }>,
): Promise<string> {
  const known = needed.get(model) ?? 0
  const first = await call(answerTokens + known)
  const text = first?.content ?? ''
  const answer = settleThinking(text, '', false).content.trim()
  const next = moreRoom(known)
  if (answer || next <= known || !(first?.thinking || text.trim())) return text
  const again = await call(answerTokens + next)
  if (settleThinking(again?.content ?? '', '', false).content.trim()) rememberThoughtRoom(model, next)
  return again?.content ?? ''
}
