// @vitest-environment jsdom
/**
 * GH #336, the rest: the first fix (e784b7fe0) gave the fields that grow
 * with their text (Chat, Code, Create prompt) the rule "scroll only when the
 * text is taller than the field". Fields that keep their size, the lyrics
 * and style box of Create Music (SpecialIntentControls), the workflow
 * fields, a memory, the provider headers, still had overflow-y auto from the
 * start and showed the white scrollbar over the placeholder on macOS 27.
 *
 * Now every desktop text area either grows with fitTextarea or is the
 * TextArea component, which runs settleScrollbar. The structure test below
 * fails when a plain <textarea> comes back.
 *
 * The phone UI (src/mobile) is left out: iOS and Android draw overlay
 * scrollbars that only show while scrolling.
 *
 * Run: npx vitest run src/lib/__tests__/every-textarea-has-the-scrollbar-fix-336.test.tsx
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { settleScrollbar } from '../fit-textarea'
import { TextArea } from '../../components/ui/TextArea'

const ROOT = resolve(__dirname, '../../..')

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sources(path)
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : []
  })
}

describe('every desktop text area has the scrollbar fix', () => {
  it('a plain <textarea> only where it grows with fitTextarea, or inside TextArea itself', () => {
    const plain = sources(join(ROOT, 'src')).filter((f) => !f.includes(`${join('src', 'mobile')}`))
      .filter((f) => /<textarea\b/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f).split('\\').join('/'))
      .sort()
    const growing = plain.filter((f) => /fitTextarea\(/.test(readFileSync(join(ROOT, f), 'utf8')))
    expect(growing).toEqual([
      'src/components/chat/ChatInput.tsx',
      'src/components/chat/MessageBubble.tsx',
      'src/components/create/ui/PromptField.tsx',
    ])
    expect(plain.filter((f) => !growing.includes(f))).toEqual(['src/components/ui/TextArea.tsx'])
  })

  it('the music lyrics and style box is one of them', () => {
    const src = readFileSync(join(ROOT, 'src/components/create/experimental/SpecialIntentControls.tsx'), 'utf8')
    expect(src).toMatch(/<TextArea\s+value=\{secondValue\}/)
  })
})

// jsdom has no layout: scrollHeight and clientHeight are stood in. The text
// is 19.5 px a line, reported rounded DOWN, in a field of `rows` lines.
const LINE = 19.5
const PAD = 12
beforeAll(() => {
  Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLTextAreaElement) { return Math.floor(Math.max(this.rows || 1, this.value.split('\n').length) * LINE + PAD) },
  })
  Object.defineProperty(HTMLTextAreaElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLTextAreaElement) { return Math.round((this.rows || 1) * LINE + PAD) - 1 },
  })
})
afterAll(() => {
  delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight
  delete (HTMLTextAreaElement.prototype as { clientHeight?: number }).clientHeight
})
afterEach(() => { cleanup(); document.body.innerHTML = '' })

describe('no text area can scroll sideways', () => {
  // The trigger on macOS 27: WebKit makes the placeholder's box wider than the
  // field by the app zoom, and the horizontal bar covered the placeholder.
  it('index.css takes the horizontal bar from every textarea', () => {
    const css = readFileSync(join(ROOT, 'src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const rules = [...css.matchAll(/(?:^|[{}])\s*textarea\s*\{([^}]*)\}/g)].map((m) => m[1])
    expect(rules.some((r) => /overflow-x:\s*hidden/.test(r))).toBe(true)
  })
})

describe('settleScrollbar', () => {
  it('an empty field a fraction shorter than its line cannot scroll', () => {
    const el = document.createElement('textarea')
    el.rows = 1
    document.body.appendChild(el)
    // The browser default the bar came from.
    el.style.overflowY = 'auto'
    settleScrollbar(el)
    expect(el.style.overflowY).toBe('hidden')
  })

  it('text taller than the field scrolls, and stops again when it is gone', () => {
    const el = document.createElement('textarea')
    el.rows = 2
    document.body.appendChild(el)
    el.value = 'a\nb\nc\nd'
    settleScrollbar(el)
    expect(el.style.overflowY).toBe('auto')
    el.value = ''
    settleScrollbar(el)
    expect(el.style.overflowY).toBe('hidden')
  })

  it('a field that is not laid out keeps what it has', () => {
    const el = document.createElement('textarea')
    el.style.overflowY = 'auto'
    settleScrollbar(el)
    expect(el.style.overflowY).toBe('auto')
  })
})

describe('TextArea', () => {
  it('settles on first paint and on every change of its text', () => {
    function Box({ value }: { value: string }) {
      return <TextArea aria-label="Lyrics" rows={2} value={value} onChange={() => {}} />
    }
    const { rerender } = render(<Box value="" />)
    const el = screen.getByLabelText('Lyrics') as HTMLTextAreaElement
    expect(el.style.overflowY).toBe('hidden')
    rerender(<Box value={'1\n2\n3\n4'} />)
    expect(el.style.overflowY).toBe('auto')
  })

  it('an uncontrolled field settles while typing, and passes its own handlers on', () => {
    let typed = 0
    render(<TextArea aria-label="Notes" rows={1} defaultValue="" onInput={() => { typed++ }} />)
    const el = screen.getByLabelText('Notes') as HTMLTextAreaElement
    el.value = 'a\nb\nc'
    fireEvent.input(el)
    expect(el.style.overflowY).toBe('auto')
    expect(typed).toBe(1)
  })
})
