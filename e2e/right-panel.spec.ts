import { test, expect, type Locator, type Page } from '@playwright/test'
import { openNewChat, appModules, expectWorkspaceAsk, type AppWindow } from './support/ui'
import { agents, boot as start, openCode, PAGE, pictures, ROOT, run, RUN, type Boot } from './support/panel-scene'

/**
 * The right panel (4.0.0), driven through the real app: the overview, every
 * sheet that opens from it, the terminal under both, and the ways into it from
 * the conversation. By mouse, by keyboard, wide and narrow.
 *
 * LU_SHOTS_OUT=<folder> keeps pictures along the way, LU_SHOTS_THEME=light
 * takes them in light mode.
 */
const OUT = process.env.LU_SHOTS_OUT ?? ''
const THEME = process.env.LU_SHOTS_THEME === 'light' ? 'light' : 'dark'

const boot = (page: Page, options: Boot = {}) => start(page, { theme: THEME, ...options })
const panel = (page: Page) => page.getByTestId('side-panel')
const overview = (page: Page) => page.getByTestId('panel-overview')
const sheet = (page: Page) => page.getByTestId('panel-sheet')
const row = (page: Page, name: string) => overview(page).getByRole('button', { name, exact: true })
const view = (page: Page, name: string) => expect(panel(page)).toHaveAttribute('data-view', name)
const widthOf = async (l: Locator) => (await l.boundingBox())!.width
const composer = (page: Page) => page.locator('textarea[data-lu-composer]')
/** The width moves for a moment when a sheet opens. */
const still = (page: Page) => page.waitForTimeout(350)

