import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME, type TauriMockOptions } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat, appModules, expectWorkspaceAsk, answerWorkspaceAsk, type AppWindow } from './support/ui'

/**
 * The right panel (4.0.0), driven through the real app: every view with real
 * runs of the agent, empty and filled, and the ways into it from the chat.
 *
 * LU_SHOTS_OUT=<folder> keeps pictures along the way, LU_SHOTS_THEME=light
 * takes them in light mode.
 */
const OUT = process.env.LU_SHOTS_OUT ?? ''
const THEME = process.env.LU_SHOTS_THEME === 'light' ? 'light' : 'dark'

const ROOT = '/Users/e2e/shop'
const CART = `import { formatPrice } from './price'

export interface Line {
  name: string
  cents: number
  count: number
}

/** What stands under the cart. */
export function total(lines: Line[]): string {
  let sum = 0
  for (const line of lines) {
    sum += line.cents
  }
  return formatPrice(sum)
}

export function isEmpty(lines: Line[]): boolean {
  return lines.length === 0
}
`
const PRICE = `export function formatPrice(cents: number): string {
  return (cents / 100).toFixed(2) + ' EUR'
}
`
const PAGE = `<!doctype html>
<html><head><title>Corner Shop</title><style>
body{margin:0;font-family:system-ui;background:#f6f3ee;color:#2b2722}
header{padding:28px 24px;background:#2f5d50;color:#fff}h1{margin:0;font-size:24px}
main{padding:20px 24px}article{display:flex;justify-content:space-between;padding:12px 0;border-bottom:1px solid #ddd5c8}
</style></head><body><header><h1>Corner Shop</h1><p>Fresh from the market, every morning.</p></header>
<main><article><span>Bread</span><b>3.20</b></article><article><span>Apples</span><b>2.40</b></article><article><span>Honey</span><b>6.90</b></article></main></body></html>
`
const README = `# Corner Shop

A small shop page.

- \`npm run dev\` starts it
- prices are kept in cents
`
const DISK: Record<string, string> = {
  [`${ROOT}/index.html`]: PAGE,
  [`${ROOT}/package.json`]: '{\n  "name": "shop",\n  "scripts": { "dev": "vite", "test": "vitest" }\n}\n',
  [`${ROOT}/README.md`]: README,
  [`${ROOT}/src/cart.ts`]: CART,
  [`${ROOT}/src/price.ts`]: PRICE,
  [`${ROOT}/src/components/CartRow.tsx`]: 'export const CartRow = () => null\n',
  [`${ROOT}/node_modules/vite/index.js`]: '',
}

type Turn = NonNullable<TauriMockOptions['agentTurns']>[number]

const RUN: Turn[] = [
  {
    text: 'I start with a plan.',
    toolCalls: [{ name: 'todo_write', args: { todos: [
      { content: 'Read the cart code', status: 'completed' },
      { content: 'Count every piece in the total', status: 'in_progress' },
      { content: 'Write a test for two of the same', status: 'pending' },
      { content: 'Note the change for the shop owner', status: 'pending' },
    ] } }],
  },
  { toolCalls: [{ name: 'file_read', args: { path: 'src/cart.ts' } }] },
  { toolCalls: [{ name: 'file_edit', args: { path: 'src/cart.ts', old_string: '    sum += line.cents\n', new_string: '    // Two breads cost twice as much.\n    sum += line.cents * line.count\n' } }] },
  { toolCalls: [{ name: 'file_write', args: { path: 'src/cart.test.ts', content: "import { expect, it } from 'vitest'\nimport { total } from './cart'\n\nit('counts every piece', () => {\n  expect(total([{ name: 'Bread', cents: 320, count: 2 }])).toBe('6.40 EUR')\n})\n" } }] },
  { toolCalls: [{ name: 'file_write', args: { path: 'docs/change-note.md', content: '# Change note\n\nThe total now counts every piece of a line.\n\n| Cart | Before | Now |\n| --- | --- | --- |\n| 2 x Bread | 3.20 EUR | 6.40 EUR |\n' } }] },
  { toolCalls: [{ name: 'shell_execute', args: { command: 'npm run dev', background: true } }] },
  { text: 'The total counts every piece now. The line is in `src/cart.ts:14`, the note for the owner in `docs/change-note.md`. The shop runs on port 4173.' },
]

const SERVER = '\n  VITE v7.1.2  ready in 212 ms\n\n  ➜  Local:   http://localhost:4173/\n'

interface Boot { turns?: Turn[]; width?: number; height?: number; folder?: boolean; options?: Partial<TauriMockOptions> }

