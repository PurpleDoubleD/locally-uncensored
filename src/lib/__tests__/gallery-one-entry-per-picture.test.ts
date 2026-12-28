// @vitest-environment jsdom
/**
 * One file, one entry (Discord, 28.12.2026): however a picture is reported,
 * it stands in the gallery once, Delete takes its file along, and doubles a
 * user already has are joined at launch without touching a file.
 *
 * Run: npx vitest run src/lib/__tests__/gallery-one-entry-per-picture.test.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => [] as { cmd: string; args: unknown }[])
vi.mock('../../api/backend', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  isTauri: () => true,
  backendCall: vi.fn(async (cmd: string, args: unknown) => { calls.push({ cmd, args }); return { trashed: true, missing: false } }),
}))

import { useCreateStore, setGalleryUncapped, type GalleryItem } from '../../stores/createStore'
import { GALLERY_KEY, startGalleryPersistence } from '../gallery-persist'
import { deleteFate, deleteFateOf } from '../gallery-trash'
import { restoreFromOutputFolder, type ScannedFile } from '../gallery-restore'

const item = (id: string, extra: Partial<GalleryItem> = {}): GalleryItem => ({
  id, type: 'image', filename: 'a_00001_.png', subfolder: '', comfyType: 'output', prompt: 'a fox', negativePrompt: '',
  model: 'm.safetensors', modelType: 'sdxl', seed: 7, steps: 20, cfgScale: 5, sampler: 'euler', scheduler: 'normal',
  width: 512, height: 512, batchSize: 1, createdAt: 100, ...extra,
})
const store = () => useCreateStore.getState()
const ids = () => store().gallery.map((g) => g.id)
const trashed = () => calls.filter((c) => c.cmd === 'trash_comfy_output').map((c) => (c.args as { filename: string }).filename)
const settle = () => vi.waitFor(() => expect(trashed().length).toBeGreaterThan(0))

beforeEach(() => {
  calls.length = 0
  setGalleryUncapped(true)
  useCreateStore.setState({ backend: 'local', gallery: [], galleryFolders: [], galleryFolderOpen: null, isGenerating: false })
})

describe('a result that comes in twice', () => {
  it('is one entry, and deleting it moves the file to the bin', async () => {
    store().addToGallery(item('one'))
    store().addToGallery(item('two', { createdAt: 103 }))
    expect(ids()).toEqual(['one'])
    store().removeFromGallery('one')
    expect(ids()).toEqual([])
    await settle()
    expect(trashed()).toEqual(['a_00001_.png'])
  })

  it('the pictures of a batch stay, they are files of their own', () => {
    for (let i = 1; i <= 8; i++) store().addToGallery(item(`b${i}`, { filename: `a_0000${i}_.png` }))
    expect(ids()).toHaveLength(8)
  })

  it('another run on the same file name keeps its own entry and prompt', () => {
    store().addToGallery(item('one'))
    store().addToGallery(item('two', { prompt: 'a wolf' }))
    expect(ids()).toEqual(['two', 'one'])
  })

  it('cloud and Mac results are never taken for a ComfyUI file', () => {
    store().addToGallery(item('mac1', { localPath: '/a/1.png' }))
    store().addToGallery(item('mac2', { localPath: '/a/2.png' }))
    store().addToGallery(item('c1', { filename: '', jobId: 'j1' }))
    store().addToGallery(item('c2', { filename: '', jobId: 'j2' }))
    expect(ids()).toHaveLength(4)
  })
})

describe('Restore from the output folder', () => {
  const file: ScannedFile = { filename: 'a_00001_.png', subfolder: 'film/day1', kind: 'image', modifiedMs: 90, bytes: 5 }
  const scan = async () => ({ reachable: true, folder: 'x', files: [file], truncated: false })

  it('Windows says film\\day1, the scan film/day1: the same file, nothing is added', async () => {
    useCreateStore.setState({ gallery: [item('one', { subfolder: 'film\\day1' })] })
    expect((await restoreFromOutputFolder(scan, [])).added).toBe(0)
    expect(ids()).toEqual(['one'])
  })

  it('found on disk before the run filed it: the run takes the place, with the folder picked meanwhile', async () => {
    await restoreFromOutputFolder(scan, [])
    useCreateStore.setState((s) => ({ gallery: s.gallery.map((g) => ({ ...g, folderId: 'f1' })) }))
    store().addToGallery(item('run', { subfolder: 'film\\day1' }))
    expect(store().gallery).toHaveLength(1)
    expect(store().gallery[0]).toMatchObject({ id: 'run', prompt: 'a fox', folderId: 'f1' })
  })
})

describe('Delete', () => {
  it('a file another entry still shows stays, in either spelling of the folder', () => {
    const a = item('a', { subfolder: 'film\\day1' })
    const b = item('b', { subfolder: 'film/day1', prompt: 'another run' })
    expect(deleteFate(a, [b])).toBe('entry')
    expect(deleteFateOf([a, b])(a)).toBe('entry')
    expect(deleteFate(a, [])).toBe('trash')
  })
})

describe('doubles from before, at launch', () => {
  async function launch(stored: GalleryItem[], opts: { mirror?: GalleryItem[]; durable?: boolean } = {}) {
    const data = new Map<string, string>()
    if (opts.durable !== false) data.set(GALLERY_KEY, JSON.stringify({ state: { items: stored, deleted: [] }, version: 1 }))
    const start = async (memory: GalleryItem[]) => {
      let items = memory
      const handle = await startGalleryPersistence<GalleryItem>({
        storage: { getItem: async (k) => data.get(k) ?? null, setItem: async (k, v) => { data.set(k, v) }, removeItem: async (k) => { data.delete(k) } },
        readFailed: () => false, durable: opts.durable !== false,
        getItems: () => items, setItems: (n) => { items = n }, subscribe: () => () => {}, setUncapped: () => {}, waitMs: 0,
      })
      await handle.flush()
      return items
    }
    return { items: await start(opts.mirror ?? stored), again: () => start(opts.mirror ?? stored), saved: () => JSON.parse(data.get(GALLERY_KEY)!).state as { items: GalleryItem[]; deleted: string[] } }
  }
  const stored = [
    item('new', { filename: 'n.png', createdAt: 300 }),
    item('b', { createdAt: 201, folderId: 'f1', tags: ['fox'] }),
    item('a', { createdAt: 200, hidden: true, tags: ['keep'] }),
    item('old', { filename: 'o.png', createdAt: 10 }),
  ]

  it('are joined with folder and tags kept, nothing else changes, no file is touched', async () => {
    const { items, saved } = await launch(stored)
    expect(items.map((g) => g.id)).toEqual(['new', 'b', 'old'])
    expect(items[1]).toMatchObject({ folderId: 'f1', tags: ['fox', 'keep'] })
    expect(items[1].hidden).toBeUndefined()
    expect(saved().items.map((g) => g.id)).toEqual(['new', 'b', 'old'])
    expect(calls).toEqual([])
  })

  it('do not come back from the small copy at the next launch', async () => {
    const l = await launch(stored)
    expect(l.saved().deleted).toContain('a')
    expect((await l.again()).map((g) => g.id)).toEqual(['new', 'b', 'old'])
  })

  it('are joined without IndexedDB too', async () => {
    expect((await launch(stored, { durable: false })).items.map((g) => g.id)).toEqual(['new', 'b', 'old'])
  })

  it('different runs, cloud and Mac entries all stay', async () => {
    const all = [
      item('r1'), item('r2', { seed: 8 }), item('c1', { filename: '', jobId: 'j1' }), item('c2', { filename: '', jobId: 'j2' }),
      item('m1', { filename: '', localPath: '/a.png' }), item('m2', { filename: '', localPath: '/b.png' }),
    ]
    expect((await launch(all)).items).toHaveLength(6)
  })
})
