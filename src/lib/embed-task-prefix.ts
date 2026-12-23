/**
 * GH #255: nomic-embed models are trained with a task word in front of the
 * text. A question is embedded as "search_query: ...", the text it should
 * find as "search_document: ...". Without them both land in the same space
 * and a question finds a note that merely sounds like a question better than
 * the note that answers it. Other embedders take the text as it is.
 *
 * Pure, no network: api/rag.ts applies it once it knows which model really
 * embeds (the Ollama model by name, the LU Engine server by its file).
 */

/** What a text is for: the question, or the note it should find. */
export type EmbedTask = 'query' | 'document'

const NOMIC_RE = /nomic[-_ ]?embed/i

const PREFIX: Record<EmbedTask, string> = {
  query: 'search_query: ',
  document: 'search_document: ',
}

/** True for nomic-embed-text v1, v1.5 and v2 (Ollama names and GGUF files). */
export function usesNomicPrefixes(model: string | null | undefined): boolean {
  return typeof model === 'string' && NOMIC_RE.test(model)
}

/** The texts as `model` wants them for `task`. Unchanged for other models or without a task. */
export function withTaskPrefix(texts: readonly string[], task: EmbedTask | undefined, model: string | null | undefined): string[] {
  if (!task || !usesNomicPrefixes(model)) return [...texts]
  const prefix = PREFIX[task]
  // A text that already carries a task word keeps it, it is not doubled.
  return texts.map((t) => (/^search_(query|document|classification|clustering): /.test(t) ? t : prefix + t))
}
