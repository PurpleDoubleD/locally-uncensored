/**
 * A120 (Discussion #356): the plain Qwen 4 refused, so the user pasted the
 * Hugging Face link of an uncensored build into the model search. The whole
 * address went into the search words (plus " gguf") and the answer was "No
 * models found", for a repo that exists.
 *
 * Now a link goes to its repo: its file list is read, a repo with GGUF files
 * is the one hit, and a repo without any says so instead of "No models
 * found". When the list cannot be read, the repo id is searched.
 *
 * "Start here" on the Mainstream tab names the uncensored Qwen 4 build under
 * Unfiltered, since the Qwen 4 there keeps its filters.
 *
 * Run: npx vitest run src/api/__tests__/a-pasted-hf-link-finds-its-repo-356.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const fetchExternal = vi.fn<(url: string) => Promise<string>>()

vi.mock('../backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../backend')>()),
  isTauri: () => true,
  fetchExternal: (url: string) => fetchExternal(url),
}))

import { searchHuggingFaceModels, HfSearchError, hfSearchFailureText } from '../discover'
import { parseHfRepoRef } from '../../lib/hf-to-provider'
import { unfilteredTwinOf } from '../../lib/start-here-picks'
import { qwen4CatalogEntries, qwen4UncensoredCatalogEntries } from '../qwen4-catalog'

const file = (path: string, size = 1000) => ({ type: 'file', path, size })

beforeEach(() => { fetchExternal.mockReset() })

describe('a pasted link names its repo', () => {
  it.each([
    ['https://huggingface.co/someone/Qwen4-35B-A3B-Uncensored-GGUF', 'someone/Qwen4-35B-A3B-Uncensored-GGUF'],
    ['huggingface.co/someone/Qwen4-35B-A3B-Uncensored-GGUF/tree/main', 'someone/Qwen4-35B-A3B-Uncensored-GGUF'],
    ['https://huggingface.co/someone/Foo-GGUF?library=gguf', 'someone/Foo-GGUF'],
    ['https://huggingface.co/someone/Foo-GGUF/resolve/main/Foo-Q4_K_M.gguf', 'someone/Foo-GGUF'],
    ['https://huggingface.co/someone/Foo-GGUF/blob/main/Foo-Q4_K_M.gguf', 'someone/Foo-GGUF'],
    ['hf.co/someone/Foo-GGUF:Q4_K_M', 'someone/Foo-GGUF'],
    ['https://www.huggingface.co/someone/Foo.v2-GGUF', 'someone/Foo.v2-GGUF'],
  ])('%s', (text, id) => {
    expect(parseHfRepoRef(text)?.id).toBe(id)
  })

  it.each([
    'qwen uncensored',
    'someone/Foo-GGUF',
    'https://huggingface.co/datasets/someone/data',
    'https://huggingface.co/spaces/someone/app',
    'https://huggingface.co/models?search=qwen',
    'https://example.com/someone/Foo-GGUF',
  ])('Gegenprobe: %s is no repo link', (text) => {
    expect(parseHfRepoRef(text)).toBeNull()
  })
})

describe('the search with a pasted link', () => {
  const LINK = 'https://huggingface.co/someone/Qwen4-35B-A3B-Uncensored-GGUF'

  it('a repo with GGUF files is the one hit, with its real Q4_K_M file', async () => {
    fetchExternal.mockResolvedValue(JSON.stringify([
      file('README.md'),
      file('Qwen4-35B-A3B-Uncensored-Q2_K.gguf', 10),
      file('Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf', 20),
    ]))
    const hits = await searchHuggingFaceModels(LINK)
    expect(fetchExternal.mock.calls[0][0]).toBe('https://huggingface.co/api/models/someone/Qwen4-35B-A3B-Uncensored-GGUF/tree/main?recursive=true')
    expect(hits).toHaveLength(1)
    expect(hits[0].name).toBe('Qwen4-35B-A3B-Uncensored')
    expect(hits[0].downloadUrl).toBe('https://huggingface.co/someone/Qwen4-35B-A3B-Uncensored-GGUF/resolve/main/Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf')
    expect(hits[0].quantGuessed).toBe(false)
    // No count for a link: nothing is shown, not "0 pulls".
    expect(hits[0].pulls).toBe('')
  })

  it('a repo without a GGUF file says so, it is no empty search', async () => {
    fetchExternal.mockResolvedValue(JSON.stringify([file('model-00001-of-00002.safetensors'), file('config.json')]))
    const err = await searchHuggingFaceModels('https://huggingface.co/someone/Qwen4-35B-A3B-Uncensored').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HfSearchError)
    expect((err as HfSearchError).kind).toBe('no-gguf')
    expect(hfSearchFailureText(err)).toBe('someone/Qwen4-35B-A3B-Uncensored has no GGUF file, so LU cannot run it. Search for its name instead, a GGUF copy often exists.')
  })

  it('a file list that cannot be read: the repo id is searched, without the address around it', async () => {
    fetchExternal
      .mockResolvedValueOnce(JSON.stringify({ error: 'Repository not found' }))
      .mockResolvedValueOnce(JSON.stringify([{ id: 'someone/Qwen4-35B-A3B-Uncensored-GGUF', downloads: 2500 }]))
    const hits = await searchHuggingFaceModels(LINK)
    const searched = new URL(fetchExternal.mock.calls[1][0]).searchParams.get('search')
    expect(searched).toBe('someone/Qwen4-35B-A3B-Uncensored-GGUF')
    expect(hits.map((h) => h.description)).toEqual(['someone/Qwen4-35B-A3B-Uncensored-GGUF'])
  })

  it('Gegenprobe: words are searched as before', async () => {
    fetchExternal.mockResolvedValue('[]')
    await searchHuggingFaceModels('qwen uncensored')
    expect(fetchExternal).toHaveBeenCalledTimes(1)
    expect(new URL(fetchExternal.mock.calls[0][0]).searchParams.get('search')).toBe('qwen uncensored gguf')
  })
})

describe('Start here names the uncensored Qwen 4 on the Mainstream tab', () => {
  it('the mainstream pick points to its build under Unfiltered', () => {
    expect(unfilteredTwinOf('mainstream', ['Gemma 4 12B', 'Qwen 4 35B-A3B'])).toEqual({ pick: 'Qwen 4 35B-A3B', twin: 'Qwen 4 35B-A3B Uncensored' })
    // Both names are groups of the catalogue: the pick in Mainstream, the build in Unfiltered.
    expect(qwen4CatalogEntries(true).some((m) => m.group === 'Qwen 4 35B-A3B')).toBe(true)
    expect(qwen4UncensoredCatalogEntries(true).some((m) => m.group === 'Qwen 4 35B-A3B Uncensored')).toBe(true)
  })

  it('not on the Unfiltered tab, and not without the Qwen 4 pick', () => {
    expect(unfilteredTwinOf('uncensored', ['Qwen 4 35B-A3B'])).toBeNull()
    expect(unfilteredTwinOf('mainstream', ['Gemma 4 12B'])).toBeNull()
  })
})

describe('the page', () => {
  it('shows the line under Start here and its button opens Unfiltered', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const page = readFileSync(resolve(__dirname, '../../components/models/DiscoverModels.tsx'), 'utf8')
    expect(page).toMatch(/const unfilteredTwin = unfilteredTwinOf\(subTab, \[\.\.\.pickKeys\]\)/)
    expect(page).toMatch(/data-testid="start-here-unfiltered-twin"[\s\S]{0,300}onClick=\{\(\) => setSubTab\('uncensored'\)\}/)
  })
})
