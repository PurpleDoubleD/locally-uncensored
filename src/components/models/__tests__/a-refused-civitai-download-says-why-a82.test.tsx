/**
 * @vitest-environment jsdom
 *
 * A82 (Discord model-recs-18, 24.11.2026): a MiniMax H3 derivative from the
 * CivitAI search did nothing on Download, no bar and no message.
 *
 * Cause: since 3.1.3 LU fetches MiniMax H3 and its derivatives on no path
 * (lib/retired-models). The start answered with that reason, but the
 * CivitAI panel did not read the answer: no row, no line, the button stayed.
 * A download that stopped later (a key CivitAI asks for) showed nothing on
 * the hit either. Both are said on the hit now.
 *
 * Run: npx vitest run src/components/models/__tests__/a-refused-civitai-download-says-why-a82.test.tsx
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement } from 'react'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'

const io = vi.hoisted(() => ({
  search: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  backend: vi.fn(async (..._args: unknown[]) => ({ status: 'started', id: 'x' }) as unknown),
  downloads: {} as Record<string, unknown>,
  polling: vi.fn(),
}))

vi.mock('../../../api/discover', async (orig) => {
  const real = await orig<typeof import('../../../api/discover')>()
  return {
    ...real,
    searchCivitaiModels: (...args: unknown[]) => io.search(...args),
    checkCivitaiInstalled: async () => new Set<number>(),
  }
})
vi.mock('../../../api/backend', async (orig) => ({
  ...(await orig<typeof import('../../../api/backend')>()),
  openExternal: vi.fn(), isTauri: () => true, isMacOS: () => false,
  backendCall: (...args: unknown[]) => io.backend(...args),
}))
vi.mock('../../../stores/downloadStore', () => {
  const state = { get downloads() { return io.downloads }, setMeta: vi.fn(), startPolling: io.polling }
  const useDownloadStore = Object.assign((pick: (s: typeof state) => unknown) => pick(state), { getState: () => state })
  return { useDownloadStore }
})

import { CivitaiSearchPanel } from '../CivitaiSearchPanel'

const hit = (id: number, filename: string) => ({
  id, name: `Hit ${id}`, description: '', type: 'Checkpoint', sourceUrl: `https://civitai.com/models/${id}`,
  downloadUrl: `https://civitai.com/api/download/models/${id}`, filename, subfolder: 'diffusion_models', sizeBytes: 9_000_000_000,
})
const H3_DERIVATIVE = hit(1, 'minimaxH3NSFW_v10Int8.safetensors')
const OTHER = hit(2, 'wan22_rapid_aio_v10.safetensors')

const search = async () => {
  fireEvent.change(screen.getByRole('textbox', { name: 'Search CivitAI for models' }), { target: { value: 'h3' } })
  fireEvent.click(screen.getByRole('button', { name: 'Search CivitAI' }))
  return screen.findAllByTestId('civitai-hit')
}

beforeEach(() => {
  io.backend.mockClear()
  io.polling.mockClear()
  io.downloads = {}
  io.search.mockResolvedValue([H3_DERIVATIVE, OTHER])
})
afterEach(cleanup)

describe('A82: a CivitAI download that does not start says why', () => {
  it('a MiniMax H3 derivative: the hit says LU does not fetch it, nothing is fetched (red before the fix)', async () => {
    render(createElement(CivitaiSearchPanel, { modelType: 'Checkpoint', title: 'Search CivitAI for models', placeholder: 'x' }))
    const [first] = await search()
    fireEvent.click(within(first).getByRole('button', { name: 'Download' }))
    expect((await within(first).findByRole('alert')).textContent).toMatch(/no longer offers MiniMax H3 for download because of its license/)
    expect(io.backend).not.toHaveBeenCalledWith('download_model', expect.anything())
    expect(io.polling).not.toHaveBeenCalled()
  })

  it('a download that stopped later says its error on the hit', async () => {
    io.downloads = { [OTHER.filename]: { progress: 0, total: 0, speed: 0, filename: OTHER.filename, status: 'error', error: 'HTTP 401: this file needs a CivitAI API key.' } }
    render(createElement(CivitaiSearchPanel, { modelType: 'Checkpoint', title: 'Search CivitAI for models', placeholder: 'x' }))
    const [, second] = await search()
    expect(within(second).getByRole('alert').textContent).toBe('HTTP 401: this file needs a CivitAI API key.')
  })

  it('a running download shows bar, MB of MB, speed and time left', async () => {
    io.downloads = { [OTHER.filename]: { progress: 1_073_741_824, total: 4_294_967_296, speed: 52_428_800, filename: OTHER.filename, status: 'downloading' } }
    render(createElement(CivitaiSearchPanel, { modelType: 'Checkpoint', title: 'Search CivitAI for models', placeholder: 'x' }))
    const [, second] = await search()
    expect(within(second).getByTestId('civitai-progress').textContent).toBe('1.0 GB / 4.0 GB · 50.0 MB/s · ~1 min left')
  })

  it('COUNTER-CHECK: any other hit starts its download and the panel follows it', async () => {
    render(createElement(CivitaiSearchPanel, { modelType: 'Checkpoint', title: 'Search CivitAI for models', placeholder: 'x' }))
    const [, second] = await search()
    fireEvent.click(within(second).getByRole('button', { name: 'Download' }))
    await vi.waitFor(() => expect(io.polling).toHaveBeenCalled())
    expect(io.backend).toHaveBeenCalledWith('download_model', expect.objectContaining({ filename: OTHER.filename }))
    expect(within(second).queryByRole('alert')).toBeNull()
  })
})