async function shot(page: Page, name: string) {
  if (!OUT) return
  await page.mouse.move(5, 5)
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${OUT}/${name}-${THEME}.png` })
}

test('code: the overview after a real run, and every sheet from it', async ({ page }) => {
  await boot(page)
  await openCode(page)
  await expect(page.getByTestId('files-tree')).toContainText('README.md')
  await expect(page.getByTestId('files-tree')).toContainText('1 hidden')
  await run(page)

  // One page: the plan in a line, what runs, what changed, what was made.
  await expect(page.getByTestId('tasks-plan')).toContainText('Count every piece in the total')
  await expect(page.getByTestId('overview-tasks')).toContainText('npm run dev')
  await expect(page.getByTestId('overview-change')).toHaveCount(2)
  await expect(page.getByTestId('overview-results')).toContainText('change-note.md')
  await page.getByRole('button', { name: 'Show plan' }).or(page.getByTitle('Show plan')).first().click()
  await expect(page.getByTestId('tasks-plan')).toContainText('Note the change for the shop owner')
  await page.getByTitle('Fold plan').click()

  // A closed folder says that something in it changed, an open one shows what.
  await expect(page.getByTitle('Something in here changed').first()).toBeVisible()
  await page.getByTestId('files-tree').getByRole('button', { name: 'src' }).click()
  await expect(page.getByTestId('files-tree').getByRole('button', { name: /cart\.test\.ts/ })).toContainText('+6')
  // A click draws no ring, the keyboard does.
  await expect(row(page, 'src')).toBeFocused()
  await expect(row(page, 'src')).toHaveCSS('outline-style', 'none')
  await shot(page, '01-overview')

  // A file the answer names opens at its line, with the room reading needs.
  const narrow = await widthOf(panel(page))
  await page.getByTestId('file-ref').filter({ hasText: 'cart.ts:14' }).click()
  await expect(page.getByTestId('file-text')).toContainText('line.cents * line.count')
  await expect(page.locator('[data-line="14"]')).toBeInViewport()
  await still(page)
  expect(await widthOf(panel(page))).toBeGreaterThan(narrow + 100)
  await shot(page, '02-file')

  // What changed in it is one click away, and back leads to the overview as it was.
  await page.getByTestId('file-changes').click()
  await expect(page.getByTestId('session-change')).toHaveCount(3)
  await expect(page.getByTestId('changes-view')).toContainText('3 files in this chat')
  await shot(page, '03-changes')
  await page.getByTestId('panel-back').click()
  await view(page, 'overview')
  await expect(page.getByTestId('files-tree').getByRole('button', { name: /cart\.test\.ts/ })).toBeVisible()
  await still(page)
  expect(Math.abs(await widthOf(panel(page)) - narrow)).toBeLessThan(3)

  // A step of the run: its row unfolds, its button shows the comparison.
  await page.getByRole('button', { name: /6 steps/ }).click()
  await page.getByRole('main').getByTitle('file_edit').click()
  await view(page, 'overview')
  await expect(async () => {
    // The transcript still moves while the step unfolds.
    await page.getByRole('main').getByTitle('file_edit').hover()
    await expect(page.getByRole('button', { name: 'Show the changes' }).first()).toHaveCSS('opacity', '1', { timeout: 600 })
  }).toPass({ timeout: 10_000 })
  await page.getByRole('main').getByRole('button', { name: 'Show the changes' }).first().click()
  await view(page, 'changes')
  await page.getByTestId('panel-back').click()

  // The server of the run, and a document it wrote.
  await page.getByTestId('command-server').click()
  await expect(page.frameLocator('iframe[title="Preview"]').getByRole('heading', { name: 'Corner Shop' })).toBeVisible()
  await shot(page, '04-preview')
  await page.getByTestId('panel-back').click()
  await page.getByTestId('result-row').click()
  await expect(page.getByTestId('file-preview').getByRole('cell', { name: '6.40 EUR' })).toBeVisible()
  await shot(page, '05-document')
})

test('code: a file is found and opened without the mouse', async ({ page }) => {
  await boot(page)
  await openCode(page)
  await expect(page.getByTestId('files-tree')).toBeVisible()
  await page.getByRole('button', { name: 'Find a file' }).click()
  const field = page.getByRole('textbox', { name: 'Find a file' })
  await field.fill('car')
  await expect(page.getByTestId('files-hits')).toContainText('CartRow.tsx')
  await field.press('ArrowDown')
  await expect(page.getByTestId('files-hits').getByRole('button').first()).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(field).toBeFocused()
  await field.press('Enter')
  await expect(page.getByTestId('file-text')).toContainText('export function total')

  // Escape steps back: out of the file, out of the search.
  await page.keyboard.press('Escape')
  await view(page, 'overview')
  await expect(field).toHaveValue('car')
  await field.press('Escape')
  await expect(page.getByTestId('files-tree')).toBeVisible()

  // The tree: down to a folder, right opens it, Enter opens a file, and the
  // way back ends on the row it began on.
  await page.getByTestId('files-tree').getByRole('button').first().focus()
  await page.keyboard.press('ArrowDown')
  await expect(row(page, 'src')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(row(page, 'cart.ts')).toBeVisible()
  for (let i = 0; i < 2; i++) await page.keyboard.press('ArrowDown')
  await expect(row(page, 'cart.ts')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('file-text')).toContainText('export function total')
  await expect(sheet(page)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(row(page, 'cart.ts')).toBeFocused()
  for (let i = 0; i < 2; i++) await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowLeft')
  await expect(row(page, 'cart.ts')).toHaveCount(0)
})

test('code: the terminal stands under the overview and under a file', async ({ page }) => {
  await boot(page)
  await openCode(page)
  const toggle = page.getByTestId('terminal-toggle')
  const screen = page.getByTestId('terminal-screen')
  await toggle.click()
  await expect(screen).toContainText('shop %')
  await page.keyboard.type('ls\r')
  await expect(screen).toContainText('package.json')
  await shot(page, '10-terminal')

  await row(page, 'README.md').click()
  await expect(page.getByTestId('file-preview')).toContainText('prices are kept in cents')
  await expect(screen).toContainText('package.json')

  // Escape belongs to the shell while it has the keys, the panel's own
  // shortcut does not.
  await screen.click()
  await page.keyboard.press('Escape')
  await view(page, 'file')
  await page.keyboard.press('Enter')
  // The key of the system the app believes it is on: a Mac leaves Control to
  // the shell, everywhere else the panel's key is taken out of it.
  const mac = await page.evaluate(() => /Mac/.test(navigator.platform))
  await page.keyboard.press(mac ? 'Meta+j' : 'Control+j')
  await expect(panel(page)).toHaveCount(0)
  await expect(page.getByTestId('panel-mark')).toHaveAttribute('data-tone', 'shell')
  await expect(composer(page)).toBeFocused()
  await page.getByTestId('panel-toggle').click()
  await expect(screen).toContainText('package.json')

  // Lowered it goes on, with its text.
  await toggle.click()
  await expect(screen).toHaveCount(0)
  await expect(page.getByTitle('Your shell is open')).toBeVisible()
  await toggle.click()
  await expect(screen).toContainText('package.json')

  const handle = page.getByTestId('terminal-resize-handle')
  const before = (await page.getByTestId('panel-foot').boundingBox())!.height
  await handle.focus()
  await page.keyboard.press('ArrowUp')
  expect((await page.getByTestId('panel-foot').boundingBox())!.height).toBeGreaterThan(before + 20)

  await screen.click()
  await page.keyboard.type('exit\r')
  await expect(page.getByTestId('terminal-ended')).toBeVisible()
  await page.getByRole('button', { name: 'Start a new terminal' }).click()
  await expect(page.getByTestId('terminal-ended')).toHaveCount(0)
  await expect(screen).toContainText('shop %')
})

test('code: without a folder it names the one step, and no empty places', async ({ page }) => {
  await boot(page, { folder: false, options: { disk: {} } })
  await openCode(page)
  await expect(page.getByTestId('explorer-no-folder')).toBeVisible()
  await expect(page.getByTestId('explorer-no-folder').getByRole('button', { name: 'Select folder...' })).toBeEnabled()
  for (const part of ['overview-tasks', 'overview-changes', 'overview-results', 'tasks-plan']) await expect(page.getByTestId(part)).toHaveCount(0)
  await shot(page, '20-empty')
  await page.getByTestId('preview-open').click()
  await expect(page.getByTestId('preview-start')).toBeVisible()
  // What is open is not offered again.
  await expect(page.getByTestId('preview-open')).toHaveCount(0)
})

test('code: a change that waits stands first, and over every sheet', async ({ page }) => {
  await boot(page, { turns: [RUN[2], { text: 'Please look at the change.' }] })
  await openCode(page)
  await run(page, 'fix the total', false)
  const head = page.getByTestId('staged-changes-header')
  await expect(head).toContainText('1 change waiting', { timeout: 20_000 })
  // The question is not asked twice.
  await expect(page.getByTestId('staged-changes-bar')).toHaveCount(0)
  await expect(page.getByTestId('staged-hunk')).toHaveCount(1)
  await shot(page, '30-waiting')

  // It never takes away what the user opens.
  await row(page, 'README.md').click()
  await expect(page.getByTestId('panel-waiting-line')).toContainText('1 change waiting for you')
  await page.getByTestId('panel-waiting-line').click()
  await view(page, 'changes')
  await expect(sheet(page).getByTestId('staged-changes-header')).toBeVisible()
  await expect(page.getByTestId('panel-waiting-line')).toHaveCount(0)

  await page.getByTestId('panel-toggle').click()
  await expect(panel(page)).toHaveCount(0)
  await expect(page.getByTestId('panel-toggle')).toContainText('1 waiting')
  await expect(page.getByTestId('staged-changes-bar')).toContainText('1 change waiting')
  await shot(page, '31-folded')
  await page.getByTestId('staged-changes-review').click()
  await view(page, 'overview')
  await head.getByTestId('apply-all').click()
  await expect(head).toHaveCount(0)
  await expect(page.getByTestId('overview-change')).toHaveText(/cart\.ts/)
})

test('code: a document that waits or was rejected is not a result', async ({ page }) => {
  await boot(page, { turns: [RUN[4], { text: 'The note waits.' }] })
  await openCode(page)
  await run(page, 'write the note', false)
  await expect(page.getByTestId('staged-changes-header')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('overview-results')).toHaveCount(0)
  await page.getByTestId('apply-all').click()
  await expect(page.getByTestId('overview-results')).toContainText('change-note.md')
})

test('the panel is dragged, folded, kept over a reload and toggled by its keys', async ({ page }) => {
  await boot(page, { width: 1600 })
  await openCode(page)
  const drag = async (by: number) => {
    const handle = (await page.getByTestId('panel-resize-handle').boundingBox())!
    await page.mouse.move(handle.x + 4, 400)
    await page.mouse.down()
    await page.mouse.move(handle.x + 4 - by, 400, { steps: 8 })
    await page.mouse.up()
  }
  const before = await widthOf(panel(page))
  await drag(120)
  const list = await widthOf(panel(page))
  // The edge follows the pointer, also under the app's scale.
  expect(Math.abs(list - before - 120)).toBeLessThan(6)

  // The sheet has a width of its own. Wide enough, the overview stays beside it.
  await page.getByTestId('files-tree').getByRole('button', { name: 'src' }).click()
  await row(page, 'cart.ts').click()
  await expect(overview(page)).toBeHidden()
  await still(page)
  await drag(300)
  await expect(overview(page)).toBeVisible()
  await expect(page.getByTestId('file-text')).toBeVisible()
  await expect(row(page, 'cart.ts')).toHaveAttribute('aria-current', 'true')
  await shot(page, '40-wide')
  await row(page, 'price.ts').click()
  await expect(page.getByTestId('file-text')).toContainText('formatPrice')
  await page.getByTestId('sheet-close').click()
  await still(page)
  expect(Math.abs(await widthOf(panel(page)) - list)).toBeLessThan(4)

  await page.getByTestId('panel-resize-handle').focus()
  await page.keyboard.press('ArrowLeft')
  await still(page)
  const kept = await widthOf(panel(page))
  expect(kept).toBeGreaterThan(list + 20)

  // Folded it takes no room, and the switch in the header stays where it is.
  const place = (await page.getByTestId('panel-toggle').boundingBox())!.x
  await page.keyboard.press('ControlOrMeta+j')
  await expect(panel(page)).toHaveCount(0)
  expect((await page.getByTestId('panel-toggle').boundingBox())!.x).toBe(place)
  await page.keyboard.press('ControlOrMeta+j')
  await expect(panel(page)).toBeVisible()
  await page.reload()
  await page.getByRole('button', { name: 'Code', exact: true }).first().click()
  await expect(panel(page)).toBeVisible()
  await still(page)
  expect(Math.abs(await widthOf(panel(page)) - kept)).toBeLessThan(4)
})

test('a file under the pointer stays there while the agent writes', async ({ page }) => {
  await boot(page, { height: 620 })
  await openCode(page)
  await run(page)
  await agents(page)
  await expect(page.getByTestId('agent-panel')).toContainText('Look for other sums')
  await row(page, 'README.md').scrollIntoViewIfNeeded()
  await row(page, 'README.md').hover()
  // A web view rounds where it scrolls to, by a pixel or two of a row of 30.
  const before = (await row(page, 'README.md').boundingBox())!.y
  // Two pictures arrive: a row of them pushes everything below it down.
  await pictures(page)
  await expect(page.getByTestId('result-media')).toHaveCount(5)
  expect(Math.abs((await row(page, 'README.md').boundingBox())!.y - before)).toBeLessThan(4)
  // Renders, which only their own part of the overview hears of, one by one.
  await appModules(page, ['/src/stores/backgroundJobStore.ts'])
  for (let n = 1; n <= 8; n++) {
    await page.evaluate((count) => {
      const app = (window as unknown as AppWindow).__APP__
      const convId = app['/src/stores/chatStore.ts'].useChatStore.getState().activeConversationId
      const jobs = Array.from({ length: count }, (_, i) => [`j${i}`, { jobId: `j${i}`, toolCallId: 't', toolName: 'video_generate', convId, messageId: 'm', startedAt: Date.now(), state: 'running' }])
      app['/src/stores/backgroundJobStore.ts'].useBackgroundJobStore.setState({ jobs: Object.fromEntries(jobs) })
    }, n)
    await expect(page.getByTestId('tasks-render')).toHaveCount(n)
    await page.waitForTimeout(60)
  }
  expect(Math.abs((await row(page, 'README.md').boundingBox())!.y - before)).toBeLessThan(4)
})

test('a file that is open before the first message stays open after it', async ({ page }) => {
  await boot(page, { turns: [{ text: 'Done.' }] })
  await page.getByRole('button', { name: 'Code', exact: true }).first().click()
  await page.evaluate(() => (window as unknown as AppWindow).__APP__['/src/stores/chatStore.ts'].useChatStore.setState({ activeConversationId: null }))
  await page.getByTestId('panel-toggle').click()
  await row(page, 'README.md').click()
  await expect(page.getByTestId('file-preview')).toContainText('Corner Shop')
  await run(page, 'hello', false)
  await expect(page.getByRole('main').getByText('Done.')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('file-preview')).toContainText('Corner Shop')
})

test('a narrow window: folded first, then over the conversation', async ({ page }) => {
  await boot(page, { width: 420, height: 800 })
  await page.evaluate(() => (window as unknown as AppWindow).__APP__['/src/stores/codexStore.ts'].useCodexStore.getState().setChatMode('codex'))
  await expect(page.getByTestId('panel-toggle')).toBeVisible()
  await expect(panel(page)).toHaveCount(0)
  await page.getByTestId('panel-toggle').click()
  await expect(page.getByTestId('panel-overlay')).toBeAttached()
  await still(page)
  // It covers the conversation and nothing sticks out.
  const box = (await panel(page).boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(420)
  await shot(page, '50-narrow')
  await row(page, 'README.md').click()
  await expect(page.getByTestId('file-preview')).toContainText('Corner Shop')
  await page.keyboard.press('Escape')
  await view(page, 'overview')
  await page.keyboard.press('Escape')
  await expect(panel(page)).toHaveCount(0)

  // Room for one of them: over the conversation, and the chat list stays.
  await page.setViewportSize({ width: 800, height: 800 })
  await expect(panel(page)).toHaveCount(0)
  const main = (await page.getByRole('main').boundingBox())!
  await page.getByTestId('panel-toggle').click()
  await still(page)
  const over = (await panel(page).boundingBox())!
  expect(Math.abs(over.x - main.x)).toBeLessThan(2)
  expect(Math.abs(over.width - main.width)).toBeLessThan(2)
  await shot(page, '51-small')
  await page.getByTestId('panel-toggle').click()
  await expect(panel(page)).toHaveCount(0)

  // From the conversation: the keys go where the eyes are, and all the way back.
  await openNewChat(page)
  await run(page)
  await page.getByTestId('file-ref').first().click()
  await expect(page.getByTestId('file-preview')).toContainText('line.cents')
  await composer(page).evaluate((el: HTMLElement) => el.focus())
  await expect(composer(page)).not.toBeFocused()
  await page.keyboard.press('Escape')
  await view(page, 'overview')
  await page.keyboard.press('Escape')
  await expect(panel(page)).toHaveCount(0)
  await expect(composer(page)).toBeFocused()

  // Wide again it is what it was in this chat: folded, and beside when opened.
  await page.setViewportSize({ width: 1300, height: 800 })
  await expect(panel(page)).toHaveCount(0)
  await page.getByTestId('panel-toggle').click()
  await expect(page.getByTestId('panel-frame')).toBeAttached()
})

test('plain chat: nothing until there is something, then a page, documents and an address', async ({ page }) => {
  await boot(page, { turns: undefined, options: { agentTurns: undefined, assistantReply: `Here is the page:\n\n\`\`\`html\n${PAGE}\`\`\`\n` } })
  await openNewChat(page)
  await expect(page.getByTestId('panel-toggle')).toHaveCount(0)
  await expect(panel(page)).toHaveCount(0)
  const composer = page.locator('textarea[data-lu-composer]')
  await composer.fill('make a shop page')
  await composer.press('Enter')
  await page.getByTestId('code-preview-button').click()
  await expect(page.getByTestId('preview-page')).toBeVisible()
  const address = page.getByRole('textbox', { name: 'Address on this computer' })
  await expect(address).toHaveValue('Corner Shop')
  await shot(page, '60-chat-page')

  // The name of the page is the field for another one.
  await address.click()
  await address.fill('localhost:4173')
  await address.press('Enter')
  await expect(page.frameLocator('iframe[title="Preview"]').getByRole('heading', { name: 'Corner Shop' })).toBeVisible()

  await page.getByTestId('panel-back').click()
  await page.getByTestId('documents-add').click()
  await expect(page.getByTestId('documents-view')).toBeVisible()
  await shot(page, '61-chat-documents')
  await expect(page.getByTestId('files-tree')).toHaveCount(0)
  await expect(page.getByTestId('terminal-toggle')).toHaveCount(0)
})

