// @vitest-environment jsdom
/**
 * Every input of Create that is read in the background (lib/create/late-input):
 * the user picks one, goes on, and the first answer comes in last. The last
 * pick stands, in every place. Follow-up of the wrong character in Motion
 * (hub-picture-belongs-to-the-character.test.ts): the same class of fault.
 *
 * Reading is held back per file here, so each test decides what lands when.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const io = vi.hoisted(() => ({
  waiting: new Map<string, () => void>(),
  staging: new Map<string, () => void>(),
  bases: new Map<string, (status: unknown) => void>(),
  refine: null as null | ((v: unknown) => void),
  mac: false,
}))
vi.mock('../loadImage', () => ({
  loadImageRef: vi.fn((file: File) => new Promise((resolve) => {
    io.waiting.set(file.name, () => resolve({ filename: file.name, name: file.name, url: `data:${file.name}`, width: 8, height: 8 }))
  })),
  ensureLocalFilename: vi.fn((ref: { url: string }) => new Promise((resolve) => {
    io.staging.set(ref.url, () => resolve({ ...ref, filename: `staged-${ref.url}` }))
  })),
}))
vi.mock('../CreateContext', () => ({
  useCreateExp: () => ({ generate: vi.fn(), cancel: vi.fn(), makeVoice: vi.fn(), quota: null, refreshQuota: vi.fn(), refreshModelLists: vi.fn(), connected: true, modelsLoaded: true }),
}))
vi.mock('../../../../api/mlx-image', async (orig) => ({ ...(await orig<object>()), isMlxImageHost: () => io.mac }))
vi.mock('../../../../api/mlx-train', async (orig) => ({
  ...(await orig<object>()),
  getMacTrainStatus: vi.fn((base: string) => new Promise((resolve) => { io.bases.set(base, resolve) })),
}))
vi.mock('../../../../lib/render/improve-prompt-run', () => ({
  improvePrompt: vi.fn(() => new Promise((resolve) => { io.refine = resolve })),
  useImproveAvailability: () => ({ available: true, hint: '' }),
}))

import { SpecialControls } from '../SpecialIntentControls'
import { SwapStage } from '../SwapStage'
import { EndImageSlot } from '../FrameRefs'
import { ThreeDControls } from '../ThreeDControls'
import { PromptAssistant } from '../PromptAssistant'
import { useCharacterHubReleaseStore } from '../../../../lib/create/character-hub-release'
import { useCloudCatalogStore } from '../../../../stores/cloudCatalogStore'
import { neuerServer } from '../../../../lib/render/__tests__/fixtures/test-catalogs'
import { addBatchFiles, removeBatchEntry } from '../batchRun'
import { editGalleryPicture } from '../galleryEdit'
import { loadPhotosAsReferences } from '../characterPhotos'
import { loadImageRef } from '../loadImage'
import { openHubAction } from '../hub/hubCharacters'
import { claimBesideSource, claimPlace, claimSource, fillFigure } from '../../../../lib/create/late-input'
import { useCreateStore, type GalleryItem, type ImageRef } from '../../../../stores/createStore'
import type { HubCharacter } from '../../../../lib/create/character-hub'

const store = () => useCreateStore.getState()
const img = (name: string) => new File([name], name, { type: 'image/png' })
const pic = (name: string): ImageRef => ({ filename: name, url: `data:${name}`, width: 8, height: 8 })
const src = () => store().source?.url ?? null
/** The file `name` is read now. */
const land = async (name: string) => {
  await waitFor(() => { if (!io.waiting.has(name)) throw new Error(`${name} is not being read`) })
  await act(async () => { io.waiting.get(name)!(); io.waiting.delete(name); for (let i = 0; i < 12; i++) await Promise.resolve() })
}
const file = (el: Element | null, f: File) => fireEvent.change(el as HTMLInputElement, { target: { files: [f] } })

beforeEach(() => {
  cleanup()
  io.waiting.clear(); io.staging.clear(); io.bases.clear(); io.refine = null; io.mac = false
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:x')
  globalThis.URL.revokeObjectURL = vi.fn()
  useCreateStore.setState({ backend: 'cloud', cloudOp: null, utilityOp: null, removebg: false, hubPhotoImage: null, inputsKept: null, batchSources: [], gallery: [], threeDWay: 'image' } as never)
  store().setIntent('edit')
  store().setSource(null)
  store().setSwapFigures([{ image: null, role: '' }])
})
afterEach(() => cleanup())

