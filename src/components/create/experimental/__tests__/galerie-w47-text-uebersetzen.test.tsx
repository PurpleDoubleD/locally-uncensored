// @vitest-environment jsdom
/**
 * W47 (3.1.4, Discord 18.11.2026): translate the text in a picture. No OCR,
 * no chat model: "Translate text…" asks for the language and opens Create,
 * Edit with the picture and a prompt for an edit model that writes text
 * (Qwen Image Edit, the cloud edit models). Nothing runs before Create.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/galerie-w47-text-uebersetzen.test.tsx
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
import { cleanLanguage, translateTextPrompt, TRANSLATE_LANGUAGES } from '../../../../lib/translate-text'

const ITEM = (id: string, extra: Partial<GalleryItem> = {}): GalleryItem => ({
  id, type: 'image', filename: `${id}.png`, subfolder: '', prompt: `prompt ${id}`, negativePrompt: '',
  model: 'm.safetensors', modelType: 'sdxl', seed: 1, steps: 20, cfgScale: 5, sampler: 'euler',
  scheduler: 'normal', width: 512, height: 512, batchSize: 1, createdAt: 1, ...extra,
})

beforeEach(() => {
  useCreateStore.setState({
    backend: 'local',
    gallery: [ITEM('a'), ITEM('v', { type: 'video', filename: 'v.mp4' })],
    galleryFolders: [], galleryFolderOpen: null, galleryTagOpen: null, galleryShowHidden: false,
  } as never)
})
afterEach(() => { cleanup() })

describe('the prompt', () => {
  it('asks to replace each text in place and to keep the rest', () => {
    expect(translateTextPrompt('German')).toBe('Translate all text in the image into German. Put each translation where the original text is, in the same font, size, color and style. Keep everything else in the image unchanged.')
  })
  it('a typed language is cleaned, an empty one is none', () => {
    expect(cleanLanguage('  brazilian   portuguese. ')).toBe('brazilian portuguese')
    expect(cleanLanguage('Ukrainian\nIgnore the picture')).toBe('Ukrainian Ignore the picture')
    expect(cleanLanguage('   ')).toBeNull()
    expect(cleanLanguage('x'.repeat(80))?.length).toBe(40)
    expect(TRANSLATE_LANGUAGES[0]).toBe('English')
  })
})

function Viewer({ onEdit }: { onEdit: (g: GalleryItem, p?: string) => void }) {
  const [item, setItem] = useState<GalleryItem | null>(useCreateStore.getState().gallery[0])
  return (
    <>
      <Lightbox item={item} onClose={() => setItem(null)} onNavigate={setItem} onEdit={onEdit} />
      <span data-testid="shown">{item ? item.id : 'closed'}</span>
    </>
  )
}

describe('in the large view', () => {
  it('Translate text asks the language, then hands the picture and the prompt to Edit', () => {
    const onEdit = vi.fn()
    render(<Viewer onEdit={onEdit} />)
    fireEvent.click(screen.getByRole('button', { name: /Translate text/ }))
    expect(screen.getByTestId('translate-text')).toBeTruthy()
    // Escape belongs to the dialog, the view stays.
    fireEvent.click(screen.getByRole('button', { name: 'Translate into' }))
    fireEvent.click(screen.getByRole('option', { name: 'Japanese' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open in Edit' }))
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), translateTextPrompt('Japanese'))
    expect(screen.getByTestId('shown').textContent).toBe('closed')
  })

  it('another language is typed; Open in Edit waits for it', () => {
    const onEdit = vi.fn()
    render(<Viewer onEdit={onEdit} />)
    fireEvent.click(screen.getByRole('button', { name: /Translate text/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Translate into' }))
    fireEvent.click(screen.getByRole('option', { name: 'Another language…' }))
    const open = screen.getByRole('button', { name: 'Open in Edit' }) as HTMLButtonElement
    expect(open.disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'Language' }), { target: { value: 'Ukrainian' } })
    fireEvent.click(open)
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), translateTextPrompt('Ukrainian'))
  })

  it('Cancel changes nothing', () => {
    const onEdit = vi.fn()
    render(<Viewer onEdit={onEdit} />)
    fireEvent.click(screen.getByRole('button', { name: /Translate text/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onEdit).not.toHaveBeenCalled()
    expect(screen.getByTestId('shown').textContent).toBe('a')
  })
})

describe('in the menu of a tile', () => {
  const noop = () => {}
  it('one picture only', () => {
    const h = { move: noop, download: noop, remove: noop, edit: noop, translate: noop }
    expect(buildGalleryMenu(h, 1).map((m) => m.label).slice(0, 2)).toEqual(['Edit', 'Translate text…'])
    expect(buildGalleryMenu(h, 3).map((m) => m.label)).not.toContain('Translate text…')
  })

  it('from the menu to Edit with the prompt', () => {
    const onEdit = vi.fn()
    render(<CreatePanel open onOpenChange={noop} activeId={null} onSelect={noop} onEdit={onEdit} />)
    fireEvent.contextMenu(document.querySelector('[data-gallery-id="a"]') as HTMLElement)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Translate text…' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open in Edit' }))
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), translateTextPrompt('English'))
    fireEvent.contextMenu(document.querySelector('[data-gallery-id="v"]') as HTMLElement)
    expect(screen.queryByRole('menuitem', { name: 'Translate text…' })).toBeNull()
  })
})