test('background agents: the first one opens the closed panel, others elsewhere stay visible', async ({ page }) => {
  await boot(page)
  await openCode(page)
  await run(page)
  await page.getByTestId('panel-toggle').click()
  await expect(panel(page)).toHaveCount(0)
  await agents(page)
  await expect(page.getByTestId('agent-panel')).toContainText('Look for other sums')
  await expect(page.getByTestId('agent-panel-elsewhere-bar')).toContainText('1 agent in another chat')
  await shot(page, '70-agents')

  // One that is over opens to its answer.
  await page.getByRole('button', { name: /Check every place that shows a price/ }).click()
  await expect(page.getByTestId('agent-panel')).toContainText('Three places show a price')
  await page.getByTestId('panel-toggle').click()
  await expect(page.getByTestId('panel-mark')).toHaveAttribute('data-tone', 'busy')
  await expect(page.getByTestId('panel-mark')).toHaveText('2')
})

test('agent chat: the same panel over the folder of the chat', async ({ page }) => {
  await boot(page, { folder: false, turns: RUN.slice(3) })
  await openNewChat(page)
  await page.getByRole('main').getByRole('button', { name: 'Agent', exact: true }).click()
  await page.getByTestId('panel-toggle').click()
  await expect(page.getByTestId('files-empty')).toBeVisible()
  expectWorkspaceAsk(page)
  await run(page, 'write a test and a note')
  await expect(page.getByTestId('files-tree')).toContainText('docs')
  await expect(page.getByTestId('overview-change')).toHaveCount(1)
  // The long path beside it gives way, the name is not cut by a hair.
  expect(await overview(page).getByText('Sandbox', { exact: true }).evaluate((el) => {
    const text = document.createRange()
    text.selectNodeContents(el)
    return text.getBoundingClientRect().width - el.getBoundingClientRect().width
  })).toBeLessThan(0.02)
  await shot(page, '80-agent')
  await page.getByTestId('file-ref').last().click()
  await expect(page.getByTestId('file-preview')).toContainText('6.40 EUR')

  // Preview: only this computer, and a server that is not there is said so.
  await page.getByTestId('preview-open').click()
  const address = page.getByRole('textbox', { name: 'Address on this computer' })
  await address.fill('https://example.com')
  await address.press('Enter')
  await expect(page.getByRole('alert')).toHaveText('Only addresses on this computer')
  await address.fill('localhost:4999')
  await address.press('Enter')
  await expect(page.getByTestId('preview-down')).toContainText('Nobody answers there')
  // Escape leaves the field first and then the sheet.
  await address.focus()
  await page.keyboard.press('Escape')
  await expect(address).not.toBeFocused()
  await view(page, 'preview')
  await page.keyboard.press('Escape')
  await view(page, 'overview')
})

