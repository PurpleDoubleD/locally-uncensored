/**
 * The open thinking block renders in pieces (3.1.7 purple follow-up, B1).
 * A piece may only end where Markdown itself starts a new block; this file
 * checks the cut rules and that growing text never moves a cut.
 *
 * Run: npx vitest run src/lib/__tests__/thinking-chunks.test.ts
 */
import { describe, it, expect } from 'vitest'
import { thinkingChunkCuts, thinkingChunks, createThinkingChunker } from '../thinking-chunks'

/** The thought of the script model from the 3.1.7 runs: no blank lines,
 *  a code block after every sentence. */
function scriptModelThought(steps = 450): string {
  const parts: string[] = []
  for (let i = 0; i < steps; i++) {
    parts.push(`Step ${i}: I look at the function again and check the loop bounds. `)
    parts.push(`\`\`\`python\ndef f_${i}(xs):\n    total = 0\n    for x in xs:\n        total += x * ${i}\n    return total\n\`\`\`\n`)
  }
  return parts.join('')
}

/** A thought like a real model writes it: paragraphs with blank lines. */
function proseThought(paras = 300): string {
  return Array.from({ length: paras }, (_, i) =>
    `Paragraph ${i}: I should check whether the handler parses the body before it reads the id, ` +
    `otherwise item ${i} answers with the wrong status.\n\n`).join('')
}

const pieces = (text: string, min?: number) => thinkingChunks(text, thinkingChunkCuts(text, undefined, min).cuts)

describe('nothing is lost', () => {
  it('the pieces joined are the text, for every kind of thought', () => {
    for (const text of [scriptModelThought(), proseThought(), 'short', '', scriptModelThought(3)]) {
      expect(pieces(text).join('')).toBe(text)
    }
  })

  it('a short thought stays one piece', () => {
    expect(pieces(proseThought(5))).toHaveLength(1)
  })

  it('a long thought becomes pieces of at least the minimum size', () => {
    const text = scriptModelThought()
    const out = pieces(text)
    expect(text.length).toBeGreaterThan(75_000)
    expect(out.length).toBeGreaterThan(20)
    for (const piece of out.slice(0, -1)) expect(piece.length).toBeGreaterThanOrEqual(2_000)
  })
})

describe('a piece ends only where Markdown starts a new block', () => {
  it('after a closing fence or a blank line, and the next piece starts flush left', () => {
    for (const text of [scriptModelThought(), proseThought()]) {
      const out = pieces(text)
      for (let i = 1; i < out.length; i++) {
        const before = out[i - 1]
        expect(before.endsWith('```\n') || before.endsWith('\n\n')).toBe(true)
        expect(out[i]).toMatch(/^(Step|Paragraph) /)
      }
    }
  })

  it('never inside a code fence, even one with blank lines in it', () => {
    const code = Array.from({ length: 200 }, (_, i) => `x_${i} = ${i}\n\nprint(x_${i})`).join('\n')
    const text = `Intro.\n\n\`\`\`python\n${code}\n\`\`\`\n\nAfter the code.\n` + proseThought(40)
    const out = pieces(text, 200)
    const fenced = out.findIndex((p) => p.includes('```python'))
    expect(out[fenced]).toContain('print(x_199)')
    expect((out[fenced].match(/```/g) || []).length).toBe(2)
  })

  it('tilde fences and longer closers follow the CommonMark rule', () => {
    const inner = Array.from({ length: 100 }, (_, i) => `row ${i}\n\nRow text ${i}`).join('\n')
    const text = `~~~~sql\n${inner}\n~~~\nstill code\n~~~~\nDone.\n` + proseThought(30)
    const out = pieces(text, 200)
    expect(out[0]).toContain('still code\n~~~~\n')
  })

  it('never before a list item, a quote, a table row or an indented line', () => {
    const list = Array.from({ length: 80 }, (_, i) => `- item ${i} with enough words to fill the piece quickly\n\n`).join('')
    const ordered = Array.from({ length: 80 }, (_, i) => `${i + 1}. step ${i} with enough words to fill the piece\n\n`).join('')
    const quote = Array.from({ length: 80 }, (_, i) => `> quoted line ${i} with enough words to fill it\n\n`).join('')
    const indented = Array.from({ length: 80 }, (_, i) => `    indented ${i} with enough words to fill it\n\n`).join('')
    for (const body of [list, ordered, quote, indented]) {
      const out = pieces(`Start.\n\n${body}End.\n`, 200)
      for (let i = 1; i < out.length; i++) expect(out[i]).toMatch(/^[^\s\-*+>|<[\d]/)
    }
    // A loose list stays one list: its items are never cut apart.
    expect(pieces(`Start.\n\n${list}End.\n`, 200)[0]).toContain('- item 79 ')
    expect(pieces(`Start.\n\n${ordered}End.\n`, 200)[0]).toContain('80. step 79 ')
  })

  it('never inside a $$ math block with blank lines in it', () => {
    const math = Array.from({ length: 60 }, (_, i) => `a_${i} + b_${i}\n`).join('\n')
    const text = `Formula:\n\n$$\n${math}$$\n\nAfter the formula.\n\n` + proseThought(30)
    const out = pieces(text, 200)
    const withMath = out.find((p) => p.includes('$$'))!
    expect((withMath.match(/\$\$/g) || []).length).toBe(2)
  })

  it('a text with a link reference definition is never cut', () => {
    expect(pieces(proseThought() + '[docs]: https://example.org\n')).toHaveLength(1)
  })

  it('the last line, still being written, decides nothing', () => {
    // "- " could still become a list marker: the cut waits for the line.
    const base = proseThought(30)
    const a = thinkingChunkCuts(base + 'Next', undefined, 200).cuts
    const b = thinkingChunkCuts(base, undefined, 200).cuts
    expect(a).toEqual(b)
  })
})

describe('growing text never moves a cut', () => {
  it('streamed six characters at a time, the cuts only ever get added', () => {
    for (const full of [scriptModelThought(120), proseThought(120)]) {
      const chunker = createThinkingChunker()
      let prevCuts: number[] = []
      let prevPieces: string[] = []
      for (let k = 6; k <= full.length; k += 6) {
        const text = full.slice(0, k)
        const out = chunker(text)
        expect(out.join('')).toBe(text)
        // Incremental and fresh scan agree.
        const cuts = thinkingChunkCuts(text).cuts
        expect(out).toEqual(thinkingChunks(text, cuts))
        // Every cut made before is still there, every finished piece the same.
        expect(cuts.slice(0, prevCuts.length)).toEqual(prevCuts)
        expect(out.slice(0, prevPieces.length - 1)).toEqual(prevPieces.slice(0, -1))
        prevCuts = cuts
        prevPieces = out
      }
      expect(prevCuts.length).toBeGreaterThan(5)
    }
  })

  it('a text that changed before the last cut is scanned again from the start', () => {
    const chunker = createThinkingChunker()
    const text = proseThought(100)
    chunker(text)
    const changed = 'Changed. ' + text
    expect(chunker(changed)).toEqual(thinkingChunks(changed, thinkingChunkCuts(changed).cuts))
  })
})
