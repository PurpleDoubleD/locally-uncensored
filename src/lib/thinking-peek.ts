/**
 * Bounded tail slice for ThinkingBlock's collapsed 4-line streaming peek.
 *
 * GH #334: while collapsed and streaming, ThinkingBlock clips its live preview
 * to `max-h-[68px]` (4 lines). Feeding an entire 15k-17k token reasoning trace
 * (especially one containing hundreds of lines of fenced code) through
 * MarkdownRenderer + SyntaxHighlighter on every update froze the UI main
 * thread. Slicing only the newest tail keeps every live frame O(1) while
 * leaving enough text above the fold for the top fade mask and auto-scroll.
 */

/** Maximum characters rendered in the collapsed 4-line streaming peek. */
export const THINKING_PEEK_MAX_CHARS = 1200

/** Avoid stepping back past a space further than this when no newline fits. */
const SPACE_LOOKAHEAD = 80

export function thinkingPeekText(text: string, maxChars = THINKING_PEEK_MAX_CHARS): string {
  if (text.length <= maxChars) return text

  let start = text.length - maxChars

  // Prefer a clean line boundary as long as at least half the window remains
  // so the 4-line preview stays full and the top fade mask still has headroom.
  const nl = text.indexOf('\n', start)
  if (nl !== -1 && text.length - (nl + 1) >= Math.floor(maxChars / 2)) {
    start = nl + 1
  } else {
    const sp = text.indexOf(' ', start)
    if (sp !== -1 && sp - start <= SPACE_LOOKAHEAD && sp + 1 < text.length) {
      start = sp + 1
    } else if (start < text.length) {
      // Do not split a UTF-16 surrogate pair.
      const code = text.charCodeAt(start)
      if (code >= 0xdc00 && code <= 0xdfff) start++
    }
  }

  return text.slice(start)
}
