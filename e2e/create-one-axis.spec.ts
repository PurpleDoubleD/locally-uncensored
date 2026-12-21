import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { routeCloud, seedOnboardingDone, signInViaGate, cloudSwitch } from './support/cloud-mock'
import { characterPill } from './support/character-hub'

/**
 * Create on one middle axis (3.1.9, David's walk of 21.12.2026): what a tab
 * shows stands over the middle of the prompt window, in every tab, and the
 * middle stays where it is while something opens or closes at the right.
 * No tab carries a NEW mark, and Scene has its "How it works" line.
 *
 * Tauri stubbed, cloud mocked, nothing is started.
 * LU_AXIS_SHOTS=<folder> receives the screens; LU_AXIS_MEASURE=1 only prints
 * the numbers instead of judging them.
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIP = readFileSync(join(HERE, 'fixtures', 'scene-room.mp4'))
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

/** Every place the middle was seen at while `act` ran, frame by frame. */
async function walk(page: Page, act: () => Promise<void>) {
  await page.evaluate(() => {
    const w = window as unknown as { __WALK__: { x: number; win: number }[]; __STOP__?: boolean }
    w.__WALK__ = []
    w.__STOP__ = false
    const look = () => {
      const line = document.querySelector('[data-testid="create-stage"] [data-stage-layer="present"] .t-title')
      const win = document.querySelector('[data-prompt-window]')
      if (line && win) {
        const a = line.getBoundingClientRect(), b = win.getBoundingClientRect()
        w.__WALK__.push({ x: (a.left + a.right) / 2, win: b.left })
      }
      if (!w.__STOP__) requestAnimationFrame(look)
    }
    requestAnimationFrame(look)
  })
  await act()
  await page.waitForTimeout(700)
  return page.evaluate(() => {
    const w = window as unknown as { __WALK__: { x: number; win: number }[]; __STOP__?: boolean }
    w.__STOP__ = true
    const span = (v: number[]) => Math.max(...v) - Math.min(...v)
    return { frames: w.__WALK__.length, middle: span(w.__WALK__.map((p) => p.x)), window: span(w.__WALK__.map((p) => p.win)) }
  })
}

for (const name of ['Animate Image', 'Music', 'Video'] as const) {
  test(`${name}: the middle stays still while the settings and the gallery open and close`, async ({ page }) => {
    await openCloud(page)
    await pill(page, name).click()
    await page.waitForTimeout(450)
    const steps: [string, () => Promise<void>][] = [
      ['settings open', () => page.locator('[data-prompt-window] button[title="Advanced settings"]').click()],
      ['settings closed', () => page.keyboard.press('Escape')],
      ['gallery open', () => page.getByRole('button', { name: 'Open the gallery' }).click()],
      ['gallery closed', () => page.getByRole('button', { name: 'Collapse gallery' }).click()],
    ]
    for (const [step, act] of steps) {
      const seen = await walk(page, act)
      if (MEASURE) console.log('WALK', name, step, JSON.stringify(seen))
      else {
        expect.soft(seen.middle, `${name}, ${step}: the stage`).toBeLessThanOrEqual(1)
        expect.soft(seen.window, `${name}, ${step}: the prompt window`).toBeLessThanOrEqual(0.5)
      }
    }
  })
}

test('the settings of every tab, as pictures', async ({ page }) => {
  test.skip(!SHOTS, 'pictures only')
  await openCloud(page)
  for (const name of PILLS) {
    if (!(await pill(page, name).isVisible())) continue
    await pill(page, name).click()
    await page.waitForTimeout(400)
    const gear = page.locator('[data-prompt-window] button[title="Advanced settings"]')
    if (!(await gear.count())) continue
    await gear.click()
    await page.waitForTimeout(600)
    await shoot(page, `settings-${slug(name)}`, name === 'Animate Image' || name === 'Music' ? ['dark', 'light'] : ['dark'])
    await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
  }
})