const COMMAND: Boot['turns'] = [{ text: 'I run it.', toolCalls: [{ name: 'shell_execute', args: { command: 'echo hello' } }] }, { text: 'All done now.' }]

test('code: keys meant for the shell do not run the command that waits beside it', async ({ page }) => {
  await boot(page, { turns: COMMAND, options: { replyChunkDelayMs: 120 } })
  await openCode(page)
  await page.getByTestId('terminal-toggle').click()
  await expect(page.getByTestId('terminal-screen')).toContainText('shop %')
  await run(page, 'go', false)
  await page.getByTestId('terminal-screen').click()
  await expect(page.getByText('Run this command?')).toBeVisible({ timeout: 20_000 })
  await page.keyboard.type('ls\r')
  await expect(page.getByTestId('terminal-screen')).toContainText('package.json')
  await expect(page.getByText('Run this command?')).toBeVisible()
  await page.getByRole('button', { name: /^Run/ }).click()
  await expect(page.getByRole('main').getByText('All done now.')).toBeVisible({ timeout: 20_000 })
})

test('agent chat: Enter and Escape on a row of the panel answer no question of the chat', async ({ page }) => {
  await boot(page, { folder: false, turns: COMMAND })
  await openNewChat(page)
  await page.getByRole('main').getByRole('button', { name: 'Agent', exact: true }).click()
  expectWorkspaceAsk(page)
  await page.getByTestId('panel-toggle').click()
  await run(page, 'go', false)
  const yes = page.getByRole('main').getByRole('button', { name: /^Approve/ }).first()
  await expect(yes).toBeVisible({ timeout: 20_000 })
  await page.getByTestId('terminal-toggle').focus()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('terminal-view')).toBeVisible()
  await page.getByTestId('panel-resize-handle').focus()
  await page.keyboard.press('Enter')
  await page.waitForTimeout(300)
  await expect(yes).toBeVisible()
  await yes.click()
  await expect(page.getByRole('main').getByText('All done now.')).toBeVisible({ timeout: 20_000 })
})

