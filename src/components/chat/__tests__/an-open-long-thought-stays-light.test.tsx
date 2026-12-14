// @vitest-environment jsdom
/**
 * 3.1.7 purple follow-up, B1: a thought of about 28,000 tokens (over 100,000
 * characters) streaming with the thinking block OPEN made the window slow,
 * frames of 150 to 290 ms and clicks up to half a second. The open block
 * parsed the whole thought as Markdown on every frame. It now renders in
 * pieces (lib/thinking-chunks.ts), and only the growing last piece is parsed
 * again.
 *
 *  - the pieces render exactly what one render of the whole text did;
 *  - per streamed update only a small part of the thought is parsed;
 *  - after the stream the whole thought stands, nothing cut.
 *
 * Run: npx vitest run src/components/chat/__tests__/an-open-long-thought-stays-light.test.tsx
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'

const parsed = vi.hoisted(() => {
  let chars = 0
  return { add: (n: number) => { chars += n }, reset: () => { chars = 0 }, get chars() { return chars } }
})
vi.mock('react-markdown', async (importOriginal) => {
  const real = await importOriginal<typeof import('react-markdown')>()
  function Counting(props: Parameters<typeof real.default>[0]) {
    parsed.add(typeof props.children === 'string' ? props.children.length : 0)
    return real.default(props)
  }
  return { ...real, default: Counting }
})

import { MarkdownRenderer, ChunkedMarkdownRenderer } from '../MarkdownRenderer'
import { ThinkingBlock } from '../ThinkingBlock'
import { thinkingChunkCuts, thinkingChunks } from '../../../lib/thinking-chunks'

afterEach(() => { cleanup(); parsed.reset() })

function scriptModelThought(steps: number): string {
  const parts: string[] = []
  for (let i = 0; i < steps; i++) {
    parts.push(`Step ${i}: I look at the function again and check the loop bounds. `)
    parts.push(`\`\`\`python\ndef f_${i}(xs):\n    total = 0\n    for x in xs:\n        total += x * ${i}\n    return total\n\`\`\`\n`)
  }
  return parts.join('')
}

function mixedThought(sections: number): string {
  return Array.from({ length: sections }, (_, i) =>
    `## Part ${i}\n\nI check **item ${i}** and the \`id\` field first, then the body.\n\n` +
    `- first point of part ${i}\n- second point, see https://example.org/${i}\n\n` +
    `1. one\n2. two\n\n> a note about part ${i}\n\n` +
    `| a | b |\n|---|---|\n| ${i} | ${i * 2} |\n\n` +
    `\`\`\`ts\nconst part${i} = ${i}\n\`\`\`\nAfter the code of part ${i} comes "a quote" and $x_${i}$.\n\n`).join('')
}

describe('the pieces render what one render of the whole text did', () => {
  it('same markup for the script model thought and for mixed Markdown', () => {
    for (const text of [scriptModelThought(120), mixedThought(60)]) {
      const chunks = thinkingChunks(text, thinkingChunkCuts(text).cuts)
      expect(chunks.length).toBeGreaterThan(3)
      const whole = renderToStaticMarkup(<MarkdownRenderer content={text} />)
      const inPieces = renderToStaticMarkup(<ChunkedMarkdownRenderer chunks={chunks} />)
      // Between two pieces the line break text node of the whole render is
      // missing; between block elements it draws nothing.
      const blocks = (html: string) => html.replace(/>\n</g, '><')
      expect(blocks(inPieces)).toBe(blocks(whole))
    }
  })
})

describe('an open block streaming a long thought parses only its end', () => {
  it('100,000 characters, open: each update parses a few thousand characters, not all', async () => {
    const full = scriptModelThought(620)
    expect(full.length).toBeGreaterThan(100_000)
    let text = full.slice(0, 2_000)
    const { rerender } = render(<ThinkingBlock thinking={text} streaming />)
    fireEvent.click(screen.getByRole('button', { name: 'Toggle thinking details' }))
    let worst = 0
    for (let k = 2_000; k < full.length; k += 4_000) {
      text = full.slice(0, k)
      parsed.reset()
      await act(async () => { rerender(<ThinkingBlock thinking={text} streaming />) })
      if (k > 20_000) worst = Math.max(worst, parsed.chars)
    }
    // The growing piece plus the one that just finished, never the thought.
    expect(worst).toBeLessThan(20_000)
    // After the stream: the whole thought, first and last step.
    await act(async () => { rerender(<ThinkingBlock thinking={full} streaming={false} />) })
    // Every step is on screen, first to last, in order. (A code block keeps
    // its own fold state, so the text is not compared one to one with a
    // fresh render; the markup test above compares the structure.)
    const shown = document.querySelector('.markdown-content')?.textContent ?? ''
    let at = -1
    for (let i = 0; i < 620; i++) {
      const next = shown.indexOf(`Step ${i}: I look at the function`, at + 1)
      expect(next, `Step ${i}`).toBeGreaterThan(at)
      at = next
    }
  })
})
