/**
 * With Computer Control on, a request for the PC or "the browser" belongs on
 * the user's own screen.
 *
 * The keyword router knew no word for the screen tools, so they were dropped
 * from nearly every turn while the word "browser" brought browser_open. The
 * model then opened LU's own browser window instead of controlling the PC
 * (Discord report, 21.11.2026). The switch is the user's signal: the screen
 * tools ride along.
 *
 * The rule of 21.11. stands: "open the browser", Chrome, Safari, "my browser"
 * mean the user's screen. Since 02.12.2026 a message that means LU's browser
 * TOOL ("the browser tool", "LU's own browser") keeps it: Mac 3.1.4, "Can you
 * use the browser tool ..." found only computer_task.
 */
import type { PermissionMap } from '../../api/mcp/types'
import { BROWSER_TOOL_NAMES, browserExistsHere } from '../browser-tools'
import { COMPUTER_TASK_TOOL_NAME, COMPUTER_USE_TOOL_NAME } from './prompt'

const BROWSER_TOOLS: ReadonlySet<string> = new Set(BROWSER_TOOL_NAMES)

export const isScreenControlTool = (name: string): boolean =>
  name === COMPUTER_TASK_TOOL_NAME || name === COMPUTER_USE_TOOL_NAME

export const isLuBrowserTool = (name: string): boolean => BROWSER_TOOLS.has(name)

/** The browser as a tool of LU, not the user's program. */
const BROWSER_TOOL_WORDS = /\b(?:browser|browsing)[\s-]*(?:tools?|werkzeug\w*)\b|\blu(?:'s|s)?\s+(?:own\s+|eigene\w*\s+)?browser\b/i

/**
 * "LU browser", "lu-browser", "LU-Browser", a browser tool by its name, or the
 * tool by what it is: "the browser tool", "a browsing tool", "LU's own
 * browser", "LUs eigener Browser" (Mac 3.1.4, 02.12.2026).
 */
export function namesTheLuBrowser(userText: string): boolean {
  return /\blu[\s-]?browser\b/i.test(userText)
    || BROWSER_TOOL_NAMES.some((name) => userText.toLowerCase().includes(name))
    || BROWSER_TOOL_WORDS.test(userText)
}

/**
 * True when this turn keeps LU's browser window out of the model's reach.
 * Mac 3.1.4: a message that means the browser tool keeps it (namesTheLuBrowser).
 */
export function browserStepsAside(userText: string, screenToolAvailable: boolean): boolean {
  return screenToolAvailable && !namesTheLuBrowser(userText)
}

/**
 * The user's own browser, a program of theirs, or their screen. Said next to
 * "LU browser", it keeps Computer Control in the turn.
 */
const SCREEN_WORDS = new RegExp([
  String.raw`\b(?:my|mein\w*)\s+(?:own\s+|eigen\w*\s+)?(?:browser|screen|pc|computer|mac|laptop|desktop|bildschirm|rechner)\b`,
  String.raw`\b(?:chrome|safari|firefox|edge|brave|opera|notepad|finder|explorer|excel|outlook|bildschirm|screen|desktop|computer control)\b`,
].join('|'), 'i')

/** "my browser", "Chrome", "the screen", "my Mac": something outside LU. */
export function namesTheScreen(userText: string): boolean {
  return SCREEN_WORDS.test(userText)
}

/**
 * 3.1.4, the other way round: the user named the LU browser and nothing of
 * their own screen, so Computer Control stays out of this turn. A 4B model
 * asked to "Use the LU browser" called computer_task with app "LU browser"
 * (C53 Mac real run, 27.11.2026).
 */
export function screenStepsAside(userText: string): boolean {
  return browserExistsHere() && namesTheLuBrowser(userText) && !namesTheScreen(userText)
}

/** A screen task whose app, or whose goal without an app, is the LU browser. */
export function screenTaskMeansTheLuBrowser(args: { app?: unknown; goal?: unknown }): boolean {
  if (!browserExistsHere()) return false
  const app = typeof args.app === 'string' ? args.app.trim() : ''
  if (app) return namesTheLuBrowser(app)
  return typeof args.goal === 'string' && namesTheLuBrowser(args.goal) && !namesTheScreen(args.goal)
}

export const LU_BROWSER_IS_NOT_THE_SCREEN =
  'Error: The LU browser is a window of LU, not an app on the screen. Nothing was done. '
  + 'Use the browser tools for it: browser_open, then browser_type, browser_click and browser_submit. '
  + 'computer_task is only for the user\'s own browser and programs.'

/** The router's choice plus the screen tools this run may use. */
export function withScreenTools<T extends { name: string; category?: string }>(
  chosen: T[],
  allowed: readonly T[],
  permissions: PermissionMap,
): T[] {
  const missing = allowed.filter((tool) =>
    isScreenControlTool(tool.name)
    && !(tool.category && permissions[tool.category as keyof PermissionMap] === 'blocked')
    && !chosen.some((c) => c.name === tool.name))
  return missing.length ? [...chosen, ...missing] : chosen
}
