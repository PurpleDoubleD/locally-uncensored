import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'

/**
 * The gallery stopped at 60 tiles (Discord #bug-reports, 28.12.2026). It has
 * to load the next page in every case: LU last left on Video or on Image, the
 * panel opened late, folded in and opened again, the tab changed, a taller
 * window, several entries deleted. Real browser, real IntersectionObserver.
 */
const TOTAL = 240

async function boot(page: Page, tab: Tab) {
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.route(/:8188\/view/, (route) => {
    const n = Number(/(\d+)\.png/.exec(route.request().url())?.[1] ?? 0)
    return route.fulfill({
      contentType: 'image/svg+xml', headers: { 'access-control-allow-origin': '*' },
      body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="hsl(${(n * 37) % 360} 45% 38%)"/><text x="50" y="62" font-size="36" font-family="sans-serif" text-anchor="middle" fill="#fff">${n}</text></svg>`,
    })
  })
  await page.addInitScript((total) => {
    if (localStorage.getItem('create-store')) return
    const gallery = Array.from({ length: total }, (_, i) => ({
      id: `g${total - i}`, type: 'image', filename: `${total - i}.png`, subfolder: '', comfyType: 'output', prompt: '', negativePrompt: '',
      model: 'm.safetensors', modelType: 'sdxl', seed: 1, steps: 20, cfgScale: 5, sampler: 'euler', scheduler: 'normal',
      width: 512, height: 512, batchSize: 1, createdAt: total - i,
    }))
    localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', gallery }, version: 2 }))
  }, TOTAL)
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).click()
  await tabTo(page, tab)
  // LU closed on this tab and started again.
  await page.reload()
  await page.getByRole('button', { name: /^Create$/ }).click()
  // An empty Animate comes back as Video, which is the case of the report.
  await expect(radio(page, tab === 'Animate' ? 'Video' : tab)).toBeChecked()
}
type Tab = 'Video' | 'Animate' | 'Image'
const radio = (page: Page, tab: Tab) => page.getByRole('radio').filter({ hasText: new RegExp(`^${tab}$`) })
const tabTo = (page: Page, tab: Tab) => radio(page, tab).click()
const open = (page: Page) => page.getByRole('button', { name: 'Open the gallery' }).click()
const tiles = (page: Page) => page.locator('[data-gallery-id]')

/** Scrolls the list to its end until nothing more comes. */
async function toTheEnd(page: Page) {
  let last = -1
  for (let i = 0; i < 40; i++) {
    const n = await tiles(page).count()
    if (n === last) return n
    last = n
    await tiles(page).last().scrollIntoViewIfNeeded()
    await page.getByRole('group', { name: 'Gallery items' }).evaluate((g) => { g.parentElement!.scrollTop = 1e7 })
    await page.waitForTimeout(400)
  }
  return last
}

for (const tab of ['Video', 'Animate', 'Image'] as const) {
  test(`started on ${tab}: the gallery scrolls to the last entry`, async ({ page }) => {
    await boot(page, tab)
    await open(page)
    await expect(tiles(page).first()).toBeVisible()
    await page.waitForTimeout(600)
    // The first page only, plus at most the one the look-ahead brings.
    expect(await tiles(page).count()).toBeLessThanOrEqual(120)
    expect(await toTheEnd(page)).toBe(TOTAL)
    await expect(page.getByTestId('gallery-more')).toHaveCount(0)
  })
}

test('folded in and opened again, another tab, a taller window', async ({ page }) => {
  await boot(page, 'Video')
  await open(page)
  await expect(tiles(page).first()).toBeVisible()
  await page.getByRole('button', { name: 'Collapse gallery' }).click()
  await tabTo(page, 'Image')
  await open(page)
  await expect(tiles(page).first()).toBeVisible()
  await tabTo(page, 'Animate')
  // Taller than sixty tiles: the first page does not fill the list, so it
  // has to go on without any scrolling.
  await page.setViewportSize({ width: 1280, height: 6000 })
  await expect.poll(() => tiles(page).count()).toBeGreaterThan(60)
  await page.setViewportSize({ width: 1280, height: 800 })
  expect(await toTheEnd(page)).toBe(TOTAL)
})

test('several entries deleted, then on to the end', async ({ page }) => {
  await boot(page, 'Video')
  await open(page)
  await tiles(page).first().click({ modifiers: ['ControlOrMeta'] })
  await tiles(page).nth(39).click({ modifiers: ['Shift'] })
  await expect(page.getByText('40 selected')).toBeVisible()
  await page.getByRole('toolbar', { name: 'Selected items' }).getByRole('button', { name: 'Delete' }).click()
  await page.getByTestId('gallery-delete-confirm').getByRole('button', { name: 'Delete 40' }).click()
  await expect(page.locator('[data-gallery-id="g240"]')).toHaveCount(0)
  expect(await toTheEnd(page)).toBe(TOTAL - 40)
})
