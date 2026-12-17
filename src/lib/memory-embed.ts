/**
 * GH #255: which model embeds memories, and how a stored memory vector is
 * known to be current. The store (stores/memoryStore.ts) and the write
 * decision (hooks/useMemory.ts) both embed through here, so a memory and the
 * question that should find it always meet in the same space.
 */
import { generateEmbeddings } from '../api/rag'
import type { EmbedTask } from './embed-task-prefix'
import type { MemorySettings } from '../types/agent-mode'

/** The model memories used before it could be chosen, and still the default. */
export const DEFAULT_MEMORY_EMBED_MODEL = 'nomic-embed-text'

/**
 * Format of a stored memory vector. 2 = embedded with the task word of its
 * model (search_document: for nomic). Vectors without it are from before
 * 3.1.9 and are embedded again in the background.
 */
export const MEMORY_VECTOR_FORMAT = 2

/** The model from Memory settings, the default when none is set. */
export function memoryEmbedModel(settings: Pick<MemorySettings, 'embeddingModel'> | null | undefined): string {
  const chosen = settings?.embeddingModel?.trim()
  return chosen ? chosen : DEFAULT_MEMORY_EMBED_MODEL
}

/** A stored vector that was made by `model` in today's format. */
export function memoryVectorIsCurrent(rec: { model?: unknown; format?: unknown } | undefined, model: string): boolean {
  return !!rec && rec.model === model && rec.format === MEMORY_VECTOR_FORMAT
}

/** Embed memory texts (`document`) or the question that should find them (`query`). */
export function embedForMemory(texts: string[], task: EmbedTask, model: string): Promise<number[][]> {
  return generateEmbeddings(texts, model, { purpose: 'memory', task })
}
