/**
 * 3.1.4: a cloud 3D result opened after its one-hour link ran out said
 * "expired" on the web while the file was still there. The desktop asked for
 * a fresh link, but said "no longer available" also when the server just
 * could not be reached. Gone is now only what the server says is gone.
 */
import { describe, it, expect, vi } from 'vitest'
import { fetchModel, type ModelFetchDeps } from '../model-fetch'
import { MediaRequestError } from '../../render/data-url'
import { CloudJobError } from '../../../api/cloud/client'
import type { GalleryItem } from '../../../stores/createStore'

const GLB = new Uint8Array([0x67, 0x6c, 0x54, 0x46])
const item = (over: Partial<GalleryItem> = {}) => ({ id: 'g1', jobId: 'job-1', remoteUrl: 'https://store/old', filename: 'a.glb', type: '3d', ...over }) as unknown as GalleryItem

function deps(over: Partial<ModelFetchDeps> = {}): ModelFetchDeps {
  return {
    blob: vi.fn(async (url: string) => {
      if (url === 'https://store/old') throw new MediaRequestError(400)
      return new Blob([GLB])
    }),
    freshUrl: vi.fn(async () => 'https://store/fresh'),
    local: vi.fn(async () => new Blob([GLB])),
    remember: vi.fn(),
    forget: vi.fn(),
    ...over,
  }
}

describe('fetching a 3D model', () => {
  it('an old link is refused, the job gives a fresh one, the model opens', async () => {
    const d = deps()
    const got = await fetchModel(item(), d)
    expect(got).toEqual({ ok: true, bytes: GLB })
    expect(d.freshUrl).toHaveBeenCalledWith('job-1')
    expect(d.remember).toHaveBeenCalledWith(expect.objectContaining({ id: 'g1' }), 'https://store/fresh')
  })
  it('a link that still works is not asked again', async () => {
    const d = deps({ blob: vi.fn(async () => new Blob([GLB])) })
    expect((await fetchModel(item(), d)).ok).toBe(true)
    expect(d.freshUrl).not.toHaveBeenCalled()
  })
  it('a job that keeps no file any more is gone, and the gallery is told', async () => {
    const d = deps({ freshUrl: async () => null })
    expect(await fetchModel(item(), d)).toEqual({ ok: false, why: 'gone' })
    expect(d.forget).toHaveBeenCalledWith(expect.objectContaining({ id: 'g1' }))
  })
  it('a job the server does not know is gone', async () => {
    const d = deps({ freshUrl: async () => { throw new CloudJobError('not found', 404) } })
    expect(await fetchModel(item(), d)).toEqual({ ok: false, why: 'gone' })
  })
  it('a fresh link the storage refuses is gone', async () => {
    const d = deps({ blob: async () => { throw new MediaRequestError(400) } })
    expect(await fetchModel(item(), d)).toEqual({ ok: false, why: 'gone' })
  })
  it('a signed-out account is asked to sign in, not told "expired"', async () => {
    const d = deps({ freshUrl: async () => { throw new CloudJobError('sign in', 401) } })
    expect(await fetchModel(item(), d)).toEqual({ ok: false, why: 'signed-out' })
  })
  it('no network is "try again", not "expired"', async () => {
    const offline = async () => { throw new TypeError('Load failed') }
    const d = deps({ blob: offline, freshUrl: offline })
    expect(await fetchModel(item(), d)).toEqual({ ok: false, why: 'unreachable' })
    expect(d.forget).not.toHaveBeenCalled()
    expect(await fetchModel(item(), deps({ freshUrl: async () => { throw new CloudJobError('busy', 503) } }))).toEqual({ ok: false, why: 'unreachable' })
    const storageDown = deps({ blob: async (u) => { throw u === 'https://store/old' ? new MediaRequestError(400) : new MediaRequestError(503) } })
    expect(await fetchModel(item(), storageDown)).toEqual({ ok: false, why: 'unreachable' })
  })
  it('a result of this computer keeps its own reason', async () => {
    const d = deps({ local: async () => { throw new Error('This render is no longer on disk.') } })
    expect(await fetchModel(item({ jobId: undefined, remoteUrl: undefined, localPath: '/x/a.glb' }), d)).toEqual({ ok: false, why: 'local', message: 'This render is no longer on disk.' })
  })
})
