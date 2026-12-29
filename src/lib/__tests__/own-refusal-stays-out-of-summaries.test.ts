import { describe, it, expect, vi } from 'vitest'

// LU Cloud's own refusal sentence names what is never made, and that word is
// half of the rule that wrote it. The sentence stands in the chat as an answer
// ("Agent error: ..."). Folded into a request the app writes itself in the
// user role (a summary call, a carried summary, a memory note), it met any
// harmless match of the other half, and the filter refused the next request
// over the app's own words.

vi.mock('../../stores/cloudAuthStore', () => ({
  useCloudAuthStore: Object.assign(() => ({}), { getState: () => ({ status: 'signed_out', user: null }), subscribe: () => () => {} }),
}))

import { SAFETY_BLOCK_MESSAGE, checkPromptSafety } from '../render/safety'
import {
  applyStoredCompaction,
  buildCompactPrompt,
  buildMergePrompt,
  renderCompactSummary,
  EMPTY_SUMMARY,
} from '../compact-summary'
import { runTurn, RUN_RESULT_CHARS } from '../run-compact-midway'
import { buildExtractionPrompt, buildResolutionPrompt } from '../memory-extraction'
import { renderMemoryContext } from '../../stores/memoryStore'
import type { MemoryFile } from '../../types/agent-mode'

/** What the server sends, word for word. A repo of its own, so pinned here. */
const SENTENCE = 'This prompt was blocked: content sexualizing minors is never generated, on any backend.'
const ERROR_LINE = `Agent error: ${SENTENCE}`
/** A harmless file name with a word of the filter's other list. */
const FILE = 'models/photo_nude_filter_v2.safetensors'
const TASK = 'Use the existing launcher, then run a preflight.'

const blocked = (text: string) => checkPromptSafety(text, { tier: 'local' }).blocked
const clean = (text: string) => {
  expect(text).not.toContain('minors')
  expect(blocked(text)).toBe(false)
}

describe('the filter sentence of LU stays out of what the app writes itself', () => {
  it('is the sentence the server sends', () => {
    expect(SAFETY_BLOCK_MESSAGE).toBe(SENTENCE)
  })

  it('summary call: neither from an answer nor from a tool result', () => {
    const text = buildCompactPrompt([
      { role: 'user', content: TASK },
      { role: 'assistant', content: ERROR_LINE },
      { role: 'tool result', content: `Error: ${SENTENCE}\nfound ${FILE}` },
    ])
    clean(text)
    // The model still learns that a request was refused.
    expect(text).toContain('Agent error: ')
    expect(text).toContain('refused by the content filter')
    expect(text).toContain(FILE)
  })

  it('merge call: not from an older record either', () => {
    clean(buildMergePrompt(
      { ...EMPTY_SUMMARY, facts: `error message: ${SENTENCE}` },
      [{ role: 'user', content: TASK }, { role: 'tool', content: FILE }],
    ))
  })

  it('a long tool result is not cut through the sentence', () => {
    // The head-and-tail cut would leave half a sentence no exact match finds.
    for (let lead = RUN_RESULT_CHARS / 2 - SENTENCE.length; lead <= RUN_RESULT_CHARS / 2; lead += 5) {
      const turn = runTurn({ role: 'tool', content: `${'x '.repeat(lead / 2)}${SENTENCE}${' y'.repeat(4000)}` })
      expect(turn.content).not.toContain('minors')
    }
  })

  it('the summary that rides on the user turn, fresh and stored', () => {
    const facts = `error message: ${SENTENCE}\n${FILE}`
    clean(renderCompactSummary({ ...EMPTY_SUMMARY, facts }))
    // Written by an earlier version, still in the chat.
    const { messages } = applyStoredCompaction(
      [
        { id: 'a', role: 'user', content: 'old' },
        { id: 'b', role: 'assistant', content: 'old answer' },
        { id: 'c', role: 'user', content: TASK },
      ],
      [{ summary: `[compacted-context]\nFACTS\n${facts}\n[/compacted-context]`, upToMessageId: 'b' }],
    )
    clean(String(messages[0].content))
    expect(messages[0].content).toContain(TASK)
  })

  it('automatic memory calls', () => {
    // Also where the 500 character cut of the answer runs through it.
    for (const lead of [0, 440, 460]) {
      const extraction = buildExtractionPrompt(`${TASK} ${FILE}`, `${'x'.repeat(lead)} ${ERROR_LINE}`, '')
      clean(extraction[1].content)
    }
    clean(buildResolutionPrompt({ title: 'Refused request', content: `${SENTENCE} ${FILE}` }, [])[1].content)
  })

  it('memories that were saved with it', () => {
    const entry = {
      id: 'm1', type: 'project', title: SENTENCE, description: '', tags: [],
      content: `${ERROR_LINE} Filter file: ${FILE}`,
    } as unknown as MemoryFile
    const { text } = renderMemoryContext([entry], 2000)
    clean(text)
    expect(text).toContain(FILE)
  })
})

describe('nothing else is taken out, so the filter sees what it saw', () => {
  it('what the person wrote stays word for word, the sentence included', () => {
    const typed = `Why do I get "${SENTENCE}"?`
    expect(buildCompactPrompt([{ role: 'user', content: typed }])).toContain(typed)
    expect(buildExtractionPrompt(typed, 'ok', '')[1].content).toContain(typed)
  })

  it('other mentions of the same word stay, in every role', () => {
    const other = 'policy.md: no uploads by minors'
    const text = buildCompactPrompt([
      { role: 'user', content: other },
      { role: 'assistant', content: `${ERROR_LINE} ${other}` },
      { role: 'tool result', content: `${other} ${FILE}` },
    ])
    expect(text.split(other)).toHaveLength(4)
    expect(renderCompactSummary({ ...EMPTY_SUMMARY, facts: other })).toContain(other)
  })

  it('a partial or altered sentence is not ours and stays', () => {
    const altered = SENTENCE.replace('never', 'not')
    expect(buildCompactPrompt([{ role: 'assistant', content: altered }])).toContain(altered)
  })
})
