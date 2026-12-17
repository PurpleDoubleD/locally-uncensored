// ─── Grow a textarea to its text without laying out the page around it ───
//
// GH #139 (3.0.2, Linux AppImage, 3440x1440): typing in the composer lagged
// about a second per key once a chat held a dozen messages, and the lag grew
// with the visible part of the conversation, not with the text. Every key ran
// the usual auto-grow on the live field: height 'auto', read scrollHeight, set
// the height back. The first write collapses the field to one row, so the
// column it shares with the transcript has to be laid out again before
// scrollHeight can answer, and the second write undoes it. That is two layouts
// of the whole transcript per key, and on WebKitGTK a repaint of the masked
// message list at full window size.
//
// The text is now measured on a copy that lives outside the page: a hidden,
// fixed textarea in its own closed shadow root, so neither page CSS nor a
// `querySelector('textarea')` ever reaches it. Closed, because Playwright and
// CDP tools look into open shadow roots: with an open one, a spec's
// `locator('textarea').first()` picked the hidden copy and could not type
// (e2e/cloud-create.spec.ts, 28.09.2026). The real field's height is
// written only when the answer differs from what it already has, which within
// a line it never does. Typing then touches nothing outside the field.

/** Everything that decides where a textarea wraps and how tall its lines are. */
const TEXT_LAYOUT = [
  'box-sizing', 'width',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
  'font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch', 'font-variant',
  'font-feature-settings', 'font-variation-settings', 'font-kerning',
  'letter-spacing', 'word-spacing', 'line-height', 'text-transform', 'text-indent', 'tab-size',
  'white-space', 'word-break', 'overflow-wrap', 'hyphens', 'direction', 'text-rendering',
]

let mirror: HTMLTextAreaElement | null = null

function measuringCopy(): HTMLTextAreaElement {
  if (mirror?.isConnected) return mirror
  const host = document.createElement('div')
  host.setAttribute('aria-hidden', 'true')
  host.setAttribute('data-lu-textarea-mirror', '')
  // Out of flow, zero-sized and contained: writing into the copy lays out the
  // copy and nothing else.
  host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;contain:strict'
  const copy = document.createElement('textarea')
  copy.tabIndex = -1
  copy.readOnly = true
  // Solid borders so the copied widths count; overflow hidden so no scrollbar
  // narrows the line the way the field's own never does once it fits.
  copy.style.cssText = 'display:block;margin:0;border-style:solid;appearance:none;overflow:hidden;resize:none;height:auto;min-height:0;max-height:none'
  host.attachShadow({ mode: 'closed' }).appendChild(copy)
  document.body.appendChild(host)
  mirror = copy
  return copy
}

/**
 * A field that cannot scroll must follow its width: when the panel gets
 * narrower the text wraps into more lines than the height was measured for.
 * Each fitted field is watched for a change of WIDTH (its own height writes
 * do not count) and measured again with the cap it was last given.
 */
const fitted = new WeakMap<HTMLTextAreaElement, { width: number | null; maxPx: number }>()
let widthWatch: ResizeObserver | null = null

function watchWidth(el: HTMLTextAreaElement, maxPx: number): void {
  if (typeof ResizeObserver === 'undefined') return
  const known = fitted.get(el)
  if (known) { known.maxPx = maxPx; return }
  // The first report of the observer only says where the width starts.
  fitted.set(el, { width: null, maxPx })
  widthWatch ??= new ResizeObserver((entries) => {
    for (const entry of entries) {
      const field = entry.target as HTMLTextAreaElement
      const last = fitted.get(field)
      if (!last || !field.isConnected) { widthWatch?.unobserve(field); fitted.delete(field); continue }
      const width = entry.contentRect.width
      const moved = last.width !== null && Math.abs(width - last.width) >= 0.5
      last.width = width
      if (moved) fitTextarea(field, last.maxPx)
    }
  })
  widthWatch.observe(el)
}

