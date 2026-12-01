import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME, type TauriMockOptions } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat } from './support/ui'

/**
 * The agent's approval card is one slim block (David, 01.12.2026: "Kleiner,
 * slimmer", no icons in the tools): no icon, the question in body size, the
 * buttons on the question's line when the width allows, the details muted
 * below. A strong card says so in colour and words, not with a symbol.
 *
 * Pictures: LU_CARD_SHOTS=<dir> LU_CARD_PHASE=nachher LU_E2E_PORT=5671 npx playwright test e2e/freigabekarte.spec.ts
 */

const SHOTS = process.env.LU_CARD_SHOTS
const PHASE = process.env.LU_CARD_PHASE ?? 'nachher'
type Theme = 'dark' | 'light'

const VRAM = { freeMib: 3072, totalMib: 16384, usedMib: 13312 }
const FREE = { name: 'lu_service', args: { service: 'vram', action: 'free' } }
const REMOTE = { name: 'lu_service', args: { service: 'remote', action: 'start' } }

async function boot(page: Page, extra: Partial<TauriMockOptions>, theme: Theme, width: number) {
  const opts: TauriMockOptions = { assistantReply: 'unused', modelName: DEFAULT_MODEL_NAME, platform: 'windows', replyChunkDelayMs: 5, vramReading: VRAM, ...extra }
  await page.addInitScript(tauriMockInit, opts)
  await seedOnboardingDone(page)
  await page.addInitScript((t) => {
    const stored = JSON.parse(window.localStorage.getItem('chat-settings') ?? '{}')
    stored.state.settings.theme = t
    window.localStorage.setItem('chat-settings', JSON.stringify(stored))
  }, theme)
  await page.setViewportSize({ width, height: 900 })
  await page.goto('/')
  await openNewChat(page)
}

async function askAgent(page: Page, text: string) {
  await page.getByRole('main').getByRole('button', { name: 'Agent', exact: true }).click()
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill(text)
  await composer.press('Enter')
  const where = page.getByTestId('workspace-ask')
  await expect(where).toBeVisible({ timeout: 20_000 })
  await where.getByRole('button', { name: 'Sandbox' }).click()
}

/** The tool row with its card, a little room around it. */
async function shot(page: Page, name: string) {
  if (!SHOTS) return
  const block = page.locator('[data-tool="lu_service"]').last()
  const box = await block.boundingBox()
  if (!box) return
  const pad = 12
  await page.screenshot({
    path: `${SHOTS}/${PHASE}-${name}.png`,
    animations: 'disabled',
    clip: { x: Math.max(0, box.x - pad), y: Math.max(0, box.y - pad), width: box.width + 2 * pad, height: box.height + 2 * pad },
  })
}

const card = (page: Page) => page.getByTestId('setting-change-ask')

/** The question and the buttons share one line: their boxes overlap vertically. */
async function buttonsOnTitleLine(page: Page): Promise<boolean> {
  const title = await card(page).getByTestId('setting-change-title').boundingBox()
  const accept = await page.getByTestId('setting-change-accept').boundingBox()
  if (!title || !accept) return false
  return accept.y < title.y + title.height && accept.y + accept.height > title.y
}

const CASES: Array<{ name: string; ask: string; call: typeof FREE; width: number; strong: boolean }> = [
  { name: 'normal', ask: 'My VRAM is full. Can you free it?', call: FREE, width: 1440, strong: false },
  { name: 'strong', ask: 'Start the phone remote, please.', call: REMOTE, width: 1440, strong: true },
  { name: 'schmal', ask: 'My VRAM is full. Can you free it?', call: FREE, width: 820, strong: false },
]

for (const theme of ['light', 'dark'] as const) {
  for (const c of CASES) {
    test(`the approval card is one slim block without an icon (${c.name}, ${theme})`, async ({ page }) => {
      await boot(page, { agentTurns: [{ toolCalls: [c.call] }, { text: 'Understood, nothing changed.' }] }, theme, c.width)
      await askAgent(page, c.ask)
      await expect(card(page)).toBeVisible({ timeout: 20_000 })
      await shot(page, `${c.name}-${theme}`)

      // No symbol anywhere in the card, the buttons included.
      await expect(card(page).locator('svg')).toHaveCount(0)
      await expect(card(page)).toHaveAttribute('data-risk', c.strong ? 'strong' : 'card')
      if (c.strong) await expect(card(page)).toContainText('A phone in your network can then use this chat after pairing.')
      else await expect(card(page)).toContainText('Free graphics memory?')
      // Same controls as before, reachable by name.
      await expect(card(page).getByRole('button', { name: 'Accept' })).toBeVisible()
      await expect(card(page).getByRole('button', { name: 'Decline' })).toBeVisible()
      if (c.width >= 1440) expect(await buttonsOnTitleLine(page)).toBe(true)

      await page.getByTestId('setting-change-decline').click()
      await expect(page.getByText('Understood, nothing changed.')).toBeVisible({ timeout: 20_000 })
    })
  }
}
