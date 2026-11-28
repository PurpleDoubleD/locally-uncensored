/**
 * @vitest-environment jsdom
 *
 * 3.1.4: what the 3D view says when it has no model to show. "Expired" only
 * when the server says the file is gone; a moment without network offers
 * Try again and the download; a view that cannot draw says so and keeps the
 * download.
 */
import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest'
import { createElement, StrictMode } from 'react'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

const fetchModel = vi.fn()
const createMeshViewer = vi.fn()
const saveBytes = vi.fn<(...a: unknown[]) => Promise<void>>(async () => {})
vi.mock('../../../lib/three/model-fetch', () => ({ fetchModel: (...a: unknown[]) => fetchModel(...a) }))
vi.mock('../../../lib/three/mesh-viewer', () => ({ webglAvailable: () => true, createMeshViewer: (...a: unknown[]) => createMeshViewer(...a) }))
vi.mock('../../../lib/three/mesh-poster', () => ({ readPoster: async () => 'x', writePoster: async () => {} }))
vi.mock('../../create/experimental/galleryDownload', () => ({ saveBytes: (...a: unknown[]) => saveBytes(...a) }))
vi.mock('../../../api/blender', () => ({
  BLENDER_TEXT: { opening: '', making: {}, stop: '', failed: '' }, blenderMenu: () => [], blenderMenuHint: () => null, blenderModelName: () => 'm',
  blenderPossible: () => false, getBlenderStatus: async () => null, makeWithBlender: vi.fn(), openInBlender: vi.fn(), stopBlender: vi.fn(),
}))

import ModelViewer, { VIEWER_TEXT } from '../ModelViewer'
import { MeshLoadError, NOT_A_MODEL } from '../../../lib/three/mesh-load'

const GLB = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0])
const item = { id: 'g1', jobId: 'job-1', remoteUrl: 'https://store/old', filename: 'a.glb', type: '3d' } as never
const viewer = () => ({ load: vi.fn(async () => ({ root: {}, triangles: 12, blockedUrls: 0 })), setLook: vi.fn(), setBackdrop: vi.fn(), setAutoTurn: vi.fn(), reset: vi.fn(), poster: () => null, model: () => null, dispose: vi.fn() })

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
beforeEach(() => { fetchModel.mockReset(); createMeshViewer.mockReset(); saveBytes.mockClear(); createMeshViewer.mockImplementation(viewer) })
afterEach(cleanup)

const state = () => screen.getByTestId('model-viewer-state').textContent
const phase = () => screen.getByTestId('model-viewer').getAttribute('data-phase')

describe('the 3D view says the right thing', () => {
  it('a model the server says is gone: "expired", no try again', async () => {
    fetchModel.mockResolvedValue({ ok: false, why: 'gone' })
    render(createElement(ModelViewer, { item }))
    await waitFor(() => expect(state()).toBe(VIEWER_TEXT.gone))
    expect(screen.queryByTestId('mv-try-again')).toBeNull()
  })
  it('a signed-out account is asked to sign in', async () => {
    fetchModel.mockResolvedValue({ ok: false, why: 'signed-out' })
    render(createElement(ModelViewer, { item }))
    await waitFor(() => expect(state()).toBe(VIEWER_TEXT.signedOut))
    expect(state()).not.toMatch(/expired/i)
  })
  it('no network: try again opens the model on the second go', async () => {
    fetchModel.mockResolvedValueOnce({ ok: false, why: 'unreachable' }).mockResolvedValueOnce({ ok: true, bytes: GLB })
    render(createElement(ModelViewer, { item }))
    await waitFor(() => expect(state()).toBe(VIEWER_TEXT.unreachable))
    expect(state()).not.toMatch(/expired/i)
    fireEvent.click(screen.getByTestId('mv-try-again'))
    await waitFor(() => expect(phase()).toBe('ready'))
    expect(fetchModel).toHaveBeenCalledTimes(2)
  })
  it('no network: the download asks once more and saves the file', async () => {
    fetchModel.mockResolvedValueOnce({ ok: false, why: 'unreachable' }).mockResolvedValueOnce({ ok: true, bytes: GLB })
    render(createElement(ModelViewer, { item }))
    await waitFor(() => expect(phase()).toBe('unreachable'))
    fireEvent.click(screen.getByTestId('mv-download-again'))
    await waitFor(() => expect(saveBytes).toHaveBeenCalledWith(GLB, 'lu-g1.glb', 'glb'))
  })
  it('a view that cannot draw says so and keeps the download', async () => {
    fetchModel.mockResolvedValue({ ok: true, bytes: GLB })
    createMeshViewer.mockImplementation(() => { throw new Error('Error creating WebGL context.') })
    render(createElement(ModelViewer, { item }))
    await waitFor(() => expect(state()).toBe(VIEWER_TEXT.showFailed))
    fireEvent.click(screen.getByTestId('mv-download'))
    await waitFor(() => expect(saveBytes).toHaveBeenCalledWith(GLB, 'lu-g1.glb', 'glb'))
    expect(fetchModel).toHaveBeenCalledTimes(1)
  })
  it('a file that is no model says so', async () => {
    fetchModel.mockResolvedValue({ ok: true, bytes: GLB })
    createMeshViewer.mockImplementation(() => ({ ...viewer(), load: async () => { throw new MeshLoadError(NOT_A_MODEL, 'not-glb') } }))
    render(createElement(ModelViewer, { item }))
    await waitFor(() => expect(state()).toBe(NOT_A_MODEL))
  })
  it('a fresh link written into the gallery does not fetch the model again', async () => {
    fetchModel.mockResolvedValue({ ok: true, bytes: GLB })
    const { rerender } = render(createElement(ModelViewer, { item }))
    await waitFor(() => expect(phase()).toBe('ready'))
    rerender(createElement(ModelViewer, { item: { ...(item as object), remoteUrl: 'https://store/fresh' } as never }))
    await new Promise((r) => setTimeout(r, 20))
    expect(fetchModel).toHaveBeenCalledTimes(1)
    expect(createMeshViewer).toHaveBeenCalledTimes(1)
  })
  it('a view never draws on a canvas whose context was handed back (strict mode mounts twice)', async () => {
    fetchModel.mockResolvedValue({ ok: true, bytes: GLB })
    render(createElement(StrictMode, null, createElement(ModelViewer, { item })))
    await waitFor(() => expect(phase()).toBe('ready'))
    const canvases = createMeshViewer.mock.calls.map((c) => c[0] as HTMLCanvasElement)
    expect(new Set(canvases).size).toBe(canvases.length)
    expect(screen.getAllByTestId('model-viewer-canvas')).toHaveLength(1)
    expect(canvases[canvases.length - 1].isConnected).toBe(true)
  })
  it('closing the view hands the viewer back', async () => {
    fetchModel.mockResolvedValue({ ok: true, bytes: GLB })
    const v = viewer()
    createMeshViewer.mockImplementation(() => v)
    const { unmount } = render(createElement(ModelViewer, { item }))
    await waitFor(() => expect(phase()).toBe('ready'))
    unmount()
    expect(v.dispose).toHaveBeenCalledTimes(1)
  })
})
