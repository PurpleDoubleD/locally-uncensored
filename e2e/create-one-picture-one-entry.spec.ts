import { test, expect, type Page } from '@playwright/test'
import { bootWithFakeComfy } from './support/fake-comfy'

/**
 * One picture twice in the gallery (Discord, 28.12.2026). In the real page:
 * ComfyUI says "done" just while LU is asking its history, which is when both
 * filed the picture. Then doubles from before at launch, and many quick
 * deletes with the next picture clicked right away.
 */
const CK = 'juggernautXL.safetensors'
const COMFY = { checkpoints: [CK], loras: [], imageModel: CK }

const entry = (i: number, extra: Record<string, unknown> = {}) => ({
  id: `g${i}`, type: 'image', filename: `${i}.png`, subfolder: '', comfyType: 'output', prompt: `picture ${i}`, negativePrompt: '',
  model: CK, modelType: 'sdxl', seed: i, steps: 20, cfgScale: 7, sampler: 'euler', scheduler: 'simple',
  width: 512, height: 512, batchSize: 1, createdAt: i, ...extra,
})

async function boot(page: Page, gallery: unknown[]) {
  await bootWithFakeComfy(page, COMFY)
  await page.route(/:8188\/view/, (route) => {
    const n = Number(/(\d+)\.png/.exec(route.request().url())?.[1] ?? 0)
    return route.fulfill({
      contentType: 'image/svg+xml', headers: { 'access-control-allow-origin': '*' },
      body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="hsl(${(n * 67) % 360} 45% 38%)"/><text x="50" y="62" font-size="36" font-family="sans-serif" text-anchor="middle" fill="#fff">${n}</text></svg>`,
    })
  })
  await page.addInitScript(({ items, ck }) => {
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1')
      localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', imageModel: ck, gallery: items }, version: 2 }))
    }
    // ComfyUI's side of a run: /prompt, /history (answers after a second) and the socket.
    type Args = { url?: string; filename?: string }
    const w = window as unknown as { __E2E_EMIT__: (event: string, payload: unknown) => void; __TAURI_INTERNALS__: { invoke: (c: string, a: Args) => Promise<unknown> }; __asked: number; __trash: string[]; __say: (type: string) => void }
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    w.__asked = 0
    w.__trash = []
    w.__say = (type) => w.__E2E_EMIT__('comfy-ws-message', JSON.stringify({ type, data: { prompt_id: 'run1' } }))
    bridge.invoke = async (c, a) => {
      if (c === 'comfy_ws_connect') return null
      if (c === 'comfyui_status') return { running: true, starting: false, isLocal: true, found: true, complete: true, host: 'localhost', port: 8188, path: 'C:\\ComfyUI' }
      if (c === 'trash_comfy_output') { w.__trash.push(a.filename!); return { trashed: true, missing: false } }
      if (c === 'proxy_localhost' && a?.url?.includes(':8188')) {
        if (/\/prompt$/.test(a.url)) return JSON.stringify({ prompt_id: 'run1', number: 1, node_errors: {} })
        if (a.url.includes('/history/')) {
          w.__asked++
          await new Promise((r) => setTimeout(r, 1000))
          return JSON.stringify({ run1: { status: { status_str: 'success', completed: true, messages: [] }, outputs: { 9: { images: [{ filename: '500.png', subfolder: '', type: 'output' }] } } } })
        }
        if (a.url.includes('/queue')) return JSON.stringify({ queue_running: [[1, 'run1']], queue_pending: [] })
      }
      return invoke(c, a)
    }
  }, { items: gallery, ck: CK })
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).click()
}
const openGallery = (page: Page) => page.getByRole('button', { name: 'Open the gallery' }).click()
const tiles = (page: Page) => page.locator('[data-gallery-id]')
const trash = (page: Page) => page.evaluate(() => (window as unknown as { __trash: string[] }).__trash)

test('"done" arrives while LU asks: one entry, and Delete takes the file', async ({ page }) => {
  await boot(page, [entry(2), entry(1)])
  await openGallery(page)
  await page.locator('textarea').first().fill('a fox in the snow')
  await page.locator('[data-prompt-window]').getByRole('button', { name: /^Create/ }).click()
  await page.waitForFunction(() => (window as unknown as { __asked: number }).__asked > 0, null, { timeout: 30_000 })
  await page.evaluate(() => (window as unknown as { __say: (t: string) => void }).__say('execution_success'))
  await expect(tiles(page).first()).not.toHaveAttribute('data-gallery-id', 'g2')
  await page.waitForTimeout(2500)
  await expect(tiles(page)).toHaveCount(3)
  await tiles(page).first().hover()
  await page.getByTitle(/^Delete/).first().click()
  await expect(tiles(page)).toHaveCount(2)
  await expect.poll(() => trash(page)).toEqual(['500.png'])
})

test('doubles from before are one entry after the start, no file is deleted', async ({ page }) => {
  await boot(page, [entry(3), entry(2, { id: 'twin', createdAt: 2.5 }), entry(2), entry(1)])
  await openGallery(page)
  await expect(tiles(page)).toHaveCount(3)
  expect(await trash(page)).toEqual([])
  await page.reload()
  await page.getByRole('button', { name: /^Create$/ }).click()
  await openGallery(page)
  await expect(tiles(page)).toHaveCount(3)
})

test('50 quick deletes, the next picture clicked right away', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('crash', () => errors.push('the page crashed'))
  await boot(page, Array.from({ length: 60 }, (_, i) => entry(60 - i)))
  await openGallery(page)
  await expect(tiles(page)).toHaveCount(60)
  for (let i = 0; i < 50; i++) {
    const first = tiles(page).first()
    await first.hover()
    await page.getByTitle(/^Delete/).first().click()
    await tiles(page).first().click()
  }
  await expect(tiles(page)).toHaveCount(10)
  await expect.poll(async () => (await trash(page)).length).toBe(50)
  expect(new Set(await trash(page)).size).toBe(50)
  expect(errors).toEqual([])
})
