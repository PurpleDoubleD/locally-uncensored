// @vitest-environment jsdom
/**
 * The gallery stopped at 60 tiles (Discord #bug-reports, 28.12.2026): the
 * panel starts folded in, so the line that loads the next page is not there
 * when the panel mounts, and opening the panel has to start the watching.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/galerie-60-nachladen.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'

vi.mock('../CreateContext', () => ({
  useCreateExp: () => ({ quota: null, enhanceVideo: vi.fn() }),
}))
vi.mock('../useComfyMedia', () => ({
  useComfyMedia: () => ({ src: 'blob:media', onError: vi.fn(), onLoad: vi.fn() }),
}))
vi.mock('../../../../api/mlx-image', () => ({ isMlxImageHost: () => false, MLX_MODEL_PREFIX: 'MLX ' }))

import { useCreateStore, type GalleryItem } from '../../../../stores/createStore'
import { CreatePanel, GALLERY_PAGE } from '../CreatePanel'

const ITEM = (n: number, extra: Partial<GalleryItem> = {}): GalleryItem => ({
  id: `g${n}`, type: 'image', filename: `${n}.png`, subfolder: '', prompt: `prompt ${n}`, negativePrompt: '',
  model: 'm.safetensors', modelType: 'sdxl', seed: 1, steps: 20, cfgScale: 5, sampler: 'euler',
  scheduler: 'normal', width: 512, height: 512, batchSize: 1, createdAt: n, ...extra,
})
const ITEMS = (n: number, extra: Partial<GalleryItem> = {}) => Array.from({ length: n }, (_, i) => ITEM(n - i, extra))

/** IntersectionObserver that the test fires by hand. */
const watching = new Map<object, { cb: IntersectionObserverCallback; el: Element; root: unknown }>()
class FakeIO {
  cb: IntersectionObserverCallback
  root: unknown
  constructor(cb: IntersectionObserverCallback, o?: IntersectionObserverInit) { this.cb = cb; this.root = o?.root }
  observe(el: Element) { watching.set(this, { cb: this.cb, el, root: this.root }) }
  disconnect() { watching.delete(this) }
  unobserve() {}
  takeRecords() { return [] }
}
const scrollToEnd = () => act(() => {
  for (const o of [...watching.values()]) if (o.el.isConnected) o.cb([{ isIntersecting: true, target: o.el } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
})

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', FakeIO)
  watching.clear()
  useCreateStore.setState({
    backend: 'local', gallery: ITEMS(200), galleryFolders: [], galleryFolderOpen: null, galleryTagOpen: null,
    galleryShowHidden: false, galleryNotice: null,
  })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const el = (open: boolean) => <CreatePanel open={open} onOpenChange={() => {}} activeId={null} onSelect={() => {}} />
const tiles = () => document.querySelectorAll('[data-gallery-id]').length
const line = () => screen.findByTestId('gallery-more')

describe('the next page loads however the panel came up', () => {
  it('folded in at the start, then opened', async () => {
    const { rerender } = render(el(false))
    rerender(el(true))
    await line()
    scrollToEnd()
    expect(tiles()).toBe(GALLERY_PAGE * 2)
    scrollToEnd(); scrollToEnd()
    expect(tiles()).toBe(200)
    expect(screen.queryByTestId('gallery-more')).toBeNull()
    expect(watching.size).toBe(0)
  })

  it('opened, folded in and opened again', async () => {
    const { rerender } = render(el(true))
    scrollToEnd()
    rerender(el(false))
    await waitFor(() => expect(screen.queryByTestId('gallery-more')).toBeNull())
    expect(watching.size).toBe(0)
    rerender(el(true))
    await line()
    const before = tiles()
    scrollToEnd()
    expect(tiles()).toBe(before + GALLERY_PAGE)
  })

  it('watches the line that is on screen, inside the list that scrolls', async () => {
    const { rerender } = render(el(false))
    rerender(el(true))
    const end = await line()
    const [only, ...rest] = [...watching.values()]
    expect(rest).toHaveLength(0)
    expect(only.el).toBe(end)
    expect(only.root).toBe(end.parentElement)
  })

  it('goes on after several entries are deleted', async () => {
    const { rerender } = render(el(false))
    rerender(el(true))
    await line()
    act(() => { useCreateStore.setState((s) => ({ gallery: s.gallery.slice(50) })) })
    expect(tiles()).toBe(GALLERY_PAGE)
    scrollToEnd()
    expect(tiles()).toBe(GALLERY_PAGE * 2)
    scrollToEnd()
    expect(tiles()).toBe(150)
  })
})
