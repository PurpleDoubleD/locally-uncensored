/** Lines per piece of a code block that is still being written (GH #334). */
export const PIECE_LINES = 40

/**
 * A growing code block, cut every PIECE_LINES lines. The cuts are counted from
 * the start, so new text only ever changes the last piece. Joined they are the
 * code.
 */
export function codePieces(code: string, lines = PIECE_LINES): string[] {
  const out: string[] = []
  let from = 0
  let count = 0
  for (let at = code.indexOf('\n'); at >= 0; at = code.indexOf('\n', at + 1)) {
    if (++count % lines === 0) {
      out.push(code.slice(from, at + 1))
      from = at + 1
    }
  }
  if (from < code.length || out.length === 0) out.push(code.slice(from))
  return out
}
