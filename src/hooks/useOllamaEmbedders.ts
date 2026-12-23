import { useEffect, useState } from 'react'

/** Names of Ollama models that embed rather than chat. */
export const EMBEDDER_RE = /embed|bge|minilm|arctic|gte|e5-/i

/**
 * The embedding models of the configured Ollama, for a model choice in
 * Settings (GH #255, like the one for recall in GH #205). Asks only while
 * `active`, and an Ollama that does not answer offers none.
 */
export function useOllamaEmbedders(active: boolean): string[] {
  const [names, setNames] = useState<string[]>([])
  useEffect(() => {
    if (!active) return
    let alive = true
    void import('../api/ollama')
      .then(({ listModels }) => listModels())
      .then((models) => { if (alive) setNames(models.map((m) => m.name).filter((n) => EMBEDDER_RE.test(n))) })
      .catch(() => { if (alive) setNames([]) })
    return () => { alive = false }
  }, [active])
  return names
}
