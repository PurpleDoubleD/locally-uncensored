/**
 * @vitest-environment jsdom
 *
 * GH #336 (LU 3.1.6, macOS 27.2.1, dark mode): a white scrollbar over the
 * placeholder of every empty multi-line field (Chat, Code, Create). The
 * fields are a row of 12 px text at leading-relaxed, 19.5 px, and the old
 * fitTextarea wrote the rounded scrollHeight as the border-box height: a
 * line rounded down or a border made the field a fraction shorter than its
 * text, and with overflow-y auto the engine may draw a bar for that.
 *
 * jsdom has no layout, so the copy's scrollHeight and clientHeight are stood
 * in: a 19.5 px line that the engine reports rounded DOWN (the case that
 * overflows), and clientHeight clamped by the copy's max-height.
 */
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest'
import { fitTextarea } from '../fit-textarea'

const LINE = 19.5
const PAD = 8
const full = (el: HTMLTextAreaElement) => Math.max(el.rows || 1, el.value.split('\n').length) * LINE + PAD

beforeAll(() => {
  Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLTextAreaElement) { return Math.floor(full(this)) },
  })
  Object.defineProperty(HTMLTextAreaElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      // A textarea's own height, clamped by its max-height; auto is its rows.
      const cap = parseFloat(this.style.maxHeight)
      const set = parseFloat(this.style.height)
      const own = Number.isFinite(set) ? set : (this.rows || 1) * LINE + PAD
      return Math.floor(Number.isFinite(cap) ? Math.min(own, cap) : own)
    },
  })
})

afterAll(() => {
  delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight
  delete (HTMLTextAreaElement.prototype as { clientHeight?: number }).clientHeight
})

afterEach(() => { document.body.innerHTML = '' })

function field(value = '', css = ''): HTMLTextAreaElement {
  const el = document.createElement('textarea')
  el.rows = 1
  el.style.cssText = `width:300px;box-sizing:border-box;padding:4px 0;${css}`
  el.value = value
  document.body.appendChild(el)
  return el
}

describe('an empty field shows no scrollbar (GH #336)', () => {
  it('the empty field cannot scroll and is not shorter than its line', () => {
    const el = field('')
    fitTextarea(el, 200)
    expect(el.style.overflowY).toBe('hidden')
    // 19 px reported for 19.5 + 8: the height is never below what was measured.
    expect(parseFloat(el.style.height)).toBeGreaterThanOrEqual(Math.floor(LINE + PAD))
  })

  it('a border is part of the height in a border-box field', () => {
    const el = field('', 'border:1px solid')
    fitTextarea(el, 200)
    expect(el.style.height).toBe(`${Math.ceil(Math.floor(LINE + PAD) + 2)}px`)
    expect(el.style.overflowY).toBe('hidden')
  })

  it('text below the cap: no bar; text above the cap: the field scrolls', () => {
    const el = field('a\nb\nc')
    fitTextarea(el, 200)
    expect(el.style.overflowY).toBe('hidden')
    el.value = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n')
    fitTextarea(el, 200)
    expect(el.style.overflowY).toBe('auto')
    expect(el.style.height).toBe('200px')
    el.value = ''
    fitTextarea(el, 200)
    expect(el.style.overflowY).toBe('hidden')
  })

  it('a CSS cap counts too, also without a number from the caller', () => {
    const el = field(Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'), 'max-height:120px')
    fitTextarea(el)
    expect(el.style.overflowY).toBe('auto')
    expect(el.style.height).toBe('120px')
  })

  it('a rounding of one pixel is not overflow', () => {
    const el = field('a\nb')
    fitTextarea(el, Math.floor(2 * LINE + PAD) - 1)
    expect(el.style.overflowY).toBe('hidden')
  })
})
