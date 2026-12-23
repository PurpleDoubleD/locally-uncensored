/**
 * GH #255, the three points the reporter still listed after 3.1.3:
 *  a) nomic-embed gets its task words: a memory is embedded as
 *     "search_document: ...", the question as "search_query: ...".
 *  b) the embedding model for memories can be chosen in Memory settings,
 *     and a change embeds every memory again with it.
 *  c) several memories move into one project at once.
 *
 * Run: npx vitest run src/stores/__tests__/memory-embed-model-and-move-255.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const world = vi.hoisted(() => ({
  vectors: new Map<string, { model: string; dim: number; vector: number[]; contentHash: string; format?: number }>(),
}))

vi.mock('../../lib/memoryEmbedDB', () => ({
  saveVector: async (id: string, rec: never, isCurrent?: () => boolean) => {
    if (isCurrent && !isCurrent()) return
    world.vectors.set(id, rec)
  },
  loadVectors: async (ids: string[]) => new Map(ids.flatMap((id) => (world.vectors.has(id) ? [[id, world.vectors.get(id)!]] : []))),
  deleteVector: async (id: string) => { world.vectors.delete(id) },
  clearAll: async () => { world.vectors.clear() },
  exportAll: async () => ({}),
  importAll: async () => 0,
  memoryVectorsRevision: () => 0,
}))

import { useMemoryStore, __setMemoryEmbedFn, __resetVectorRefresh } from '../memoryStore'
import { withTaskPrefix, usesNomicPrefixes } from '../../lib/embed-task-prefix'
import { memoryEmbedModel, MEMORY_VECTOR_FORMAT } from '../../lib/memory-embed'
import { CATALOG } from '../../lib/settings-catalog'
import { readEntry, writeEntry } from '../../lib/settings-stores'
import type { MemoryFile } from '../../types/agent-mode'

const SETTINGS = { autoExtractEnabled: false, autoExtractInAllModes: false, maxMemoriesInPrompt: 10, maxMemoryChars: 3000 }

function mem(id: string, extra: Partial<MemoryFile> = {}): MemoryFile {
  return {
    id, type: 'user', title: id, description: '', content: `Fact ${id}`, tags: [],
    source: 'manual', createdAt: 1000, updatedAt: 1000, ...extra,
  }
}

type Call = { texts: string[]; task: string; model: string }
let calls: Call[] = []

/** Waits until the background embedding settled. */
async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0))
}

beforeEach(() => {
  calls = []
  world.vectors.clear()
  __resetVectorRefresh()
  __setMemoryEmbedFn(async (texts, task, model) => {
    calls.push({ texts, task, model })
    return texts.map(() => [1, 0, 0])
  })
  useMemoryStore.setState({ entries: [], forgotten: [], pinnedMemoryIds: [], lastInjection: {}, activeMemoryOwner: null, settings: { ...SETTINGS } })
})
afterEach(() => __setMemoryEmbedFn())

describe('a) the task words of nomic-embed', () => {
  it('nomic models get them, other models do not, and none is doubled', () => {
    for (const name of ['nomic-embed-text', 'nomic-embed-text:latest', 'nomic-embed-text-v2-moe', '/m/nomic-embed-text-v1.5.Q4_K_M.gguf']) {
      expect(usesNomicPrefixes(name)).toBe(true)
    }
    expect(withTaskPrefix(['Mara drinks tea'], 'document', 'nomic-embed-text')).toEqual(['search_document: Mara drinks tea'])
    expect(withTaskPrefix(['what does Mara drink'], 'query', 'nomic-embed-text')).toEqual(['search_query: what does Mara drink'])
    expect(withTaskPrefix(['search_query: x'], 'query', 'nomic-embed-text')).toEqual(['search_query: x'])
    expect(withTaskPrefix(['x'], 'query', 'mxbai-embed-large')).toEqual(['x'])
    expect(withTaskPrefix(['x'], undefined, 'nomic-embed-text')).toEqual(['x'])
  })

  it('a memory is embedded as a document, the question as a query', async () => {
    useMemoryStore.getState().addMemory({ type: 'user', title: 'Drink', description: '', content: 'Mara drinks tea', tags: [], source: 'manual' })
    await settle()
    expect(calls).toEqual([{ texts: ['Drink\nMara drinks tea'], task: 'document', model: 'nomic-embed-text' }])
    const [stored] = [...world.vectors.values()]
    expect(stored).toMatchObject({ model: 'nomic-embed-text', format: MEMORY_VECTOR_FORMAT })

    calls = []
    await useMemoryStore.getState().getMemoryContextAsync('what does Mara drink', 8192)
    expect(calls).toEqual([{ texts: ['what does Mara drink'], task: 'query', model: 'nomic-embed-text' }])
  })

  it('a vector from before the task words is embedded again', async () => {
    useMemoryStore.setState({ entries: [mem('old')] })
    world.vectors.set('old', { model: 'nomic-embed-text', dim: 3, vector: [1, 0, 0], contentHash: 'x' })
    // Right hash, old format: still embedded again.
    await useMemoryStore.getState().ensureMemoryEmbeddings()
    expect(calls.map((c) => c.task)).toEqual(['document'])
    expect(world.vectors.get('old')?.format).toBe(MEMORY_VECTOR_FORMAT)
  })

  it('retrieval that meets an old vector refreshes them in the background, once', async () => {
    useMemoryStore.setState({ entries: [mem('old', { content: 'Mara drinks tea' })] })
    world.vectors.set('old', { model: 'nomic-embed-text', dim: 3, vector: [1, 0, 0], contentHash: 'x' })
    await useMemoryStore.getState().getMemoryContextAsync('what does Mara drink', 8192)
    await settle()
    expect(world.vectors.get('old')?.format).toBe(MEMORY_VECTOR_FORMAT)
  })
})

