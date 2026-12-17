// @vitest-environment jsdom
/**
 * W120: a finished clip in Animate could only be deleted. To get it off the
 * stage one left the tab, and that threw the reference pictures away. A
 * result now has Close: it stays in the gallery, and the stage shows the
 * picture and its references again for the next run.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/close-result-w120.test.tsx
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, screen, fireEvent } from '@testing-library/react'

vi.mock('../CreateContext', () => ({
  useCreateExp: () => ({
    generate: vi.fn(), cancel: vi.fn(), makeVoice: vi.fn(), quota: null,
    samplerList: [], schedulerList: [], loraList: [], vaeList: [], refreshModelLists: vi.fn(),
    connected: true, modelsLoaded: true, mlxMissing: false,
    installCapability: vi.fn(), installModelBundle: vi.fn(),
  }),
}))
vi.mock('../loadImage', () => ({
  loadImageRef: vi.fn(async (f: File) => ({ filename: `up_${f.name}`, url: `data:image/png;base64,${btoa(f.name)}`, width: 64, height: 64 })),
}))
vi.mock('../../../../api/mlx-image', () => ({ isMlxImageHost: () => false }))
vi.mock('../../../../api/backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../api/backend')>()),
  openExternal: vi.fn(),
}))
vi.mock('../../../../hooks/useCloudCreate', () => ({
  takeCloudRunStop: () => null,
  dataUrlToBlob: (url: string) => new Blob([url], { type: 'image/png' }),
}))

import { Stage } from '../Stage'
import { ResultView } from '../OutputView'
import { useCreateStore, type GalleryItem } from '../../../../stores/createStore'
import { useCloudCatalogStore } from '../../../../stores/cloudCatalogStore'
import { neuerServer } from '../../../../lib/render/__tests__/fixtures/test-catalogs'
import { resetInstallRuns } from '../../../../lib/model-install-runs'

const SOURCE = { filename: 'woman-b.png', url: 'data:image/png;base64,AA', width: 512, height: 512 }
let minted = 0

const result = (over: Partial<GalleryItem>): GalleryItem => ({
  id: 'r1', type: 'image', filename: 'locally_uncensored_cfc2ss_00001_.png', subfolder: '', prompt: '', negativePrompt: '',
  model: 'sd_turbo.safetensors', modelType: 'sd15', seed: 697334996, steps: 4, cfgScale: 1, sampler: '', scheduler: '',
  width: 512, height: 512, batchSize: 1, createdAt: Date.now(), dataUrl: 'data:image/png;base64,AA', ...over,
})


beforeEach(() => {
  minted = 0
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: vi.fn(() => `blob:test/${++minted}`),
    revokeObjectURL: vi.fn(),
  }))
  resetInstallRuns()
  useCloudCatalogStore.setState({ models: neuerServer() })
  useCreateStore.setState({
    backend: 'local', isGenerating: false, error: null, source: null, mask: null, references: [],
    batchSources: [], batchRun: null, gallery: [], cloudStudioOptions: {}, cloudStudioCredits: null, cloudImageCount: 1,
    imageModelList: [{ name: 'sd_turbo.safetensors', type: 'sd15' }] as never, videoModelList: [],
  })
})
afterEach(() => { cleanup() })

describe('Close on a finished result', () => {
  it('puts the result away without deleting it', () => {
    const onClose = vi.fn()
    const clip = result({ type: 'video', filename: 'clip.mp4', dataUrl: 'blob:clip' })
    useCreateStore.setState({ gallery: [clip] } as never)
    render(<ResultView item={clip} onFullscreen={() => {}} onClose={onClose} />)
    fireEvent.click(screen.getByTitle('Close, it stays in the gallery'))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(useCreateStore.getState().gallery.map((g) => g.id)).toEqual(['r1'])
  })

  it('in Animate the stage shows the picture and its references again', () => {
    useCreateStore.setState({ caps: { 'inpaint-nodes': true } as never })
    useCreateStore.getState().setIntent('animate')
    useCreateStore.getState().setSource(SOURCE as never)
    const clip = result({ type: 'video', filename: 'clip.mp4', dataUrl: 'blob:clip', createdAt: Date.now() + 1000 })
    const onCloseResult = vi.fn()
    const { rerender } = render(<Stage displayed={clip} onOpenMaskEditor={() => {}} onFullscreen={() => {}} onCloseResult={onCloseResult} />)
    expect(screen.queryByAltText('source')).toBeTruthy()
    fireEvent.click(screen.getByTitle('Close, it stays in the gallery'))
    expect(onCloseResult).toHaveBeenCalledTimes(1)
    // CreateExperimental clears the shown result; the source is the stage again.
    rerender(<Stage displayed={undefined} onOpenMaskEditor={() => {}} onFullscreen={() => {}} onCloseResult={onCloseResult} />)
    expect(screen.queryByTitle('Close, it stays in the gallery')).toBeNull()
    expect(screen.getByAltText('source')).toBeTruthy()
  })

  it('COUNTER-CHECK: without the handler there is no Close', () => {
    render(<ResultView item={result({})} onFullscreen={() => {}} />)
    expect(screen.queryByTitle('Close, it stays in the gallery')).toBeNull()
  })
})
