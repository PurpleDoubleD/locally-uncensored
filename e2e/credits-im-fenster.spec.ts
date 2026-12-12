import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME, DEFAULT_ASSISTANT_REPLY } from './support/tauri-mock'
import { seedOnboardingDone, routeCloud, signInViaGate, cloudSwitch } from './support/cloud-mock'
import { expectWorkspaceAsk } from './support/ui'

/**
 * 3.1.7: the LU Cloud credits left in the prompt window, Chat, Agent and Code
 * (David, 12.12.2026: "heute sehe ich das nirgends"). In the bottom row of the
 * prompt window, right after the Cloud mark, never as a new line.
 *
 * Checks the states normal, short, empty and local (nothing), that the
 * row keeps its height with the figure in it, and that it stays one line at 375 px.
 * With LU_SHOTS_DIR set, every state is also saved as a picture there.
 *
 * Run: npx playwright test e2e/credits-im-fenster.spec.ts --project=chromium
 */
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type' }
const SHOTS = process.env.LU_SHOTS_DIR

type State = 'normal' | 'low' | 'empty'
const QUOTA: Record<State, { remaining: number; topup: number }> = {
  normal: { remaining: 1_200_000, topup: 300_000 },
  low: { remaining: 150_000, topup: 0 },
  empty: { remaining: 0, topup: 0 },
}

async function boot(page: Page, state: State) {
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, files: {} })
  await seedOnboardingDone(page)
  await routeCloud(page, { license: 'active', access: true, mediaLive: true, paidPlan: true })
  // Registered after routeCloud, so it answers first.
  await page.route('**/api/jobs/quota', (route) => route.fulfill({
    status: 200, headers: cors, contentType: 'application/json',
    body: JSON.stringify({
      tier: 'hosted-pro', period: '2026-12', limits: { credits: 2_550_000 }, costs: { image: 1200, video: 40000 },
      used: { credits_used: 2_550_000 - QUOTA[state].remaining }, remaining: { credits: QUOTA[state].remaining }, topup: { credits: QUOTA[state].topup },
    }),
  }))
  await page.route('**/api/inference/v1/models', (route) => route.fulfill({
    status: 200, headers: cors, contentType: 'application/json',
    body: JSON.stringify({ object: 'list', data: [{ id: 'moonshotai/Kimi-K2.6', name: 'Kimi K2.6', context_length: 262144, supports_tools: true, think: 'never' }] }),
  }))
  await page.goto('/')
  await signInViaGate(page)
  await expect(cloudSwitch(page)).toBeChecked()
  await page.getByRole('button', { name: /New Chat/i }).first().click()
  await page.getByRole('button', { name: 'Select chat model', exact: true }).click()
  await page.getByRole('button', { name: /Kimi K2\.6/ }).first().click()
  // The picker may stay open on the start page; the pictures want the row.
  await page.keyboard.press('Escape')
}

async function openSurface(page: Page, surface: 'chat' | 'agent' | 'code') {
  if (surface === 'code') {
    await page.getByRole('button', { name: 'Code', exact: true }).click()
    await expect(async () => {
      await page.getByRole('button', { name: /New Chat/i }).first().click()
      await expect(page.locator('textarea').first()).toBeVisible({ timeout: 2_000 })
    }).toPass({ timeout: 30_000 })
  }
  if (surface === 'agent') {
    const toggle = page.getByRole('main').getByRole('button', { name: 'Agent', exact: true })
    await expect(async () => {
      if (!(await toggle.isVisible().catch(() => false))) await page.getByRole('button', { name: /New Chat/i }).first().click()
      await expect(toggle).toBeVisible({ timeout: 2_000 })
    }).toPass({ timeout: 30_000 })
    await toggle.click()
    expectWorkspaceAsk(page)
    await expect(toggle).toHaveAttribute('title', /Agent Mode is on/i, { timeout: 10_000 })
  }
}

/** The row the figure stands in, and the composer under it, for the picture. */
function frame(page: Page) {
  return page.locator('textarea').first()
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return
  // Nothing open over the row: focus the field and let a closing popover finish.
  await frame(page).click()
  await page.waitForTimeout(600)
  const field = await frame(page).boundingBox()
  const send = await page.getByTestId('composer-send-slot').boundingBox()
  const vp = page.viewportSize()!
  if (!field || !send) return
  const top = Math.max(0, field.y - 70)
  const bottom = Math.min(vp.height, send.y + send.height + 14)
  await page.screenshot({ path: `${SHOTS}/${name}.png`, clip: { x: 0, y: top, width: vp.width, height: bottom - top } })
}

for (const surface of ['chat', 'agent', 'code'] as const) {
  for (const state of ['normal', 'low', 'empty'] as const) {
    test(`${surface}, ${state}: the figure stands in the bottom row`, async ({ page }) => {
      await boot(page, state)
      await openSurface(page, surface)
      const credits = page.getByTestId('composer-credits-left')
      await expect(credits).toBeVisible({ timeout: 15_000 })
      await expect(credits).toHaveAttribute('data-tone', state)
      await expect(credits).toHaveText(state === 'normal' ? '1.5M' : state === 'low' ? '150K' : 'Out of credits')
      await expect(credits).toHaveAttribute('title', state === 'empty' ? /No credits left/ : /credits left/)
      // Same line as its neighbours, not a line of its own.
      const row = credits.locator('xpath=..')
      const rowBox = (await row.boundingBox())!
      const box = (await credits.boundingBox())!
      expect(box.y).toBeGreaterThanOrEqual(rowBox.y - 1)
      expect(box.y + box.height).toBeLessThanOrEqual(rowBox.y + rowBox.height + 1)
      // The row keeps its height with the figure taken out.
      const before = rowBox.height
      await credits.evaluate((el) => { (el as HTMLElement).style.display = 'none' })
      const without = (await row.boundingBox())!.height
      await credits.evaluate((el) => { (el as HTMLElement).style.display = '' })
      expect(Math.abs(before - without)).toBeLessThanOrEqual(1)
      await shot(page, `${surface}-${state}`)
    })
  }

  test(`${surface}, local: nothing, no empty place`, async ({ page }) => {
    await boot(page, 'normal')
    await cloudSwitch(page).click()
    await expect(cloudSwitch(page)).not.toBeChecked()
    await page.getByRole('button', { name: /New Chat/i }).first().click()
    await openSurface(page, surface)
    await expect(page.locator('textarea').first()).toBeVisible()
    await page.waitForTimeout(500)
    await expect(page.getByTestId('composer-credits-left')).toHaveCount(0)
    await shot(page, `${surface}-local`)
  })
}

test('375 px: one line, the row does not wrap because of it', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 })
  await boot(page, 'low')
  await openSurface(page, 'chat')
  const credits = page.getByTestId('composer-credits-left')
  await expect(credits).toBeVisible({ timeout: 15_000 })
  const box = (await credits.boundingBox())!
  // One text line of the row's small type.
  expect(box.height).toBeLessThan(20)
  const row = credits.locator('xpath=..')
  const before = (await row.boundingBox())!.height
  await credits.evaluate((el) => { (el as HTMLElement).style.display = 'none' })
  const without = (await row.boundingBox())!.height
  await credits.evaluate((el) => { (el as HTMLElement).style.display = '' })
  expect(Math.abs(before - without)).toBeLessThanOrEqual(1)
  // Inside the window, not pushed past its right edge.
  expect(box.x + box.width).toBeLessThanOrEqual(375)
  await shot(page, 'chat-low-375px')
})
