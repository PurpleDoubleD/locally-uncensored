/**
 * 3.1.4: a page in the LU browser goes to the browser tools, the user's own
 * browser, programs and screen go to Computer Control. Both ways.
 *
 * Mac real run of C53 (27.11.2026, Qwen3.5-4B): asked to "Use the LU browser:
 * open httpbin.org/forms/post …" the model called computer_task with
 * app "LU browser" and stood at the Computer Control question. The router
 * offered computer_task next to the browser tools whenever the switch was on,
 * and nothing in its description kept it away from LU's own window.
 *
 * Run: npx vitest run src/lib/computer/__tests__/lu-browser-or-screen-routing.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import type { MCPToolDefinition, PermissionMap } from '../../../api/mcp/types'
import { selectRelevantTools } from '../../tool-selection'
import { BROWSER_TOOL_DEFS, BROWSER_TOOL_NAMES } from '../../browser-tools'
import {
  browserStepsAside, isLuBrowserTool, isScreenControlTool, screenStepsAside, screenTaskMeansTheLuBrowser, withScreenTools,
} from '../screen-or-browser'

vi.mock('../../browser-tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../browser-tools')>()),
  browserExistsHere: () => true,
}))

const tool = (name: string, category = 'filesystem'): MCPToolDefinition => ({
  name, description: name, inputSchema: { type: 'object', properties: {} }, category, source: 'builtin',
} as MCPToolDefinition)
const catalog = [
  ...['file_read', 'file_write', 'file_list', 'web_research', 'web_fetch'].map((n) => tool(n)),
  ...BROWSER_TOOL_NAMES.map((n) => tool(n, n.startsWith('browser_click') && n !== 'browser_click_link' ? 'desktop' : 'web')),
  tool('computer_task', 'desktop'),
  tool('computer_use', 'desktop'),
]
const open = {} as PermissionMap

/** The same two filters the agent loop runs (useAgentChat toolMatchesCurated). */
const route = (message: string) => {
  const allowed = catalog.filter((t) =>
    !(browserStepsAside(message, true) && isLuBrowserTool(t.name))
    && !(screenStepsAside(message) && isScreenControlTool(t.name)))
  return withScreenTools(selectRelevantTools(message, allowed, open), allowed, open).map((t) => t.name)
}

describe('LU browser or the screen', () => {
  it('before 3.1.4 the switch alone put computer_task next to the browser tools', () => {
    const message = 'Use the LU browser: open https://httpbin.org/forms/post and submit the order'
    const allowed = catalog.filter((t) => !(browserStepsAside(message, true) && isLuBrowserTool(t.name)))
    const names = withScreenTools(selectRelevantTools(message, allowed, open), allowed, open).map((t) => t.name)
    expect(names).toContain('browser_open')
    expect(names).toContain('computer_task')
  })

  it.each([
    'Use the LU browser: open https://httpbin.org/forms/post, type LU Test as the customer name and submit the order',
    'Use the LU browser to search Wikipedia for Tauri',
    'Öffne im LU-Browser die Seite example.com und füll das Formular aus',
    'open github.com/login in the lu browser',
  ])('"%s" gets the browser tools and no screen tool', (message) => {
    const names = route(message)
    expect(names).toContain('browser_open')
    expect(names.filter(isScreenControlTool)).toEqual([])
  })

  it.each([
    'open my browser and go to youtube',
    'Use Chrome on my PC to open example.com',
    'click the save button in notepad',
    'steuere meinen pc und öffne den browser',
  ])('"%s" gets the screen tool and no LU browser', (message) => {
    const names = route(message)
    expect(names).toContain('computer_task')
    expect(names.filter(isLuBrowserTool)).toEqual([])
  })

  it('a message that names both keeps both', () => {
    const names = route('Find the recipe in the LU browser, then paste it into Notes on my Mac')
    expect(names).toContain('browser_open')
    expect(names).toContain('computer_task')
  })

  it('a computer_task aimed at the LU browser is turned to the browser tools', () => {
    expect(screenTaskMeansTheLuBrowser({ app: 'LU browser', goal: 'Open httpbin.org/forms/post and press Submit order.' })).toBe(true)
    expect(screenTaskMeansTheLuBrowser({ goal: 'Open example.com in the LU browser and fill in the form.' })).toBe(true)
    expect(screenTaskMeansTheLuBrowser({ app: 'Safari', goal: 'Open example.com' })).toBe(false)
    expect(screenTaskMeansTheLuBrowser({ app: 'Notes', goal: 'Paste the text copied from the LU browser' })).toBe(false)
    expect(screenTaskMeansTheLuBrowser({ goal: 'Copy the address from the LU browser into my own browser' })).toBe(false)
  })

  it('the descriptions draw the line from both sides', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const task = readFileSync(resolve(here, '../../../api/computer-task.ts'), 'utf8')
    expect(task).toMatch(/Not for the LU browser/)
    for (const name of ['browser_open', 'browser_click', 'browser_type']) {
      const d = BROWSER_TOOL_DEFS.find((t) => t.name === name)!.description
      expect(d, name).toMatch(/not the user's own browser|instead of computer control/i)
    }
  })

  it('the agent loop applies the screen filter to list and execution', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const source = readFileSync(resolve(here, '../../../hooks/useAgentChat.ts'), 'utf8')
    const check = source.slice(source.indexOf('const toolMatchesCurated'), source.indexOf('const createLive'))
    expect(check).toContain('screenAside && isScreenControlTool(name)')
    const task = readFileSync(resolve(here, '../../../api/computer-task.ts'), 'utf8')
    const guard = task.indexOf('screenTaskMeansTheLuBrowser(')
    expect(guard).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(task.indexOf('deps.chatGate ?'))
  })
})

describe('runComputerTask refuses the LU browser before any question', () => {
  beforeEach(() => vi.resetModules())
  it('no chat question, no screen look', async () => {
    const { runComputerTask } = await import('../../../api/computer-task')
    const { useComputerStore } = await import('../../../stores/computerStore')
    useComputerStore.setState({ enabled: true, task: null })
    const chatGate = vi.fn(async () => null)
    const resolveExec = vi.fn(async () => null)
    const text = await runComputerTask(
      { app: 'LU browser', goal: 'Open https://httpbin.org/forms/post, type LU Test and press Submit order.' },
      undefined, undefined,
      { chatGate, resolve: resolveExec } as never,
    )
    expect(text).toMatch(/browser_open/)
    expect(chatGate).not.toHaveBeenCalled()
    expect(resolveExec).not.toHaveBeenCalled()
  })
})
