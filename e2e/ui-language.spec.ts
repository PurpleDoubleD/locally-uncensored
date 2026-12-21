import { test, expect, type Page } from '@playwright/test'
import { SETTINGS_GROUPS } from '../src/components/settings/settings-nav'
import { openSettingsPage } from './support/ui'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'

/**
 * The app ships in English. On 2026-09-02 one settings panel did not: the whole
 * local-API surface — labels, buttons, hints, error text — was German, and it
 * had shipped that way through 8,671 green tests. None of them could have seen
 * it: `vitest.config.ts` runs `environment: 'node'`, so of 146 .tsx files not
 * one is ever rendered, and no spec in `e2e/` had ever opened the settings
 * page at all. A human found it by looking at the screen.
 *
 * This is the ratchet for that class of bug: walk every top-level view and
 * every settings section in a real browser and read what is actually on screen.
 *
 * Two signals, deliberately different in kind:
 *   - any umlaut or ß in rendered UI text. Near-zero false alarm in an English
 *     product, and it catches German nobody thought to list.
 *   - a short list of umlaut-free German words that this app plausibly shows.
 *
 * A guard that cries wolf on correct code gets switched off, so both signals
 * skip what is legitimately not our prose: model ids and repo names, code and
 * preformatted blocks, and anything the user or a model typed.
 */

const GERMAN_WORDS =
  /\b(Speichern|Abbrechen|Einstellungen|Fehler|Entfernen|Starten|Anhalten|Beenden|Verbindung|Sicherheit|Adresse|Kopieren|Erlaubte|Erlaubt|Aktiviert|Deaktiviert|Anfragen|Werkzeuge|Modelle|Nachricht|Einträge|Nicht verfügbar|Keine)\b/

/** Text that is data, not our prose. */
const NOT_OUR_PROSE = /^[\w.-]+\/[\w.-]+|GGUF|\.gguf|^https?:|^[A-Za-z0-9_-]+:[A-Za-z0-9._-]+$/

async function germanOnScreen(page: Page): Promise<string[]> {
  return page.evaluate(
    ({ words, data }) => {
      const wordRe = new RegExp(words)
      const dataRe = new RegExp(data)
      const hits: string[] = []
      for (const el of Array.from(document.querySelectorAll('body *'))) {
        if (el.children.length !== 0) continue
        if (el.closest('code, pre, textarea, [data-testid="message-content"]')) continue
        const style = getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden') continue
        const t = (el.textContent || '').trim()
        if (!t || dataRe.test(t)) continue
        if (/[äöüÄÖÜß]/.test(t) || wordRe.test(t)) hits.push(t.slice(0, 120))
      }
      return hits
    },
    { words: GERMAN_WORDS.source, data: NOT_OUR_PROSE.source },
  )
}

async function boot(page: Page) {
  await page.addInitScript(tauriMockInit, {
    assistantReply: DEFAULT_ASSISTANT_REPLY,
    modelName: DEFAULT_MODEL_NAME,
  })
  await seedOnboardingDone(page)
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Settings' })).toBeVisible()
}

const VIEWS = ['Chat', 'Create', 'Compare', 'Benchmark', 'Models', 'Settings']

test('no German reaches the screen in any top-level view', async ({ page }) => {
  await boot(page)
  for (const view of VIEWS) {
    await page.getByRole('button', { name: view, exact: true }).first().click()
    await page.waitForTimeout(600)
    expect(await germanOnScreen(page), `German text in the ${view} view`).toEqual([])
  }
})

const PAGES = ['account', ...SETTINGS_GROUPS.flatMap((g) => g.pages)]

/**
 * Open every collapsed section on the current tab. Driven by `aria-expanded`,
 * so an already-open section is never clicked shut — a blind "click them all"
 * pass closes as many panels as it opens and the walk misses half the screen.
 */
const WALK_ROUNDS = 40

async function openEverySection(page: Page) {
  // Der Deckel ist die Notbremse gegen einen Lauf, der sich selbst Arbeit
  // macht, und keine Obergrenze fuer die Zahl der Abschnitte. Er stand auf 12
  // und wurde nur VOR einem Klick geprueft: bei genau 12 Abschnitten machte
  // die letzte Runde den letzten auf, und die Schleife lief aus, ohne noch
  // einmal nachzuzaehlen. Der General-Tab traegt seit 3.0.0 genau 12. Jetzt
  // zaehlt der Lauf nach der letzten Runde nach, und der Deckel hat Luft.
  for (let round = 0; round < WALK_ROUNDS; round++) {
    // Visible, and inside the settings body: the header carries a hidden
    // menu button with the same attribute, and waiting for it to become
    // clickable is a thirty-second way to learn nothing. A trigger with
    // aria-haspopup opens a card over the page (How it works) and is no
    // section: clicking it covered the next section and two cards closed
    // each other, so the walk never came to rest.
    const collapsed = page.locator('main button[aria-expanded="false"]:not([aria-haspopup]):visible')
    const n = await collapsed.count()
    if (n === 0) return
    await collapsed.first().click()
    await page.waitForTimeout(220)
  }
  const left = await page.locator('main button[aria-expanded="false"]:not([aria-haspopup]):visible').count()
  if (left === 0) return
  throw new Error(`${left} sections still collapsed after ${WALK_ROUNDS} rounds, the walk is not converging`)
}

test('no German reaches the screen in any settings section', async ({ page }) => {
  await boot(page)
  for (const id of PAGES) {
    await openSettingsPage(page, id)
    await page.waitForTimeout(400)
    await openEverySection(page)
    expect(await germanOnScreen(page), `German text on the settings page "${id}"`).toEqual([])
  }
})

test('the settings walk really reaches the Local API panel', async ({ page }) => {
  // The guard above is only worth its runtime if it passes over the panel that
  // shipped in German. This pins that it does — without it, a future layout
  // change could quietly move the panel out of the walk and leave two green
  // tests guarding an empty room.
  await boot(page)
  await openSettingsPage(page, 'local-api')
  await expect(page.getByText('Local API', { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('switch', { name: 'Local API' })).toBeVisible()
})