test('the folder is picked, held during a run and let go', async ({ page }) => {
  await boot(page)
  await openCode(page)
  await expect(page.getByTestId('explorer-pick-folder')).toHaveText(/shop/)
  await expect(page.getByTestId('explorer-pick-folder')).toHaveAttribute('title', ROOT)
  await appModules(page, ['/src/stores/generationStore.ts'])
  await page.getByTestId('explorer-pick-folder').hover()
  await page.getByTestId('explorer-remove-folder').click()
  await expect(page.getByTestId('explorer-pick-folder')).not.toHaveText(/shop/)
})

/** The user's own shell in an agent chat, with a command of the agent that waits. */
async function agentAsksBesideTheShell(page: Page) {
  await boot(page, { folder: false, turns: COMMAND })
  await openNewChat(page)
  await page.getByRole('main').getByRole('button', { name: 'Agent', exact: true }).click()
  expectWorkspaceAsk(page)
  await page.getByTestId('panel-toggle').click()
  await run(page, 'go', false)
  const yes = page.getByRole('main').getByRole('button', { name: /^Approve/ }).first()
  await expect(yes).toBeVisible({ timeout: 20_000 })
  return yes
}

test('agent chat: Enter after the end of the shell answers no question of the chat', async ({ page }) => {
  const yes = await agentAsksBesideTheShell(page)
  await page.getByTestId('terminal-toggle').click()
  await expect(page.getByTestId('terminal-screen')).toContainText('%')
  await page.getByTestId('terminal-screen').click()
  // The shell ends with what had the keys, and they stay in the panel.
  await page.keyboard.type('exit\r')
  await expect(page.getByTestId('terminal-ended')).toBeVisible()
  await page.keyboard.press('Enter')
  await page.waitForTimeout(300)
  await expect(yes).toBeVisible()
  // The same for a button that goes with its shell.
  await page.getByRole('button', { name: 'Start a new terminal' }).press('Enter')
  await expect(page.getByTestId('terminal-screen').locator('textarea')).toBeFocused()
  await page.getByRole('button', { name: 'End this terminal' }).press('Enter')
  await expect(page.getByTestId('terminal-ended')).toBeVisible()
  await page.keyboard.press('Enter')
  await page.waitForTimeout(300)
  await expect(yes).toBeVisible()
})

