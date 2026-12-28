/**
 * The size of a tool call while its arguments stream in (GH #334).
 *
 * The arguments travel as JSON text, so every quote, line break and backslash
 * of a file arrives escaped. Counting that text named a size well above the
 * file that ended up on disk. This counts the characters the escapes stand
 * for. Piece by piece, because an escape can be cut in two and reading the
 * whole text again on every token would grow with the square of its length.
 */
export class ArgsSize {
  chars = 0
  /** Raw characters still to come that belong to a character already counted. */
  private skip = 0
  private escaped = false

  add(piece: string): void {
    // Most pieces are plain text: count them without a walk.
    if (!this.escaped && this.skip === 0 && !piece.includes('\\')) {
      this.chars += piece.length
      return
    }
    for (let i = 0; i < piece.length; i++) {
      if (this.skip > 0) this.skip--
      else if (this.escaped) {
        this.escaped = false
        this.chars++
        if (piece[i] === 'u') this.skip = 4
      } else if (piece[i] === '\\') this.escaped = true
      else this.chars++
    }
  }
}
