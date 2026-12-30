import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat } from './support/ui'

/**
 * GH #475: an answer into a large history writes the answer, not the history,
 * and an app that dies in the middle of it comes back with every chat. In a
 * real browser against real IndexedDB; the rules one by one are in
 * src/lib/__tests__/chat-journal.test.ts.
 */
const KEY = 'chat-conversations'
const CHATS = 60

async function boot(page: Page) {
  await page.addInitScript(tauriMockInit, {
    assistantReply: 'word '.repeat(1600).trim(), modelName: DEFAULT_MODEL_NAME,
    replyChunks: 400, replyChunkDelayMs: 25, streamCommandWaitsForEof: true,
  })
  await seedOnboardingDone(page)
  await page.addInitScript(() => {
    const seen: { key: string; size: number }[] = []
    Object.assign(window, { __WRITES__: seen })
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (typeof value === 'string' && String(key).startsWith('chat-conversations')) seen.push({ key: String(key), size: value.length })
      return put.call(this, value, key)
    }
  })
  await page.goto('/')
}

/** About 3 MB of older chats, written the way 3.1.9 left them. */
async function seedHistory(page: Page) {
  // The app creates the database. Opened before that, it would have no store.
  await openNewChat(page)
  await page.evaluate(([key, count]) => new Promise<void>((resolve, reject) => {
    const conversations = Array.from({ length: Number(count) }, (_, i) => ({
      id: `old-${i}`, title: `Old chat ${i}`, model: 'm', systemPrompt: '', mode: 'lu', createdAt: 1000 + i, updatedAt: 1000 + i,
      messages: Array.from({ length: 10 }, (_, j) => ({ id: `${i}-${j}`, role: j % 2 ? 'assistant' : 'user', content: 'x'.repeat(5000), timestamp: 1 })),
    }))
    const open = indexedDB.open('locally-uncensored-store', 1)
    Object.assign(window, { __OPEN__: open })
    open.onsuccess = () => {
      const tx = open.result.transaction('kv', 'readwrite')
      tx.objectStore('kv').clear()
      tx.objectStore('kv').put(JSON.stringify({ state: { conversations, activeConversationId: null }, version: 0 }), String(key))
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    }
  }), [KEY, CHATS] as const)
  await page.reload()
}

const writes = (page: Page) => page.evaluate(() => (window as unknown as { __WRITES__: { key: string; size: number }[] }).__WRITES__)
const shown = (page: Page) => page.getByRole('main').locator('p').filter({ hasText: /^word word/ }).last()

test('an answer writes the answer, and a renderer that dies in the middle loses no chat', async ({ page, context }) => {
  await boot(page)
  await seedHistory(page)
  await openNewChat(page)
  await page.locator('textarea').first().fill('CRASH-MARKER')
  await page.getByRole('button', { name: 'Send message' }).click()
  await expect(shown(page)).toBeVisible()
  await page.waitForTimeout(6_000)

  const seen = await writes(page)
  // One complete value at most, the first write after the update.
  expect(seen.filter((w) => w.key === KEY).length).toBeLessThanOrEqual(1)
  const small = seen.filter((w) => w.key !== KEY)
  expect(small.length).toBeGreaterThan(2)
  expect(small.reduce((n, w) => n + w.size, 0)).toBeLessThan(200_000)

  // No pagehide, no beforeunload: the process is gone.
  const before = (await shown(page).textContent())!.length
  const cdp = await context.newCDPSession(page)
  await Promise.race([cdp.send('Page.crash').catch(() => {}), page.waitForEvent('crash')])
  const next = await context.newPage()
  await boot(next)
  await openNewChat(next)
  // What a person sees: the question and the answer up to about two seconds before.
  await next.getByRole('button', { name: /Expand sidebar/i }).first().click().catch(() => {})
  await next.getByText('CRASH-MARKER').first().click()
  await expect(shown(next)).toBeVisible()
  const kept = (await shown(next).textContent())!.length
  // 25 ms per 20 characters, 2 s window, and the time the two looks take.
  expect(before - kept).toBeLessThanOrEqual(2_400)
  await expect(next.getByText(`Old chat ${CHATS - 1}`).first()).toBeVisible()
})