test('agent chat: Escape in the shell belongs to the shell and rejects nothing', async ({ page }) => {
  const yes = await agentAsksBesideTheShell(page)
  await page.getByTestId('terminal-toggle').click()
  await expect(page.getByTestId('terminal-screen')).toContainText('%')
  await page.getByTestId('terminal-screen').click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  await expect(yes).toBeVisible()
  expect(await page.evaluate(() => ((window as unknown as { __E2E_PTY_INPUT__?: string[] }).__E2E_PTY_INPUT__ ?? []).join(''))).toContain('\u001b')
  // From the empty message field it is the no.
  await composer(page).focus()
  await page.keyboard.press('Escape')
  await expect(yes).toHaveCount(0)
})

test('code: Escape and Enter in the shell answer no command card, Escape in the message rejects it', async ({ page }) => {
  await boot(page, { turns: COMMAND, options: { replyChunkDelayMs: 120 } })
  await openCode(page)
  await page.getByTestId('terminal-toggle').click()
  await expect(page.getByTestId('terminal-screen')).toContainText('shop %')
  await run(page, 'go', false)
  const card = page.getByText('Run this command?')
  await expect(card).toBeVisible({ timeout: 20_000 })
  // It took no focus: a space or an Enter meant for the message runs nothing.
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  await page.getByTestId('terminal-screen').click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(300)
  await expect(card).toBeVisible()
  await composer(page).focus()
  await composer(page).fill('')
  await page.keyboard.press('Escape')
  await expect(card).toHaveCount(0)
})

test('agent chat: Enter on the switch of the panel folds it and answers no question', async ({ page }) => {
  const yes = await agentAsksBesideTheShell(page)
  await page.getByTestId('panel-toggle').press('Enter')
  await expect(panel(page)).toHaveCount(0)
  await page.getByTestId('panel-toggle').press('Enter')
  await expect(panel(page)).toBeVisible()
  await expect(yes).toBeVisible()
})

test('code: a shell takes the keys only from the one who asks for it', async ({ page }) => {
  await boot(page, { turns: [{ text: 'Done.' }] })
  await openCode(page)
  await run(page, 'hello', false)
  await expect(page.getByRole('main').getByText('Done.')).toBeVisible({ timeout: 20_000 })
  const keys = page.getByTestId('terminal-screen').locator('textarea')
  await page.getByTestId('terminal-toggle').click()
  await expect(keys).toBeFocused()
  await page.getByTestId('panel-toggle').click()
  await expect(panel(page)).toHaveCount(0)

  // The panel opens by itself, for a plan, while a message is being written.
  await composer(page).focus()
  await page.keyboard.type('please ')
  const id = await page.evaluate(() => {
    const app = (window as unknown as AppWindow).__APP__
    const id = app['/src/stores/chatStore.ts'].useChatStore.getState().activeConversationId as string
    app['/src/stores/codexStore.ts'].useCodexStore.getState().setPlanApproval(id, { planText: 'Do it' })
    return id
  })
  await expect(page.getByTestId('terminal-screen')).toBeVisible()
  await still(page)
  await page.keyboard.type('rm')
  await expect(composer(page)).toHaveValue('please rm')

  // Another chat and back: looking at a chat is not typing in its shell.
  for (const next of [null, id]) await page.evaluate((c) => (window as unknown as AppWindow).__APP__['/src/stores/chatStore.ts'].useChatStore.setState({ activeConversationId: c }), next)
  await expect(page.getByTestId('terminal-screen')).toContainText('shop %')
  await expect(keys).not.toBeFocused()
  // Lowered and raised by the user it has them again.
  await page.getByTestId('terminal-toggle').click()
  await page.getByTestId('terminal-toggle').click()
  await expect(keys).toBeFocused()
})

test('code: what the shell was asked once is not answered again when it is drawn again', async ({ page }) => {
  await boot(page)
  await openCode(page)
  await page.getByTestId('terminal-toggle').click()
  await expect(page.getByTestId('terminal-screen')).toContainText('shop %')
  await page.keyboard.type('ask\r')
  const answers = () => page.evaluate(() => ((window as unknown as { __E2E_PTY_INPUT__?: string[] }).__E2E_PTY_INPUT__ ?? []).join('').split('\u001b[?').length - 1)
  await expect.poll(answers).toBe(1)
  for (let i = 0; i < 4; i++) await page.getByTestId('terminal-toggle').click()
  await expect(page.getByTestId('terminal-screen')).toContainText('shop %')
  await page.waitForTimeout(400)
  expect(await answers()).toBe(1)
})

