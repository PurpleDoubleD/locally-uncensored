import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat, answerWorkspaceAsk, expectWorkspaceAsk } from './support/ui'

/**
 * David, 14.12.2026: solange gedacht wird, zeigt der EINGEKLAPPTE Denkblock
 * die letzten drei bis vier Zeilen mit, damit man sieht, dass etwas
 * passiert. Feste Hoehe, nichts springt. Ist das Denken fertig, bleibt nur
 * die Kopfzeile. Gilt im Code-Tab, im Chat und im Agent-Modus.
 */

const LINES = 80
const thought = Array.from({ length: LINES }, (_, i) => `Line ${i} of the thought, still working on it.`).join('\n')

type Turn = { thinking?: string; thinkingChunkChars?: number; text?: string; toolCalls?: Array<{ name: string; args: Record<string, unknown> }> }
const oneRound: Turn[] = [{ thinking: thought, thinkingChunkChars: 24, text: 'Here is the answer.' }]

async function boot(page: Page, surface: 'code' | 'chat' | 'agent', agentTurns: Turn[] = oneRound) {
  await page.addInitScript(tauriMockInit, {
    assistantReply: 'unused',
    modelName: DEFAULT_MODEL_NAME,
    replyChunkDelayMs: 25,
    streamCommandWaitsForEof: true,
    agentTurns,
    files: { 'SPEC.md': '# Service\n' },
  })
  await seedOnboardingDone(page)
  if (surface === 'agent') {
    await page.addInitScript(() => {
      window.localStorage.setItem('locally-uncensored-permissions', JSON.stringify({
        state: {
          globalPermissions: { filesystem: 'auto', terminal: 'auto', desktop: 'auto', web: 'auto', system: 'auto', image: 'auto', video: 'auto', workflow: 'auto' },
          conversationOverrides: {}, perToolOverrides: {}, modeScope: 'agent',
        },
        version: 2,
      }))
    })
  }
  await page.goto('/')
  if (surface === 'code') {
    await page.getByRole('button', { name: 'Code', exact: true }).click()
    await openNewChat(page)
    return
  }
  await openNewChat(page)
  if (surface === 'agent') {
    const agentToggle = page.getByRole('main').getByRole('button', { name: 'Agent', exact: true })
    await agentToggle.click()
    expectWorkspaceAsk(page)
    await expect(agentToggle).toHaveAttribute('title', /Agent Mode is on/i, { timeout: 10_000 })
  }
}

for (const surface of ['code', 'chat', 'agent'] as const) test(`the folded thought shows its last lines while it streams (${surface})`, async ({ page }) => {
  test.setTimeout(90_000)
  await boot(page, surface)
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill('think about it')
  await composer.press('Enter')
  if (surface !== 'chat') await answerWorkspaceAsk(page)

  const main = page.getByRole('main')
  const peek = main.getByTestId('thinking-peek')
  await expect(peek).toBeVisible({ timeout: 20_000 })
  // Wait until the thought is longer than the window, then measure twice.
  await expect(peek).toContainText('Line 20 ', { timeout: 20_000 })
  // One display: the run line under the thought steps aside while the
  // thought shows (its header counts the seconds, see the unit test).
  await expect(page.getByTestId('working-anchor')).toHaveClass(/sr-only/)
  const h1 = (await peek.boundingBox())!.height
  await expect(peek).toContainText('Line 40 ', { timeout: 20_000 })
  const h2 = (await peek.boundingBox())!.height
  // Three to four lines, and the same height while it grows.
  expect(h1).toBeGreaterThanOrEqual(40)
  expect(h1).toBeLessThanOrEqual(80)
  expect(h2).toBe(h1)
  // Only the end is rendered, not the whole thought.
  await expect(peek).not.toContainText('Line 0 ')
  // The block itself stays folded.
  await expect(main.getByRole('button', { name: 'Toggle thinking details' }).last()).toBeVisible()

  // Done: the window is gone, the header stays, still folded.
  await expect(main.getByText('Here is the answer.')).toBeVisible({ timeout: 30_000 })
  await expect(peek).toHaveCount(0)
  await expect(main.getByRole('button', { name: 'Toggle thinking details' }).last()).toBeVisible()
  await expect(main.getByText(`Line ${LINES - 1} of the thought`)).toHaveCount(0)
})

for (const surface of ['code', 'agent'] as const) test(`after a tool round only the running thought shows the window (${surface})`, async ({ page }) => {
  test.setTimeout(90_000)
  await boot(page, surface, [
    { thinking: 'First I read the spec.', text: 'Reading the spec.', toolCalls: [{ name: 'file_read', args: { path: 'SPEC.md' } }] },
    { thinking: thought, thinkingChunkChars: 24, text: 'Here is the answer.' },
  ])
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill('read the spec')
  await composer.press('Enter')
  await answerWorkspaceAsk(page)
  const main = page.getByRole('main')
  const peek = main.getByTestId('thinking-peek')
  await expect(peek).toContainText('Line 20 ', { timeout: 30_000 })
  // One window: the thought of the round that runs, not the finished one.
  await expect(peek).toHaveCount(1)
  await expect(peek).not.toContainText('First I read the spec.')
  await expect(main.getByText('Here is the answer.')).toBeVisible({ timeout: 30_000 })
  await expect(peek).toHaveCount(0)
})
