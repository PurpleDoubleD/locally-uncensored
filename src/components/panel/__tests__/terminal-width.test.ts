import { describe, expect, it } from 'vitest'
import { columnsOf } from '../terminal-width'

const width = (text: string) => [...text].reduce((n, c) => n + columnsOf(c.codePointAt(0)!), 0)

/** What a shell counts (wcwidth of macOS and glibc). */
describe('columns in the terminal', () => {
  it.each([
    ['a', 1], ['\u00fc', 1], ['u\u0308', 1], ['\u6f22\u5b57', 4], ['\ud55c', 2], ['\u3042', 2], ['\uff21', 2],
    ['\u{1F600}', 2], ['\u2705', 2], ['\u2B50', 2], ['\u279C', 1], ['\u2500', 1], ['\u{1F1E9}\u{1F1EA}', 2], ['\u200d', 0], ['\u001b', 0],
  ])('%s takes %i', (text, columns) => { expect(width(text)).toBe(columns) })
})
