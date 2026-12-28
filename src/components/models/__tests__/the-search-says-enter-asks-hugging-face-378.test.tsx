/**
 * @vitest-environment jsdom
 *
 * GitHub #378: `user/repo` pasted into the Models search said "No models
 * found". Hugging Face is asked on Enter only, and nothing said so. The line
 * also stood under the hits after Enter.
 *
 * Run: npx vitest run src/components/models/__tests__/the-search-says-enter-asks-hugging-face-378.test.tsx
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, waitFor } from '@testing-library/react'
import type { DiscoverModel } from '../../../api/model-bundles'

const search = vi.fn<(q: string) => Promise<DiscoverModel[]>>()

vi.mock('../../../api/discover', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/discover')>()),
  searchHuggingFaceModels: (q: string) => search(q),
}))
vi.mock('../../../api/backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/backend')>()),
  backendCall: vi.fn(async () => []),
  openExternal: vi.fn(),
  isTauri: () => false,
  isMacOS: () => false,
}))
vi.mock('../../../api/comfyui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/comfyui')>()),
  getSystemVRAM: vi.fn(async () => 16),
  readComfyFolderLists: vi.fn(async () => ({})),
  refreshComfyModels: vi.fn(async () => {}),
}))
vi.mock('../../../lib/hardware', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/hardware')>()),
  getMaxVramGb: vi.fn(async () => 16),
  getTotalRamGb: vi.fn(async () => 64),
}))
vi.mock('../../../api/kimi-k3-catalog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/kimi-k3-catalog')>()),
  kimiK31CatalogEntries: vi.fn(async () => []),
}))
vi.mock('../CivitaiSearchPanel', () => ({ CivitaiSearchPanel: () => null }))
vi.mock('../../chat/LuEngineSwitchBar', () => ({ LuEngineSwitchBar: () => null }))

import { DiscoverModels } from '../DiscoverModels'
import { usePageMemoryStore } from '../../../stores/pageMemoryStore'

const text = () => document.body.textContent ?? ''
const HINT = 'Press Enter to search Hugging Face.'
const NAME = 'zzq-models/Zzqx-Nomodel-30B'
const hit: DiscoverModel = {
  name: 'Zzqx-Nomodel-30B', description: `${NAME}-GGUF`, pulls: '1K', tags: ['GGUF'], updated: '',
  downloadUrl: `https://huggingface.co/${NAME}-GGUF/resolve/main/x-Q4_K_M.gguf`, filename: 'x-Q4_K_M.gguf',
  url: `https://huggingface.co/${NAME}-GGUF`,
}

beforeEach(() => {
  cleanup()
  search.mockReset()
  usePageMemoryStore.getState().setHfSearch(null)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('the Models search before and after Enter', () => {
  it('THE REPORT: before Enter it says what Enter does, not "No models found"', () => {
    render(<DiscoverModels category="text" search={NAME} searchSubmitToken={0} />)
    expect(text()).toContain(HINT)
    expect(text()).not.toContain('No models found')
    expect(search).not.toHaveBeenCalled()
  })

  it('after Enter: the hit, and no line that nothing was found', async () => {
    search.mockResolvedValue([hit])
    render(<DiscoverModels category="text" search={NAME} searchSubmitToken={1} />)
    await waitFor(() => expect(document.querySelector('[data-testid="hf-results"]')).toBeTruthy())
    expect(text()).not.toContain('No models found')
    expect(text()).not.toContain('No models match your search')
    expect(text()).not.toContain(HINT)
  })

  it('after Enter without a hit: "No models found", once new words are typed the hint is back', async () => {
    search.mockResolvedValue([])
    const view = render(<DiscoverModels category="text" search={NAME} searchSubmitToken={1} />)
    await waitFor(() => expect(text()).toContain('No models found'))
    expect(text()).not.toContain(HINT)
    view.rerender(<DiscoverModels category="text" search={`${NAME}-Q`} searchSubmitToken={1} />)
    expect(text()).toContain(HINT)
    expect(text()).not.toContain('No models found')
  })

  it('Gegenprobe: a search that finds something in the list shows no hint', () => {
    render(<DiscoverModels category="text" search="qwen" searchSubmitToken={0} />)
    expect(text()).not.toContain(HINT)
  })
})
