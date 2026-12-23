// @vitest-environment jsdom
/**
 * A173 / GH #394, the result view: a clip that is in the ComfyUI output folder
 * but does not play in this window says so, and offers the way to the file.
 * A clip that is really gone keeps its sentence and gets no button.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/a173-unplayable-clip-shows-its-folder.test.tsx
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const host = vi.hoisted(() => ({ calls: [] as Array<[string, unknown]> }))
vi.mock('../../../../api/mlx-image', async (o) => ({ ...(await o<typeof import('../../../../api/mlx-image')>()), isMlxImageHost: () => false }))
vi.mock('../../../three/LazyModelViewer', () => ({ LazyModelViewer: () => <div data-testid="viewer" /> }))
vi.mock('../../../../api/backend', async (o) => ({
  ...(await o<typeof import('../../../../api/backend')>()),
  isTauri: () => true,
  backendCall: vi.fn(async (cmd: string, args: unknown) => { host.calls.push([cmd, args]) }),
}))

import { ResultView } from '../OutputView'
import { useCreateStore, type GalleryItem } from '../../../../stores/createStore'

const clip = (over: Partial<GalleryItem>): GalleryItem => ({
  id: 'c1', type: 'video', filename: 'LU_00001.mp4', subfolder: 'video', prompt: 'p', negativePrompt: '',
  model: 'm', modelType: 'unknown', seed: 1, steps: 1, cfgScale: 1, sampler: 'euler', scheduler: 'normal',
  width: 8, height: 8, batchSize: 1, createdAt: 1, ...over,
}) as GalleryItem

function show(it: GalleryItem) {
  useCreateStore.setState({ gallery: [it] })
  render(<ResultView item={it} onFullscreen={() => {}} />)
}

afterEach(() => { cleanup(); host.calls = []; useCreateStore.setState({ gallery: [] }) })

describe('a clip this window cannot play', () => {
  it('says the file is there and opens its folder', async () => {
    show(clip({ unavailable: true, unavailableReason: 'unplayable' }))
    expect(screen.getByText('This file is in the ComfyUI output folder, but this window cannot play it.')).toBeTruthy()
    expect(screen.queryByText(/no longer in the ComfyUI output folder/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Open file location/ }))
    await waitFor(() => expect(host.calls.filter(([c]) => c === 'reveal_comfy_output')).toEqual([['reveal_comfy_output', { filename: 'LU_00001.mp4', subfolder: 'video' }]]))
  })
})

describe('COUNTER-CHECK: a clip that is really gone', () => {
  it('keeps its sentence and offers no folder', () => {
    show(clip({ unavailable: true, unavailableReason: 'gone' }))
    expect(screen.getByText('This file is no longer in the ComfyUI output folder.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Open file location/ })).toBeNull()
  })
})
