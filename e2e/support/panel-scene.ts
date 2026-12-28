import { expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME, type TauriMockOptions } from './tauri-mock'
import { seedOnboardingDone } from './cloud-mock'
import { openNewChat, appModules, answerWorkspaceAsk, type AppWindow } from './ui'

/** A small project and a run of the agent in it, for everything that is
 *  checked and photographed in the right panel. */
export const ROOT = '/Users/e2e/shop'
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
export const PAGE = `<!doctype html>
<html><head><title>Corner Shop</title><style>
body{margin:0;font-family:system-ui;background:#f6f3ee;color:#2b2722}
header{padding:28px 24px;background:#2f5d50;color:#fff}h1{margin:0;font-size:24px}
main{padding:20px 24px}article{display:flex;justify-content:space-between;padding:12px 0;border-bottom:1px solid #ddd5c8}
</style></head><body><header><h1>Corner Shop</h1><p>Fresh from the market, every morning.</p></header>
<main><article><span>Bread</span><b>3.20</b></article><article><span>Apples</span><b>2.40</b></article><article><span>Honey</span><b>6.90</b></article><article><span>Milk</span><b>1.35</b></article><article><span>Eggs, ten</span><b>3.80</b></article></main></body></html>
`
const README = `# Corner Shop

A small shop page.

- \`npm run dev\` starts it
- prices are kept in cents
`
export const DISK: Record<string, string> = {
  [`${ROOT}/index.html`]: PAGE,
  [`${ROOT}/package.json`]: '{\n  "name": "shop",\n  "scripts": { "dev": "vite", "test": "vitest" }\n}\n',
  [`${ROOT}/README.md`]: README,
  [`${ROOT}/tsconfig.json`]: '{\n  "compilerOptions": { "strict": true }\n}\n',
  [`${ROOT}/src/main.ts`]: "import { total } from './cart'\n\ndocument.title = total([])\n",
  [`${ROOT}/src/cart.ts`]: CART,
  [`${ROOT}/src/price.ts`]: PRICE,
  [`${ROOT}/src/styles.css`]: 'body { margin: 0; }\n',
  [`${ROOT}/src/components/CartRow.tsx`]: 'export const CartRow = () => null\n',
  [`${ROOT}/src/components/Total.tsx`]: 'export const Total = () => null\n',
  [`${ROOT}/public/logo.svg`]: '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
  [`${ROOT}/node_modules/vite/index.js`]: '',
}

export type Turn = NonNullable<TauriMockOptions['agentTurns']>[number]

