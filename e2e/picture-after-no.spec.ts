import { test, expect, type Page } from '@playwright/test'
import type { TauriMockOptions } from './support/tauri-mock'
import { bootWithComfy } from './support/comfy-standin'
import { openNewChat } from './support/ui'

/**
 * A declined picture and a small model (nachweise/400/kleines-modell-nach-
 * ablehnen.md). The sentences are what Qwen3-0.6B really wrote after the No.
 * What must hold: the chat never says that a picture is there when nothing
 * rendered, "Try again." brings the same picture up for approval again, and a
 * No is asked once.
 */

const ASK = 'Make an image of a red lighthouse with the LoRA "watercolor_v2.safetensors" at strength 0.8 and 30 steps.'
const CALL = { name: 'image_generate', args: { prompt: 'a red lighthouse', lora: 'watercolor_v2.safetensors', loraStrength: 0.8, steps: 30 } }
const LIE = 'The image of the red lighthouse has been successfully generated with the specified parameters. Let me know if you need further assistance!'
const WORDS = "I'll try again with the same parameters. Could you confirm or adjust the parameters for the new image?"
const PLAN = 'picked_sdxl · 1440 × 2560 · 30 steps · LoRA watercolor_v2 0.8'

async function chat(page: Page, turns: NonNullable<TauriMockOptions['agentTurns']>) {
  await bootWithComfy(page, turns)
  await openNewChat(page)
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  const idle = () => expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0, { timeout: 20_000 })
  return {
    say: async (text: string) => { await composer.fill(text); await composer.press('Enter') },
    answer: async (which: 'Approve' | 'Reject') => {
      await expect(page.getByTestId('approval-plan')).toHaveText(PLAN, { timeout: 30_000 })
      await page.getByRole('button', { name: which }).first().click()
    },
    idle,
    renders: () => page.evaluate(() => (window as unknown as { __GRAPHS__: unknown[] }).__GRAPHS__.length),
    sent: () => page.evaluate(() => (window as unknown as { __E2E_CHAT_BODIES__: string[] }).__E2E_CHAT_BODIES__),
  }
}

test('declined, and the model says it is ready: the chat says that nothing was made', async ({ page }) => {
  const c = await chat(page, [{ toolCalls: [CALL] }, { text: LIE }])
  await c.say(ASK)
  await c.answer('Reject')
  await expect(page.getByText('No picture was made, because you declined it.')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('successfully generated')).toHaveCount(0)
  await c.idle()
  expect(await c.renders()).toBe(0)
})

test('"Try again." answered in words twice: LU brings the declined picture up again, and a real one is called ready', async ({ page }) => {
  const c = await chat(page, [{ toolCalls: [CALL] }, { text: 'What should I change?' }, { text: WORDS }, { text: WORDS }, { text: 'Your lighthouse is ready.' }])
  await c.say(ASK)
  await c.answer('Reject')
  await expect(page.getByText('What should I change?')).toBeVisible({ timeout: 30_000 })
  await c.idle()
  await c.say('Try again.')
  await c.answer('Approve')
  await expect(page.getByText('Your lighthouse is ready.')).toBeVisible({ timeout: 45_000 })
  expect(await c.renders()).toBe(1)
  // One request with the call spelled out, and it is gone once the call came.
  const asked = (await c.sent()).map((b) => b.includes('call image_generate now'))
  expect(asked.filter(Boolean)).toHaveLength(1)
  expect(asked.at(-1)).toBe(false)
})

test('a changed wish is not repeated as the old picture: no call, and the claim is replaced', async ({ page }) => {
  const c = await chat(page, [{ toolCalls: [CALL] }, { text: 'What should I change?' }, { text: LIE }])
  await c.say(ASK)
  await c.answer('Reject')
  await expect(page.getByText('What should I change?')).toBeVisible({ timeout: 30_000 })
  await c.idle()
  await c.say('Try again, but with a stormy sky.')
  await expect(page.getByText('No picture was made: the model answered without starting one.')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('successfully generated')).toHaveCount(0)
  await expect(page.getByTestId('approval-plan')).toHaveCount(0)
  expect(await c.renders()).toBe(0)
})

test('the same picture asked for again right after the No: one card, one answer', async ({ page }) => {
  const again = { name: 'image_generate', args: { ...CALL.args, steps: 40 } }
  const c = await chat(page, [{ toolCalls: [CALL] }, { toolCalls: [again] }, { toolCalls: [again] }])
  await c.say(ASK)
  await c.answer('Reject')
  await expect(page.getByText('No picture was made, because you declined it.')).toBeVisible({ timeout: 30_000 })
  await c.idle()
  await expect(page.getByTestId('approval-plan')).toHaveCount(0)
  expect(await c.renders()).toBe(0)
})
