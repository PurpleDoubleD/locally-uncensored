// @vitest-environment jsdom
/**
 * GH #334, Fehler 1: a 17,000 token thought with code in it froze the Code
 * tab. Profiled on 13.12.2026 (e2e/code-tab-long-thought.spec.ts, CPU profile
 * of a 3,000 token thought): about three quarters of the main thread went
 * into the syntax highlighter, because every streamed token rendered the
 * WHOLE thought again and every code block in it was highlighted again.
 *
 *  - a finished code block keeps its highlighted tree; only the block whose
 *    text changed is highlighted again;
 *  - the folded live peek renders only the end it can show, the open block
 *    still shows the whole thought.
 *
 * Run: npx vitest run src/components/chat/__tests__/a-long-thought-stays-light.test.tsx
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const highlighted = vi.hoisted(() => {
  let n = 0
  return { hit: () => { n++ }, reset: () => { n = 0 }, get count() { return n } }
})
vi.mock('react-syntax-highlighter/dist/esm/prism-light', () => {
  function Counting({ children }: { children: string }) {
    highlighted.hit()
    return <pre data-testid="hl">{children}</pre>
  }
  Counting.registerLanguage = () => {}
  return { default: Counting }
})

import { MarkdownRenderer } from '../MarkdownRenderer'
import { ThinkingBlock } from '../ThinkingBlock'
import { thinkingPeekTail } from '../../../lib/thinking-peek'

afterEach(() => { cleanup(); highlighted.reset() })

const block = (n: number) => `Step ${n}, the handler for item ${n}.\n\n\`\`\`python\ndef item_${n}():\n    return ${n}\n\`\`\`\n\n`

describe('a code block is highlighted again only when its text changed', () => {
  it('twenty finished blocks and one growing: one highlight per update', () => {
    let text = Array.from({ length: 20 }, (_, i) => block(i)).join('') + '```python\ndef grow'
    const { rerender } = render(<MarkdownRenderer content={text} />)
    expect(highlighted.count).toBe(21)
    for (let i = 0; i < 10; i++) {
      highlighted.reset()
      text += 'x'
      rerender(<MarkdownRenderer content={text} />)
      expect(highlighted.count).toBe(1)
    }
  })
})

describe('the folded peek renders the end, the open block the whole thought', () => {
  it('the peek holds only the tail of a long thought, the open block all of it', () => {
    const thought = Array.from({ length: 400 }, (_, i) => block(i)).join('')
    render(<ThinkingBlock thinking={thought} streaming />)
    // The peek: the newest step is there, the first one is not.
    expect(screen.getByText('def item_399():', { exact: false })).toBeTruthy()
    expect(screen.queryByText('Step 0, the handler for item 0.')).toBeNull()
    const peekBlocks = screen.getAllByTestId('hl').length
    expect(peekBlocks).toBeLessThan(40)
    // Opened: every step, nothing cut.
    fireEvent.click(screen.getByRole('button', { name: 'Toggle thinking details' }))
    expect(screen.getByText('Step 0, the handler for item 0.')).toBeTruthy()
    expect(screen.getAllByTestId('hl').length).toBe(400)
  })
})

describe('thinkingPeekTail', () => {
  it('a short thought stays as it is', () => {
    expect(thinkingPeekTail('short', 100)).toBe('short')
  })

  it('cuts on a line boundary', () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n')
    const tail = thinkingPeekTail(text, 40)
    expect(text.endsWith(tail)).toBe(true)
    expect(tail.startsWith('line ')).toBe(true)
    expect(tail.length).toBeLessThanOrEqual(40)
  })

  it('a cut inside a code block opens the block again with its language', () => {
    const code = Array.from({ length: 60 }, (_, i) => `    x_${i} = ${i}`).join('\n')
    const text = `Some prose.\n\n\`\`\`python\n${code}`
    const tail = thinkingPeekTail(text, 200)
    expect(tail.startsWith('```python\n')).toBe(true)
    expect(text.endsWith(tail.slice('```python\n'.length))).toBe(true)
  })

  it('a closed block before the cut is not opened again', () => {
    const prose = Array.from({ length: 40 }, (_, i) => `Thought ${i} goes on.`).join('\n')
    const text = `\`\`\`js\nconst a = 1\n\`\`\`\n${prose}`
    const tail = thinkingPeekTail(text, 200)
    expect(tail.startsWith('Thought')).toBe(true)
  })

  it('tilde fences and longer closers follow the same rule', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `row ${i}`).join('\n')
    expect(thinkingPeekTail(`~~~sql\n${lines}`, 100).startsWith('~~~sql\n')).toBe(true)
    expect(thinkingPeekTail(`\`\`\`\nA\n\`\`\`\`\n${lines}`, 100).startsWith('row')).toBe(true)
  })
})
