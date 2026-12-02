import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'

/**
 * Mac 3.1.4 (David, 02.12.2026): a message sent while the agent works shows as
 * "You, during the run" inside the answer. Its bubble sat far to the left of
 * the user bubble above it ("viel zu weit links"), and pasted text with line
 * breaks looked worse. It now sits where a user message sits: the same right
 * edge, the same widest width, the same text.
 *
 * Pictures: LU_STEER_SHOTS=<folder> (light and dark, short and pasted text,
 * wide and narrow).
 * Run: LU_E2E_PORT=5297 CI=1 npx playwright test e2e/steer-note-sits-like-a-user-message.spec.ts
 */

const OUT = process.env.LU_STEER_SHOTS
const CONV_ID = 'seeded-steer-chat'
const SHORT = 'also check the prices in Munich please'
const PASTED = [
  'Here is what I copied from the shop page:',
  '',
  'Bosch heat pump CS7001i AW 7 kW  4.890 EUR',
  'Viessmann Vitocal 250-A 8 kW      6.120 EUR',
  'Vaillant aroTHERM plus 7 kW       5.540 EUR',
  '',
  'Compare them with the ones you found and tell me which one is the cheapest to run over 15 years, with the electricity price at 32 cent per kWh and 4.000 hours a year.',
].join('\n')

function seededChat(steer: string, ask = 'find the three most efficient heat pumps for a small house') {
  const now = Date.now()
  return {
    state: {
      conversations: [{
        id: CONV_ID, title: 'Heat pumps', model: DEFAULT_MODEL_NAME, systemPrompt: '', mode: 'lu',
        createdAt: now - 20_000, updatedAt: now - 10_000, personaEnabled: false,
        messages: [
          { id: 'u1', role: 'user', content: ask, timestamp: now - 10_000 },
          {
            id: 'a1', role: 'assistant', content: 'The Vaillant aroTHERM plus is the cheapest to run of the three.', timestamp: now - 9_000,
            modelId: DEFAULT_MODEL_NAME,
            agentBlocks: [
              { id: 'b1', phase: 'answer', content: 'I am looking at the current test results first.', timestamp: now - 8_900 },
              { id: 'b2', phase: 'reflection', content: steer, steer: true, timestamp: now - 8_800 },
              { id: 'b3', phase: 'answer', content: 'The Vaillant aroTHERM plus is the cheapest to run of the three.', timestamp: now - 8_700 },
            ],
          },
        ],
      }],
      activeConversationId: CONV_ID,
    },
    version: 0,
  }
}

async function boot(page: Page, steer: string, width: number, theme: 'light' | 'dark', ask?: string) {
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME })
  await seedOnboardingDone(page)
  await page.addInitScript((raw: string) => {
    if (sessionStorage.getItem('e2e-seeded')) return
    sessionStorage.setItem('e2e-seeded', '1')
    localStorage.setItem('chat-conversations', raw)
  }, JSON.stringify(seededChat(steer, ask)))
  await page.setViewportSize({ width, height: 800 })
  await page.goto('/')
  await expect(page.getByTestId('steer-note')).toBeVisible({ timeout: 30_000 })
  const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'))
  if (isDark !== (theme === 'dark')) {
    await page.getByRole('banner').getByTitle(/^(Light|Dark) Mode$/).click()
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark')
  }
}

/** Right edge and width of the user bubble and of the steer bubble. */
async function boxes(page: Page) {
  const user = await page.locator('.lu-msg-row-user .lu-msg-user-bubble').first().boundingBox()
  const steer = await page.getByTestId('steer-note').locator(':scope > div').first().boundingBox()
  return { user: user!, steer: steer! }
}

for (const theme of ['light', 'dark'] as const) {
  for (const [label, text] of [['short', SHORT], ['pasted', PASTED]] as const) {
    for (const width of [1280, 520]) {
      test(`${theme} ${label} ${width}: the steer bubble sits where a user bubble sits`, async ({ page }) => {
        await boot(page, text, width, theme)
        if (OUT) await page.getByRole('main').screenshot({ path: `${OUT}/${theme}-${label}-${width}.png` })
        const { user, steer } = await boxes(page)
        // The same right edge as the user message above.
        expect(Math.abs((steer.x + steer.width) - (user.x + user.width))).toBeLessThanOrEqual(1.5)
        // Pasted text keeps its line breaks.
        if (label === 'pasted') {
          await expect(page.getByTestId('steer-note')).toContainText('Viessmann Vitocal 250-A')
          expect(steer.height).toBeGreaterThan(user.height * 3)
        }
        // Nothing sticks out of the window.
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
        expect(overflow).toBeLessThanOrEqual(0)
      })
    }
  }

  test(`${theme} 1280: the widest steer bubble is as wide as the widest user bubble`, async ({ page }) => {
    const long = 'x '.repeat(400)
    await boot(page, long, 1280, theme, long)
    const { user, steer } = await boxes(page)
    expect(Math.abs(steer.width - user.width)).toBeLessThanOrEqual(1.5)
    expect(Math.abs(steer.x - user.x)).toBeLessThanOrEqual(1.5)
  })
}