describe('b) the embedding model is chosen in Memory settings', () => {
  it('blank means nomic-embed-text, as before', () => {
    expect(memoryEmbedModel(undefined)).toBe('nomic-embed-text')
    expect(memoryEmbedModel({ embeddingModel: '  ' })).toBe('nomic-embed-text')
    expect(memoryEmbedModel({ embeddingModel: 'bge-m3' })).toBe('bge-m3')
  })

  it('a change embeds every memory again with the new model, and questions use it', async () => {
    useMemoryStore.setState({ entries: [mem('a'), mem('b'), mem('s', { sensitive: true })] })
    await useMemoryStore.getState().ensureMemoryEmbeddings()
    expect(calls.every((c) => c.model === 'nomic-embed-text')).toBe(true)

    calls = []
    useMemoryStore.getState().updateMemorySettings({ embeddingModel: 'bge-m3' })
    await settle()
    expect(calls.map((c) => c.model)).toEqual(['bge-m3', 'bge-m3'])
    expect(world.vectors.get('a')?.model).toBe('bge-m3')
    expect(world.vectors.has('s')).toBe(false)

    calls = []
    await useMemoryStore.getState().getMemoryContextAsync('fact', 8192)
    expect(calls[0]).toMatchObject({ task: 'query', model: 'bge-m3' })
  })

  it('a vector of another model is not compared with the question', async () => {
    useMemoryStore.setState({ entries: [mem('a', { content: 'Mara drinks tea' })], settings: { ...SETTINGS, embeddingModel: 'bge-m3' } })
    // Same length, other model: a cosine here would be noise.
    world.vectors.set('a', { model: 'nomic-embed-text', dim: 3, vector: [1, 0, 0], contentHash: 'x', format: MEMORY_VECTOR_FORMAT })
    const out = await useMemoryStore.getState().getMemoryContextAsync('zebra crossing', 8192)
    // Without a comparable vector the keyword path decides: no shared word, nothing sent.
    expect(out.text).toBe('')
  })

  it('the model can name and change it, like every memory setting', () => {
    const entry = CATALOG.find((e) => e.key === 'memory.embeddingModel')
    expect(entry).toBeDefined()
    expect(readEntry(entry!)).toBe('')
    writeEntry(entry!, 'bge-m3')
    expect(useMemoryStore.getState().settings.embeddingModel).toBe('bge-m3')
  })
})

describe('c) several memories into one project at once', () => {
  it('moves the chosen ones and leaves the rest', () => {
    useMemoryStore.setState({ entries: [mem('d1'), mem('d2'), mem('d3'), mem('other')] })
    const moved = useMemoryStore.getState().moveMemoriesToProject(['d1', 'd2', 'd3'], '  story  ')
    expect(moved).toBe(3)
    const byId = Object.fromEntries(useMemoryStore.getState().entries.map((e) => [e.id, e.scope]))
    expect(byId).toEqual({ d1: 'story', d2: 'story', d3: 'story', other: undefined })
  })

  it('blank moves them back to all chats', () => {
    useMemoryStore.setState({ entries: [mem('d1', { scope: 'story' }), mem('d2', { scope: 'story' })] })
    expect(useMemoryStore.getState().moveMemoriesToProject(['d1', 'd2'], '')).toBe(2)
    expect(useMemoryStore.getState().entries.every((e) => e.scope === undefined)).toBe(true)
  })

  it('outdated ones and word for word copies stay where they are', () => {
    useMemoryStore.setState({ entries: [
      mem('stale', { stale: true }),
      mem('twinA', { content: 'Same day', scope: 'a' }),
      mem('twinB', { content: 'Same day', scope: 'b' }),
      mem('there', { content: 'Already', scope: 'story' }),
      mem('copy', { content: 'Already' }),
    ] })
    const moved = useMemoryStore.getState().moveMemoriesToProject(['stale', 'twinA', 'twinB', 'copy'], 'story')
    expect(moved).toBe(1)
    const byId = Object.fromEntries(useMemoryStore.getState().entries.map((e) => [e.id, e.scope]))
    expect(byId).toEqual({ stale: undefined, twinA: 'story', twinB: 'b', there: 'story', copy: undefined })
  })

  it('a moved memory reaches only chats of its new project', async () => {
    useMemoryStore.setState({ entries: [mem('d1', { title: 'Umbrella', content: 'Mina forgot the red umbrella' })] })
    useMemoryStore.getState().moveMemoriesToProject(['d1'], 'story')
    expect(useMemoryStore.getState().getMemoriesForPrompt('umbrella', 8192, { scope: 'story' })).toContain('red umbrella')
    expect(useMemoryStore.getState().getMemoriesForPrompt('umbrella', 8192, { scope: 'work' })).not.toContain('red umbrella')
  })
})
