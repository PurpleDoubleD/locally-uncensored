// @vitest-environment jsdom
/**
 * A183 (Discord, 26.12.2026): in Edit a picture from the PC dropped on the
 * reference place became the reference and an entry of the list "same edit for
 * several images", so Create ran more than once. The drop bubbled on to the
 * stage around the place, which takes files for that list.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, createEvent, render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react'

const ctx = vi.hoisted(() => ({
  quota: {
    tier: 'hosted-max', period: '2026-10-01', renewsAt: '2026-11-01T00:00:00.000Z',
    limits: { credits: 500000 }, costs: { image: 300, video: 10000 }, used: { credits_used: 0 }, remaining: { credits: 500000 },
    topup: { credits: 0 }, video: { limit: 500000, used: 0, remaining: 500000 }, trainings: { limit: 3, used: 0, remaining: 3 },
  },
}))
vi.mock('../CreateContext', () => ({
  useCreateExp: () => ({
    generate: vi.fn(), cancel: vi.fn(), makeVoice: vi.fn(), quota: ctx.quota,
    samplerList: [], schedulerList: [], loraList: [], vaeList: [], refreshModelLists: vi.fn(),
    connected: true, modelsLoaded: true, mlxMissing: false,
    installCapability: vi.fn(), installModelBundle: vi.fn(),
  }),
}))
vi.mock('../loadImage', () => ({
  loadImageRef: vi.fn(async (f: File) => {
    if (f.name.startsWith('broken')) throw new Error('the image could not be decoded, use PNG, JPG or WebP')
    return { filename: `up_${f.name}`, url: `data:image/png;base64,${btoa(f.name)}`, width: 64, height: 64 }
  }),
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
import { useCreateStore } from '../../../../stores/createStore'
import { useCloudCatalogStore } from '../../../../stores/cloudCatalogStore'
import { neuerServer } from '../../../../lib/render/__tests__/fixtures/test-catalogs'

const png = (name: string) => new File([name], name, { type: 'image/png' })
const drop = (names: string[]) => ({ dataTransfer: { files: names.map(png), items: [], types: ['Files'], getData: () => '', dropEffect: 'copy' } })
const state = () => useCreateStore.getState()
const listed = () => state().batchSources.map((b) => b.name)
const settled = () => act(async () => { await new Promise((r) => setTimeout(r, 30)) })
const ref = (n: number) => ({ filename: `r${n}.png`, url: `data:image/png;base64,${btoa(`r${n}`)}`, width: 8, height: 8 })

/** Edit on this machine with a picture on the Stage and a model that reads
 *  two more (Qwen-Image-Edit 2511). */
function editWithSource() {
  useCreateStore.setState({
    backend: 'local', caps: { rmbg: true, 'inpaint-nodes': true } as never,
    imageModelList: [{ name: 'qwen_image_edit_2511_fp8_e4m3fn.safetensors', type: 'qwenimage1' }] as never,
    imageModel: 'qwen_image_edit_2511_fp8_e4m3fn.safetensors',
  })
  state().setIntent('edit')
  state().setSource({ filename: '', url: 'data:image/png;base64,AA', width: 8, height: 8, name: 'gallery.png' })
}
const stage = () => render(<Stage onOpenMaskEditor={vi.fn()} onFullscreen={vi.fn()} />)
const place = () => screen.getByTitle('Add another image the edit can use')

beforeEach(() => {
  let minted = 0
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => `blob:test/${++minted}`), revokeObjectURL: vi.fn() }))
  useCloudCatalogStore.setState({ models: neuerServer() })
  useCreateStore.setState({
    isGenerating: false, error: null, source: null, mask: null, references: [], endImage: null,
    batchSources: [], batchRun: null, gallery: [], videoModelList: [],
  })
})
afterEach(() => { cleanup() })

describe('a file dropped in Edit goes to one place', () => {
  it('on the reference place it is the reference and nothing else', async () => {
    editWithSource()
    stage()
    fireEvent.drop(place(), drop(['person.png']))
    await waitFor(() => expect(state().references).toHaveLength(1))
    await settled()
    expect(listed()).toEqual([])
    expect(screen.queryByTestId('batch-count')).toBeNull()
  })

  it('a full strip refuses the file and does not hand it to the list', async () => {
    editWithSource()
    useCreateStore.setState({ references: [ref(1), ref(2)] })
    stage()
    const tile = screen.getByAltText('image 3')
    const over = createEvent.dragOver(tile, drop(['more.png']))
    fireEvent(tile, over)
    // Taken from the browser (it would open the file) and shown as refused.
    expect(over.defaultPrevented).toBe(true)
    expect((over as unknown as { dataTransfer: DataTransfer }).dataTransfer.dropEffect).toBe('none')
    fireEvent.drop(tile, drop(['more.png']))
    await settled()
    expect(state().references).toHaveLength(2)
    expect(listed()).toEqual([])
  })

  it('on the main picture it still joins the list, as before', async () => {
    editWithSource()
    stage()
    fireEvent.drop(screen.getByAltText('source'), drop(['second.png']))
    await waitFor(() => expect(listed()).toEqual(['gallery.png', 'second.png']))
    expect(state().references).toEqual([])
  })
})
