/**
 * GitHub #378: `user/repo`, copied from a Hugging Face page, went into the
 * model search as words with " gguf" behind it. A GGUF repo whose name does
 * not say GGUF was then never found, although it was named exactly.
 *
 * Run: npx vitest run src/api/__tests__/a-bare-hf-repo-name-finds-its-repo-378.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const fetchExternal = vi.fn<(url: string) => Promise<string>>()
vi.mock('../backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../backend')>()),
  isTauri: () => true,
  fetchExternal: (url: string) => fetchExternal(url),
}))

import { HfSearchError, searchHuggingFaceModels } from '../discover'
import { parseHfRepoName } from '../../lib/hf-to-provider'

const file = (path: string, size = 1) => ({ type: 'file', path, size })
const searchedFor = (call: number) => new URL(fetchExternal.mock.calls[call][0]).searchParams.get('search')

beforeEach(() => { fetchExternal.mockReset() })

describe('parseHfRepoName', () => {
  it.each(['meta-models/Muse-Glimmer-1.5-30B', ' someone/Foo.v2-GGUF ', 'someone/foo_bar'])('%s is a repo name', (text) => {
    expect(parseHfRepoName(text)?.id).toBe(text.trim())
  })

  it.each(['qwen', 'qwen 3/4 bit', 'a/b/c', '/repo', 'user/', 'datasets/data', 'https://example.com/a', ''])('Gegenprobe: "%s" is none', (text) => {
    expect(parseHfRepoName(text)).toBeNull()
  })
})

describe('the search with a bare repo name', () => {
  it('a GGUF repo without GGUF in its name is found by its name', async () => {
    fetchExternal.mockResolvedValue(JSON.stringify([file('README.md'), file('Foo-30B-Q4_K_M.gguf', 20)]))
    const hits = await searchHuggingFaceModels('someone/Foo-30B-Aggressive')
    expect(fetchExternal.mock.calls[0][0]).toBe('https://huggingface.co/api/models/someone/Foo-30B-Aggressive/tree/main?recursive=true')
    expect(hits.map((h) => h.description)).toEqual(['someone/Foo-30B-Aggressive'])
    expect(hits[0].filename).toBe('Foo-30B-Q4_K_M.gguf')
  })

  it('THE REPORT: a repo without a GGUF file lists the GGUF copies of it', async () => {
    fetchExternal
      .mockResolvedValueOnce(JSON.stringify([file('model-00001-of-00012.safetensors')]))
      .mockResolvedValueOnce(JSON.stringify([{ id: 'meta-models/Muse-Glimmer-1.5-30B-GGUF', downloads: 9 }]))
    const hits = await searchHuggingFaceModels('meta-models/Muse-Glimmer-1.5-30B')
    expect(searchedFor(1)).toBe('meta-models/Muse-Glimmer-1.5-30B')
    expect(hits.map((h) => h.description)).toEqual(['meta-models/Muse-Glimmer-1.5-30B-GGUF'])
  })

  it('without a GGUF file and without a copy, it says why', async () => {
    fetchExternal
      .mockResolvedValueOnce(JSON.stringify([file('config.json')]))
      .mockResolvedValueOnce('[]')
    const err = await searchHuggingFaceModels('someone/Foo').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HfSearchError)
    expect((err as HfSearchError).kind).toBe('no-gguf')
  })

  it('a file list that cannot be read: the name is searched as it is', async () => {
    fetchExternal
      .mockRejectedValueOnce(new Error('HTTP 401'))
      .mockResolvedValueOnce(JSON.stringify([{ id: 'someone/Foo' }]))
    const hits = await searchHuggingFaceModels('someone/Foo')
    expect(searchedFor(1)).toBe('someone/Foo')
    expect(hits).toHaveLength(1)
  })
})
