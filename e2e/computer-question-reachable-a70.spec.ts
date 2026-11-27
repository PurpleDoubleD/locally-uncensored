import { test, expect, type Page, type Locator } from '@playwright/test'
import { mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { tauriMockInit } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat, appModules, type AppWindow, expectWorkspaceAsk, answerWorkspaceAsk } from './support/ui'

/**
 * A70 (Discord, 25.11.2026): the question in the Computer Control panel
 * (380 by 480) grew past the panel and its answers were out of reach. Here
 * the panel is measured with the text at 100, 125 and 150 percent, the
 * sizes Windows offers for larger text: every answer must lie inside the
 * panel and take a click.
 *
 * With LU_A70_SHOTS set to a folder, each state is saved as a picture.
 */

const SHOTS = process.env.LU_A70_SHOTS
const MODEL = 'gemma-3-12b-it-q4_k_m'
const SCREEN = readFileSync(resolve(process.cwd(), 'e2e/fixtures/computer-task', '01-editor.jpg')).toString('base64')
const step = (value: Record<string, unknown>) => ({ text: JSON.stringify(value) })

async function boot(page: Page, theme: 'dark' | 'light', sensitive: boolean) {
  await page.addInitScript(tauriMockInit, {
    assistantReply: 'unused', modelName: MODEL, platform: 'windows' as const, replyChunkDelayMs: 8,
    agentTurns: [
      { text: 'I will save it.', toolCalls: [{ name: 'computer_task', args: { goal: 'Save the note' } }] },
      step({ thought: 'The Save button is in the toolbar.', action: 'click', x: 203, y: 235 }),
      step({ thought: 'Saved.', action: 'done', summary: 'Saved.' }),
      { text: 'Your note is saved.' },
    ],
    computer: {
      screens: [SCREEN], actionMs: 60_000, sensitive,
      app: { key: 'notepad.exe', name: 'Notepad', exe: 'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad_11.2410.21.0_x64__8wekyb3d8bbwe\\Notepad\\Notepad.exe' },
    },
  })
  await seedOnboardingDone(page)
  await page.addInitScript((allowed) => {
    window.localStorage.setItem('locally-uncensored-permissions', JSON.stringify({
      state: {
        globalPermissions: { filesystem: 'auto', terminal: 'auto', desktop: 'auto', web: 'auto', system: 'auto', image: 'auto', video: 'auto', workflow: 'auto' },
        conversationOverrides: {}, perToolOverrides: {}, modeScope: 'agent',
      },
      version: 2,
    }))
    window.localStorage.setItem('locally-uncensored-computer', JSON.stringify({
      state: { enabled: true, alwaysAllowed: allowed ? [{ key: 'notepad.exe', name: 'Notepad' }] : [], executorModel: null },
      version: 1,
    }))
  }, sensitive)
  await page.goto('/')
  await expect(page.getByRole('banner')).toBeVisible()
  await appModules(page, ['/src/stores/settingsStore.ts'])
  await page.evaluate((wanted) => {
    const { useSettingsStore } = (window as unknown as AppWindow).__APP__['/src/stores/settingsStore.ts']
    useSettingsStore.getState().updateSettings({ theme: wanted })
  }, theme)
  await openNewChat(page)
  const agentToggle = page.getByRole('main').getByRole('button', { name: 'Agent', exact: true })
  await agentToggle.click()
  expectWorkspaceAsk(page)
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill('Save my note.')
  await composer.press('Enter')
  await answerWorkspaceAsk(page)
}

/** Every button of the question lies inside the panel, whole. */
async function expectInside(panel: Locator, question: Locator, names: string[]) {
  const frame = (await panel.boundingBox())!
  for (const name of names) {
    const box = (await question.getByRole('button', { name, exact: true }).boundingBox())!
    expect(box.y, `${name} starts inside the panel`).toBeGreaterThanOrEqual(frame.y)
    expect(box.y + box.height, `${name} ends inside the panel`).toBeLessThanOrEqual(frame.y + frame.height + 0.5)
  }
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.waitForTimeout(500)
  const view = page.viewportSize()!
  await page.screenshot({ path: `${SHOTS}/${name}.png`, clip: { x: view.width - 420, y: 0, width: 420, height: 520 } })
}

for (const theme of ['dark', 'light'] as const) {
  for (const scale of [100, 125, 150]) {
    test(`${theme}, text at ${scale}%: the app question's answers stay in reach`, async ({ page }) => {
      await boot(page, theme, false)
      await page.evaluate((s) => { document.documentElement.style.fontSize = `${s}%` }, scale)
      const panel = page.getByTestId('computer-panel')
      const app = panel.getByRole('group', { name: 'Allow LU to control Notepad?' })
      await expect(app).toBeVisible({ timeout: 30_000 })
      await expectInside(panel, app, ['Deny', 'Always allow', 'Allow once', 'Allow for this session'])
      await shot(page, `a70-app-${scale}-${theme}`)
      await app.getByRole('button', { name: 'Allow for this session' }).click({ timeout: 2000 })
      await expect(app).toBeHidden()
    })

    test(`${theme}, text at ${scale}%: a sensitive confirm keeps Confirm in reach`, async ({ page }) => {
      await boot(page, theme, true)
      await page.evaluate((s) => { document.documentElement.style.fontSize = `${s}%` }, scale)
      const panel = page.getByTestId('computer-panel')
      const confirm = panel.getByRole('group', { name: 'Confirm this action' })
      await expect(confirm).toBeVisible({ timeout: 30_000 })
      await expectInside(panel, confirm, ['Decline', 'Confirm'])
      await shot(page, `a70-confirm-${scale}-${theme}`)
    })
  }
}
