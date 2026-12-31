/**
 * GH #494: a long stretch cut into parts, and the record found behind
 * reasoning that carries no marks.
 *
 * Run: npx vitest run src/lib/__tests__/compact-parts-494.test.ts
 */
import { describe, expect, it } from 'vitest'
import { splitTurns, transcriptLength } from '../compact-parts'
import { parseCompactSummary, recordInAnswer, SECTIONS } from '../compact-summary'

const turns = (n: number, chars: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `#${i} ${'word '.repeat(chars / 5)}` }))
const text = (parts: Array<Array<{ content: string }>>) => parts.flat().map((t) => t.content).join('')

describe('splitTurns', () => {
  it('a stretch that fits is one part, untouched', () => {
    const t = turns(5, 100)
    expect(splitTurns(t, 10_000, 8)).toEqual([t])
  })

  it.each([[40, 1500, 12_000], [3, 50_000, 12_000], [200, 300, 9_000]])('%i turns of %i characters: nothing lost, every part fits', (n, chars, max) => {
    const t = turns(n, chars)
    const parts = splitTurns(t, max, 100)
    expect(parts.length).toBeGreaterThan(1)
    expect(text(parts)).toBe(text([t]))
    for (const p of parts) expect(transcriptLength(p)).toBeLessThanOrEqual(max)
  })

  it('never more parts than allowed, and still nothing lost', () => {
    const t = turns(100, 2000)
    const parts = splitTurns(t, 5000, 4)
    expect(parts.length).toBeLessThanOrEqual(4)
    expect(text(parts)).toBe(text([t]))
  })

  it('a turn that goes on in the next part says so', () => {
    const parts = splitTurns([{ role: 'user', content: 'x'.repeat(30_000) }], 12_000, 8)
    expect(parts[1][0].role).toBe('user (continued)')
  })

  it('does not cut a character in two', () => {
    const parts = splitTurns([{ role: 'user', content: '😀'.repeat(9000) }], 6000, 8)
    for (const p of parts.flat()) expect(p.content).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/)
  })
})

const record = (word: string) => SECTIONS.map((s) => `${s.heading}\n${word}`).join('\n\n')
const musing = 'Okay, so I need to write a record of all this. '.repeat(20)

describe('recordInAnswer', () => {
  it('a plain record stays as it is', () => {
    expect(recordInAnswer(record('kept'))).toBe(record('kept'))
    expect(recordInAnswer(record('kept'), true)).toBe(record('kept'))
  })

  it('takes the record behind the reasoning, not the draft inside it', () => {
    const out = parseCompactSummary(recordInAnswer(`${musing}\n${record('draft')}\n\n${musing}\n\n${record('kept')}`))
    expect(out.task).toBe('kept')
    expect(out.rest).toBe('')
  })

  it('a request of the person that has the word TASK on a line of its own is no new start', () => {
    const quoted = record('kept').replace('USER REQUESTS\nkept', 'USER REQUESTS\n"fill in\nTASK\nfirst"')
    expect(recordInAnswer(quoted)).toBe(quoted)
  })

  it('leaves a record in a code fence to the parser', () => {
    const fenced = `Here it is:\n\`\`\`\n${record('kept')}\n\`\`\``
    expect(parseCompactSummary(recordInAnswer(fenced)).task).toBe('kept')
  })

  it('cut off after a draft: there is no record yet', () => {
    expect(recordInAnswer(`${musing}\n${record('draft')}\n${musing}`, true)).toBe('')
    expect(recordInAnswer(`${musing}\n${record('draft')}\n${musing}\nTASK\nkept\n\nUSER REQUESTS\nke`, true)).toBe('')
  })

  it('an answer without the headings comes back whole', () => {
    expect(recordInAnswer(musing)).toBe(musing)
  })
})
