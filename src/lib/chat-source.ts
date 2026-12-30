import type { StorageValue } from 'zustand/middleware'

/**
 * What the file backup (lib/store-backup.ts) needs to know about the chats.
 * The chat store registers it. A module of its own, so neither has to import
 * the other. Not registered on a phone, which keeps its complete backups.
 */
export interface ChatSource {
  /** The newest state, also what no write has reached yet. */
  latest: () => StorageValue<unknown> | null
  /** The state of the complete value in IndexedDB, the one `idbStorage` announced last. */
  complete: () => StorageValue<unknown> | null
  /** Write the newest state as a complete value. */
  checkpoint: () => Promise<void>
  /** An answer is being written right now. */
  running: () => boolean
}

let source: ChatSource | null = null
export function registerChatSource(next: ChatSource | null): void { source = next }
export function chatSource(): ChatSource | null { return source }
