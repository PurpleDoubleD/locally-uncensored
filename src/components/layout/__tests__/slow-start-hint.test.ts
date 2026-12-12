/**
 * A139 and A128 (GitHub #321, Discussion #306): a window that stays on its
 * loading screen said nothing, so a start that hung looked like a window
 * that froze or never came. The loading screen of index.html now carries a
 * line that appears after 20 seconds and says what to do.
 *
 * Run: npx vitest run src/components/layout/__tests__/slow-start-hint.test.ts
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(__dirname, '../../../..')
const HTML = readFileSync(resolve(root, 'index.html'), 'utf8')
const CSS = readFileSync(resolve(root, 'public/slow-start.css'), 'utf8')
const PAGE = HTML.replace(/<!--[\s\S]*?-->/g, '')

/** The opening tag and text of the hint. */
function hint(): { tag: string; text: string } {
  const m = PAGE.match(/(<div id="lu-slow-start"[^>]*>)([^<]*)<\/div>/)
  if (!m) throw new Error('no slow start line in index.html')
  return { tag: m[1], text: m[2] }
}

describe('the slow start line of the loading screen', () => {
  it('sits inside the splash, so React removes it with the splash when it mounts', () => {
    const splash = PAGE.slice(PAGE.indexOf('<div id="splash"'), PAGE.indexOf('<script type="module"'))
    expect(splash).toContain('id="lu-slow-start"')
  })

  it('comes after the Loading label, which the phone boot rewrites as #splash > div', () => {
    expect(PAGE.indexOf('>Loading</div>')).toBeLessThan(PAGE.indexOf('id="lu-slow-start"'))
  })

  it('loads its stylesheet from the app itself, in the head', () => {
    const at = HTML.indexOf('<link rel="stylesheet" href="/slow-start.css" />')
    expect(at).toBeGreaterThan(0)
    expect(at).toBeLessThan(HTML.indexOf('<body'))
  })

  it('starts hidden by its own style, so it stays hidden when the stylesheet is missing', () => {
    expect(hint().tag).toMatch(/style="opacity:0;/)
  })

  it('appears after 20 seconds through an animation of the stylesheet', () => {
    expect(CSS).toContain('#lu-slow-start { animation: lu-slow-start 0.4s ease-out 20s forwards; }')
    expect(CSS).toContain('@keyframes lu-slow-start { to { opacity: 1; } }')
  })

  it('never shows on a phone, where the restore of the chats may take that long', () => {
    expect(CSS).toMatch(/html\.lu-first-light #lu-slow-start,\s*html\.lu-first-dark #lu-slow-start \{ display: none; \}/)
  })

  it('says what to do and where the log is, without dashes', () => {
    const { text } = hint()
    expect(text).toContain('tray icon')
    expect(text).toContain('%LOCALAPPDATA%\\lu-labs\\logs')
    expect(text).not.toMatch(/[–—]| - /)
  })

  it('adds no style element, which would switch the inline styles off (csp-inline-styles.test.ts)', () => {
    expect(PAGE).not.toMatch(/<style[\s>]/)
  })
})
