import { useState, useEffect, useRef, useCallback } from 'react'
import { galleryItemUrl, comfyBlob, recoverGalleryUrl, markGalleryItemAvailable, markGalleryItemUnplayable } from './galleryUrl'
import { isComfyLocal } from '../../../api/backend'
import { useCreateStore, type GalleryItem } from '../../../stores/createStore'

/**
 * Display src for a gallery item's `<img>`/`<video>` with a ComfyUI-0.19+
 * cross-origin fallback (#75). The direct /view load is fast but a user-managed
 * ComfyUI ≥0.19 answers the WebView's cross-origin request with a Sec-Fetch 403
 * (video especially — its Range requests carry an Origin), so the element errors
 * even though the render exists. On that error we re-fetch the bytes through the
 * Rust proxy (no Origin header → not blocked) and swap to a blob: URL, and flag
 * `comfyCorsBlocked` so the tab can surface the exact --enable-cors-header fix.
 * Only if the proxy ALSO fails do we fall back to the "engine offline" state.
 *
 * #394: the element also errors on a file it has but cannot decode (a clip
 * WebKitGTK has no codec for). Then the proxy reads the bytes fine and the
 * blob errors too. That is "this window cannot play it", not "gone": gone is
 * only what ComfyUI answers with 404. And the CORS banner waits until the
 * blob has really loaded, a blob that does not play proves no CORS block.
 */
export function useComfyMedia(item: GalleryItem | null) {
  const base = item ? galleryItemUrl(item) : ''
  // The proxy fallback's blob: URL, tagged with the base URL it stands in for.
  // The tag is what turns the reset into a derivation: when the underlying URL
  // changes (a cloud re-sign swaps remoteUrl) the tag simply stops matching and
  // `src` falls back to the direct /view — no effect writing state back into
  // React on the way (React 19 `set-state-in-effect`).
  const [proxied, setProxied] = useState<{ base: string; url: string } | null>(null)
  const src = proxied && proxied.base === base ? proxied.url : base
  const blobRef = useRef<string | null>(null)
  const triedProxy = useRef(false)
  // The proxy read the bytes, so a further error is about playing, not the file.
  const bytesRead = useRef(false)
  // The CORS banner to set once the blob has loaded (local ComfyUI only).
  const bannerPending = useRef(false)

  // Re-arm the proxy fallback for the new URL, and release the blob the old one
  // left behind — in the cleanup, so it is revoked at exactly the moment `src`
  // stops pointing at it, and on unmount too.
  useEffect(() => {
    triedProxy.current = false
    bytesRead.current = false
    bannerPending.current = false
    return () => {
      if (blobRef.current) {
        URL.revokeObjectURL(blobRef.current)
        blobRef.current = null
      }
    }
  }, [base])

  const onError = useCallback(() => {
    if (!item) return
    if (triedProxy.current) {
      bannerPending.current = false
      if (bytesRead.current) markGalleryItemUnplayable(item)
      else recoverGalleryUrl(item)
      return
    }
    triedProxy.current = true
    void comfyBlob(item).then((got) => {
      if (got.kind === 'ok') {
        blobRef.current = got.url
        bytesRead.current = true
        // Proxy rescued a /view the direct load couldn't reach. On a LOCAL
        // host that means ComfyUI 0.19+ rejected the cross-origin load and
        // the --enable-cors-header hint is actionable, once the blob plays
        // (onLoad). On a REMOTE host (#82, rx422) the block is LU's own CSP —
        // expected, by design — and the CORS hint would be wrong (the flag
        // can't unblock a CSP'd <img>), so the proxy path is simply the
        // normal mode: no banner.
        bannerPending.current = isComfyLocal()
        setProxied({ base, url: got.url })
      } else if (got.kind === 'missing') {
        useCreateStore.getState().updateGalleryItem(item.id, { unavailable: true, unavailableReason: 'gone' })
      } else {
        recoverGalleryUrl(item)
      }
    })
  }, [item, base])

  const onLoad = useCallback(() => {
    if (!item) return
    markGalleryItemAvailable(item)
    if (bannerPending.current) {
      bannerPending.current = false
      useCreateStore.getState().setComfyCorsBlocked(true)
    }
  }, [item])

  return { src, onError, onLoad }
}
