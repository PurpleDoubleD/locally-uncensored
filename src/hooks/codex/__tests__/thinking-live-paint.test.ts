/**
 * GH #334 (Bug 1): useCodex coalesced live content updates per animation frame
 * (audit D1), while all three transport branches still called
 * `updateMessageThinking` directly on every streamed reasoning token.
 *
 * Run: npx vitest run src/hooks/codex/__tests__/thinking-live-paint.test.ts
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLivePaint } from '../live-paint'
import { useChatStore } from '../../../stores/chatStore'

const here = dirname(fileURLToPath(import.meta.url))
const codexSrc = readFileSync(resolve(here, '../../useCodex.ts'), 'utf8').replace(/\r\n/g, '\n')

describe('useCodex coalesces live thinking updates per animation frame (GH #334)', () => {
  it('routes thinking updates through a dedicated createLivePaint buffer settled with content', () => {
    expect(codexSrc).toContain('const liveThinkingPaint = createLivePaint(')
    expect(codexSrc).toContain('liveThinkingPaint.settle()')
    expect(codexSrc).toContain('const liveThinking = liveThinkingPaint.feed')
  })

  it('has no uncoalesced updateMessageThinking calls inside any transport stream callback', () => {
    // Extract the three-transport try block where live streaming happens.
    const start = codexSrc.indexOf('// The three transports, in one try for the context refusal below.')
    const end = codexSrc.indexOf('overflowRetries = 0', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const block = codexSrc.slice(start, end)

    // Exactly three final post-stream direct writes belong in the transport block
    // (one per branch: Ollama, OpenAI-compat, Hermes-XML). None of the live
    // streaming callbacks may call updateMessageThinking directly.
    const directCalls = block.match(/updateMessageThinking\(/g) ?? []
    expect(directCalls).toHaveLength(3)

    // Every transport settles queued animation frames BEFORE its final direct thinking write.
    for (const branchMarker of [
      'if (providerId === \'ollama\') {',
      '// ── Streaming path for OpenAI-compat',
      '// Hermes-XML fallback',
    ]) {
      const idx = block.indexOf(branchMarker)
      expect(idx, branchMarker).toBeGreaterThan(-1)
      const nextIdx = block.indexOf('updateMessageThinking(', idx)
      expect(nextIdx, branchMarker).toBeGreaterThan(idx)
      const settleIdx = block.lastIndexOf('settleLivePaint()', nextIdx)
      expect(settleIdx, `${branchMarker} settles before direct thinking write`).toBeGreaterThan(idx)
    }
  })

  it('settles queued live paint frames in catch(stepErr) even when a step throws without retry', () => {
    const catchStart = codexSrc.indexOf('} catch (stepErr) {')
    const throwIdx = codexSrc.indexOf('if (!overflow || next === null) throw stepErr', catchStart)
    expect(catchStart).toBeGreaterThan(-1)
    expect(throwIdx).toBeGreaterThan(catchStart)
    expect(codexSrc.slice(catchStart, throwIdx)).toContain('settleLivePaint()')
  })
})

describe('createLivePaint wired to useChatStore.updateMessageThinking', () => {
  let convId = ''
  const MSG = 'msg-thinking-coalesce'

  beforeEach(() => {
    useChatStore.setState({ conversations: [], activeConversationId: null })
    convId = useChatStore.getState().createConversation('m', '', 'codex')
    useChatStore.getState().addMessage(convId, {
      id: MSG, role: 'assistant', content: '', timestamp: Date.now(),
    })
  })

  it('coalesces rapid thinking tokens into a single store write per frame and cancels on settle()', () => {
    const queued: Array<() => void> = []
    let writes = 0
    let prefix = ''
    const lp = createLivePaint({
      suppress: () => false,
      prefix: () => prefix,
      paint: (text) => {
        writes++
        useChatStore.getState().updateMessageThinking(convId, MSG, text)
      },
      schedule: (cb) => { queued.push(cb) },
    })

    for (let i = 1; i <= 100; i++) lp.feed(`tok-${i}`)
    expect(queued).toHaveLength(1)
    expect(writes).toBe(0)

    queued.shift()!()
    expect(writes).toBe(1)
    const getThinking = () =>
      useChatStore.getState().conversations.find((c) => c.id === convId)
        ?.messages.find((m) => m.id === MSG)?.thinking
    expect(getThinking()).toBe('tok-100')

    // Stale queued frame must not overwrite the final settled value.
    prefix = 'earlier'
    lp.feed('stale-mid-stream')
    lp.settle()
    useChatStore.getState().updateMessageThinking(convId, MSG, 'final-settled')
    queued.shift()!()
    expect(getThinking()).toBe('final-settled')
  })
})