describe('the picture on the Stage', () => {
  it('Edit from the gallery: the older picture does not replace the newer one', async () => {
    const adopt = (g: GalleryItem) => loadImageRef(img(g.id)) as Promise<ImageRef>
    const old = editGalleryPicture({ id: 'old.png' } as GalleryItem, adopt)
    const fresh = editGalleryPicture({ id: 'new.png' } as GalleryItem, adopt)
    await land('new.png'); await land('old.png')
    await Promise.all([old, fresh])
    expect(src()).toBe('data:new.png')
  })

  it('a picture taken away, or a tab without one: the late one does not come back', async () => {
    store().setSource(pic('first.png'))
    const wanted = claimSource()
    store().setSource(null)
    expect(wanted()).toBe(false)
    const inEdit = claimSource()
    store().setIntent('image')
    expect(inEdit()).toBe(false)
  })

  it('Edit to Animate keeps what is still being read, 3D from words does not', () => {
    const inEdit = claimSource()
    store().setIntent('animate')
    expect(inEdit()).toBe(true)
    store().setIntent('3d')
    expect(inEdit()).toBe(true)
    store().setThreeDWay('text')
    expect(inEdit()).toBe(false)
  })

  it('the same picture staged for ComfyUI meanwhile does not cancel a new upload', () => {
    store().setSource(pic('a.png'))
    const wanted = claimSource()
    store().setSource({ ...pic('a.png'), filename: 'staged' })
    expect(wanted()).toBe(true)
  })

  it('a single dropped photo and a list: the later drop stands', async () => {
    const first = addBatchFiles([img('one.png')])
    store().setSource(pic('mine.png'))
    await land('one.png')
    await first
    expect(src()).toBe('data:mine.png')
  })

  it('two entries taken off the list in a row: the first of the rest is shown', async () => {
    const entry = (n: string) => ({ blob: img(n), name: n, url: `blob:${n}` })
    useCreateStore.setState({ source: pic('a.png'), batchSources: ['a.png', 'b.png', 'c.png', 'd.png'].map(entry) } as never)
    const one = removeBatchEntry(0)
    const two = removeBatchEntry(0)
    await land('c.png'); await land('b.png')
    await Promise.all([one, two])
    expect(src()).toBe('data:c.png')
  })
})

describe('references', () => {
  it('photos of a character do not replace a picture picked while they were read', async () => {
    const photos = loadPhotosAsReferences('Oma', [new Blob(['x'])])
    store().setSource(pic('mine.png'))
    await waitFor(() => expect(io.waiting.size).toBe(1))
    await land([...io.waiting.keys()][0])
    expect(await photos).toBe(0)
    expect(src()).toBe('data:mine.png')
  })

  it('beside a picture that was taken away nothing is added', async () => {
    store().setSource(pic('a.png'))
    const wanted = claimBesideSource()
    expect(wanted()).toBe(true)
    store().setSource(null)
    expect(wanted()).toBe(false)
  })
})

describe('Motion and Talk: the portrait line', () => {
  const upload = () => document.querySelector('[data-portrait-line] input[type=file]')
  it('two photos in a row: the second one stands', async () => {
    store().setIntent('motion')
    render(<SpecialControls intent="motion" />)
    file(upload(), img('old.png'))
    file(upload(), img('new.png'))
    await land('new.png'); await land('old.png')
    expect(src()).toBe('data:new.png')
  })

  it('a photo still being read goes behind the character picked after it', async () => {
    store().setIntent('motion')
    render(<SpecialControls intent="motion" />)
    file(upload(), img('old.png'))
    const bean = { key: 'saved:Bean', kind: 'saved', name: 'Bean', meta: '', image: null, photos: [new Blob(['x'])] } as unknown as HubCharacter
    const filled = openHubAction('motion', bean, true)
    // The photo lands first, and the character picked last still takes the place.
    await land('old.png'); await land('Bean.jpg')
    await filled
    expect(store().source?.character?.name).toBe('Bean')
  })
})

