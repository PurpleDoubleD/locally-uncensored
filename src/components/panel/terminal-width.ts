/**
 * How many columns a character takes in the terminal. xterm brings the table
 * of Unicode 6 from 2010, where an emoji is one column wide. Shells and
 * programs count two, so the picture lay over the character behind it and the
 * cursor stood in the wrong place.
 */
import type { IUnicodeVersionProvider, Terminal } from '@xterm/xterm'

const NOTHING = /^[\p{Mn}\p{Me}\p{Cf}]$/u
const PICTURE = /^\p{Emoji_Presentation}$/u
/** Written wide: East Asian scripts and full forms, from and to. */
const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], [0x2329, 0x232a], [0x2e80, 0x303e], [0x3040, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3], [0xf900, 0xfaff],
  [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x20000, 0x2fffd], [0x30000, 0x3fffd],
]

function look(cp: number): 0 | 1 | 2 {
  // The two halves of a flag: one column each, so a flag takes two.
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return 1
  const c = String.fromCodePoint(cp)
  // The middle and the end of a Korean syllable stand in its first part.
  if ((cp >= 0x1160 && cp <= 0x11ff) || NOTHING.test(c)) return 0
  return PICTURE.test(c) || WIDE.some(([from, to]) => cp >= from && cp <= to) ? 2 : 1
}

const known = new Map<number, 0 | 1 | 2>()

export function columnsOf(cp: number): 0 | 1 | 2 {
  if (cp < 0x20) return 0
  if (cp < 0x7f) return 1
  if (cp < 0xa0) return 0
  if (cp < 0x300) return 1
  let width = known.get(cp)
  if (width === undefined) known.set(cp, (width = look(cp)))
  return width
}

/** xterm packs the width into bits 1 and 2, and into bit 0 whether the
 *  character joins the one before it (common/services/UnicodeService.ts). */
const provider: IUnicodeVersionProvider = {
  version: 'lu',
  wcwidth: columnsOf,
  charProperties(cp, before) {
    const width = columnsOf(cp)
    const old = (before >> 1) & 3
    const joins = width === 0 && before !== 0 && old !== 0
    return ((joins ? old : width) << 1) | (joins ? 1 : 0)
  },
}

/** Needs `allowProposedApi`, xterm calls its Unicode part experimental. */
export function countLikeTheShell(t: Terminal): void {
  t.unicode.register(provider)
  t.unicode.activeVersion = provider.version
}