async function boot(page: Page, { turns = RUN, width = 1440, height = 900, folder = true, options = {} }: Boot = {}) {
  await page.addInitScript(tauriMockInit, {
    assistantReply: 'unused', modelName: DEFAULT_MODEL_NAME, replyChunkDelayMs: 2,
    agentTurns: turns, disk: DISK, shellTasks: [{ output: SERVER, running: true }], openPorts: ['4173'],
    ...options,
    invokeOverrides: { html_preview_put: { id: 'a'.repeat(32), url: 'http://127.0.0.1:51234/page' }, ...options.invokeOverrides },
  })
  await seedOnboardingDone(page)
  // The project's own server, for the Preview view.
  await page.route('http://localhost:4173/**', (r) => r.fulfill({ contentType: 'text/html', body: PAGE }))
  await page.route('http://127.0.0.1:51234/**', (r) => r.fulfill({ contentType: 'text/html', body: PAGE }))
  await page.setViewportSize({ width, height })
  await page.goto('/')
  const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'))
  if (isDark !== (THEME === 'dark')) await page.getByRole('banner').getByTitle(/^(Light|Dark) Mode$/).click()
  await appModules(page, ['/src/stores/codexStore.ts', '/src/stores/sidePanelStore.ts', '/src/stores/agentTaskStore.ts', '/src/stores/chatStore.ts'])
  if (folder) await page.evaluate((root) => (window as unknown as AppWindow).__APP__['/src/stores/codexStore.ts'].useCodexStore.getState().setWorkingDirectory(root), ROOT)
}

async function openCode(page: Page) {
  await page.getByRole('button', { name: 'Code', exact: true }).first().click()
  await openNewChat(page)
}

/** Send one message and say yes to everything until the run is over. */
async function run(page: Page, text = 'The cart total ignores the count. Fix it.', approve = true) {
  const composer = page.locator('textarea[data-lu-composer]')
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill(text)
  await composer.press('Enter')
  await answerWorkspaceAsk(page)
  if (!approve) return
  await expect(async () => {
    const yes = page.getByRole('button', { name: /^(Approve|Apply all|Run ⏎|Run)$/ }).first()
    if (await yes.isVisible().catch(() => false)) await yes.click()
    await expect(page.getByRole('main').getByText('The shop runs on port 4173.')).toBeVisible({ timeout: 300 })
    // Nothing left that waits for a yes.
    await expect(yes).toHaveCount(0, { timeout: 300 })
  }).toPass({ timeout: 40_000 })
}

const tab = (page: Page, name: string) => page.getByTestId(`panel-tab-${name}`)

async function shot(page: Page, name: string) {
  if (!OUT) return
  await page.mouse.move(5, 5)
  await page.waitForTimeout(350)
  await page.screenshot({ path: `${OUT}/${name}-${THEME}.png` })
}

test('code: every view after a real run', async ({ page }) => {
  test.setTimeout(120_000)
  await boot(page)
  await openCode(page)
  await expect(page.getByTestId('files-tree')).toContainText('README.md')
  await expect(page.getByTestId('files-tree')).toContainText('1 hidden')
  await run(page)

  await tab(page, 'files').click()
  await page.getByRole('button', { name: 'src', exact: true }).click()
  await expect(page.getByTestId('files-tree')).toContainText('cart.test.ts')
  await shot(page, '01-files')

  // A file the answer names opens at its line.
  await page.getByTestId('file-ref').filter({ hasText: 'cart.ts:14' }).click()
  await expect(page.getByTestId('file-text')).toContainText('line.cents * line.count')
  await expect(page.locator('[data-line="14"]')).toBeInViewport()
  await shot(page, '02-file-at-a-line')
  await page.getByTestId('file-back').click()
  await expect(page.getByTestId('files-tree')).toBeVisible()

  await page.getByLabel('Find a file').fill('row')
  await expect(page.getByTestId('files-hits')).toContainText('CartRow.tsx')
  await page.getByLabel('Find a file').press('Escape')

  // A step of the run: its row unfolds, its button shows the comparison.
  await page.getByRole('button', { name: /6 steps/ }).click()
  await page.getByRole('main').getByTitle('file_edit').click()
  await expect(tab(page, 'files')).toHaveAttribute('aria-selected', 'true')
  await expect(async () => {
    // The transcript still moves while the step unfolds.
    await page.getByRole('main').getByTitle('file_edit').hover()
    await expect(page.getByRole('button', { name: 'Show the changes' }).first()).toHaveCSS('opacity', '1', { timeout: 600 })
  }).toPass({ timeout: 10_000 })
  await page.getByRole('button', { name: 'Show the changes' }).first().click()
  await expect(tab(page, 'changes')).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('button', { name: /6 steps/ }).click()

  await expect(page.getByTestId('session-change')).toHaveCount(3)
  await expect(page.getByTestId('changes-view')).toContainText('3 files changed in this chat')
  await shot(page, '03-changes')

  await tab(page, 'tasks').click()
  await expect(page.getByTestId('tasks-plan')).toContainText('Count every piece in the total')
  await expect(page.getByTestId('tasks-commands')).toContainText('npm run dev')
  await shot(page, '04-tasks')

  await tab(page, 'preview').click()
  await page.getByTestId('preview-server').click()
  await expect(page.frameLocator('iframe[title="Preview"]').getByRole('heading', { name: 'Corner Shop' })).toBeVisible()
  await shot(page, '05-preview')

  await tab(page, 'results').click()
  await expect(page.getByTestId('result-row')).toHaveText(/change-note\.md/)
  await shot(page, '06-results')
  await page.getByTestId('result-row').click()
  await expect(tab(page, 'files')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('file-preview').getByRole('cell', { name: '6.40 EUR' })).toBeVisible()
  await shot(page, '07-document')

  await tab(page, 'terminal').click()
  await page.getByTestId('terminal-start').click()
  await expect(page.getByTestId('terminal-screen')).toContainText('shop %')
  await page.keyboard.type('ls\r')
  await expect(page.getByTestId('terminal-screen')).toContainText('package.json')
  await shot(page, '08-terminal')
  // It is still there after a look at another view.
  await tab(page, 'files').click()
  await tab(page, 'terminal').click()
  await expect(page.getByTestId('terminal-screen')).toContainText('package.json')
  await page.getByTestId('terminal-screen').click()
  await page.keyboard.type('exit\r')
  await expect(page.getByTestId('terminal-view')).toContainText('ended')
})

