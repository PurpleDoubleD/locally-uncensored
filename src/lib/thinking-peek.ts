/**
 * What the folded live peek of a streaming thought renders (GH #334).
 *
 * The peek is a window four lines high that stays pinned to the newest
 * reasoning. It used to render the WHOLE thought as Markdown on every frame,
 * code blocks and highlighting included, so the work per frame grew with the
 * thought: at 17,000 tokens the Code tab stopped answering. The window can
 * only ever show the end, so only the end is rendered. Nothing is cut from the
 * thought itself: the store keeps all of it, and the open block shows all of it.
 *
 * The end starts on a line boundary, and when that line sits inside a code
 * fence, the fence is opened again with its language, so the lines on screen
 * look exactly as they did when the whole text was rendered.
 */

/** Plenty for four lines of the narrowest and of the widest panel. */
export const PEEK_TAIL_CHARS = 2_000

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/

export function thinkingPeekTail(text: string, max = PEEK_TAIL_CHARS): string {
  if (text.length <= max) return text
  const cut = text.indexOf('\n', text.length - max)
  // One line longer than the window: nothing to gain from cutting it.
  if (cut < 0) return text
  const start = cut + 1
  // Which fence, if any, is open at the cut. Opening and closing follow
  // CommonMark: a fence closes on the same character, at least as long.
  let open: { marker: string; line: string } | null = null
  let at = 0
  while (at < start) {
    const end = text.indexOf('\n', at)
    const lineEnd = end < 0 || end > start ? start : end
    const line = text.slice(at, lineEnd)
    const m = FENCE.exec(line)
    if (m) {
      const marker = m[1]
      if (!open) open = { marker, line: line.trimStart() }
      else if (marker[0] === open.marker[0] && marker.length >= open.marker.length && !m[2].trim()) open = null
    }
    if (end < 0) break
    at = end + 1
  }
  const tail = text.slice(start)
  return open ? `${open.line}\n${tail}` : tail
}
