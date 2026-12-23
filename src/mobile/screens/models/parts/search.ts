/**
 * The Hugging Face search of M1 "Get new". Its own file so the state it
 * hands the page can be tested without the page.
 */
import { useEffect, useState } from 'react'
import { HfSearchError, hfSearchFailureText, searchHuggingFaceModels } from '../../../../api/discover'
import type { DiscoverModel } from '../../../../api/model-bundles'
import { loadVariantsOf } from './hits'
import { repoOfHit } from './catalog'

/**
 * `note` is the sentence for an empty answer that has a reason the user
 * should read: a pasted repo without a GGUF file says so, as on the desktop
 * (A120), instead of "No model found".
 */
export type SearchState = { state: 'idle' } | { state: 'loading' } | { state: 'ready'; hits: DiscoverModel[]; note?: string }

export function useSearch(query: string, online: boolean): SearchState {
  const [result, setResult] = useState<{ query: string; hits: DiscoverModel[]; note?: string } | null>(null)
  useEffect(() => {
    if (!query || !online) return
    let alive = true
    void searchHuggingFaceModels(query).then((hits) => {
      if (!alive) return
      setResult({ query, hits })
      loadVariantsOf(hits.map(repoOfHit))
    }, (err: unknown) => {
      // The search throws when HuggingFace does not answer. This screen keeps
      // its earlier behaviour there: an empty list instead of a spinner forever.
      if (!alive) return
      const note = err instanceof HfSearchError && err.kind === 'no-gguf' ? hfSearchFailureText(err) : undefined
      setResult({ query, hits: [], note })
    })
    return () => {
      alive = false
    }
  }, [query, online])
  if (!query) return { state: 'idle' }
  return result && result.query === query ? { state: 'ready', hits: result.hits, note: result.note } : { state: 'loading' }
}
