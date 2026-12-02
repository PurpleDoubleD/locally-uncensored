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
 * Since 02.12.2026 (David) a browser, a page or a website without an owner
 * is LU's own browser, and the screen tools step aside for it. The screen
 * takes over when the user names it: "my browser", Chrome, Safari, "my PC".
 */
import type { PermissionMap } from '../../api/mcp/types'
import { BROWSER_TOOL_NAMES, browserExistsHere } from '../browser-tools'
import { COMPUTER_TASK_TOOL_NAME, COMPUTER_USE_TOOL_NAME } from './prompt'

const BROWSER_TOOLS: ReadonlySet<string> = new Set(BROWSER_TOOL_NAMES)

export const isScreenControlTool = (name: string): boolean =>
  name === COMPUTER_TASK_TOOL_NAME || name === COMPUTER_USE_TOOL_NAME

export const isLuBrowserTool = (name: string): boolean => BROWSER_TOOLS.has(name)

/** "LU browser", "lu-browser", "LU-Browser" or a browser tool by its name. */
export function namesTheLuBrowser(userText: string): boolean {
  return /\blu[\s-]?browser\b/i.test(userText) || BROWSER_TOOL_NAMES.some((name) => userText.toLowerCase().includes(name))
}

/**
 * True when this turn keeps LU's browser window out of the model's reach.
 *
 * Mac 3.1.4 (David, 02.12.2026): "Can you use the browser tool" with Computer
 * Control on. The browser tools had stepped aside because the message did not
 * say "LU browser", so tool_search found only computer_task, even for "LU's
 * own browser". The rule now: a browser, a page or a website means LU's own
 * browser first. Computer Control takes over only when the user names their
 * own screen ("my browser", Chrome, Safari, "my PC", the desktop).
 */
export function browserStepsAside(userText: string, screenToolAvailable: boolean): boolean {
  return screenToolAvailable && namesTheScreen(userText) && !namesTheLuBrowser(userText)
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
  return browserExistsHere() && (namesTheLuBrowser(userText) || asksForABrowser(userText)) && !namesTheScreen(userText)
}

/** A browser, browsing, a page or a website, without saying whose. */
const BROWSER_WORDS = /\b(?:browser|browse|browsing|web\s*pages?|websites?|web\s*sites?|webseiten?|internetseiten?)\b/i

/** "use the browser tool", "browse to", "open the website": LU's own browser (David, 02.12.2026). */
export function asksForABrowser(userText: string): boolean {
  return BROWSER_WORDS.test(userText)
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
