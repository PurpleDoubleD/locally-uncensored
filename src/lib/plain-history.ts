/**
 * Which stored turns of a chat go out again as history on the next plain
 * chat send (hooks/useChat.ts, both the auto compact probe and the payload).
 *
 * Mac 3.1.4, 02.12.2026: a chat tools run stores its call as a hidden
 * assistant turn with EMPTY text plus `tool_calls`, and the result as a
 * `tool` turn. The old filter dropped every turn with empty text, so the call
 * went missing and the result went out alone. On Ollama the result then read
 * `<tool_response>{"name":"tool", ...}` with no call in front of it, and the
 * model answered the next request by writing a tool call as text.
 *
 * Two rules on top of "no system turns, no empty turns":
 * - A turn with `tool_calls` stays despite empty text, when its results
 *   follow right after it. A call without a result (a run cut off between
 *   the two) still stays out: a strict provider refuses a call nobody
 *   answered just as it refuses an answer nobody asked for.
 * - A plain answer that was nothing but a tool call written as text stays
 *   out. The chat shows nothing for it (lib/strip-model-noise.ts), and sent
 *   back it teaches the model to write the same text again.
 */

import type { Message } from '../types/chat'
import { stripModelNoise } from './strip-model-noise'

type HistoryTurn = Pick<Message, 'role' | 'content' | 'tool_calls'>

/** True when an answer is a tool call written as text and nothing else. */
export function isTextToolCallOnly(content: string): boolean {
  if (!/<\/?tool_call>|<function=/i.test(content)) return false
  return stripModelNoise(content).trim() === ''
}

export function plainHistoryTurns<T extends HistoryTurn>(messages: readonly T[]): T[] {
  return messages.filter((m, i) => {
    if (m.role === 'system') return false
    if (m.tool_calls?.length) return messages[i + 1]?.role === 'tool'
    if (m.content.trim() === '') return false
    if (m.role === 'assistant' && isTextToolCallOnly(m.content)) return false
    return true
  })
}
