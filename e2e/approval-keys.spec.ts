import { test, expect, type Locator, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { answerWorkspaceAsk, expectWorkspaceAsk, openNewChat } from './support/ui'

/**
 * An approval is a yes only on the Approve button itself (4.0.0).
 *
 * The chat had a window-wide "Enter approves". With the focus on Reject, Enter
 * ran the command: the listener answered yes and kept the key from the button.
 * The Code tab's card put the focus on Run by itself. These tests press real
 * keys in the real app and read what the backend was asked to run.
 *
 * LU_SHOTS_OUT=<folder> keeps pictures.
 */
const OUT = process.env.LU_SHOTS_OUT ?? ''
const FIRST = 'echo first'
const SECOND = 'echo second'
const shell = (command: string) => ({ name: 'shell_execute', args: { command } })

async function boot(page: Page, calls: string[], settings: Record<string, unknown> = {}) {
  await page.addInitScript(tauriMockInit, {
    assistantReply: 'unused', modelName: DEFAULT_MODEL_NAME, replyChunkDelayMs: 5,
    agentTurns: [{ toolCalls: calls.map(shell) }, { text: 'All done.' }],
  })
  await seedOnboardingDone(page)
  await page.addInitScript((extra) => {
    const saved = JSON.parse(window.localStorage.getItem('chat-settings')!)
    Object.assign(saved.state.settings, extra)
    window.localStorage.setItem('chat-settings', JSON.stringify(saved))
  }, settings)
  await page.goto('/')
}

async function agentAsks(page: Page, calls = [FIRST]) {
  await boot(page, calls)
  await openNewChat(page)
  await page.getByRole('main').getByRole('button', { name: 'Agent', exact: true }).click()
  expectWorkspaceAsk(page)
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill('run it')
  await composer.press('Enter')
  await answerWorkspaceAsk(page)
  await expect(page.getByTestId('approval-what')).toBeVisible({ timeout: 20_000 })
}

/** The shell commands that reached the backend. */
const ran = (page: Page) =>
  page.evaluate(() =>
    ((window as unknown as { __E2E_TOOL_CALLS__?: Array<{ cmd?: string; command?: string }> }).__E2E_TOOL_CALLS__ ?? [])
      .filter((c) => c.cmd === 'shell_execute')
      .map((c) => c.command))

/** The strip above the message box; the tool block has the same two buttons. */
const strip = (page: Page) => page.getByTestId('approval-what').locator('..')
const button = (page: Page, name: string) => strip(page).getByRole('button', { name, exact: true })
const rejected = (page: Page) => page.locator('[data-tool="shell_execute"][data-status="rejected"]')
/** Nothing has the focus, as after a click on plain text. */
const noFocus = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())

async function shot(page: Page, name: string) {
  if (OUT) await page.screenshot({ path: `${OUT}/${name}.png` })
}

for (const key of ['Enter', 'Space']) {
  test(`${key} on Reject rejects, in the strip`, async ({ page }) => {
    await agentAsks(page)
    await button(page, 'Reject').focus()
    await shot(page, `reject-${key}-before`)
    await page.keyboard.press(key)
    await expect(page.getByText('All done.')).toBeVisible({ timeout: 20_000 })
    await shot(page, `reject-${key}-after`)
    expect(await ran(page)).toEqual([])
    await expect(rejected(page)).toHaveCount(1)
  })

  test(`${key} on Reject rejects, in the tool block`, async ({ page }) => {
    await agentAsks(page)
    await page.locator('[data-tool="shell_execute"]').getByRole('button', { name: 'Reject' }).focus()
    await page.keyboard.press(key)
    await expect(page.getByText('All done.')).toBeVisible({ timeout: 20_000 })
    expect(await ran(page)).toEqual([])
  })

  test(`${key} on Approve approves`, async ({ page }) => {
    await agentAsks(page)
    await button(page, 'Approve').focus()
    await page.keyboard.press(key)
    await expect(page.getByText('All done.')).toBeVisible({ timeout: 20_000 })
    expect(await ran(page)).toEqual([FIRST])
  })
}

test('Enter and Space with the focus nowhere, or on another button, answer nothing', async ({ page }) => {
  await agentAsks(page)
  await noFocus(page)
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  const args = strip(page).getByTitle('Show arguments')
  await args.focus()
  await page.keyboard.press('Enter')
  await expect(strip(page).getByTitle('Hide arguments')).toBeVisible()
  await expect(button(page, 'Approve')).toBeVisible()
  expect(await ran(page)).toEqual([])
})

