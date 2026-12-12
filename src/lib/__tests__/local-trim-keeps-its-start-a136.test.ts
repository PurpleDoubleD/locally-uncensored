/**
 * A136 (Davids Meldung vom 11.12.2026): a local chat at its budget is trimmed
 * without the hysteresis (GH #201). It used to keep exactly what fit, counted
 * from the newest message, so the first message sent moved one turn further on
 * every send, the start of the prompt changed every time, and the engine read
 * the whole chat again. The cut now sits on fixed marks from the start: the
 * start holds for several sends, and every payload still fits.
 *
 * Lauf: npx vitest run src/lib/__tests__/local-trim-keeps-its-start-a136.test.ts
 */
import { describe, it, expect } from 'vitest'
import { compactMessagesWithCount, estimateMessageTokens } from '../context-compaction'

type M = { role: string; content: string }

const BUDGET = 8000

function chat(turns: number): M[] {
  const out: M[] = [{ role: 'system', content: 'You are helpful.' }]
  for (let i = 0; i < turns; i++) {
    out.push({ role: 'user', content: `Frage ${i}: ` + 'wort '.repeat(80) })
    out.push({ role: 'assistant', content: `Antwort ${i}: ` + 'satz '.repeat(220) })
  }
  return out
}

/** The first message after the system prompt and the pinned task. */
function firstKept(sent: M[]): string {
  const rest = sent.slice(1).filter((m) => !m.content.startsWith('Frage 0:'))
  return rest[0]?.content.slice(0, 14) ?? ''
}

describe('A136: a local chat at its budget keeps the start of its prompt', () => {
  it('the start moves only now and then, not on every send', () => {
    const starts: string[] = []
    for (let turns = 12; turns <= 40; turns++) {
      const r = compactMessagesWithCount(chat(turns) as never, BUDGET, { hysteresis: false, notice: 'chat' })
      if (r.dropped > 0) starts.push(firstKept(r.messages as unknown as M[]))
    }
    expect(starts.length).toBeGreaterThan(10)
    let moves = 0
    for (let i = 1; i < starts.length; i++) if (starts[i] !== starts[i - 1]) moves++
    // The old cut moved on every send: moves === starts.length - 1.
    expect(moves).toBeLessThan((starts.length - 1) / 2)
  })

  it('every payload still fits the budget', () => {
    for (let turns = 12; turns <= 40; turns++) {
      const r = compactMessagesWithCount(chat(turns) as never, BUDGET, { hysteresis: false, notice: 'chat' })
      expect(estimateMessageTokens(r.messages)).toBeLessThanOrEqual(BUDGET)
    }
  })
})
