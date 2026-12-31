/**
 * A stretch of conversation cut into parts one summary request can carry
 * (GH #494). Pure.
 *
 * Until then a stretch longer than one request was shown to the summariser
 * with its middle left out, so the longest chats lost the most.
 */
import { renderTranscript, type TranscriptTurn } from './compact-summary'

/** Length of the stretch as the summariser reads it, nothing left out. */
export function transcriptLength(turns: TranscriptTurn[]): number {
  return renderTranscript(turns, Infinity).length
}

/** The place to cut a long turn: a line end near the limit, else the limit. */
function cutPoint(text: string, limit: number): number {
  const at = text.lastIndexOf('\n', limit)
  if (at > limit * 0.7) return at + 1
  // Never between the two halves of one character.
  const code = text.charCodeAt(limit - 1)
  return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit
}

/**
 * Parts of about equal length, none longer than `maxChars` as long as
 * `maxParts` allows it. A turn that does not fit whole goes on in the next
 * part, marked as continued. A stretch that fits comes back as one part,
 * untouched.
 */
export function splitTurns(turns: TranscriptTurn[], maxChars: number, maxParts: number): TranscriptTurn[][] {
  const total = transcriptLength(turns)
  // A little under the limit, for the labels of continued turns.
  const count = total <= maxChars ? 1 : Math.min(Math.max(1, maxParts), Math.ceil(total / (maxChars * 0.95)))
  if (count <= 1) return [turns]
  const size = Math.ceil(total / count)
  const parts: TranscriptTurn[][] = [[]]
  let used = 0
  for (const turn of turns) {
    let role = turn.role
    let text = turn.content
    for (;;) {
      const room = size - used - role.length - 4
      if (text.length <= room || parts.length === count) {
        parts[parts.length - 1].push({ role, content: text })
        used += text.length + role.length + 4
        break
      }
      // Too little room to start this turn here: it opens the next part.
      if (room > 200) {
        const at = cutPoint(text, room)
        parts[parts.length - 1].push({ role, content: text.slice(0, at) })
        text = text.slice(at)
        role = `${turn.role} (continued)`
      }
      parts.push([])
      used = 0
    }
  }
  return parts.filter((p) => p.length > 0)
}