describe('Swap: every photo to its person', () => {
  const people = () => store().swapFigures.map((f) => f.image?.url ?? null)
  it('a person removed while a photo is read: the photo does not go to the next one', async () => {
    store().setSwapFigures([{ image: null, role: 'a' }, { image: null, role: 'b' }, { image: pic('c.png'), role: 'c' }])
    useCharacterHubReleaseStore.setState({ fromMe: true, fromCatalog: null })
    useCloudCatalogStore.setState({ models: neuerServer() })
    store().setIntent('swap_character')
    const { container } = render(<SpecialControls intent="swap_character" />)
    const inputs = container.querySelectorAll('[data-swap-photo-input]')
    expect(inputs.length).toBe(3)
    file(inputs[1], img('b.png'))
    act(() => store().setSwapFigures(store().swapFigures.filter((_, i) => i !== 0)))
    await land('b.png')
    expect(store().swapFigures.map((f) => [f.role, f.image?.url])).toEqual([['b', 'data:b.png'], ['c', 'data:c.png']])
    expect(store().swapFigures.some((f) => 'loading' in f)).toBe(false)
  })

  it('two photos for one person: the second one stands', async () => {
    const old = fillFigure(0, () => loadImageRef(img('old.png')) as Promise<ImageRef>, null)
    const fresh = fillFigure(0, () => loadImageRef(img('new.png')) as Promise<ImageRef>, null)
    await land('new.png'); await land('old.png')
    await Promise.all([old, fresh])
    expect(people()).toEqual(['data:new.png'])
  })

  it('a photo over a character takes its name away', async () => {
    store().setSwapFigures([{ image: pic('bean.png'), role: '', character: 'Bean' }])
    const { container } = render(<SwapStage />)
    file([...container.querySelectorAll('input[type=file]')].at(-1)!, img('me.png'))
    await land('me.png')
    expect(store().swapFigures[0].image?.url).toBe('data:me.png')
    expect(store().swapFigures[0].character ?? null).toBeNull()
  })

  it('a photo that cannot be read leaves the person as they were', async () => {
    store().setSwapFigures([{ image: pic('a.png'), role: '' }])
    await expect(fillFigure(0, async () => { throw new Error('broken') }, null)).rejects.toThrow('broken')
    expect(store().swapFigures).toEqual([{ image: pic('a.png'), role: '' }])
  })
})

describe('Animate: the end picture', () => {
  it('two in a row: the second one stands', async () => {
    store().setIntent('animate')
    const slot = claimPlace('endImage')
    claimPlace('endImage')
    expect(slot()).toBe(false)
    useCreateStore.setState({ backend: 'local', videoModel: 'wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors', videoModelList: [{ name: 'wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors', type: 'wan' }] } as never)
    const { container } = render(<EndImageSlot />)
    file(container.querySelector('input[type=file]'), img('end.png'))
    act(() => store().setIntent('image'))
    await land('end.png')
    expect(store().endImage).toBeNull()
  })
})

describe('3D: the further sides', () => {
  it('two sides read at once: both stay', async () => {
    store().setIntent('3d')
    store().setSource(pic('front.png'))
    const { container } = render(<ThreeDControls maxViews={4} hasDetail={false} hasCutout={false} />)
    const input = container.querySelector('[data-testid="three-d-sides"] input[type=file]')
    fireEvent.click(screen.getByTitle('Left'))
    file(input, img('left.png'))
    fireEvent.click(screen.getByTitle('Back'))
    file(input, img('back.png'))
    await land('left.png'); await land('back.png')
    expect(store().threeDViews.map((v) => v.url)).toEqual(['data:left.png', 'data:back.png'])
  })
})

describe('the prompt assistant', () => {
  it('a refinement of the old template does not show under the new one', async () => {
    useCreateStore.setState({ backend: 'local', imageModel: 'x.safetensors', imageModelList: [{ name: 'x.safetensors', type: 'flux' }] } as never)
    store().setIntent('image')
    render(<PromptAssistant onUse={() => {}} />)
    fireEvent.click(screen.getByTitle('Prompt assistant'))
    fireEvent.change(screen.getByTestId('prompt-assistant-keywords'), { target: { value: 'red fox' } })
    fireEvent.click(screen.getByTestId('prompt-assistant-refine'))
    fireEvent.click(screen.getAllByRole('radio')[1])
    await act(async () => { io.refine!({ status: 'improved', prompt: 'OLD TEMPLATE' }) })
    expect(screen.getByTestId('prompt-assistant-result').textContent).not.toContain('OLD TEMPLATE')
    expect(screen.getByTestId('prompt-assistant-refine').textContent).toContain('Refine with chat model')
  })
})

describe('the trainer', () => {
  const status = (adapterReady: boolean, refusal: string | null) => ({ engineReady: true, base: 'b', adapterReady, adapterBytes: 1, minRamGB: 24, memoryRefusal: refusal, running: false })
  it('says nothing about the base picked now until its own answer is in', async () => {
    io.mac = true
    useCreateStore.setState({ backend: 'local', trainBase: 'zimage', trainImages: [] } as never)
    store().setIntent('character')
    store().setCharacterTab('train')
    render(<SpecialControls intent="character" />)
    await waitFor(() => expect(io.bases.has('zimage')).toBe(true))
    await act(async () => { io.bases.get('zimage')!(status(true, 'This Mac has too little memory.')) })
    expect(screen.getByTestId('mac-train-note').textContent).toContain('too little memory')
    act(() => useCreateStore.setState({ trainBase: 'krea2' } as never))
    expect(screen.queryByTestId('mac-train-note')).toBeNull()
    expect(screen.getByText('Checking the trainer…')).toBeTruthy()
  })
})
