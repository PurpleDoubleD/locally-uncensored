/**
 * GH #255: Auto-extract never rewrites the user's own words.
 *
 * Runs the real extraction (`extractMemoriesFromPair`) against the real memory
 * store. Only the model and the vectors are stand-ins: the new fact lands in
 * the merge band and the model answers UPDATE for the stored memory, the way
 * it did in the report.
 *
 * Until 4.0.0 a memory the extractor had written and the user then rewrote by
 * hand still counted as the extractor's, so the next UPDATE replaced the
 * user's text.
 *
 * Run: npx vitest run src/hooks/__tests__/memory-own-words-survive-extraction-255.test.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const chatStream = vi.fn()

vi.mock('../../stores/modelStore', () => ({
  useModelStore: { getState: () => ({ activeModel: 'qwen3:8b', models: [{ name: 'qwen3:8b', type: 'text' }] }) },
}))
vi.mock('../../stores/providerStore', () => ({
  useProviderStore: { getState: () => ({ providers: { openai: { enabled: true, isLocal: true }, anthropic: { enabled: false } } }) },
}))
vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ settings: { memoryCloudOptIn: false, contextWindowOverride: 0 } }) },
}))
vi.mock('../../api/providers', () => ({
  getProviderForModel: (name: string) => ({ provider: { chatStream }, modelId: name }),
  getProviderIdFromModel: () => 'ollama',
}))
vi.mock('../../api/rag', () => ({
  generateEmbeddings: vi.fn(async (texts: string[]) => texts.map(() => [1, 0])),
  cosineSimilarity: () => 0.8,
}))
vi.mock('../../lib/memoryEmbedDB', async (orig) => ({
  ...(await orig<typeof import('../../lib/memoryEmbedDB')>()),
  loadVectors: async (ids: string[]) => new Map(ids.map((id) => [id, { model: 'nomic-embed-text', dim: 2, vector: [1, 0], format: 2, contentHash: '' }])),
}))

const { extractMemoriesFromPair } = await import('../useMemory')
const { useMemoryStore, __setMemoryEmbedFn } = await import('../../stores/memoryStore')

const DAY = '2024年11月21日 木曜日。' + '朝は雨で、二人は駅前の喫茶店で待ち合わせた。'.repeat(52) + '夜、ミナは赤い傘を公園のベンチに忘れた。'
const MERGED = 'Mina and Yuu met at a cafe on Nov 21.'
const fact = { type: 'user', title: 'Nov 21', description: '', content: 'Mina met Yuu at a cafe.', tags: [] }
let resolutions = 0

beforeEach(() => {
  resolutions = 0
  __setMemoryEmbedFn(async (texts: string[]) => texts.map(() => []))
  useMemoryStore.setState({ entries: [], forgotten: [], pinnedMemoryIds: [], activeMemoryOwner: null })
  useMemoryStore.getState().updateMemorySettings({ autoExtractEnabled: true, autoExtractInAllModes: true })
  chatStream.mockReset()
  chatStream.mockImplementation((_model: string, messages: Array<{ content: string }>) => (async function* () {
    if (messages[0].content.includes('memory reconciliation system')) {
      resolutions++
      const targetId = useMemoryStore.getState().entries[0].id
      yield { content: JSON.stringify({ action: 'UPDATE', targetId, mergedContent: MERGED }), done: true }
    } else {
      yield { content: JSON.stringify({ shouldSave: true, memories: [fact] }), done: true }
    }
  })())
})

/** The extractor runs every third turn; three turns hold exactly one run. */
async function threeTurns() {
  for (let i = 0; i < 3; i++) await extractMemoriesFromPair('what happened on Nov 21?', 'x'.repeat(200), 'conv-1', {})
}
const store = () => useMemoryStore.getState()
const autoMemory = () => store().addMemory({ type: 'user', title: '11/21', description: '', content: 'Mina was at a cafe.', tags: [], source: 'conv-0', sourceKind: 'chat' }, { auto: true })

describe('Auto-extract and the words of the user', () => {
  it('control: a memory only the extractor wrote is updated, its old text is kept as outdated', async () => {
    const id = autoMemory()
    await threeTurns()
    expect(resolutions).toBe(1)
    expect(store().entries.find((e) => e.id === id)?.content).toBe(MERGED)
    expect(store().entries.find((e) => e.supersededBy === id)?.content).toBe('Mina was at a cafe.')
  })

  it('a hand-written memory keeps its text', async () => {
    store().addMemory({ type: 'user', title: '11/21', description: '', content: DAY, tags: [], source: 'manual' })
    await threeTurns()
    expect(resolutions).toBe(1)
    expect(store().entries.map((e) => e.content)).toEqual([DAY])
  })

  it('an extracted memory the user rewrote by hand keeps the text of the user', async () => {
    const id = autoMemory()
    store().updateMemory(id, { title: '11/21', content: DAY })
    await threeTurns()
    expect(resolutions).toBe(1)
    expect(store().entries.map((e) => e.content)).toEqual([DAY])
  })

  it('a change that leaves the text alone does not make it hand-written', async () => {
    const id = autoMemory()
    store().updateMemory(id, { title: 'Cafe', content: 'Mina was at a cafe.' })
    await threeTurns()
    expect(store().entries.find((e) => e.id === id)?.content).toBe(MERGED)
  })

  it('a rewrite by the memory tool of the agent is not the words of the user', async () => {
    const id = autoMemory()
    store().updateMemory(id, { content: 'Mina was at a cafe in Sendai.' }, { auto: true })
    await threeTurns()
    expect(store().entries.find((e) => e.id === id)?.content).toBe(MERGED)
  })
})