test('code: a plan that waits keeps its text beside its button, wherever the pointer is and however far the page is scrolled', async ({ page }) => {
  const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`${ROOT}/file-${String(i).padStart(2, '0')}.txt`, 'x']))
  await boot(page, { height: 620, turns: [{ text: 'Done.' }], options: { disk: files } })
  await openCode(page)
  await run(page, 'hello', false)
  await expect(page.getByRole('main').getByText('Done.')).toBeVisible({ timeout: 20_000 })
  await row(page, 'file-11.txt').hover()
  const before = (await row(page, 'file-11.txt').boundingBox())!.y
  const text = Array.from({ length: 40 }, (_, i) => `${i + 1}. Step number ${i + 1}`).join('\n')
  await page.evaluate((planText) => {
    const app = (window as unknown as AppWindow).__APP__
    app['/src/stores/codexStore.ts'].useCodexStore.getState().setPlanApproval(app['/src/stores/chatStore.ts'].useChatStore.getState().activeConversationId, { planText })
  }, text)
  const card = page.getByTestId('plan-approval-panel')
  const yes = card.getByRole('button', { name: /^Approve and run/ })
  const together = async () => {
    await expect(yes).toBeInViewport({ ratio: 1 })
    const seen = await card.locator('pre').evaluate((el) => {
      const box = el.getBoundingClientRect()
      const at = document.elementFromPoint(box.left + 20, box.top + 12)
      const files = document.querySelector('[data-testid="panel-overview"] .overflow-y-auto.flex-1:not(pre)')!.getBoundingClientRect()
      return { height: box.height, onTop: !!at && el.contains(at), over: box.bottom - files.top }
    })
    expect(seen.height).toBeGreaterThan(40)
    expect(seen.onTop).toBe(true)
    // And it never runs into the files under it.
    expect(seen.over).toBeLessThan(1)
  }
  await together()
  // And the file under the pointer is still the one it was.
  expect(Math.abs((await row(page, 'file-11.txt').boundingBox())!.y - before)).toBeLessThan(4)
  await row(page, 'file-59.txt').scrollIntoViewIfNeeded()
  await together()
  // The terminal takes most of the room, the text keeps some.
  await page.getByTestId('terminal-toggle').click()
  await together()
  await page.setViewportSize({ width: 1440, height: 500 })
  await together()
  await page.setViewportSize({ width: 1440, height: 620 })
  await card.getByTitle('Hide the full plan').click()
  await expect(yes).toHaveCount(0)
})

test('a small window: the panel makes way for the question of the agent', async ({ page }) => {
  await boot(page, { width: 760, height: 800, folder: false, turns: COMMAND, options: { replyChunkDelayMs: 150 } })
  await openNewChat(page)
  await page.getByRole('main').getByRole('button', { name: 'Agent', exact: true }).click()
  expectWorkspaceAsk(page)
  await run(page, 'go', false)
  await page.getByTestId('panel-toggle').click()
  await expect(panel(page)).toBeVisible()
  const yes = page.getByRole('main').getByRole('button', { name: /^Approve/ }).first()
  await expect(yes).toBeVisible({ timeout: 20_000 })
  await expect(panel(page)).toHaveCount(0)
  // Nothing opens over it, not even with the switch.
  await page.getByTestId('panel-toggle').click({ force: true })
  await page.waitForTimeout(300)
  await expect(panel(page)).toHaveCount(0)
  await yes.click()
  await expect(page.getByRole('main').getByText('All done now.')).toBeVisible({ timeout: 20_000 })
  await page.getByTestId('panel-toggle').click()
  await expect(panel(page)).toBeVisible()
})

test('a new plain chat has no empty pane beside it, whatever was open before', async ({ page }) => {
  await boot(page, { turns: undefined, options: { agentTurns: undefined, assistantReply: `Here:\n\n\`\`\`html\n${PAGE}\`\`\`\n` } })
  await openNewChat(page)
  await composer(page).fill('a page')
  await composer(page).press('Enter')
  await page.getByTestId('code-preview-button').click()
  await expect(page.getByTestId('preview-page')).toBeVisible()
  await openNewChat(page)
  await expect(panel(page)).toHaveCount(0)
  await expect(page.getByTestId('panel-toggle')).toHaveCount(0)
})

test('the preview is cleared again', async ({ page }) => {
  await boot(page)
  await openCode(page)
  await page.getByTestId('preview-open').click()
  const address = page.getByRole('textbox', { name: 'Address on this computer' })
  await address.fill('localhost:4999')
  await address.press('Enter')
  await expect(page.getByTestId('preview-down')).toBeVisible()
  // Enter on the address that is there asks again, like in a browser.
  await address.fill('localhost:4173')
  await address.press('Enter')
  await expect(page.frameLocator('iframe[title="Preview"]').getByRole('heading', { name: 'Corner Shop' })).toBeVisible()
  const again = page.waitForRequest((r) => r.url().startsWith('http://localhost:4173') && r.isNavigationRequest(), { timeout: 5000 })
  await address.click()
  await address.press('Enter')
  await again
  await page.getByTestId('preview-clear').click()
  await expect(page.getByTestId('preview-start')).toBeVisible()
  await page.getByTestId('panel-back').click()
  await expect(page.getByTestId('preview-open')).toHaveText('Preview')
})

/** What a person can read in the panel, and what a screen reader or a
 *  resting pointer says there. */
