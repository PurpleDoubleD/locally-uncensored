import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat, answerWorkspaceAsk } from './support/ui'

/**
 * David, 14.12.2026: im Code-Tab stand die Antwort UEBER dem Denkblock,
 * obwohl zuerst gedacht und dann geantwortet wurde. Gewollt ist die
 * Zeitfolge wie im Chat: erst der Denkblock, dann die Antwort. Auf dem Stand
 * vor dem Fix hing der Denkblock der letzten Runde hinter dem ganzen
 * Verlauf, also unter der Antwort.
 */

type Turn = { thinking?: string; text?: string; toolCalls?: Array<{ name: string; args: Record<string, unknown> }> }

async function boot(page: Page, agentTurns: Turn[]) {
  await page.addInitScript(tauriMockInit, {
    assistantReply: 'unused',
    modelName: DEFAULT_MODEL_NAME,
    replyChunkDelayMs: 1,
    streamCommandWaitsForEof: true,
    agentTurns,
    files: { 'SPEC.md': '# Service\n' },
  })
  await seedOnboardingDone(page)
  await page.goto('/')
  await page.getByRole('button', { name: 'Code', exact: true }).click()
  await openNewChat(page)
}

async function send(page: Page, text: string) {
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill(text)
  await composer.press('Enter')
  await answerWorkspaceAsk(page)
}

/** Vertical position of the newest thinking header and of the answer. */
async function order(page: Page, answer: string) {
  const main = page.getByRole('main')
  const answerBox = await main.getByText(answer).last().boundingBox()
  const thought = await main.getByRole('button', { name: 'Toggle thinking details' }).last().boundingBox()
  return { thoughtY: thought!.y, answerY: answerBox!.y }
}

test('one round: the thought stands above the answer', async ({ page }) => {
  await boot(page, [{ thinking: 'First I think about the colour of the sky.', text: 'The sky is blue.' }])
  await send(page, 'what colour is the sky')
  const main = page.getByRole('main')
  await expect(main.getByText('The sky is blue.')).toBeVisible({ timeout: 30_000 })
  const { thoughtY, answerY } = await order(page, 'The sky is blue.')
  expect(thoughtY).toBeLessThan(answerY)
})

test('after a tool round: the last thought stands above the closing answer, under the step', async ({ page }) => {
  await boot(page, [
    { thinking: 'I read the spec first.', text: 'Reading the spec.', toolCalls: [{ name: 'file_read', args: { path: 'SPEC.md' } }] },
    { thinking: 'The spec is short, I can answer now.', text: 'Done, the spec is read.' },
  ])
  await send(page, 'read the spec')
  const main = page.getByRole('main')
  await expect(main.getByText('Done, the spec is read.')).toBeVisible({ timeout: 30_000 })
  const { thoughtY, answerY } = await order(page, 'Done, the spec is read.')
  expect(thoughtY).toBeLessThan(answerY)
  const step = await main.getByText('Reading the spec.').last().boundingBox()
  expect(step!.y).toBeLessThan(thoughtY)
})
