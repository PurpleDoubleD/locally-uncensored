import { describe, it, expect } from 'vitest'
import { plainHistoryTurns, isTextToolCallOnly } from '../plain-history'

const call = { id: 'c1', function: { name: 'web_research', arguments: { query: 'x' } } }
const TEXT_CALL = '<tool_call>\n<function=web_search>\n<parameter=query>\nx\n</parameter>\n</function>\n</tool_call>'

describe('plainHistoryTurns', () => {
  it('keeps a call with empty text when its result follows', () => {
    const turns = [
      { role: 'user' as const, content: 'q' },
      { role: 'assistant' as const, content: '', tool_calls: [call] },
      { role: 'tool' as const, content: 'result' },
      { role: 'assistant' as const, content: 'answer' },
    ]
    expect(plainHistoryTurns(turns).map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
  })

  it('drops a call nobody answered (a run cut off in between)', () => {
    const turns = [
      { role: 'user' as const, content: 'q' },
      { role: 'assistant' as const, content: '', tool_calls: [call] },
      { role: 'assistant' as const, content: 'answer' },
    ]
    expect(plainHistoryTurns(turns).map((m) => m.content)).toEqual(['q', 'answer'])
  })

  it('drops system turns, empty turns and an answer that was only a text call', () => {
    const turns = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'q' },
      { role: 'assistant' as const, content: '   ' },
      { role: 'user' as const, content: 'again' },
      { role: 'assistant' as const, content: TEXT_CALL },
    ]
    expect(plainHistoryTurns(turns).map((m) => m.content)).toEqual(['q', 'again'])
  })

  it('Gegenprobe: an answer with prose next to a call stays, and so does a user who pastes a call', () => {
    const turns = [
      { role: 'user' as const, content: TEXT_CALL },
      { role: 'assistant' as const, content: `Sure.\n${TEXT_CALL}` },
    ]
    expect(plainHistoryTurns(turns)).toHaveLength(2)
  })
})

describe('isTextToolCallOnly', () => {
  it('a whole call and a call still open are calls only', () => {
    expect(isTextToolCallOnly(TEXT_CALL)).toBe(true)
    expect(isTextToolCallOnly(TEXT_CALL.slice(0, 30))).toBe(true)
  })
  it('Gegenprobe: prose, empty text and prose mentioning a function are not', () => {
    expect(isTextToolCallOnly('Hello there')).toBe(false)
    expect(isTextToolCallOnly('')).toBe(false)
    expect(isTextToolCallOnly('write <function=x> in the template')).toBe(false)
  })
})
