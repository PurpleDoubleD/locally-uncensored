import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME, type TauriMockOptions } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat } from './support/ui'

/**
 * 3.1.4: LU steers the graphics memory itself.
 *
 * Help chat, 21. to 23.11.2026: "the model should be able to free the VRAM
 * itself". Here, against the Tauri mock: the agent reads what holds the
 * graphics memory, asks on a card before it frees it, and says what came of
 * it, also when nothing was loaded and when the call fails. And a model that
 * still does not fit says what LU already unloaded and what other programs
 * hold.
 *
 * Screenshots: LU_VRAM_SHOTS=<dir> LU_E2E_PORT=5661 npx playwright test e2e/vram-room.spec.ts
 */

const SHOTS = process.env.LU_VRAM_SHOTS
type Theme = 'dark' | 'light'
type W = { __E2E_ROOM_CALLS__?: Array<Record<string, unknown>> }

const CARD = { freeMib: 3072, totalMib: 16384, usedMib: 13312 }
const ASK = 'My VRAM is full. Can you free it?'
const STATUS = { name: 'lu_service', args: { service: 'vram', action: 'status' } }
const FREE = { name: 'lu_service', args: { service: 'vram', action: 'free' } }

async function boot(page: Page, extra: Partial<TauriMockOptions>, theme: Theme) {
  const opts: TauriMockOptions = { assistantReply: 'unused', modelName: DEFAULT_MODEL_NAME, platform: 'windows', replyChunkDelayMs: 5, vramReading: CARD, ...extra }
  await page.addInitScript(tauriMockInit, opts)
  await seedOnboardingDone(page)
  if (theme === 'light') {
    await page.addInitScript(() => {
      const stored = JSON.parse(window.localStorage.getItem('chat-settings') ?? '{}')
      stored.state.settings.theme = 'light'
      window.localStorage.setItem('chat-settings', JSON.stringify(stored))
    })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await openNewChat(page)
}

async function shot(page: Page, name: string, theme: Theme) {
  if (!SHOTS) return
  await page.waitForTimeout(450)
  await page.screenshot({ path: `${SHOTS}/${name}-${theme}.png` })
}

/** Agent on, the first message sent, the sandbox chosen. */
async function askAgent(page: Page) {
  await page.getByRole('main').getByRole('button', { name: 'Agent', exact: true }).click()
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill(ASK)
  await composer.press('Enter')
  const where = page.getByTestId('workspace-ask')
  await expect(where).toBeVisible({ timeout: 20_000 })
  await where.getByRole('button', { name: 'Sandbox' }).click()
}

const roomCalls = (page: Page) => page.evaluate(() => ((window as unknown as W).__E2E_ROOM_CALLS__ ?? []).slice())
const ask = (page: Page) => page.getByTestId('setting-change-ask')

for (const theme of ['dark', 'light'] as const) {
  test(`the agent reads the graphics memory, asks on a card, frees it and says what came of it (${theme})`, async ({ page }) => {
    await boot(page, {
      agentTurns: [
        { toolCalls: [STATUS] },
        { toolCalls: [FREE] },
        { text: 'Done. I unloaded the model ComfyUI kept ready, 6.0 GB of 16 GB are free now.' },
      ],
      roomReply: { offloaded: ['comfyui'], freeBeforeMib: 3072, freeAfterMib: 6144, totalMib: 16384, heldByOthersMib: 1024 },
    }, theme)
    await askAgent(page)
    // The card, before anything is freed.
    await expect(ask(page)).toBeVisible({ timeout: 20_000 })
    await expect(ask(page)).toContainText('Free graphics memory')
    await expect(ask(page)).toContainText('Unloads the models that are not in use: LU Engine, Ollama, LM Studio, and the model ComfyUI keeps ready.')
    await expect(ask(page)).toContainText('The chat model that is answering stays loaded.')
    expect(await roomCalls(page)).toHaveLength(0)
    await shot(page, '01-agent-asks-before-freeing', theme)
    await page.getByTestId('setting-change-accept').click()
    await expect(page.getByText('Done. I unloaded the model ComfyUI kept ready, 6.0 GB of 16 GB are free now.')).toBeVisible({ timeout: 20_000 })
    // One call, the app's one way, and the engine that answers stays.
    expect(await roomCalls(page)).toEqual([{ includeComfyui: true, lmstudio: true, keep: ['engine', 'voice'] }])
    await shot(page, '02-agent-freed-the-memory', theme)
  })

  test(`a no on the card frees nothing (${theme})`, async ({ page }) => {
    await boot(page, { agentTurns: [{ toolCalls: [FREE] }, { text: 'Understood, I left everything loaded.' }] }, theme)
    await askAgent(page)
    await expect(ask(page)).toBeVisible({ timeout: 20_000 })
    await page.getByTestId('setting-change-decline').click()
    await expect(page.getByText('Understood, I left everything loaded.')).toBeVisible({ timeout: 20_000 })
    expect(await roomCalls(page)).toHaveLength(0)
    await shot(page, '03-agent-declined', theme)
  })

  test(`nothing loaded: the agent hears that there was nothing to unload (${theme})`, async ({ page }) => {
    await boot(page, {
      agentTurns: [{ toolCalls: [FREE] }, { text: 'LU had nothing loaded that I could unload. Other programs hold the rest.' }],
      roomReply: { offloaded: [], freeBeforeMib: 3072, freeAfterMib: 3072, totalMib: 16384, heldByOthersMib: 13312 },
    }, theme)
    await askAgent(page)
    await expect(ask(page)).toBeVisible({ timeout: 20_000 })
    await page.getByTestId('setting-change-accept').click()
    await expect(page.getByText('LU had nothing loaded that I could unload. Other programs hold the rest.')).toBeVisible({ timeout: 20_000 })
    await shot(page, '04-agent-nothing-to-unload', theme)
  })

  test(`the call fails: the agent is told so, and nothing is claimed (${theme})`, async ({ page }) => {
    await boot(page, {
      agentTurns: [{ toolCalls: [FREE] }, { text: 'Freeing the graphics memory failed, nothing changed.' }],
      roomReply: 'fail',
    }, theme)
    await askAgent(page)
    await expect(ask(page)).toBeVisible({ timeout: 20_000 })
    await page.getByTestId('setting-change-accept').click()
    await expect(page.getByText('Freeing the graphics memory failed, nothing changed.')).toBeVisible({ timeout: 20_000 })
    await shot(page, '05-agent-free-failed', theme)
  })
}
