// The bytes of a 3D result, and an honest reason when there are none.
//
// A cloud result is held as a signed link that lives one hour. The gallery
// keeps it across restarts, so a model opened later first meets a refused
// link. That alone says nothing: the job is asked for a fresh link, and only
// what happens then decides what the view says. Gone is only what the server
// says is gone. A server that could not be reached is "try again", and a
// signed-out account is "sign in", never "expired".
import type { GalleryItem } from '../../stores/createStore'
import { getJob } from '../../api/cloud/jobs'
import { CloudJobError } from '../../api/cloud/client'
import { blobFromUrl, MediaRequestError } from '../render/data-url'
import { fetchGalleryItemBlob, galleryItemUrl } from '../../components/create/experimental/galleryUrl'
import { useCreateStore } from '../../stores/createStore'

export type ModelFetch =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; why: 'gone' | 'signed-out' | 'unreachable' }
  /** A result of this computer: the reason is already worded (not on disk,
   *  engine not running). */
  | { ok: false; why: 'local'; message: string }

export interface ModelFetchDeps {
  blob: (url: string) => Promise<Blob>
  freshUrl: (jobId: string) => Promise<string | null>
  local: (item: GalleryItem) => Promise<Blob>
  remember: (item: GalleryItem, url: string) => void
  /** The cloud copy is gone: the tile and the phone's page say so too. */
  forget: (item: GalleryItem) => void
}

const DEFAULTS: ModelFetchDeps = {
  blob: blobFromUrl,
  freshUrl: async (jobId) => (await getJob(jobId)).result_url,
  local: fetchGalleryItemBlob,
  remember: (item, url) => useCreateStore.getState().updateGalleryItem(item.id, { remoteUrl: url, unavailable: undefined }),
  forget: (item) => useCreateStore.getState().updateGalleryItem(item.id, { unavailable: true, unavailableReason: 'gone' }),
}

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer())
}

/** 4xx from the storage: the object is not there (or the link is bad). */
function refused(err: unknown): boolean {
  return err instanceof MediaRequestError && err.status >= 400 && err.status < 500
}

export async function fetchModel(item: GalleryItem, deps: ModelFetchDeps = DEFAULTS): Promise<ModelFetch> {
  const got = await attempt(item, deps)
  if (!got.ok && got.why === 'gone') deps.forget(item)
  return got
}

async function attempt(item: GalleryItem, deps: ModelFetchDeps): Promise<ModelFetch> {
  if (!item.jobId) {
    try {
      return { ok: true, bytes: await bytesOf(await deps.local(item)) }
    } catch (err) {
      return { ok: false, why: 'local', message: err instanceof Error ? err.message : String(err) }
    }
  }
  if (item.remoteUrl || item.dataUrl) {
    try {
      return { ok: true, bytes: await bytesOf(await deps.blob(galleryItemUrl(item))) }
    } catch {
      // An old link, or a moment without network: the job decides which.
    }
  }
  let fresh: string | null
  try {
    fresh = await deps.freshUrl(item.jobId)
  } catch (err) {
    if (err instanceof CloudJobError && (err.status === 401 || err.status === 403)) return { ok: false, why: 'signed-out' }
    if (err instanceof CloudJobError && (err.status === 404 || err.status === 410)) return { ok: false, why: 'gone' }
    return { ok: false, why: 'unreachable' }
  }
  // The job answered and keeps no file: deleted after the seven days.
  if (!fresh) return { ok: false, why: 'gone' }
  deps.remember(item, fresh)
  try {
    return { ok: true, bytes: await bytesOf(await deps.blob(fresh)) }
  } catch (err) {
    return { ok: false, why: refused(err) ? 'gone' : 'unreachable' }
  }
}