test('Character: loading, empty and with characters', async ({ page }) => {
  await page.route('**/api/loras**', async (route) => { await new Promise((r) => setTimeout(r, 4000)); await route.fallback() })
  await openCloud(page)
  await characterPill(page).click()
  await page.waitForTimeout(500)
  await shoot(page, 'character-loading', ['dark', 'light'])
  await page.waitForTimeout(6000)
  await shoot(page, 'character-empty', ['dark', 'light'])
})

test('Scene: with a clip, wide and narrow', async ({ page }) => {
  await openCloud(page)
  await pill(page, 'Scene to Video').click()
  await page.getByTestId('scene-stage-input').setInputFiles({ name: 'room.mp4', mimeType: 'video/mp4', buffer: CLIP })
  await expect(page.locator('[data-scene-frame="taken"]')).toBeVisible({ timeout: 15_000 })
  for (const width of [1920, 1440, 1000, 800]) {
    await page.setViewportSize({ width, height: 900 })
    await page.waitForTimeout(400)
    const at = await axes(page)
    if (MEASURE) console.log('AXIS scene clip', width, (at!.shown - at!.window).toFixed(1))
    // At 800 px the left side gives way so that the clip keeps its room.
    else expect.soft(Math.abs(at!.shown - at!.window), `${width} px`).toBeLessThanOrEqual(width === 800 ? 20 : 1.5)
    const wide = await page.locator('[data-scene-stage]').evaluate((el) => el.scrollWidth - el.clientWidth)
    expect.soft(wide, `${width} px: nothing cut off at the sides`).toBeLessThanOrEqual(0)
    await shoot(page, `scene-clip-${width}`)
  }
})

test('Scene has its "How it works" line like the other tabs, and both fields fit', async ({ page }) => {
  await openCloud(page)
  await page.route('https://lu-labs.ai/howto/**', (route) => route.fulfill({ status: 200, contentType: 'video/mp4', body: CLIP }))
  await pill(page, 'Scene to Video').click()
  const line = page.getByRole('button', { name: 'How Scene works' })
  await expect(line).toBeVisible()
  const cut = await page.locator('[data-scene-stage]').evaluate((el) => el.scrollHeight - el.clientHeight)
  expect(cut, 'nothing to scroll at 1440 x 900').toBeLessThanOrEqual(1)
  await line.click()
  await expect(page.getByTestId('howto-card-scene')).toBeVisible()
  await expect(page.getByTestId('howto-line')).toHaveText(/Start from a video|Layout, camera/)
  await shoot(page, 'scene-howto', ['dark', 'light'])
})

test('Character: while the list loads nothing stands between the entries of the row', async ({ page }) => {
  await openCloud(page)
  await characterPill(page).click()
  const photo = page.locator('[data-hub-photo-only]')
  if (!(await photo.count())) await page.locator('[data-hub-action="image"]').click()
  await expect(photo).toBeVisible()
  // The list is asked again and takes its time.
  await page.route('**/api/loras**', async (route) => { await new Promise((r) => setTimeout(r, 5000)); await route.fallback() })
  await pill(page, 'Image').click()
  await page.waitForTimeout(400)
  await characterPill(page).click()
  const loading = page.locator('[data-hub-loading]')
  if (MEASURE) console.log('LOADING shown', await loading.count())
  if (await loading.count()) {
    await expect(page.locator('[data-hub-tabs]')).not.toContainText('Loading')
    await shoot(page, 'character-loading-stage', ['dark', 'light'])
  }
})

test('no tab carries a NEW mark', async ({ page }) => {
  await openCloud(page)
  const bar = page.getByRole('radiogroup', { name: 'Create mode' })
  if (MEASURE) console.log('NEW marks', await bar.getByText('NEW', { exact: true }).count())
  else await expect(bar.getByText('NEW', { exact: true })).toHaveCount(0)
})