/**
 * Size `el` to its text, capped at `maxPx` and at its own CSS max-height,
 * without ever resizing the live field on the way there.
 *
 * GH #336 (LU 3.1.6, macOS 27, dark mode): every empty multi-line field
 * showed a white scrollbar over its placeholder. The fields are one row of
 * 12 px text at leading-relaxed, a line of 19.5 px, and scrollHeight is a
 * whole number. The old code wrote that whole number as the border-box
 * height, so a line rounded down, a zoom that made the line fractional, or a
 * border left the field a fraction of a pixel shorter than its text, and an
 * engine that shows a bar for that fraction (overflow-y auto) shows one on an
 * empty field. Now the height holds the whole content box plus borders,
 * rounded UP, and the field can scroll only when its text really is taller
 * than the cap: overflow-y is `hidden` until then, `auto` after.
 */
export function fitTextarea(el: HTMLTextAreaElement, maxPx = Infinity): void {
  const style = getComputedStyle(el)
  // Not laid out (display: none, or not in the page yet): keep what it has.
  if (!(parseFloat(style.width) > 0)) return
  const copy = measuringCopy()
  for (const prop of TEXT_LAYOUT) {
    const value = style.getPropertyValue(prop)
    if (copy.style.getPropertyValue(prop) !== value) copy.style.setProperty(prop, value)
  }
  if (copy.rows !== el.rows) copy.rows = el.rows
  if (copy.placeholder !== el.placeholder) copy.placeholder = el.placeholder
  // The field's own cap goes on the copy, so a cap written as min() or
  // calc() is resolved by the engine, not parsed here.
  const cssMax = style.maxHeight || 'none'
  if (copy.style.maxHeight !== cssMax) copy.style.maxHeight = cssMax
  copy.value = el.value
  const px = (prop: string) => parseFloat(style.getPropertyValue(prop)) || 0
  // A border without a style has no width, whatever the width property says.
  const edge = (side: 'top' | 'bottom') => /^(none|hidden)?$/.test(style.getPropertyValue(`border-${side}-style`)) ? 0 : px(`border-${side}-width`)
  const borders = edge('top') + edge('bottom')
  const padding = px('padding-top') + px('padding-bottom')
  const borderBox = style.boxSizing === 'border-box'
  // Text plus padding, and the room the CSS cap leaves for it (both without
  // borders, the way scrollHeight and clientHeight count).
  const text = copy.scrollHeight
  // The CSS cap, resolved: the copy stretched far past any cap and read back.
  // A textarea's auto height is its rows, not its text, so this needs the
  // stretch; the copy goes back to auto right after.
  let cssRoom = Infinity
  if (cssMax !== 'none') {
    copy.style.height = '100000px'
    cssRoom = copy.clientHeight || Infinity
    copy.style.height = 'auto'
  }
  const room = Math.min(cssRoom, borderBox ? maxPx - borders : maxPx + padding)
  // One pixel of slack: scrollHeight and clientHeight are rounded, and a
  // rounding is not overflow.
  const overflows = text > room + 1
  const inner = overflows ? room : text
  const next = `${Math.ceil(borderBox ? inner + borders : inner - padding)}px`
  if (el.style.height !== next) el.style.height = next
  const overflowY = overflows ? 'auto' : 'hidden'
  if (el.style.overflowY !== overflowY) el.style.overflowY = overflowY
  watchWidth(el, maxPx)
}

/**
 * GH #336 for a field that keeps its size (rows, a fixed height, or the
 * height a person dragged it to): the same rule as fitTextarea, without the
 * growing. It can scroll only when its text really is taller than it,
 * overflow-y `hidden` until then and `auto` after, with one pixel of slack
 * for the rounding of scrollHeight and clientHeight. Without it such a field
 * showed a white scrollbar over its placeholder on macOS 27, for a fraction
 * of a pixel (components/ui/TextArea.tsx runs it).
 */
export function settleScrollbar(el: HTMLTextAreaElement): void {
  // Not laid out: nothing to measure, keep what it has.
  if (!el.isConnected || el.clientHeight === 0) return
  const overflowY = el.scrollHeight > el.clientHeight + 1 ? 'auto' : 'hidden'
  if (el.style.overflowY !== overflowY) el.style.overflowY = overflowY
}