test('Tab goes to Reject first, then to Approve, and Esc rejects from there', async ({ page, browserName }) => {
  // WebKit follows macOS: Tab alone stops at fields only.
  test.skip(browserName === 'webkit', 'Tab does not reach buttons there')
  await agentAsks(page)
  await strip(page).getByTitle('Show arguments').focus()
  await page.keyboard.press('Tab')
  await expect(button(page, 'Reject')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(button(page, 'Approve')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByText('All done.')).toBeVisible({ timeout: 20_000 })
  expect(await ran(page)).toEqual([])
})

test('Esc rejects from the empty message box, and leaves a half-typed message alone', async ({ page }) => {
  await agentAsks(page)
  const composer = page.locator('textarea').first()
  await composer.fill('wait, use')
  await composer.press('Escape')
  await expect(button(page, 'Approve')).toBeVisible()
  await expect(composer).toHaveValue('wait, use')
  await composer.fill('')
  await composer.press('Escape')
  await expect(page.getByText('All done.')).toBeVisible({ timeout: 20_000 })
  expect(await ran(page)).toEqual([])
})

test.describe('two approvals in a row', () => {
  /** The strip shows the second call and still waits for an answer to it. */
  async function secondStillWaits(page: Page) {
    await page.waitForTimeout(600)
    await expect(button(page, 'Approve')).toHaveCount(1)
    await expect(rejected(page)).toHaveCount(0)
    expect((await ran(page)).filter((c) => c === SECOND)).toEqual([])
  }

  const twice: Array<[string, (approve: Locator, page: Page) => Promise<void>]> = [
    ['Enter pressed twice', async (approve, page) => {
      await approve.focus()
      await page.keyboard.press('Enter')
      await page.keyboard.press('Enter')
    }],
    ['Enter held down', async (approve, page) => {
      await approve.focus()
      for (let i = 0; i < 12; i++) { await page.keyboard.down('Enter'); await page.waitForTimeout(30) }
      await page.keyboard.up('Enter')
    }],
    ['a double click', async (approve) => { await approve.dblclick() }],
    ['a slow double click', async (approve, page) => {
      const box = (await approve.boundingBox())!
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
      await page.mouse.click(x, y)
      await page.waitForTimeout(250)
      await page.mouse.move(x, y)
      await page.mouse.down({ clickCount: 2 })
      await page.mouse.up({ clickCount: 2 })
    }],
  ]
  for (const [name, press] of twice) {
    test(`${name} on Approve answers the first only`, async ({ page }) => {
      await agentAsks(page, [FIRST, SECOND])
      await press(button(page, 'Approve'), page)
      await secondStillWaits(page)
    })
  }

  test('Reject, then Enter again: neither runs', async ({ page }) => {
    await agentAsks(page, [FIRST, SECOND])
    await button(page, 'Reject').focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(600)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(300)
    expect(await ran(page)).toEqual([])
    await expect(button(page, 'Approve')).toHaveCount(1)
  })
})

test.describe('the card of the Code tab', () => {
  async function codeAsks(page: Page, calls = [FIRST]) {
    await boot(page, calls, { codexConfirmShell: true })
    await page.getByRole('button', { name: 'Code', exact: true }).click()
    await openNewChat(page)
    const composer = page.locator('textarea').first()
    await expect(composer).toBeEnabled({ timeout: 20_000 })
    await composer.fill('run it')
    await composer.press('Enter')
    await answerWorkspaceAsk(page)
    await expect(page.locator('[data-codex-confirm]')).toBeVisible({ timeout: 20_000 })
  }
  const card = (page: Page) => page.locator('[data-codex-confirm]')

  test('a key on its way to the message does not run the command', async ({ page }) => {
    await codeAsks(page)
    await shot(page, 'code-card')
    await page.keyboard.press('Space')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(400)
    expect(await ran(page)).toEqual([])
    await expect(card(page)).toBeVisible()
  })

  test('Enter on No refuses, and Esc refuses too', async ({ page }) => {
    await codeAsks(page, [FIRST, SECOND])
    await card(page).getByRole('button', { name: /^No/ }).focus()
    await page.keyboard.press('Enter')
    await expect(card(page).getByTestId('confirm-command')).toContainText(SECOND)
    await noFocus(page)
    await page.keyboard.press('Escape')
    await expect(card(page)).toHaveCount(0)
    expect(await ran(page)).toEqual([])
  })

  test('Enter held on Run answers the first card only', async ({ page }) => {
    await codeAsks(page, [FIRST, SECOND])
    await card(page).getByRole('button', { name: /^Run/ }).focus()
    for (let i = 0; i < 12; i++) { await page.keyboard.down('Enter'); await page.waitForTimeout(30) }
    await page.keyboard.up('Enter')
    await expect(card(page).getByTestId('confirm-command')).toContainText(SECOND)
    expect(await ran(page)).toEqual([FIRST])
  })
})
