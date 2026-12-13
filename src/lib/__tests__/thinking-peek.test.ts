import { describe, it, expect } from 'vitest'
import { thinkingPeekText, THINKING_PEEK_MAX_CHARS } from '../thinking-peek'

describe('thinkingPeekText', () => {
  it('returns short text untouched', () => {
    expect(thinkingPeekText('')).toBe('')
    expect(thinkingPeekText('Checking config.py')).toBe('Checking config.py')
    const exact = 'a'.repeat(THINKING_PEEK_MAX_CHARS)
    expect(thinkingPeekText(exact)).toBe(exact)
  })

  it('bounds long multi-line reasoning to the newest tail on a clean line boundary', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i}: analyzing module state`)
    const full = lines.join('\n')
    const peek = thinkingPeekText(full)

    expect(peek.length).toBeLessThanOrEqual(THINKING_PEEK_MAX_CHARS)
    expect(peek.length).toBeGreaterThan(THINKING_PEEK_MAX_CHARS / 2)
    expect(peek.endsWith(lines[199])).toBe(true)
    expect(peek).not.toContain('line 0:')
    // Starts cleanly at the beginning of a line (not mid-word).
    expect(peek.startsWith('line ')).toBe(true)
  })

  it('retains a substantial tail even when there is a single long line without newlines', () => {
    const words = Array.from({ length: 400 }, (_, i) => `token${i}`).join(' ')
    const peek = thinkingPeekText(words)

    expect(peek.length).toBeLessThanOrEqual(THINKING_PEEK_MAX_CHARS)
    expect(peek.length).toBeGreaterThan(THINKING_PEEK_MAX_CHARS - 80)
    expect(peek.endsWith('token399')).toBe(true)
    expect(peek.startsWith('token')).toBe(true)
  })

  it('does not split a UTF-16 surrogate pair when slicing an unbroken string', () => {
    // Build a string of 4-byte emoji (2 UTF-16 code units each) with an odd prefix
    // so `length - maxChars` lands directly on a low surrogate.
    const text = 'x' + '😀'.repeat(THINKING_PEEK_MAX_CHARS)
    const peek = thinkingPeekText(text)
    expect(peek.length).toBeLessThanOrEqual(THINKING_PEEK_MAX_CHARS)
    const firstCode = peek.charCodeAt(0)
    expect(firstCode < 0xdc00 || firstCode > 0xdfff).toBe(true)
  })
})
