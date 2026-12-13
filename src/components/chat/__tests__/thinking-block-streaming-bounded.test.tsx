/**
 * @vitest-environment jsdom
 *
 * GH #334 (Bug 1): a long reasoning turn with code inside it (15-17k tokens)
 * froze the UI while ThinkingBlock stayed collapsed. Two things compounded:
 * (1) useCodex wrote thinking to chatStore on every token instead of once per
 * animation frame, and (2) ThinkingBlock passed the entire unbounded cleaned
 * text into MarkdownRenderer inside the 68px clipped streaming peek, causing
 * CodeBlock (which starts expanded when a streaming fence begins under 4 lines)
 * to re-highlight hundreds of lines of code on every update.
 *
 * Run: npx vitest run src/components/chat/__tests__/thinking-block-streaming-bounded.test.tsx
 */
import { describe, it, expect, afterEach } from 'vitest'
import { createElement } from 'react'
import { render, cleanup, fireEvent } from '@testing-library/react'
import { ThinkingBlock } from '../ThinkingBlock'
import { THINKING_PEEK_MAX_CHARS } from '../../../lib/thinking-peek'

afterEach(() => cleanup())

function longCodeReasoning(lines: number): string {
  const body = Array.from(
    { length: lines },
    (_, i) => `def handle_line_${i}(req):\n    return {"line": ${i}, "status": "ok"}`,
  ).join('\n')
  return `Planning the HTTP server before the first tool call:\n\n\`\`\`python\n${body}\n`
}

describe('ThinkingBlock collapsed streaming peek (GH #334)', () => {
  it('stays O(1) and shows only the bounded tail while collapsed and streaming', () => {
    // Start with a 2-line fence so a mounted CodeBlock would initialize expanded=true,
    // matching a live stream that grows from 1 line to 700 lines of Python.
    const { container, rerender } = render(
      createElement(ThinkingBlock, { thinking: longCodeReasoning(2), streaming: true }),
    )

    const huge = longCodeReasoning(350) // 700 lines of Python (~26 KB)
    rerender(createElement(ThinkingBlock, { thinking: huge, streaming: true }))

    // The collapsed 4-line peek must NOT mount MarkdownRenderer / CodeBlock / Prism spans.
    expect(container.querySelector('.markdown-content')).toBeNull()
    expect(container.querySelectorAll('span').length).toBeLessThan(20)

    const peekText = container.textContent ?? ''
    // Newest tail lines are visible; earliest lines were trimmed out of the live peek.
    expect(peekText).toContain('handle_line_349')
    expect(peekText).not.toContain('handle_line_0')
    expect(peekText.length).toBeLessThanOrEqual(THINKING_PEEK_MAX_CHARS + 32)
  })

  it('renders the full unbounded markdown once expanded', () => {
    const huge = longCodeReasoning(350) + '```\nFinal check complete.'
    const { container, getByRole } = render(
      createElement(ThinkingBlock, { thinking: huge, streaming: false }),
    )

    // Collapsed and finished: no peek and no expanded markdown mounted yet.
    expect(container.querySelector('.markdown-content')).toBeNull()

    fireEvent.click(getByRole('button', { name: 'Toggle thinking details' }))
    const md = container.querySelector('.markdown-content')
    expect(md).not.toBeNull()
    expect(md?.textContent).toContain('Planning the HTTP server')
    expect(md?.textContent).toContain('Final check complete.')
  })

  it('still returns null when thinking contains only stripped orchestration noise', () => {
    const { container } = render(
      createElement(ThinkingBlock, {
        thinking: '<tool_call>{"name":"file_read","arguments":{"path":"a.py"}}</tool_call>',
        streaming: true,
      }),
    )
    expect(container.innerHTML).toBe('')
  })
})