const said = (page: Page) => page.evaluate(() => {
  const out = new Set<string>()
  for (const root of document.querySelectorAll('[data-testid="side-panel"], [data-testid="panel-toggle"]')) {
    for (const el of [root, ...root.querySelectorAll('*')]) {
      if (el.closest('.xterm')) continue
      for (const a of ['title', 'aria-label', 'placeholder']) out.add(el.getAttribute(a) ?? '')
      out.add([...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim())
    }
  }
  return [...out].filter((t) => /[a-z]{2,}/i.test(t))
})

test('the panel speaks the language of the app', async ({ page }) => {
  await boot(page)
  await openCode(page)
  const heard = new Set<string>()
  const listen = async () => { for (const t of await said(page)) heard.add(t) }
  await run(page)
  await appModules(page, ['/src/stores/settingsStore.ts', '/src/stores/stagedChangesStore.ts', '/src/i18n/en.ts', '/src/i18n/it.ts'])
  const speak = (language: string) => page.evaluate((l) => (window as unknown as AppWindow).__APP__['/src/stores/settingsStore.ts'].useSettingsStore.getState().updateSettings({ language: l }), language)
  await speak('it')
  await listen()
  await agents(page)
  await pictures(page)
  await listen()
  const show = async (view: string) => {
    await page.evaluate((v) => {
      const app = (window as unknown as AppWindow).__APP__
      app['/src/stores/sidePanelStore.ts'].useSidePanelStore.getState().show(app['/src/stores/chatStore.ts'].useChatStore.getState().activeConversationId, v)
    }, view)
    await still(page)
    await listen()
  }
  for (const one of ['changes', 'results']) await show(one)
  await show('overview')
  await page.getByTestId('overview-change').first().click()
  await still(page)
  await listen()
  await page.getByTestId('panel-back').click()
  await page.evaluate(() => {
    const app = (window as unknown as AppWindow).__APP__
    const id = app['/src/stores/chatStore.ts'].useChatStore.getState().activeConversationId
    app['/src/stores/codexStore.ts'].useCodexStore.getState().setPlanApproval(id, { planText: '1. x' })
    const lines = (n: string) => Array.from({ length: 40 }, (_, i) => `${i % 20 ? i : n + i}`).join('\n')
    for (const f of ['a.ts', 'b.ts']) app['/src/stores/stagedChangesStore.ts'].useStagedChangesStore.getState().stage(id, { path: `/Users/e2e/shop/${f}`, oldContent: lines('o'), newContent: lines('n'), sourceTool: 'file_write' })
  })
  await still(page)
  await listen()
  await show('changes')
  await sheet(page).getByTestId('staged-hunk').first().hover()
  await sheet(page).getByTestId('hunk-reject').first().click()
  await listen()
  await page.getByTestId('panel-back').click()
  for (const file of ['README.md', 'index.html']) {
    await row(page, file).click()
    await expect(page.getByTestId('file-preview')).toBeVisible()
    await still(page)
    await listen()
    await page.getByTestId('panel-back').click()
  }
  await page.getByTestId('preview-open').click()
  await still(page)
  await listen()
  await page.getByTestId('terminal-toggle').click()
  await still(page)
  await listen()
  // And where nothing is yet.
  await speak('en')
  await openNewChat(page)
  await speak('it')
  for (const one of ['preview', 'results', 'changes', 'overview']) await show(one)
  await speak('en')
  await page.getByRole('button', { name: 'Chat', exact: true }).first().click()
  await openNewChat(page)
  await speak('it')
  for (const one of ['documents', 'preview', 'results']) await show(one)

  const english = await page.evaluate((texts) => {
    const app = (window as unknown as AppWindow).__APP__
    const en: Record<string, string> = app['/src/i18n/en.ts'].en
    const it: Record<string, string> = app['/src/i18n/it.ts'].it
    const as = (text: string) => new RegExp(`^${text.split(/\{\w+\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`)
    const own = Object.values(it).map(as)
    const foreign = Object.keys(en).filter((k) => en[k] !== it[k] && /[a-z]{2,}/i.test(en[k].replace(/\{\w+\}/g, ''))).map((k) => as(en[k]))
    return texts.filter((t) => !own.some((r) => r.test(t)) && foreign.some((r) => r.test(t)))
  }, [...heard])
  expect(heard.size).toBeGreaterThan(60)
  expect(english).toEqual([])
})

test('Send stays in the message box whatever room the panel leaves', async ({ page }) => {
  await boot(page, { folder: false, turns: [{ text: 'Done.' }] })
  await openNewChat(page)
  await page.getByRole('main').getByRole('button', { name: 'Agent', exact: true }).click()
  await page.getByTestId('panel-toggle').click()
  await expect(panel(page)).toBeVisible()
  await appModules(page, ['/src/stores/modelStore.ts', '/src/stores/settingsStore.ts', '/src/stores/uiStore.ts'])
  await page.evaluate(() => {
    const app = (window as unknown as AppWindow).__APP__
    app['/src/stores/uiStore.ts'].useUIStore.setState({ sidebarOpen: true })
    app['/src/stores/settingsStore.ts'].useSettingsStore.getState().updateSettings({ thinkingEnabled: true })
  })
  const outside: string[] = []
  for (let width = 1700; width >= 980; width -= 40) {
    await page.setViewportSize({ width, height: 800 })
    const over = await page.evaluate(async () => {
      const app = (window as unknown as AppWindow).__APP__
      // The most the row holds: a model that thinks, with a long name.
      const name = 'a-model-with-a-long-name-that-thinks-27b-instruct'
      app['/src/stores/modelStore.ts'].useModelStore.setState({ models: [{ name, thinkMode: 'toggle' }], activeModel: name })
      await new Promise((r) => setTimeout(r, 250))
      const send = document.querySelector('[data-testid="composer-send-slot"]')!
      return Math.round(send.getBoundingClientRect().right - send.closest('[class*="@container"]')!.getBoundingClientRect().right)
    })
    if (over > 0) outside.push(`${width}: ${over}`)
  }
  expect(outside).toEqual([])
})
