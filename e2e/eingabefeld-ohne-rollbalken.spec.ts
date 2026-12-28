import { test, expect, type Page, type Locator } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat } from './support/ui'
import { bootWithFakeComfy } from './support/fake-comfy'

/**
 * GH #336 (LU 3.1.6, macOS 27.2.1, dunkel): in jedem leeren mehrzeiligen
 * Feld (Chat, Code, Create Bild und Video) lag ein weisser Rollbalken ueber
 * dem Platzhalter. Chromium zeigt den Balken nicht, macOS 27 schon; was hier
 * geprueft wird, ist die Ursache: ein Feld, dessen Inhalt hineinpasst, darf
 * gar nicht rollen koennen, und seine Hoehe ist nie kleiner als sein Inhalt.
 * Auch mit gebrochener Zeilenhoehe (Seitenzoom 1,1), und auch nachdem das
 * Fenster schmaler wurde. Erst Text ueber der Kappe macht das Feld rollbar.
 */

async function measure(field: Locator) {
  return field.evaluate((el) => {
    const t = el as HTMLTextAreaElement
    return { overflowX: getComputedStyle(t).overflowX, overflowY: getComputedStyle(t).overflowY, scroll: t.scrollHeight, client: t.clientHeight }
  })
}

async function expectNoBar(field: Locator) {
  const m = await measure(field)
  expect(m.overflowY).toBe('hidden')
  // Der Ausloeser auf macOS 27: der Platzhalter ist dort um den App-Zoom
  // breiter als das Feld, und der waagerechte Balken deckte ihn zu.
  expect(m.overflowX).toBe('hidden')
  expect(m.scroll).toBeLessThanOrEqual(m.client + 1)
}

async function checkField(page: Page, field: Locator) {
  await expect(field).toBeVisible({ timeout: 20_000 })
  await expectNoBar(field)
  // Gebrochene Zeilenhoehe: 19,5 px mal 1,1.
  await page.evaluate(() => { document.documentElement.style.zoom = '1.1' })
  await field.fill('x')
  await field.fill('')
  await expectNoBar(field)
  await page.evaluate(() => { document.documentElement.style.zoom = '' })
  // Viel Text: jetzt rollt das Feld, und nur jetzt.
  await field.fill(Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n'))
  await expect.poll(async () => (await measure(field)).overflowY).toBe('auto')
  await field.fill('')
  await expect.poll(async () => (await measure(field)).overflowY).toBe('hidden')
  // Schmaler: ein langer Absatz bricht in mehr Zeilen, das Feld waechst mit.
  await field.fill('word '.repeat(40))
  await page.setViewportSize({ width: 900, height: 800 })
  await expect.poll(async () => { const m = await measure(field); return m.scroll <= m.client + 1 }).toBe(true)
  await page.setViewportSize({ width: 1280, height: 800 })
  await field.fill('')
}

test('Chat und Code: das leere Feld rollt nicht', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(tauriMockInit, { assistantReply: 'x', modelName: DEFAULT_MODEL_NAME })
  await seedOnboardingDone(page)
  await page.goto('/')
  await openNewChat(page)
  await checkField(page, page.getByRole('textbox', { name: 'Message' }))
  await page.getByRole('button', { name: 'Code', exact: true }).click()
  await openNewChat(page)
  await checkField(page, page.getByRole('textbox', { name: 'Message' }))
})

test('Create Bild und Video: das leere Feld rollt nicht', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await bootWithFakeComfy(page, { checkpoints: ['juggernautXL.safetensors'], loras: [], imageModel: 'juggernautXL.safetensors' })
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).click()
  const field = page.locator('textarea').first()
  await checkField(page, field)
  await page.getByRole('radio', { name: 'Video', exact: true }).click()
  await checkField(page, page.locator('textarea').first())
})
