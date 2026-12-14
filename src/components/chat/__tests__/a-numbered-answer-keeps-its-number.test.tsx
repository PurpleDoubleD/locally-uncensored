// @vitest-environment jsdom
/**
 * purple test 3.1.7, F1: an answer of just "391." was shown as "1.". Markdown
 * reads the line as an ordered list that starts at 391, and the list renderer
 * dropped the start number.
 *
 * Run: npx vitest run src/components/chat/__tests__/a-numbered-answer-keeps-its-number.test.tsx
 */
import { describe, it, expect, afterEach } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { MarkdownRenderer } from '../MarkdownRenderer'

afterEach(cleanup)

describe('a numbered line keeps its own number', () => {
  it('"391." starts the list at 391', () => {
    const { container } = render(<MarkdownRenderer content="391." />)
    const ol = container.querySelector('ol')
    expect(ol).not.toBeNull()
    expect(ol!.getAttribute('start')).toBe('391')
  })

  it('a list from 7 counts on from 7', () => {
    const { container } = render(<MarkdownRenderer content={'7. seven\n8. eight'} />)
    const ol = container.querySelector('ol')!
    expect(ol.start).toBe(7)
    expect(ol.querySelectorAll('li')).toHaveLength(2)
  })

  it('a plain list still starts at 1', () => {
    const { container } = render(<MarkdownRenderer content={'1. one\n2. two'} />)
    const ol = container.querySelector('ol')!
    expect(ol.start).toBe(1)
  })
})