test('code: every view with nothing in it says what will stand there', async ({ page }) => {
  await boot(page, { folder: false, options: { disk: {} } })
  await openCode(page)
  await expect(page.getByTestId('explorer-no-folder')).toBeVisible()
  await shot(page, '10-empty-files')
  for (const [name, testid] of [['changes', 'changes-empty'], ['tasks', 'tasks-empty'], ['terminal', 'terminal-empty'], ['preview', 'preview-start'], ['results', 'results-empty']]) {
    await tab(page, name).click()
    await expect(page.getByTestId(testid)).toBeVisible()
    await shot(page, `1x-empty-${name}`)
  }
})

test('code: changes that wait are reviewed in the panel', async ({ page }) => {
  await boot(page, { turns: [RUN[2], { text: 'Please look at the change.' }] })
  await openCode(page)
  await run(page, 'fix the total', false)
  // The question brings its view to the front, and is not asked twice.
  await expect(page.getByTestId('staged-changes-header')).toContainText('1 change waiting', { timeout: 20_000 })
  await expect(tab(page, 'changes')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('staged-changes-bar')).toHaveCount(0)
  await expect(page.getByTestId('staged-hunk')).toHaveCount(1)
  await shot(page, '20-changes-waiting')
  await page.getByTestId('panel-collapse').click()
  await expect(page.getByTestId('panel-mark-changes')).toHaveText('1')
  await expect(page.getByTestId('staged-changes-bar')).toContainText('1 change waiting')
  await shot(page, '21-folded')
  await page.getByTestId('staged-changes-review').click()
  await expect(page.getByTestId('staged-changes-panel')).toBeVisible()
})

test('the panel is dragged, folded, kept over a reload and toggled by its keys', async ({ page }) => {
  await boot(page)
  await openCode(page)
  const panel = page.getByTestId('side-panel')
  const before = (await panel.boundingBox())!
  const handle = (await page.getByTestId('panel-resize-handle').boundingBox())!
  await page.mouse.move(handle.x + 2, 400)
  await page.mouse.down()
  await page.mouse.move(handle.x - 398, 400, { steps: 8 })
  await page.mouse.up()
  const after = (await panel.boundingBox())!
  // The edge follows the pointer, also under the app's scale.
  expect(Math.abs(after.width - before.width - 400)).toBeLessThan(6)
  await page.getByRole('button', { name: 'src', exact: true }).click()
  await page.getByRole('button', { name: 'cart.ts', exact: true }).click()
  // Wide enough: the tree stays beside the file.
  await expect(page.getByTestId('files-tree')).toBeVisible()
  await expect(page.getByTestId('file-text')).toBeVisible()
  await shot(page, '30-wide')

  await page.keyboard.press('Control+j')
  await expect(panel).toHaveCount(0)
  await expect(page.getByTestId('panel-rail')).toBeVisible()
  await page.keyboard.press('Control+j')
  await tab(page, 'changes').click()
  await page.keyboard.press('ArrowRight')
  await expect(tab(page, 'tasks')).toHaveAttribute('aria-selected', 'true')
  await page.reload()
  await page.getByRole('button', { name: 'Code', exact: true }).first().click()
  await expect(tab(page, 'tasks')).toHaveAttribute('aria-selected', 'true')
  expect(Math.abs((await panel.boundingBox())!.width - after.width)).toBeLessThan(4)
})

