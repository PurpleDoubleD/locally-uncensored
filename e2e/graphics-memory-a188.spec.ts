import { test, expect } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openNewChat } from './support/ui'

/**
 * A188 (Discord, 27.12.2026, RTX 5060 with 8 GB): the card runs out of memory
 * in the middle of an answer. The engine sends the first words and then an
 * error in the stream. The chat says it in words and offers one more try,
 * which starts the engine with more room and writes the answer again.
 */
test('a full graphics card is said in words, and the button writes the answer again', async ({ page }) => {
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.addInitScript(() => {
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> }; __SWAPS__: unknown[] }
    const real = w.__TAURI_INTERNALS__.invoke
    w.__SWAPS__ = []
    let full = true
    w.__TAURI_INTERNALS__.invoke = function (this: unknown, cmd: string, args?: Record<string, unknown>) {
      if (cmd === 'swap_bundled_model') { w.__SWAPS__.push(args); full = false }
      if (cmd === 'proxy_localhost_stream_chunked' && full) {
        const channel = args?.onChunk as { onmessage?: (b: number[]) => void }
        const enc = (s: string) => Array.from(new TextEncoder().encode(s))
        setTimeout(() => {
          channel.onmessage?.(enc('data: {"choices":[{"delta":{"content":"The first words"}}]}\n\n'))
          channel.onmessage?.(enc('data: {"error":{"code":500,"message":"decode() failed: vk::Device::allocateMemory: ErrorOutOfDeviceMemory","type":"server_error"}}\n\n'))
          channel.onmessage?.([])
        }, 20)
        return Promise.resolve(null)
      }
      return real.call(this, cmd, args)
    }
  })
  await page.goto('/')
  await openNewChat(page)
  const field = page.locator('textarea').first()
  await field.click()
  await field.fill('Tell me a story.')
  await page.keyboard.press('Enter')

  await expect(page.getByText(/The graphics card ran out of memory, so the answer stopped here/)).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('The first words')).toBeVisible()
  const button = page.getByRole('button', { name: 'Try again with more room' })
  await expect(button).toBeVisible()
  await button.click()

  await expect(page.getByText(/PONG_BUILTIN_OK/)).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText(/ran out of memory/)).toHaveCount(0)
  const swaps = await page.evaluate(() => (window as unknown as { __SWAPS__: Array<Record<string, unknown>> }).__SWAPS__)
  expect(swaps.filter((s) => s.moreRoom === true)).toHaveLength(1)
})