export const RUN: Turn[] = [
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

export interface Boot { theme?: 'dark' | 'light'; turns?: Turn[]; width?: number; height?: number; folder?: boolean; options?: Partial<TauriMockOptions>; storage?: Record<string, string> }

export async function boot(page: Page, { theme = 'dark', turns = RUN, width = 1440, height = 900, folder = true, options = {}, storage = {} }: Boot = {}) {
  await page.addInitScript(tauriMockInit, {
    assistantReply: 'unused', modelName: DEFAULT_MODEL_NAME, replyChunkDelayMs: 2,
    agentTurns: turns, disk: DISK, shellTasks: [{ output: SERVER, running: true }], openPorts: ['4173'],
    ...options,
    invokeOverrides: { html_preview_put: { id: 'a'.repeat(32), url: 'http://127.0.0.1:51234/page' }, ...options.invokeOverrides },
  })
  await page.addInitScript((s) => { for (const [k, v] of Object.entries(s)) window.localStorage.setItem(k, v) }, storage)
  await seedOnboardingDone(page)
  // The project's own server, for the Preview sheet.
  await page.route('http://localhost:4173/**', (r) => r.fulfill({ contentType: 'text/html', body: PAGE }))
  await page.route('http://127.0.0.1:51234/**', (r) => r.fulfill({ contentType: 'text/html', body: PAGE }))
  await page.setViewportSize({ width, height })
  await page.goto('/')
  const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'))
  if (isDark !== (theme === 'dark')) await page.getByRole('banner').getByTitle(/^(Light|Dark) Mode$/).click()
  await appModules(page, ['/src/stores/codexStore.ts', '/src/stores/sidePanelStore.ts', '/src/stores/agentTaskStore.ts', '/src/stores/chatStore.ts', '/src/stores/createOrderStore.ts'])
  if (folder) await page.evaluate((root) => (window as unknown as AppWindow).__APP__['/src/stores/codexStore.ts'].useCodexStore.getState().setWorkingDirectory(root), ROOT)
}

export async function openCode(page: Page) {
  await page.getByRole('button', { name: 'Code', exact: true }).first().click()
  await openNewChat(page)
  // A new chat starts without the panel.
  await expect(page.getByTestId('side-panel')).toHaveCount(0)
  await page.getByTestId('panel-toggle').click()
  await expect(page.getByTestId('side-panel')).toBeVisible()
  // It slides in.
  await page.waitForTimeout(350)
}

/** Send one message and say yes to everything until the run is over. */
export async function run(page: Page, text = 'The cart total ignores the count. Fix it.', approve = true) {
  const composer = page.locator('textarea[data-lu-composer]')
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill(text)
  await composer.press('Enter')
  await answerWorkspaceAsk(page)
  if (!approve) return
  await expect(async () => {
    const yes = page.getByRole('button', { name: /^(Approve|Apply|Apply all|Run ⏎|Run)$/ }).first()
    if (await yes.isVisible().catch(() => false)) await yes.click()
    await expect(page.getByRole('main').getByText('The shop runs on port 4173.')).toBeVisible({ timeout: 300 })
    // Nothing left that waits for a yes.
    await expect(yes).toHaveCount(0, { timeout: 300 })
  }).toPass({ timeout: 40_000 })
}

/** Background agents, one of them done and one that searches, and one in another chat. */
export async function agents(page: Page, elsewhere = true) {
  await page.evaluate((other) => {
    const app = (window as unknown as AppWindow).__APP__
    const id = app['/src/stores/chatStore.ts'].useChatStore.getState().activeConversationId
    const now = Date.now()
    const task = (n: string, conv: string, goal: string, status: string, extra = {}) => ({ id: n, convId: conv, goal, context: '', background: false, status, startedAt: now - 42000, runStartedAt: now - 42000, toolCalls: 3, iterations: 2, tokens: { prompt: 8200, completion: 900, estimated: false }, ...extra })
    app['/src/stores/agentTaskStore.ts'].useAgentTaskStore.setState({ byConv: {
      [id]: [task('a1', id, 'Check every place that shows a price', 'done', { reported: true, endedAt: now - 5000, output: 'Three places show a price: the cart row, the total and the receipt. All of them read formatPrice, so nothing else has to change.' }), task('a2', id, 'Look for other sums that ignore the count', 'running', { activity: 'file_search' })],
      ...(other ? { other: [task('b1', 'other', 'Write the release notes', 'running')] } : {}),
    } })
  }, elsewhere)
}

/** Pictures the chat made: drawn here, so nothing foreign is in a test. */
export async function pictures(page: Page, count = 5) {
  await page.evaluate((n) => {
    const app = (window as unknown as AppWindow).__APP__
    const id = app['/src/stores/chatStore.ts'].useChatStore.getState().activeConversationId
    const draw = (i: number) => {
      const c = document.createElement('canvas')
      c.width = c.height = 512
      const g = c.getContext('2d')!
      const sets = [['#e9d8b8', '#c98a3d', '#7a4a1e'], ['#d7e5d0', '#b8392f', '#5d1d18'], ['#f3dfa6', '#e0a321', '#8a5a0c'], ['#cfe0ea', '#f6f7f9', '#8fa9ba'], ['#efd9d2', '#e7b48f', '#9c5f3c']]
      const [wall, body, shade] = sets[i % sets.length]
      g.fillStyle = wall; g.fillRect(0, 0, 512, 512)
      g.fillStyle = 'rgba(0,0,0,.10)'; g.fillRect(0, 350, 512, 162)
      g.fillStyle = 'rgba(0,0,0,.18)'; g.beginPath(); g.ellipse(262, 392, 158, 26, 0, 0, 7); g.fill()
      g.fillStyle = body; g.beginPath()
      if (i % 5 === 0) g.ellipse(256, 300, 160, 92, 0, 0, 7)
      else if (i % 5 === 1) g.arc(256, 280, 108, 0, 7)
      else if (i % 5 === 2) g.roundRect(166, 170, 180, 220, 28)
      else if (i % 5 === 3) g.roundRect(186, 130, 140, 262, 40)
      else g.ellipse(256, 296, 92, 116, 0, 0, 7)
      g.fill()
      g.strokeStyle = shade; g.lineWidth = 10; g.lineCap = 'round'
      if (i % 5 === 0) for (const x of [190, 256, 322]) { g.beginPath(); g.moveTo(x - 18, 262); g.lineTo(x + 18, 330); g.stroke() }
      else if (i % 5 === 1) { g.beginPath(); g.moveTo(256, 176); g.quadraticCurveTo(262, 140, 296, 128); g.stroke() }
      else if (i % 5 === 2) { g.fillStyle = shade; g.fillRect(166, 196, 180, 26) }
      else if (i % 5 === 3) { g.fillStyle = shade; g.fillRect(206, 104, 100, 40) }
      return c.toDataURL('image/png')
    }
    const names = ['Bread for the shop window', 'An apple on the counter', 'A jar of honey', 'A bottle of milk', 'An egg']
    const items = Array.from({ length: n }, (_, i) => ({ id: `i${i}`, title: names[i % names.length], runs: [{ status: 'done', jobId: `j${i}`, kind: 'image', resultUrl: draw(i) }] }))
    app['/src/stores/createOrderStore.ts'].useCreateOrderStore.setState({ byConversation: { [id]: [{ id: 'o1', createdAt: Date.now() - 60000, approvedAt: Date.now() - 60000, items }] } })
  }, count)
}
