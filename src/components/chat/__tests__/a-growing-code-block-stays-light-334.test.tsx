// @vitest-environment jsdom
/**
 * GH #334, found in the real run of 27.12.2026: a code block that streams in
 * line by line was highlighted as a whole on every token. At 30,000 characters
 * frames took 180 to 460 ms, in an open thought and in a plain answer alike.
 *
 * While a long block grows it is now highlighted in pieces, and only the last
 * one is done again. Once it stands still it is highlighted as a whole, as
 * before.
 *
 * Run: npx vitest run src/components/chat/__tests__/a-growing-code-block-stays-light-334.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'

const seen = vi.hoisted(() => ({ chars: 0, calls: [] as number[] }))
vi.mock('react-syntax-highlighter/dist/esm/prism-light', async (load) => {
  const real = (await load<{ default: ((p: { children: string }) => unknown) & Record<string, unknown> }>()).default
  const counted = Object.assign((p: { children: string }) => {
    seen.chars += p.children.length
    seen.calls.push(p.children.length)
    return real(p)
  }, real)
  return { default: counted }
})

import { CodeBlock } from '../CodeBlock'
import { codePieces } from '../../../lib/code-pieces'

const CODE = Array.from({ length: 400 }, (_, i) => `def handler_${i}(self, body):  # ${i}`).join('\n')
const STEP = 500

beforeEach(() => { vi.useFakeTimers(); seen.chars = 0; seen.calls = [] })
afterEach(() => { cleanup(); vi.useRealTimers() })

function stream() {
  const view = render(<CodeBlock code={CODE.slice(0, 20)} language="python" />)
  for (let n = STEP; n < CODE.length; n += STEP) view.rerender(<CodeBlock code={CODE.slice(0, n)} language="python" />)
  view.rerender(<CodeBlock code={CODE} language="python" />)
  return view
}

describe('GH #334: a long code block that grows', () => {
  it('is not highlighted from the start on every step', () => {
    stream()
    const steps = Math.ceil(CODE.length / STEP)
    // As a whole each time this was half the length per step on average.
    expect(seen.chars / steps).toBeLessThan(CODE.length / 4)
    expect(Math.max(...seen.calls.slice(-10))).toBeLessThan(CODE.length / 4)
  })

  it('shows every character while it grows, in the same box', () => {
    const view = stream()
    const live = view.container.querySelector('pre')!
    expect(live.textContent).toBe(CODE)
    const box = [live.getAttribute('style'), live.querySelector('code')!.getAttribute('style')]
    act(() => { vi.advanceTimersByTime(2_000) })
    const done = view.container.querySelector('pre')!
    expect([done.getAttribute('style'), done.querySelector('code')!.getAttribute('style')]).toEqual(box)
  })

  it('is highlighted once as a whole when it stands still, like a stored one', () => {
    const view = stream()
    seen.calls = []
    act(() => { vi.advanceTimersByTime(2_000) })
    expect(seen.calls).toEqual([CODE.length])
    const streamed = view.container.querySelector('pre')!.outerHTML
    cleanup()
    const stored = render(<CodeBlock code={CODE} language="python" />)
    act(() => { stored.getByText(/Show all/).click() })
    expect(stored.container.querySelector('pre')!.outerHTML).toBe(streamed)
  })
})

describe('codePieces', () => {
  it('joined they are the code, and growing only changes the last one', () => {
    const a = codePieces(CODE.slice(0, 9_000))
    const b = codePieces(CODE.slice(0, 9_050))
    expect(a.join('')).toBe(CODE.slice(0, 9_000))
    expect(b.slice(0, a.length - 1)).toEqual(a.slice(0, -1))
    expect(codePieces('')).toEqual([''])
    expect(codePieces('a\n'.repeat(80)).join('')).toBe('a\n'.repeat(80))
  })
})
