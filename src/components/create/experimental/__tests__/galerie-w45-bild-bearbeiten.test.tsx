// @vitest-environment jsdom
/**
 * W45 (3.1.4, Discord 18.11.2026): "edit photos in the gallery". No editor of
 * its own: a picture of the gallery goes into Create, Edit as its source,
 * from the large view and from the menu of a tile. Nothing runs before the
 * user presses Create.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/galerie-w45-bild-bearbeiten.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'

vi.mock('../CreateContext', () => ({
  useCreateExp: () => ({ quota: null, enhanceVideo: vi.fn() }),
}))
vi.mock('../useComfyMedia', () => ({
  useComfyMedia: () => ({ src: 'blob:media', onError: vi.fn(), onLoad: vi.fn() }),
}))
vi.mock('../../../../api/mlx-image', () => ({ isMlxImageHost: () => false, MLX_MODEL_PREFIX: 'MLX ' }))

import { useCreateStore, type GalleryItem } from '../../../../stores/createStore'
import { Lightbox } from '../Lightbox'
import { CreatePanel } from '../CreatePanel'
import { buildGalleryMenu } from '../gallerySelection'
import { editGalleryPicture } from '../galleryEdit'

const ITEM = (id: string, extra: Partial<GalleryItem> = {}): GalleryItem => ({
  id, type: 'image', filename: `${id}.png`, subfolder: '', prompt: `prompt ${id}`, negativePrompt: '',
  model: 'm.safetensors', modelType: 'sdxl', seed: 1, steps: 20, cfgScale: 5, sampler: 'euler',
  scheduler: 'normal', width: 512, height: 512, batchSize: 1, createdAt: 1, ...extra,
})
const st = () => useCreateStore.getState()
const REF = { filename: 'upload-a.png', url: 'blob:a', width: 512, height: 512 }

beforeEach(() => {
  useCreateStore.setState({
    backend: 'local', source: null, prompt: 'left from Image',
    gallery: [ITEM('a'), ITEM('v', { type: 'video', filename: 'v.mp4' }), ITEM('gone', { unavailable: true })],
    galleryFolders: [], galleryFolderOpen: null, galleryTagOpen: null, galleryShowHidden: false,
  } as never)
  st().setIntent('image')
})
afterEach(() => { cleanup() })

describe('into Edit', () => {
  it('the picture becomes the source of Edit, nothing runs', async () => {
    const adopt = vi.fn(async () => REF)
    expect(await editGalleryPicture(ITEM('a'), adopt as never)).toBeNull()
    expect(st().intent()).toBe('edit')
    expect(st().source?.filename).toBe('upload-a.png')
    expect(st().isGenerating).toBeFalsy()
  })

  it('a prompt prepared by the caller is set, none keeps what the field has', async () => {
    await editGalleryPicture(ITEM('a'), (async () => REF) as never, 'Translate all text')
    expect(st().prompt).toBe('Translate all text')
  })

  it('a picture that cannot be loaded says so', async () => {
    const err = await editGalleryPicture(ITEM('a'), (async () => { throw new Error('404') }) as never)
    expect(err).toBe('Could not load the picture for editing: 404')
  })
})

function Viewer({ start, onEdit }: { start: string; onEdit?: (g: GalleryItem) => void }) {
  const [item, setItem] = useState<GalleryItem | null>(st().gallery.find((g) => g.id === start) ?? null)
  return (
    <>
      <Lightbox item={item} onClose={() => setItem(null)} onNavigate={setItem} onEdit={onEdit} />
      <span data-testid="shown">{item ? item.id : 'closed'}</span>
    </>
  )
}

describe('in the large view', () => {
  it('Edit hands the picture over and closes the view', () => {
    const onEdit = vi.fn()
    render(<Viewer start="a" onEdit={onEdit} />)
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }))
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }))
    expect(screen.getByTestId('shown').textContent).toBe('closed')
  })

  it('not for a video, a lost file, or where Edit is not available', () => {
    render(<Viewer start="v" onEdit={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /^Edit$/ })).toBeNull()
    cleanup()
    render(<Viewer start="gone" onEdit={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /^Edit$/ })).toBeNull()
    cleanup()
    render(<Viewer start="a" />)
    expect(screen.queryByRole('button', { name: /^Edit$/ })).toBeNull()
  })
})

describe('in the menu of a tile', () => {
  const noop = () => {}
  it('Edit leads the menu for one picture, never for several', () => {
    const h = { move: noop, download: noop, remove: noop, edit: noop }
    expect(buildGalleryMenu(h, 1).map((m) => m.label)[0]).toBe('Edit')
    expect(buildGalleryMenu(h, 2).map((m) => m.label)).not.toContain('Edit')
    expect(buildGalleryMenu({ move: noop, download: noop, remove: noop }, 1).map((m) => m.label)).not.toContain('Edit')
  })

  it('a right click on a picture offers Edit, a video does not', () => {
    const onEdit = vi.fn()
    render(<CreatePanel open onOpenChange={noop} activeId={null} onSelect={noop} onEdit={onEdit} />)
    const tile = (id: string) => document.querySelector(`[data-gallery-id="${id}"]`) as HTMLElement
    fireEvent.contextMenu(tile('a'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }))
    fireEvent.contextMenu(tile('v'))
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull()
  })
})
