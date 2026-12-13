import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat, answerWorkspaceAsk, expectWorkspaceAsk } from './support/ui'
import { toolCalls } from './support/recorded'

/**
 * GH #334, Fehler 1: ein sehr langer Zug mit Think = High (15.000 bis 17.000
 * Tokens Denktext mit Code darin, vor dem ersten Werkzeugaufruf) liess den
 * Code-Tab einfrieren. Der Server endete sauber, LU schickte die naechste
 * Anfrage nie.
 *
 * Gemessen am 13.12.2026 mit diesem Spec auf dem Stand vor dem Fix: jedes
 * einzelne Denk-Token schrieb in den Chat-Speicher, und jedes Schreiben
 * parste den GANZEN Denktext neu als Markdown (Codebloecke mit Hervorhebung),
 * nur um ihn in einem vier Zeilen hohen Guckfenster zu zeigen. Arbeit je
 * Token wuchs mit dem Text, also wuchs die Summe quadratisch, und der
 * Hauptfaden kam nicht mehr hinterher.
 *
 * Hier stroemt derselbe Zug Token fuer Token (vier Zeichen je Delta, wie
 * llama-server) durch den echten Code-Tab. Verlangt wird, was der Melder
 * erwartet: das Fenster bleibt bedienbar, der Strom laeuft durch, und der
 * Werkzeugaufruf am Ende wird wirklich ausgefuehrt.
 */

const TOKENS = 17_000
const CHARS_PER_TOKEN = 4

/** Denktext wie der des Melders: Ueberlegung mit Python-Code darin. */
function longThought(): string {
  const parts: string[] = []
  let n = 0
  while (parts.join('').length < TOKENS * CHARS_PER_TOKEN) {
    n++
    parts.push(
      `Step ${n}: the handler for route /items/${n} has to parse the body, check the id and answer with JSON. ` +
      'I will keep it stdlib only, so http.server and json are enough.\n\n' +
      '```python\n' +
      `def handle_item_${n}(self, body):\n` +
      '    data = json.loads(body or "{}")\n' +
      `    if data.get("id") != ${n}:\n` +
      '        return self.send_error(400, "bad id")\n' +
      `    self.respond(200, {"ok": True, "n": ${n}})\n` +
      '```\n\n',
    )
  }
  return parts.join('').slice(0, TOKENS * CHARS_PER_TOKEN)
}

async function boot(page: Page, surface: 'code' | 'agent') {
  await page.addInitScript(tauriMockInit, {
    assistantReply: 'unused',
    modelName: DEFAULT_MODEL_NAME,
    replyChunkDelayMs: 1,
    // The real command returns when its stream ends; this one runs past 15 s.
    streamCommandWaitsForEof: true,
    agentTurns: [
      {
        thinking: longThought(),
        thinkingChunkChars: CHARS_PER_TOKEN,
        text: 'Reading the spec first.',
        toolCalls: [{ name: 'file_read', args: { path: 'SPEC.md' } }],
      },
      { text: 'Done, the plan for server.py is ready.' },
    ],
    files: { 'SPEC.md': '# Service\n\nstdlib only\n' },
  })
  // Lange Aufgaben des Hauptfadens mitschreiben, von Anfang an.
  await page.addInitScript(() => {
    const w = window as unknown as { __LONG_TASKS__: number[] }
    w.__LONG_TASKS__ = []
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) w.__LONG_TASKS__.push(e.duration)
      }).observe({ type: 'longtask', buffered: true })
    } catch { /* kein longtask im Browser */ }
  })
  await seedOnboardingDone(page)
  if (surface === 'agent') {
    // Agent mode asks before files by default; this spec is about the thought.
    await page.addInitScript(() => {
      window.localStorage.setItem('locally-uncensored-permissions', JSON.stringify({
        state: {
          globalPermissions: { filesystem: 'auto', terminal: 'auto', desktop: 'auto', web: 'auto', system: 'auto', image: 'auto', video: 'auto', workflow: 'auto' },
          conversationOverrides: {}, perToolOverrides: {}, modeScope: 'agent',
        },
        version: 2,
      }))
    })
  }
  await page.goto('/')
  if (surface === 'code') {
    await page.getByRole('button', { name: 'Code', exact: true }).click()
    await openNewChat(page)
    return
  }
  // Agent mode in the Chat tab: a different loop (useAgentChat), the same
  // ThinkingBlock and the same code blocks.
  await openNewChat(page)
  const agentToggle = page.getByRole('main').getByRole('button', { name: 'Agent', exact: true })
  await agentToggle.click()
  expectWorkspaceAsk(page)
  await expect(agentToggle).toHaveAttribute('title', /Agent Mode is on/i, { timeout: 10_000 })
}

for (const surface of ['code', 'agent'] as const) test(`a 17,000 token thought streams through (${surface}) and the next step is sent`, async ({ page }) => {
  test.setTimeout(180_000)
  await boot(page, surface)

  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill('build a small stdlib http service')
  await composer.press('Enter')
  await answerWorkspaceAsk(page)

  // Der Denkblock erscheint und waechst.
  const main = page.getByRole('main')
  await expect(main.getByText('Thinking').first()).toBeVisible({ timeout: 20_000 })

  // Waehrend des ganzen Stroms: der Hauptfaden antwortet. Ein eingefrorenes
  // Fenster haengt hier, weil page.evaluate auf demselben Faden laeuft. Der
  // Strom laeuft durch, und der Werkzeugaufruf am Ende wird ausgefuehrt: das
  // ist die naechste Anfrage, die beim Melder nie kam.
  const lag: number[] = []
  const reads = async () => (await toolCalls(page)).filter((c) => c.cmd === 'fs_read').length
  const until = Date.now() + 120_000
  while ((await reads()) === 0 && Date.now() < until) {
    const t0 = Date.now()
    await page.evaluate(() => new Promise((r) => setTimeout(r, 0)))
    lag.push(Date.now() - t0)
    await page.waitForTimeout(250)
  }
  expect(await reads()).toBe(1)
  await expect(main.getByText('Done, the plan for server.py is ready.')).toBeVisible({ timeout: 30_000 })
  const bodies = await page.evaluate(() => ((window as unknown as { __E2E_CHAT_BODIES__?: unknown[] }).__E2E_CHAT_BODIES__ ?? []).length)
  expect(bodies).toBe(2)

  const longTasks = await page.evaluate(() => (window as unknown as { __LONG_TASKS__: number[] }).__LONG_TASKS__)
  const worst = Math.max(0, ...longTasks)
  const total = longTasks.reduce((a, b) => a + b, 0)
  console.log(`[A142] lag ms ${JSON.stringify(lag)}; long tasks ${longTasks.length}, worst ${Math.round(worst)} ms, total ${Math.round(total)} ms`)
  // Bedienbar heisst: keine Rueckfrage an den Faden wartet laenger als eine
  // halbe Sekunde, und keine einzelne Aufgabe blockiert ihn so lange.
  expect(Math.max(...lag)).toBeLessThan(500)
  expect(worst).toBeLessThan(500)
})