test('a narrow window: folded first, then over the conversation', async ({ page }) => {
  await boot(page, { width: 420, height: 800 })
  await appModules(page, ['/src/stores/codexStore.ts'])
  await page.evaluate(() => (window as unknown as AppWindow).__APP__['/src/stores/codexStore.ts'].useCodexStore.getState().setChatMode('codex'))
  await expect(page.getByTestId('panel-rail')).toBeVisible()
  await expect(page.getByTestId('side-panel')).toHaveCount(0)
  await shot(page, '40-narrow-folded')
  await page.getByTestId('panel-rail-files').click()
  await expect(page.getByTestId('panel-overlay')).toBeAttached()
  await expect(page.getByTestId('files-tree')).toBeVisible()
  await shot(page, '41-narrow-open')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('side-panel')).toHaveCount(0)
})

test('plain chat: no panel without something in it, a page opens beside the chat', async ({ page }) => {
  await boot(page, { turns: undefined, options: { agentTurns: undefined, assistantReply: `Here is the page:\n\n\`\`\`html\n${PAGE}\`\`\`\n` } })
  await openNewChat(page)
  await expect(page.getByTestId('panel-rail')).toHaveCount(0)
  await expect(page.getByTestId('side-panel')).toHaveCount(0)
  const composer = page.locator('textarea[data-lu-composer]')
  await composer.fill('make a shop page')
  await composer.press('Enter')
  await page.getByTestId('code-preview-button').click()
  await expect(page.getByTestId('preview-page')).toBeVisible()
  await shot(page, '50-chat-page')
  await page.getByTestId('panel-tab-documents').click()
  await expect(page.getByTestId('documents-view')).toBeVisible()
  await shot(page, '51-chat-documents')
  await expect(page.getByTestId('panel-tab-files')).toHaveCount(0)
})

test('background agents: the first one opens the closed panel, others elsewhere stay visible', async ({ page }) => {
  await boot(page)
  await openCode(page)
  await run(page)
  await page.getByTestId('panel-collapse').click()
  await page.evaluate(() => {
    const app = (window as unknown as AppWindow).__APP__
    const id = app['/src/stores/chatStore.ts'].useChatStore.getState().activeConversationId
    const now = Date.now()
    const task = (n: string, conv: string, goal: string, status: string, extra = {}) => ({ id: n, convId: conv, goal, context: '', status, createdAt: now - 42000, startedAt: now - 42000, toolCalls: 3, tokens: { prompt: 8200, completion: 900, estimated: false }, ...extra })
    app['/src/stores/agentTaskStore.ts'].useAgentTaskStore.setState({ byConv: {
      [id]: [task('a1', id, 'Check every place that shows a price', 'done', { finishedAt: now - 5000, result: 'Three places, all read formatPrice.' }), task('a2', id, 'Look for other sums that ignore the count', 'running', { activity: 'file_search' })],
      other: [task('b1', 'other', 'Write the release notes', 'running')],
    } })
  })
  await expect(tab(page, 'tasks')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('agent-panel')).toContainText('Look for other sums')
  await shot(page, '60-agents')
  await page.getByTestId('panel-collapse').click()
  await expect(page.getByTestId('panel-mark-tasks')).toHaveText('1')
})

test('agent chat: the same views over the folder of the chat', async ({ page }) => {
  await boot(page, { folder: false, turns: RUN.slice(3) })
  await openNewChat(page)
  await page.getByRole('main').getByRole('button', { name: 'Agent', exact: true }).click()
  expectWorkspaceAsk(page)
  await shot(page, '70-agent-rail')
  await run(page, 'write a test and a note')
  await page.getByTestId('panel-rail-files').click()
  await expect(page.getByTestId('files-tree')).toContainText('docs')
  await shot(page, '71-agent-files')
  await page.getByTestId('file-ref').last().click()
  await expect(page.getByTestId('file-preview')).toContainText('6.40 EUR')
  await tab(page, 'changes').click()
  await expect(page.getByTestId('session-change')).toHaveCount(2)
  await shot(page, '72-agent-changes')

  // Preview: only this computer, and a server that is not there is said so.
  await tab(page, 'preview').click()
  const address = page.getByLabel('Address on this computer')
  await address.fill('https://example.com')
  await address.press('Enter')
  await expect(page.getByRole('alert')).toHaveText('Only addresses on this computer')
  await address.fill('localhost:4999')
  await address.press('Enter')
  await expect(page.getByTestId('preview-down')).toContainText('Nobody answers there')
  await shot(page, '73-preview-down')
})
