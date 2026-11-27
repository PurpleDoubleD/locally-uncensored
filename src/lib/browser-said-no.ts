/**
 * C53 (3.1.4): a "Don't" on the card of the LU browser holds for the whole
 * run. A small model that was told no in the LU browser reached for computer
 * control next, to do the same on the user's own screen (Mac real run,
 * 27.11.2026). The screen tools ask here first and refuse for that run.
 *
 * Kept per run token (AgentRunContext.token), so the next message of the user
 * starts without it.
 */
const runs = new Set<string>()
const MAX_RUNS = 200

export const SCREEN_AFTER_BROWSER_NO =
  'Error: The user said no to an action in the LU browser in this turn. Do not do it on the screen instead; ask the user what they want.'

export function rememberBrowserNo(runToken: string | undefined): void {
  if (!runToken) return
  if (runs.size >= MAX_RUNS) runs.delete(runs.values().next().value as string)
  runs.add(runToken)
}

export function browserSaidNoInRun(runToken: string | undefined): boolean {
  return !!runToken && runs.has(runToken)
}
