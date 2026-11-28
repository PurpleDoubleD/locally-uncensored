// @vitest-environment jsdom
/**
 * W15-Zusatz (3.1.4, Discord 19.11. und 23.11.2026): the gallery gets
 *  - the folder list in an order set by hand (up and down in "Folders"),
 *  - an "Uncategorized" filter for the entries in no folder,
 *  - Delete, "Open file location" and fullscreen in the large view.
 * Delete asks first and goes the way of the gallery panel: a local file to the
 * bin (lib/gallery-trash.ts). Folders stay labels, no file is moved.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/galerie-w15-ordner-und-grossansicht.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'

const host = vi.hoisted(() => ({ tauri: true, calls: [] as Array<[string, unknown]>, fail: null as string | null, full: [] as boolean[] }))
vi.mock('../CreateContext', () => ({
  useCreateExp: () => ({ quota: null, enhanceVideo: vi.fn() }),
}))
vi.mock('../useComfyMedia', () => ({
  useComfyMedia: () => ({ src: 'blob:media', onError: vi.fn(), onLoad: vi.fn() }),
}))
vi.mock('../../../../api/mlx-image', () => ({ isMlxImageHost: () => false, MLX_MODEL_PREFIX: 'MLX ' }))
vi.mock('../../../../api/backend', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  isTauri: () => host.tauri,
  backendCall: vi.fn(async (cmd: string, args: unknown) => {
    host.calls.push([cmd, args])
    if (cmd === 'reveal_comfy_output' && host.fail) throw new Error(host.fail)
    return null
  }),
}))
vi.mock('../../../../lib/window-fullscreen', () => ({
  setWindowFullscreen: vi.fn(async (on: boolean) => { host.full.push(on) }),
}))

import { useCreateStore, type GalleryItem } from '../../../../stores/createStore'
import { Lightbox } from '../Lightbox'
import { FolderFilter, ManageFoldersModal } from '../GalleryFolders'
import { CreatePanel, emptyLine } from '../CreatePanel'
import { inFolderView, itemsInFolder, moveFolder, UNSORTED_VIEW } from '../../../../lib/gallery-folders'
import { revealWay } from '../../../../lib/gallery-reveal'

const ITEM = (id: string, extra: Partial<GalleryItem> = {}): GalleryItem => ({
  id, type: 'image', filename: `${id}.png`, subfolder: '', prompt: `prompt ${id}`, negativePrompt: '',
  model: 'm.safetensors', modelType: 'sdxl', seed: 1, steps: 20, cfgScale: 5, sampler: 'euler',
  scheduler: 'normal', width: 512, height: 512, batchSize: 1, createdAt: 1, ...extra,
})
const st = () => useCreateStore.getState()

beforeEach(() => {
  host.tauri = true
  host.calls = []
  host.fail = null
  host.full = []
  useCreateStore.setState({
    backend: 'local',
    gallery: [ITEM('a', { folderId: 'f-1' }), ITEM('b'), ITEM('c', { folderId: 'f-2' }), ITEM('d')],
    galleryFolders: [{ id: 'f-1', name: 'Portraits' }, { id: 'f-2', name: 'Done' }, { id: 'f-3', name: 'Later' }],
    galleryFolderOpen: null, galleryTagOpen: null, galleryShowHidden: false,
  } as never)
})
afterEach(() => { cleanup() })

describe('the rules', () => {
  it('Uncategorized is every entry in no folder, and never a folder of its own', () => {
    expect(itemsInFolder(st().gallery, UNSORTED_VIEW).map((g) => g.id)).toEqual(['b', 'd'])
    expect(inFolderView({ folderId: 'f-1' }, UNSORTED_VIEW)).toBe(false)
    expect(inFolderView({}, null)).toBe(true)
    st().setGalleryFolderOpen(UNSORTED_VIEW)
    expect(st().galleryFolderOpen).toBe(UNSORTED_VIEW)
    // A new result made while it is open stays in no folder.
    st().addToGallery(ITEM('e'))
    expect(st().gallery.find((g) => g.id === 'e')?.folderId).toBeUndefined()
  })

  it('a folder moves a place up or down, and stays at the ends', () => {
    const f = st().galleryFolders
    expect(moveFolder(f, 'f-3', -1).map((x) => x.id)).toEqual(['f-1', 'f-3', 'f-2'])
    expect(moveFolder(f, 'f-1', -1).map((x) => x.id)).toEqual(['f-1', 'f-2', 'f-3'])
    expect(moveFolder(f, 'f-3', 1).map((x) => x.id)).toEqual(['f-1', 'f-2', 'f-3'])
    st().moveGalleryFolder('f-1', 1)
    expect(st().galleryFolders.map((x) => x.id)).toEqual(['f-2', 'f-1', 'f-3'])
  })

  it('only a local render has a file to show', () => {
    expect(revealWay(ITEM('x'))).toBe('comfy')
    expect(revealWay(ITEM('x', { localPath: '/Users/a/images/x.png' }))).toBe('mac')
    expect(revealWay(ITEM('x', { jobId: 'job-1' }))).toBeNull()
    expect(revealWay(ITEM('x', { remoteUrl: 'https://x/y.png' }))).toBeNull()
    expect(revealWay(ITEM('x', { comfyType: 'temp' }))).toBeNull()
  })
})

describe('the gallery panel', () => {
  it('the filter offers Uncategorized after All, and shows those entries', () => {
    render(<FolderFilter />)
    fireEvent.click(screen.getByRole('button', { name: 'Show folder' }))
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['All (4)', 'Uncategorized (2)', 'Portraits (1)', 'Done (1)', 'Later (0)'])
    fireEvent.click(screen.getByRole('option', { name: 'Uncategorized (2)' }))
    expect(st().galleryFolderOpen).toBe(UNSORTED_VIEW)
  })

  it('an empty Uncategorized view says why', () => {
    expect(emptyLine(3, { folder: true, unsorted: true, tag: false, hidden: false })).toBe('Everything is in a folder.')
    useCreateStore.setState({ gallery: [ITEM('a', { folderId: 'f-1' })], galleryFolderOpen: UNSORTED_VIEW } as never)
    render(<CreatePanel open onOpenChange={() => {}} activeId={null} onSelect={() => {}} />)
    expect(screen.getByText('Everything is in a folder.')).toBeTruthy()
  })

  it('Folders orders the list by hand, the filter follows', () => {
    render(<ManageFoldersModal open onClose={() => {}} />)
    expect((screen.getByRole('button', { name: 'Move folder Portraits up' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Move folder Later down' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Move folder Later up' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move folder Later up' }))
    expect(st().galleryFolders.map((f) => f.name)).toEqual(['Later', 'Portraits', 'Done'])
    cleanup()
    render(<FolderFilter />)
    fireEvent.click(screen.getByRole('button', { name: 'Show folder' }))
    expect(screen.getAllByRole('option').map((o) => o.textContent).slice(2)).toEqual(['Later (0)', 'Portraits (1)', 'Done (1)'])
  })
})

function Viewer({ start }: { start: string }) {
  const [item, setItem] = useState<GalleryItem | null>(st().gallery.find((g) => g.id === start) ?? null)
  return (
    <>
      <Lightbox item={item} onClose={() => setItem(null)} onNavigate={setItem} />
      <span data-testid="shown">{item ? item.id : 'closed'}</span>
    </>
  )
}
const shown = () => screen.getByTestId('shown').textContent
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })

describe('the large view', () => {
  it('Delete asks first: Cancel keeps the entry, Delete takes it and shows the next', () => {
    render(<Viewer start="b" />)
    const del = screen.getByRole('button', { name: 'Delete' })
    expect(del.getAttribute('title')).toBe('Delete (moves the file to the Recycle Bin)')
    fireEvent.click(del)
    const ask = screen.getByTestId('lightbox-delete-confirm')
    expect(ask.textContent).toContain('Delete 1 item? Its file moves to the Recycle Bin.')
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }))
    expect(st().gallery.map((g) => g.id)).toContain('b')
    expect(shown()).toBe('b')
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(screen.getByTestId('lightbox-delete-confirm')).getByRole('button', { name: 'Delete' }))
    expect(st().gallery.map((g) => g.id)).not.toContain('b')
    expect(shown()).toBe('c')
  })

  it('a cloud result says it only leaves the gallery', () => {
    useCreateStore.setState({ gallery: [ITEM('a', { jobId: 'job-1' })] } as never)
    render(<Viewer start="a" />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.getByTestId('lightbox-delete-confirm').textContent).toContain('The copy in your cloud account stays.')
    // And it has no file on this computer to show.
    expect(screen.queryByRole('button', { name: /Open file location/ })).toBeNull()
  })

  it('Open file location shows the render of the output folder, an error is said in the view', async () => {
    useCreateStore.setState({ gallery: [ITEM('a', { subfolder: 'video' })] } as never)
    render(<Viewer start="a" />)
    fireEvent.click(screen.getByRole('button', { name: /Open file location/ }))
    await flush()
    expect(host.calls).toEqual([['reveal_comfy_output', { filename: 'a.png', subfolder: 'video' }]])
    host.fail = 'a.png is no longer in the ComfyUI output folder.'
    fireEvent.click(screen.getByRole('button', { name: /Open file location/ }))
    await flush()
    expect(screen.getByRole('status').textContent).toBe('a.png is no longer in the ComfyUI output folder.')
  })

  it('a Mac render is shown through the Mac command', async () => {
    useCreateStore.setState({ gallery: [ITEM('a', { filename: undefined, localPath: '/Users/x/Library/images/a.png' })] } as never)
    render(<Viewer start="a" />)
    fireEvent.click(screen.getByRole('button', { name: /Open file location/ }))
    await flush()
    expect(host.calls).toEqual([['mlx_output_reveal', { args: { path: '/Users/x/Library/images/a.png' } }]])
  })

  it('no Open file location in a browser', () => {
    host.tauri = false
    render(<Viewer start="a" />)
    expect(screen.queryByRole('button', { name: /Open file location/ })).toBeNull()
  })

  it('fullscreen: the button and F, Escape leaves it first, closing the view leaves it too', async () => {
    render(<Viewer start="a" />)
    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
    await flush()
    expect(host.full).toEqual([true])
    // Only the way out stays on the picture.
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Leave fullscreen' })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    await flush()
    expect(host.full).toEqual([true, false])
    expect(shown()).toBe('a')
    fireEvent.keyDown(window, { key: 'f' })
    await flush()
    expect(host.full).toEqual([true, false, true])
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.keyDown(window, { key: 'Escape' })
    await flush()
    expect(shown()).toBe('closed')
    expect(host.full.at(-1)).toBe(false)
  })
})
