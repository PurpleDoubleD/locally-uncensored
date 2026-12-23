/**
 * The chats cannot be opened, so what is written now is not kept (B10).
 *
 * Linux check of 3.1.8: the deb package runs on the system WebKit (2.52 on
 * Ubuntu 24.04), the AppImage brings its own, older one (2.50, built on
 * Ubuntu 22.04). Both keep their data in the same folder. The older WebKit
 * cannot open the IndexedDB files the newer one wrote ("Unable to establish
 * IDB database file"), so in the AppImage every read of the chat store
 * failed. LU did the safe thing (lib/idbStorage.ts holds every write back,
 * so an unreadable store is never overwritten with an empty one), but said
 * nothing: chats started in the AppImage were gone after the next start.
 * Back on the deb everything was there.
 *
 * The data is kept as it is. What changes is that the user is told, before
 * writing a chat that cannot be kept, and on Linux why and what helps.
 */
import type { HostPlatform } from './host-platform'
import type { StorageReadFailure } from './storage-health'

/** The persist key of the chat list (stores/chatStore.ts). */
export const CHAT_STORE_KEY = 'chat-conversations'

/** WebKit's words when it cannot open the database file at all. */
const CANNOT_OPEN = /unable to establish idb database file|internal error opening backing store|unable to open database file/i

/** The chat store's read failure, if its last read failed. */
export function chatReadFailure(failures: readonly StorageReadFailure[]): StorageReadFailure | null {
  return failures.find((f) => f.key === CHAT_STORE_KEY) ?? null
}

/** The sentence for the notice, or null when the chats are readable. */
export function chatsNotSavedText(failure: StorageReadFailure | null, platform: HostPlatform): string | null {
  if (!failure) return null
  const head = 'LU cannot open the chats saved on this computer right now, so chats you write now will be gone after LU closes. Your saved chats are not touched.'
  if (failure.noSpace) return `${head} The disk looks full: free some space and start LU again.`
  if (platform === 'linux' && CANNOT_OPEN.test(failure.error)) {
    return `${head} This happens when the AppImage of LU runs after the .deb package: the AppImage brings an older WebKit that cannot read what the newer one saved. Open LU from the .deb package and your chats are there.`
  }
  return `${head} Start LU again. If it stays, send the log from Settings, Troubleshoot.`
}
