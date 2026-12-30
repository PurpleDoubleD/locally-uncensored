import { test, expect } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { routeCloud, seedOnboardingDone, signInViaGate, cloudSwitch } from './support/cloud-mock'

/**
 * The seed set for a Studio model of LU Cloud is the one the server gets and
 * the one under the result. The line used to show a number rolled here and
 * never sent. The server is a stand-in, nothing is booked.
 *
 * LU_SHOTS=<folder> writes the screenshot.
 */
test('the seed that was set is sent and stands under the result; without one, the sent one does', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME })
  await seedOnboardingDone(page)
  await routeCloud(page, {
    license: 'active', access: true, mediaLive: true,
    extraCatalogModels: [{ id: 'nucleus-image', label: 'Nucleus', kind: 'image', ops: ['studio'], quote_required: true, tier: 'best', weights: 'open' }],
  })
  const sent: number[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/jobs') sent.push(r.postDataJSON().params.studio_options.seed)
  })
  await page.goto('/')
  await signInViaGate(page)
  await expect(cloudSwitch(page)).toBeChecked({ timeout: 20_000 })
  await page.getByRole('button', { name: /^Create$/ }).click()
  await page.getByRole('radio', { name: 'Image', exact: true }).click()
  await page.locator('[data-prompt-window] button[aria-haspopup="listbox"]').last().click()
  await page.getByRole('option', { name: /Nucleus/ }).click()

  await page.getByRole('button', { name: 'Advanced settings' }).click()
  const seed = page.getByLabel(/^Seed/).first()
  await seed.fill('42')
  await page.keyboard.press('Escape')
  await page.locator('[data-prompt-window] textarea').first().fill('a lighthouse at dusk')
  const create = page.locator('[data-prompt-window]').getByRole('button', { name: /^Create/ })
  await create.click()
  const facts = page.getByTestId('result-facts')
  await expect(facts).toContainText('seed 42', { timeout: 30_000 })
  expect(sent).toEqual([42])
  if (process.env.LU_SHOTS) await page.screenshot({ path: `${process.env.LU_SHOTS}/cloud-seed.png` })

  await page.getByRole('button', { name: 'Advanced settings' }).click()
  await seed.fill('')
  await page.keyboard.press('Escape')
  // The stand-in's price differs from the preview, and LU asks for a second
  // press when a price rose.
  await expect(async () => {
    if (sent.length < 2) await create.click()
    await expect.poll(() => sent.length, { timeout: 3_000 }).toBe(2)
  }).toPass({ timeout: 30_000 })
  expect(sent[1]).not.toBe(42)
  await expect(facts).toContainText(`seed ${sent[1]}`, { timeout: 30_000 })
})
