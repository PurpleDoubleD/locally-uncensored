import type { Page } from '@playwright/test'

/** The chats as they lie in IndexedDB: the complete value, and the rows with what changed since (GH #475). */
export function storedChatTexts(page: Page): Promise<{ complete: string; rows: string[] } | null> {
  return page.evaluate(() => new Promise<{ complete: string; rows: string[] } | null>((resolve) => {
    const open = indexedDB.open('locally-uncensored-store', 1)
    // Held on the window: a promise only these callbacks know can be collected.
    Object.assign(window, { __OPEN__: open })
    open.onerror = () => resolve(null)
    open.onsuccess = () => {
      const store = open.result.transaction('kv', 'readonly').objectStore('kv')
      const complete = store.get('chat-conversations')
      const rows = store.getAll(IDBKeyRange.bound('chat-conversations/', 'chat-conversations0', false, true))
      rows.onsuccess = () => {
        open.result.close()
        resolve(typeof complete.result === 'string'
          ? { complete: complete.result, rows: (rows.result as string[]).filter((r) => r.startsWith('{')) }
          : null)
      }
    }
  }))
}
