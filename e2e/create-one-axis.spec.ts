import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { routeCloud, seedOnboardingDone, signInViaGate, cloudSwitch } from './support/cloud-mock'

/**
 * Create on one middle axis (David's walk of 21.12.2026): what a tab shows
 * stands over the middle of the prompt window, in every tab, with the gallery
 * closed and open. The hotfix carries this position fix alone; the rest of
 * the walk (panels without a jump, NEW marks, Scene how-to) comes later.
 *
 * Tauri stubbed, cloud mocked, nothing is started.
 * LU_AXIS_SHOTS=<folder> receives the screens; LU_AXIS_MEASURE=1 only prints
 * the numbers instead of judging them.
 */

const SHOTS = process.env.LU_AXIS_SHOTS
const MEASURE = !!process.env.LU_AXIS_MEASURE
const CATALOG = [
  ['wan-3.0-video-edit', 'Wan 3.0 Scene', 'video'], ['scail-2', 'SCAIL 2', 'video'],
  ['kling-v3-pro-motion-control', 'Kling 3.0 Pro • Motion Control', 'video'], ['gpt-image-2-edit', 'GPT Image 2', 'image'],
].map(([id, label, kind]) => ({ id, label, kind, ops: ['studio'], quote_required: true, t2v: false, i2v: false }))

async function openCloud(page: Page, size = { width: 1440, height: 900 }) {
  await page.setViewportSize(size)
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await routeCloud(page, { license: 'active', access: true, mediaLive: true, extraCatalogModels: CATALOG })
  await page.goto('/')
  await expect(cloudSwitch(page)).toBeVisible({ timeout: 20_000 })
  await signInViaGate(page)
  await expect(cloudSwitch(page)).toBeChecked({ timeout: 20_000 })
  await page.getByRole('button', { name: /^Create$/ }).click()
  await expect(page.locator('[data-prompt-window]')).toBeVisible()
}

async function shoot(page: Page, name: string, themes: readonly ('dark' | 'light')[] = ['dark']) {
  if (!SHOTS) return
  for (const theme of themes) {
    await page.evaluate((t) => {
      document.documentElement.classList.toggle('dark', t === 'dark')
      document.documentElement.classList.toggle('light', t === 'light')
    }, theme)
    await page.waitForTimeout(350)
    await page.screenshot({ path: `${SHOTS}/${name}-${theme}.png` })
  }
  await page.evaluate(() => { document.documentElement.classList.add('dark'); document.documentElement.classList.remove('light') })
}

/** The middle of what the stage shows, and the middle of the prompt window. */
const axes = (page: Page) => page.evaluate(() => {
  const box = (el: Element) => el.getBoundingClientRect()
  const layer = document.querySelector('[data-testid="create-stage"] [data-stage-layer="present"]') ?? document.querySelector('.hub-column')
  const win = document.querySelector('[data-prompt-window]') ?? document.querySelector('[data-prompt-window-area] > *')
  if (!layer || !win) return null
  let left = Infinity
  let right = -Infinity
  for (const el of layer.querySelectorAll('button, img, video, svg, p, span, .t-title, .t-body')) {
    const r = box(el)
    if (r.width > 1 && r.height > 1) { left = Math.min(left, r.left); right = Math.max(right, r.right) }
  }
  return { shown: (left + right) / 2, window: (box(win).left + box(win).right) / 2 }
})

const PILLS = ['Image', 'Edit / Image to Image', 'Remove Background', 'Enhance Image', 'Erase Object', 'Video', 'Animate Image', 'Scene to Video', 'Music', 'Sound', 'Extend Video', '3D Model'] as const
const pill = (page: Page, name: string) => page.getByRole('radiogroup', { name: 'Create mode' }).getByRole('radio', { name, exact: true })
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-')

test('every tab stands over the middle of the prompt window, gallery closed and open', async ({ page }) => {
  await openCloud(page)
  for (const name of PILLS) {
    if (!(await pill(page, name).isVisible())) continue
    await pill(page, name).click()
    await expect(pill(page, name)).toHaveAttribute('aria-checked', 'true')
    await page.waitForTimeout(450)
    const at = await axes(page)
    if (MEASURE) console.log('AXIS', name, JSON.stringify(at), at && (at.shown - at.window).toFixed(1))
    else expect.soft(Math.abs(at!.shown - at!.window), name).toBeLessThanOrEqual(1.5)
    await shoot(page, `tab-${slug(name)}`)
  }
  await page.getByRole('button', { name: 'Open the gallery' }).click()
  await page.waitForTimeout(500)
  for (const name of ['Image', 'Scene to Video', 'Animate Image'] as const) {
    await pill(page, name).click()
    await page.waitForTimeout(450)
    const at = await axes(page)
    if (MEASURE) console.log('AXIS gallery', name, (at!.shown - at!.window).toFixed(1))
    else expect.soft(Math.abs(at!.shown - at!.window), `${name}, gallery open`).toBeLessThanOrEqual(1.5)
    await shoot(page, `gallery-${slug(name)}`)
  }
})
