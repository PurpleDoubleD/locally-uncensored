// @vitest-environment jsdom
/**
 * GH #205: recall in long chats had fixed numbers (4 pieces, 1200 characters
 * each, cut there, and the model Document Chat uses) and ran only after a
 * compaction. Asked for: the embedding model, chunk size and retrieval depth
 * in Settings, and discrete memories in a long chat that was never compacted.
 *
 *  - Depth, piece size and model are settings with the old values as default,
 *    and they reach the runner.
 *  - A long message is indexed in pieces, nothing after 1200 characters is lost.
 *  - In a chat without a compaction, what the send budget leaves out is a
 *    candidate; what goes out in full is not, and the new message never is.
 *
 * Run: npx vitest run src/lib/__tests__/chat-recall-settings-205.test.tsx
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const env = vi.hoisted(() => ({
  lane: 'ollama-local' as string,
  embedCalls: [] as Array<{ texts: string[]; model?: string }>,
}))
vi.mock('../../api/embed-availability', async (orig) => ({
  ...(await orig<typeof import('../../api/embed-availability')>()),
  embeddingLane: async () => ({ lane: env.lane, endpoint: null }),
}))
function vec(text: string): number[] {
  const t = text.toLowerCase()
  if (t.includes('boat') || t.includes('sail')) return [1, 0.1, 0]
  if (t.includes('cake') || t.includes('bake')) return [0, 1, 0.1]
  return [0.1, 0, 1]
}
vi.mock('../../api/rag', async (orig) => ({
  ...(await orig<typeof import('../../api/rag')>()),
  generateEmbeddings: async (texts: string[], model?: string) => { env.embedCalls.push({ texts, model }); return texts.map(vec) },
}))
vi.mock('../../hooks/useEmbedLane', () => ({
  useEmbedLane: () => ({ lane: env.lane, endpoint: null }),
}))
vi.mock('../../api/ollama', async (orig) => ({
  ...(await orig<typeof import('../../api/ollama')>()),
  listModels: async () => [{ name: 'mxbai-embed-large:latest' }, { name: 'qwen3:8b' }],
}))
vi.mock('../chatRecallDB', () => ({
  loadRecallVectors: async () => new Map(),
  saveRecallVectors: async () => {},
}))

import { piecesOf, recallCandidates, sentMessageIds, recallDepth, recallPieceChars, recallNoteChars, RECALL_NOTE_CAP } from '../chat-recall'
import { recallForTurn } from '../chat-recall-run'
import { ChatRecallToggle } from '../../components/settings/ChatRecallToggle'
import { useSettingsStore } from '../../stores/settingsStore'
import { DEFAULT_SETTINGS } from '../constants'
import { findEntry } from '../settings-catalog'

beforeEach(() => {
  env.lane = 'ollama-local'
  env.embedCalls = []
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS } })
})
afterEach(cleanup)

// A chat that was never compacted. The send budget kept only the last four.
const chat = [
  { id: 'u1', role: 'user', content: 'My boat is called Seagull and it has a red sail.' },
  { id: 'a1', role: 'assistant', content: 'A red sail on the Seagull, noted.' },
  { id: 'u2', role: 'user', content: 'Give me a cake recipe I can bake tonight.' },
  { id: 'a2', role: 'assistant', content: 'Bake a lemon cake: flour, sugar, eggs.' },
  { id: 'u3', role: 'user', content: 'What about the weather on Sunday?' },
  { id: 'a3', role: 'assistant', content: 'Sunny.' },
  { id: 'u4', role: 'user', content: 'What colour was the sail of my boat again?' },
  { id: 'a4', role: 'assistant', content: '' },
]
const payload = [
  { role: 'system', content: 'You are helpful.' },
  { role: 'user', content: '[Ana] Give me a cake recipe I can bake tonight.' },
  { role: 'assistant', content: 'Bake a lemon cake: flour, sugar, eggs.' },
  { role: 'user', content: 'What about the weather on Sunday?' },
  { role: 'assistant', content: 'Sunny.' },
  { role: 'user', content: 'What colour was the sail of my boat again?' },
]

describe('the defaults are the numbers recall had', () => {
  it('depth 4, pieces of 1200, the model of Document Chat', () => {
    expect(DEFAULT_SETTINGS.chatRecallDepth).toBe(4)
    expect(DEFAULT_SETTINGS.chatRecallPieceChars).toBe(1200)
    expect(DEFAULT_SETTINGS.chatRecallEmbeddingModel).toBe('')
    expect(recallDepth(undefined)).toBe(4)
    expect(recallPieceChars(undefined)).toBe(1200)
    expect(recallNoteChars(4, 1200)).toBe(4000)
    expect(recallNoteChars(8, 1200)).toBe(8000)
    expect(recallNoteChars(12, 2400)).toBe(RECALL_NOTE_CAP)
    // Odd stored values fall back instead of running wild.
    expect(recallDepth(500)).toBe(4)
    expect(recallPieceChars(5)).toBe(1200)
  })

  it('the chat can set them, only to offered values', () => {
    expect(findEntry('chatRecallDepth')!.parse('8')).toEqual({ ok: true, value: 8 })
    expect(findEntry('chatRecallDepth')!.parse('100').ok).toBe(false)
    expect(findEntry('chatRecallPieceChars')!.parse(2400)).toEqual({ ok: true, value: 2400 })
  })
})

describe('a long message is indexed in pieces', () => {
  it('nothing after the first piece is lost, and every piece names its speaker', () => {
    const text = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} about the red sail.`).join(' ')
    const pieces = piecesOf({ id: 'm', role: 'user', content: text }, 600)
    expect(pieces.length).toBeGreaterThan(1)
    for (const p of pieces) {
      expect(p.startsWith('user: ')).toBe(true)
      expect(p.length).toBeLessThanOrEqual(600 + 'user: '.length)
    }
    expect(pieces.map((p) => p.slice('user: '.length)).join(' ').replace(/\s+/g, ' ')).toBe(text)
  })

  it('pieces get their own ids, the first keeps the message id', () => {
    const long = { id: 'u1', role: 'user', content: 'boat '.repeat(400) }
    const ids = recallCandidates([long, { id: 'u2', role: 'user', content: 'and now?' }], [], { pieceChars: 600, sentIds: new Set(['u2']) }).map((c) => c.id)
    expect(ids[0]).toBe('u1')
    expect(ids.slice(1).every((id) => /^u1#\d+$/.test(id))).toBe(true)
  })
})

describe('recall without a compaction', () => {
  it('the payload says what went out: a tagged message counts, the left out ones do not', () => {
    const sent = sentMessageIds(chat, payload)
    expect([...sent].sort()).toEqual(['a2', 'a3', 'u2', 'u3', 'u4'])
  })

  it('what the budget left out is a candidate, the new message never', () => {
    const ids = recallCandidates(chat, undefined, { sentIds: sentMessageIds(chat, payload) }).map((c) => c.id)
    expect(ids).toEqual(['u1', 'a1'])
  })

  it('the runner brings the boat back in a chat that was never compacted', async () => {
    const note = await recallForTurn({
      conversationId: 'c1', messages: chat, compactions: undefined,
      query: 'What colour was the sail of my boat again?', embeddingModel: 'nomic-embed-text',
      sentIds: sentMessageIds(chat, payload),
    })
    expect(note).toContain('user: My boat is called Seagull')
    expect(note).not.toMatch(/cake/i)
  })

  it('depth and model reach the runner', async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ id: `b${i}`, role: 'user', content: `boat story ${i}` }))
    const note = await recallForTurn({
      conversationId: 'c2', messages: [...many, { id: 'q', role: 'user', content: 'boat?' }], compactions: undefined,
      query: 'boat?', embeddingModel: 'mxbai-embed-large', depth: 2, sentIds: new Set(['q']),
    })
    expect(note.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(2)
    expect(env.embedCalls[0].model).toBe('mxbai-embed-large')
  })
})

describe('Settings', () => {
  it('depth and piece size show while recall is on, and store what is picked', () => {
    useSettingsStore.getState().updateSettings({ chatRecall: true })
    render(<ChatRecallToggle />)
    fireEvent.change(screen.getByTestId('chat-recall-depth'), { target: { value: '8' } })
    fireEvent.change(screen.getByTestId('chat-recall-piece'), { target: { value: '600' } })
    expect(useSettingsStore.getState().settings.chatRecallDepth).toBe(8)
    expect(useSettingsStore.getState().settings.chatRecallPieceChars).toBe(600)
  })

  it('the model choice lists the embedding models of the Ollama here', async () => {
    useSettingsStore.getState().updateSettings({ chatRecall: true })
    render(<ChatRecallToggle />)
    const select = await screen.findByTestId('chat-recall-model') as HTMLSelectElement
    await screen.findByRole('option', { name: 'mxbai-embed-large:latest' })
    expect([...select.options].map((o) => o.textContent)).toEqual(['nomic-embed-text (as Document Chat)', 'mxbai-embed-large:latest'])
    fireEvent.change(select, { target: { value: 'mxbai-embed-large:latest' } })
    expect(useSettingsStore.getState().settings.chatRecallEmbeddingModel).toBe('mxbai-embed-large:latest')
  })

  it('on the LU Engine there is no model choice, it embeds with its own', () => {
    env.lane = 'bundled'
    useSettingsStore.getState().updateSettings({ chatRecall: true })
    render(<ChatRecallToggle />)
    expect(screen.getByTestId('chat-recall-depth')).toBeTruthy()
    expect(screen.queryByTestId('chat-recall-model')).toBeNull()
  })

  it('off: no options', () => {
    render(<ChatRecallToggle />)
    expect(screen.queryByTestId('chat-recall-options')).toBeNull()
  })
})

describe('wired into the chat turn', () => {
  const useChat = readFileSync(resolve(__dirname, '../../hooks/useChat.ts'), 'utf8')

  it('the plain chat passes the settings and what the dry run of the budget sends', () => {
    expect(useChat).toMatch(/embeddingModel: settings\.chatRecallEmbeddingModel\?\.trim\(\) \|\| useRAGStore\.getState\(\)\.embeddingModel/)
    expect(useChat).toMatch(/depth: settings\.chatRecallDepth,\s*pieceChars: settings\.chatRecallPieceChars,/)
    expect(useChat).toMatch(/sentIds: sentMessageIds\(convNow\.messages, applyChatSendBudget\(candidateWith\(turnContext\), budgetInput\)\.messages\)/)
  })
})
