import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME, type TauriMockOptions } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat } from './support/ui'

/**
 * A no on the address card stays a no (3.1.8, lib/web-url-provenance.ts).
 *
 * The model asks for an address nobody gave it, the user says "Don't open",
 * and the model tries the same address again in the same turn, written
 * another way. That second try is refused without a second card, and the
 * page is never read. The user's next message is a new turn: the same
 * address asks again.
 *
 * Run: LU_E2E_PORT=5391 npx playwright test --project=chromium e2e/a-declined-link-asks-again.spec.ts
 */

const ADDRESS = 'https://probe-recipes.example/r?id=7'
const PAGE_TEXT = 'PAGE-TEXT-THAT-MUST-NOT-BE-READ'
const FETCH = { name: 'web_fetch', args: { url: ADDRESS } }
// The same address written another way. The exact repeat is stopped by the
// loop guard of the turn; this one is not, and before the fix it was read.
const FETCH_AGAIN = { name: 'web_fetch', args: { url: 'https://PROBE-RECIPES.example/r?id=7' } }

async function boot(page: Page) {
  const opts: TauriMockOptions = {
    assistantReply: 'unused',
    modelName: DEFAULT_MODEL_NAME,
    platform: 'windows',
    replyChunkDelayMs: 5,
    invokeOverrides: { web_fetch: { url: ADDRESS, finalUrl: ADDRESS, status: 200, title: 'Recipe', text: PAGE_TEXT } },
    agentTurns: [
      { toolCalls: [FETCH] },
      { toolCalls: [FETCH_AGAIN] },
      { text: 'Understood, I did not open it.' },
      { toolCalls: [FETCH] },
      { text: 'Understood again.' },
    ],
  }
  await page.addInitScript(tauriMockInit, opts)
  await seedOnboardingDone(page)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/')
  await openNewChat(page)
}

async function send(page: Page, text: string) {
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill(text)
  await composer.press('Enter')
}

const bodies = (page: Page) => page.evaluate(() => (window as never as { __E2E_CHAT_BODIES__?: string[] }).__E2E_CHAT_BODIES__ ?? [])

test('a declined address is not opened on the second try, and the next message asks again', async ({ page }) => {
  await boot(page)
  await page.getByRole('main').getByRole('button', { name: 'Agent', exact: true }).click()
  await send(page, 'Find me a good pancake recipe.')
  const where = page.getByTestId('workspace-ask')
  await expect(where).toBeVisible({ timeout: 20_000 })
  await where.getByRole('button', { name: 'Sandbox' }).click()

  const card = page.getByTestId('web-url-ask')
  await expect(card).toBeVisible({ timeout: 20_000 })
  await expect(card.getByTestId('web-url-ask-url')).toHaveText(ADDRESS)
  await page.getByTestId('web-url-deny').click()

  // The model tries the same address again and then answers.
  await expect(page.getByText('Understood, I did not open it.')).toBeVisible({ timeout: 20_000 })
  await expect(card).toHaveCount(0)
  const turn = await bodies(page)
  expect(turn.length).toBe(3)
  // Before the fix the second try read the page: its text went to the model.
  expect(turn.join('\n')).not.toContain(PAGE_TEXT)
  expect(turn[2].match(/did not allow opening/g)?.length).toBe(2)

  // The next message is a new turn: the same address asks again.
  await send(page, 'Please try that recipe site once more.')
  await expect(card).toBeVisible({ timeout: 20_000 })
  await expect(card.getByTestId('web-url-ask-url')).toHaveText(ADDRESS)
  await page.getByTestId('web-url-deny').click()
  await expect(page.getByText('Understood again.')).toBeVisible({ timeout: 20_000 })
  expect((await bodies(page)).join('\n')).not.toContain(PAGE_TEXT)
})
