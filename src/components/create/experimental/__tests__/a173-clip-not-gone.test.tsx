// @vitest-environment jsdom
/**
 * A173 / GH #394: a clip that is in the ComfyUI output folder but does not
 * play in this window said "This file is no longer in the ComfyUI output
 * folder", and the CORS banner came up although nothing was blocked.
 *
 * The proxy read the bytes, so a further error of the element is about
 * playing (a codec WebKitGTK lacks), not about the file. Gone is only what
 * ComfyUI answers with 404. The banner waits until the blob has loaded.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/a173-clip-not-gone.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'

vi.mock('../../../../api/backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../api/backend')>()),
  isComfyLocal: () => true,
}))
vi.mock('../galleryUrl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../galleryUrl')>()),
  comfyBlob: vi.fn(),
  recoverGalleryUrl: vi.fn(),
}))

import { comfyBlob, recoverGalleryUrl } from '../galleryUrl'
import { useComfyMedia } from '../useComfyMedia'
import { useCreateStore, type GalleryItem } from '../../../../stores/createStore'

const CLIP: GalleryItem = {
  id: 'clip-1', type: 'video', filename: 'LU_00001.mp4', subfolder: '', prompt: 'p', negativePrompt: '',
  model: 'm', modelType: 'unknown', seed: 1, steps: 1, cfgScale: 1, sampler: 's', scheduler: 's',
  width: 8, height: 8, batchSize: 1, createdAt: 1,
} as GalleryItem

const stored = () => useCreateStore.getState().gallery.find((g) => g.id === CLIP.id)!

beforeEach(() => {
  vi.mocked(comfyBlob).mockReset()
  vi.mocked(recoverGalleryUrl).mockReset()
  useCreateStore.setState({ gallery: [CLIP], comfyCorsBlocked: false })
})
afterEach(() => { cleanup() })

describe('a clip whose bytes were read but which does not play', () => {
  it('says the window cannot play it, not that the file is gone, and raises no CORS banner', async () => {
    vi.mocked(comfyBlob).mockResolvedValueOnce({ kind: 'ok', url: 'blob:clip' })
    const { result } = renderHook(() => useComfyMedia(CLIP))

    act(() => result.current.onError())
    await waitFor(() => expect(result.current.src).toBe('blob:clip'))
    // The blob is in the player and has not loaded yet: no banner so far.
    expect(useCreateStore.getState().comfyCorsBlocked).toBe(false)

    // The blob errors too: the WebView cannot decode the clip.
    act(() => result.current.onError())
    expect(stored().unavailable).toBe(true)
    expect(stored().unavailableReason).toBe('unplayable')
    expect(recoverGalleryUrl).not.toHaveBeenCalled()
    expect(useCreateStore.getState().comfyCorsBlocked).toBe(false)
  })

  it('is not retried when ComfyUI comes back, nothing about the engine changes it', () => {
    useCreateStore.setState({
      comfyRunning: false,
      gallery: [{ ...CLIP, unavailable: true, unavailableReason: 'unplayable' }],
    })
    useCreateStore.getState().setComfyRunning(true)
    expect(stored().unavailableReason).toBe('unplayable')
    expect(stored().reloadKey).toBeUndefined()
  })
})

describe('COUNTER-CHECK: the CORS rescue still works and still says so', () => {
  it('raises the banner once the blob has really loaded', async () => {
    vi.mocked(comfyBlob).mockResolvedValueOnce({ kind: 'ok', url: 'blob:clip' })
    const { result } = renderHook(() => useComfyMedia(CLIP))
    act(() => result.current.onError())
    await waitFor(() => expect(result.current.src).toBe('blob:clip'))
    act(() => result.current.onLoad())
    expect(useCreateStore.getState().comfyCorsBlocked).toBe(true)
    expect(stored().unavailable).toBeUndefined()
  })
})

describe('gone is only a 404', () => {
  it('a 404 from the proxy marks the file gone', async () => {
    vi.mocked(comfyBlob).mockResolvedValueOnce({ kind: 'missing' })
    const { result } = renderHook(() => useComfyMedia(CLIP))
    act(() => result.current.onError())
    await waitFor(() => expect(stored().unavailableReason).toBe('gone'))
    expect(recoverGalleryUrl).not.toHaveBeenCalled()
  })

  it('any other proxy failure goes to recoverGalleryUrl, which asks for the file itself', async () => {
    vi.mocked(comfyBlob).mockResolvedValueOnce({ kind: 'failed' })
    const { result } = renderHook(() => useComfyMedia(CLIP))
    act(() => result.current.onError())
    await waitFor(() => expect(recoverGalleryUrl).toHaveBeenCalledTimes(1))
    expect(stored().unavailableReason).toBeUndefined()
  })
})
