/**
 * The open thinking block, cut into pieces that render on their own
 * (3.1.7 purple follow-up, B1).
 *
 * A thought of 100,000 characters that streams while the block is OPEN used
 * to be parsed as Markdown as a whole on every frame, code blocks included.
 * The work per frame grew with the thought, and at that length frames took
 * 150 to 290 ms and clicks up to half a second. The folded peek was fixed in
 * GH #334 by rendering only its tail; the open block has to show everything.
 *
 * So the open block is rendered in pieces. A piece ends only where Markdown
 * itself starts a new block, so rendering the pieces one after the other
 * gives the same elements as rendering the whole text:
 *
 * - after a blank line, or after the closing line of a code fence,
 * - outside any code fence, with every `$$` math block closed,
 * - and only when the next line is complete and cannot continue what came
 *   before: it starts flush left (no indented list or code continuation) and
 *   not with a list marker, a quote, a table pipe or HTML.
 *
 * A text with a link reference definition (`[x]: url`) is never cut, because
 * a reference in one piece could point at a definition in another.
 *
 * Every finished piece keeps its exact text, so React skips it; only the
 * last piece, the one still growing, is parsed again. A cut depends only on
 * the text before it and the line after it, so new text never moves a cut
 * that was already made. Nothing is dropped: the pieces joined are the text.
 */

/** A piece is at least this long before it may end. Small enough that the
 *  growing last piece stays cheap, large enough that a long thought is a few
 *  dozen pieces, not thousands. */
export const CHUNK_MIN_CHARS = 2_000

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
/** A line that a new piece may start with: flush left, and none of the
 *  characters that could make it part of the block above (list marker,
 *  ordered list number, quote, table pipe, HTML, reference). */
const SAFE_START = /^[^\s\-*+>|<[\d]/
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]\n]+\]:/m

export interface ChunkCuts {
  /** The text the cuts were made for. */
  text: string
  /** Where each piece after the first one starts. */
  cuts: number[]
}

function countDoubleDollars(line: string): number {
  let n = 0
  let at = line.indexOf('$$')
  while (at >= 0) {
    n++
    at = line.indexOf('$$', at + 2)
  }
  return n
}

/**
 * The cut positions for `text`. `prev` is the answer for an earlier text;
 * when `text` still starts with that text up to its last cut, the scan picks
 * up there instead of starting at the beginning.
 */
export function thinkingChunkCuts(text: string, prev?: ChunkCuts, min = CHUNK_MIN_CHARS): ChunkCuts {
  if (text.length < min * 2 || REFERENCE_DEFINITION.test(text)) return { text, cuts: [] }
  let cuts: number[] = []
  let start = 0
  if (prev && prev.cuts.length) {
    const last = prev.cuts[prev.cuts.length - 1]
    if (text.length >= last && text.startsWith(prev.text.slice(0, last))) {
      cuts = prev.cuts.slice()
      start = last
    }
  }
  // At a cut nothing is open: no fence, no math block.
  let fence: string | null = null
  let dollars = 0
  let pieceStart = start
  let at = start
  while (at < text.length) {
    const end = text.indexOf('\n', at)
    if (end < 0) break // the last line is still being written
    const line = text.slice(at, end)
    let boundary = false
    const m = FENCE.exec(line)
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) {
        fence = null
        boundary = dollars % 2 === 0
      }
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      fence = m[1]
    } else {
      dollars += countDoubleDollars(line)
      boundary = line.trim() === '' && dollars % 2 === 0
    }
    const next = end + 1
    if (boundary && next - pieceStart >= min) {
      const nextEnd = text.indexOf('\n', next)
      if (nextEnd >= 0 && SAFE_START.test(text.slice(next, nextEnd))) {
        cuts.push(next)
        pieceStart = next
        dollars = 0
      }
    }
    at = next
  }
  return { text, cuts }
}

/** The pieces themselves, in order. Joined they are `text`. */
export function thinkingChunks(text: string, cuts: number[]): string[] {
  if (!cuts.length) return [text]
  const out: string[] = []
  let from = 0
  for (const c of cuts) {
    out.push(text.slice(from, c))
    from = c
  }
  out.push(text.slice(from))
  return out
}

/**
 * One block's chunker: the same answer as `thinkingChunks(text,
 * thinkingChunkCuts(text).cuts)`, but it remembers the last cuts, so a text
 * that only grew is scanned from its last cut on.
 */
export function createThinkingChunker(min = CHUNK_MIN_CHARS): (text: string) => string[] {
  let last: ChunkCuts | undefined
  return (text) => {
    last = thinkingChunkCuts(text, last, min)
    return thinkingChunks(text, last.cuts)
  }
}
