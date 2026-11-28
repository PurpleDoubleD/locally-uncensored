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

  // The sentence the engine start leaves when the model still does not fit
  // (vram_room.rs, room_sentence; engine.rs appends it to the fit advice).
  const NOTE_PC = 'This model is larger than the graphics card: 24 of 41 layers fit, the rest run on the processor, which is slower. '
    + 'LU already unloaded Ollama and ComfyUI, which freed 6.8 GB. Other programs hold 4.0 GB of the graphics memory; closing a video, a game or a browser gives it back.'
  const NOTE_MAC = 'This model needs about 21 GB and this Mac has 8.0 GB free right now, so macOS moves other programs to the disk while it runs and everything gets slower. '
    + 'LU already unloaded ComfyUI, which freed 8.8 GB. The other programs on this Mac use 20 GB of its memory; closing some of them gives it back.'

  for (const [name, note, platform] of [['pc', NOTE_PC, 'windows'], ['mac', NOTE_MAC, 'mac']] as const) {
    test(`a model that still does not fit says what LU unloaded and what others hold (${name}, ${theme})`, async ({ page }) => {
      await boot(page, { engineMemoryNote: note, platform }, theme)
      await page.getByRole('button', { name: 'Settings' }).click()
      await page.getByRole('button', { name: /AI Backends/i }).click()
      await page.getByRole('button', { name: /LU Engine \(expert\)/i }).click()
      const fit = page.getByTestId('builtin-engine-fit')
      await expect(fit).toBeVisible({ timeout: 20_000 })
      await expect(fit).toContainText(note)
      await fit.scrollIntoViewIfNeeded()
      await shot(page, `06-engine-still-does-not-fit-${name}`, theme)
    })
  }

  test(`an Ollama model that still runs partly on the CPU says what LU already did (${theme})`, async ({ page }) => {
    const MODEL = 'big-model:27b'
    const GB = 1024 * 1024 * 1024
    await boot(page, {
      assistantReply: 'Here is the answer.',
      ollamaModels: [MODEL],
      ollamaLoaded: [],
      ollamaContextLength: 16384,
      ollamaPs: { [MODEL]: { size: 4 * GB, size_vram: 2 * GB } },
      firstChunkDelayMs: 60_000,
      // 3 GB free, and the model needs about 5.2 GB: LU makes room first.
      vramReading: { freeMib: 3000, totalMib: 16384, usedMib: 13384 },
      roomReply: { offloaded: ['comfyui'], freeBeforeMib: 3000, freeAfterMib: 4800, totalMib: 16384, heldByOthersMib: 11584 },
    }, theme)
    const picker = page.getByRole('button', { name: 'Select chat model', exact: true })
    await picker.click()
    await page.getByTestId('model-picker-menu').getByRole('button').filter({ hasText: MODEL }).first().click()
    await expect(picker).toContainText('big-model')
    const composer = page.locator('textarea').first()
    await composer.fill('Summarize our plan.')
    await composer.press('Enter')
    // Room was made before the load, and Ollama itself stayed.
    await expect.poll(() => roomCalls(page), { timeout: 15_000 }).toEqual([{ includeComfyui: true, lmstudio: true, keep: ['ollama', 'voice'] }])
    const hint = page.getByText(/LU already unloaded ComfyUI, which freed 1\.8 GB\. Other programs hold 11 GB of the graphics memory/)
    await expect(hint).toBeVisible({ timeout: 20_000 })
    await expect(hint).toContainText(/Only 2(\.0)? GB of big-model:27b's 4(\.0)? GB fit on your graphics card\./)
    await shot(page, '07-ollama-partly-on-the-cpu', theme)
    // The run is ended here. The mock answers the stream command at once, and
    // the app closes a stream 15 s after that command has returned (backend.ts,
    // the grace for a lost end marker), so in the mock no answer can follow a
    // first wait this long. The real bridge returns when the stream is done.
    await page.getByRole('button', { name: /Stop/i }).first().click()
  })
}
