/**
 * GH #255: the task words of nomic-embed go where the model that really
 * embeds is nomic. On Ollama that is the model name; on the LU Engine the
 * file its embeddings server runs, whatever name the caller passed. Without
 * a task, Document Chat sends its texts as before.
 *
 * Run: npx vitest run src/api/__tests__/rag-embed-task-prefix-255.test.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

let builtinActive = false
let embedRunning = false
let modelPath: string | null = null

vi.mock('../engine', () => ({
  isManagedBuiltinActive: () => builtinActive,
  embedBaseUrl: () => 'http://127.0.0.1:8128/v1',
  ensureBundledEmbedAlive: async () => null,
  bundledEmbedStatus: async () => ({ running: embedRunning, healthy: embedRunning, port: 8128, model_path: modelPath }),
}))

const localFetch = vi.fn()
vi.mock('../backend', () => ({
  localFetch: (...args: unknown[]) => localFetch(...args),
  ollamaUrl: (path: string) => `http://localhost:11434/api${path}`,
}))

import { generateEmbeddings } from '../rag'

function sentInput(): unknown {
  const [, opts] = localFetch.mock.calls[0] as [string, RequestInit]
  return JSON.parse(String(opts.body)).input
}

beforeEach(() => {
  localFetch.mockReset()
  builtinActive = false
  embedRunning = false
  modelPath = null
})

describe('task words on the wire', () => {
  it('Ollama with nomic-embed-text: query and document get theirs', async () => {
    localFetch.mockImplementation(async () => new Response(JSON.stringify({ embeddings: [[1]] })))
    await generateEmbeddings(['what does Mara drink'], 'nomic-embed-text', { task: 'query' })
    expect(sentInput()).toEqual(['search_query: what does Mara drink'])
    localFetch.mockClear()
    await generateEmbeddings(['Mara drinks tea'], 'nomic-embed-text:latest', { task: 'document' })
    expect(sentInput()).toEqual(['search_document: Mara drinks tea'])
  })

  it('Ollama with another model, or no task: the text as it is', async () => {
    localFetch.mockImplementation(async () => new Response(JSON.stringify({ embeddings: [[1]] })))
    await generateEmbeddings(['q'], 'mxbai-embed-large', { task: 'query' })
    expect(sentInput()).toEqual(['q'])
    localFetch.mockClear()
    await generateEmbeddings(['chunk'], 'nomic-embed-text')
    expect(sentInput()).toEqual(['chunk'])
  })

  it('LU Engine: the server file decides, not the name passed', async () => {
    builtinActive = true
    embedRunning = true
    modelPath = '/models/nomic-embed-text-v1.5.Q4_K_M.gguf'
    localFetch.mockImplementation(async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1] }] })))
    await generateEmbeddings(['q'], 'bge-m3', { task: 'query' })
    expect(sentInput()).toEqual(['search_query: q'])

    localFetch.mockClear()
    modelPath = '/models/bge-m3-Q8_0.gguf'
    await generateEmbeddings(['q'], 'nomic-embed-text', { task: 'query' })
    expect(sentInput()).toEqual(['q'])
  })
})
