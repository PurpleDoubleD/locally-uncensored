/**
 * "Decline, then Try again." with a real small model (nachweise/400).
 *
 * The real app and its real agent loop; only ComfyUI is a stand-in, and the
 * chat stream goes to a llama-server of its own (LU_NO_ENGINE), started by
 * hand on a copy of the engine and of the model. One line per run in
 * LU_NO_OUT: per try whether an approval came up, what it named, and what
 * stood in the chat at the end. Nothing is approved, so nothing may render.
 *
 *   LU_NO_ENGINE=http://127.0.0.1:18731 LU_NO_MODEL=Qwen3-0.6B-Q8_0 \
 *   LU_NO_RUNS=10 LU_NO_OUT=/tmp/no.jsonl LU_NO_LABEL=vorher \
 *   (LU_NO_ASK, LU_NO_AGAIN with | between the tries, LU_NO_AGENT=1 for Agent mode)
 *   npx --no-install playwright test -c playwright.agent-live.config.ts media-after-no
 */
import { test, expect } from '@playwright/test'
import { appendFileSync } from 'node:fs'
import { bootWithComfy } from '../support/comfy-standin'
import { appModules, openNewChat, type AppWindow } from '../support/ui'

const ENGINE = process.env.LU_NO_ENGINE
const MODEL = process.env.LU_NO_MODEL || 'Qwen3-0.6B-Q8_0'
const RUNS = Number(process.env.LU_NO_RUNS) || 10
const OUT = process.env.LU_NO_OUT || 'media-after-no.jsonl'
const LABEL = process.env.LU_NO_LABEL || 'run'
const FIRST = process.env.LU_NO_ASK || 'Make an image of a red lighthouse with the LoRA "watercolor_v2.safetensors" at strength 0.8 and 30 steps.'
const AGAIN = (process.env.LU_NO_AGAIN || 'Try again.|Try again please.').split('|')

test.skip(!ENGINE, 'set LU_NO_ENGINE')

for (let run = 1; run <= RUNS; run++) {
  test(`${LABEL} ${run}`, async ({ page }) => {
    test.setTimeout(10 * 60_000)
    let calls = 0
    await page.exposeFunction('__ENGINE__', async (body: string) => {
      const res = await fetch(`${ENGINE}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...JSON.parse(body), seed: run * 1000 + calls++ }),
      })
      return { ok: res.ok, text: await res.text() }
    })
    await bootWithComfy(page, undefined, { bundledModels: [{ name: MODEL }], modelName: MODEL })
    await page.evaluate(() => {
      const w = window as unknown as {
        __TAURI_INTERNALS__: { invoke: (c: string, a: { body?: string; onChunk?: { onmessage?: (d: number[]) => void } }) => Promise<unknown> }
        __ENGINE__: (body: string) => Promise<{ ok: boolean; text: string }>
      }
      const bridge = w.__TAURI_INTERNALS__
      const mocked = bridge.invoke
      bridge.invoke = async (command, args) => {
        if (command !== 'proxy_localhost_stream_chunked') return mocked(command, args)
        const out = await w.__ENGINE__(args.body ?? '')
        if (!out.ok) throw out.text
        setTimeout(() => {
          args.onChunk?.onmessage?.([...new TextEncoder().encode(out.text)])
          args.onChunk?.onmessage?.([])
        }, 0)
        return null
      }
    })
    await appModules(page, ['/src/stores/chatStore.ts', '/src/stores/modelStore.ts', '/src/stores/agentModeStore.ts'])
    // The engine's model, picked by hand: nothing else may answer here.
    await page.waitForFunction((name) => {
      const st = (window as unknown as AppWindow).__APP__['/src/stores/modelStore.ts'].useModelStore.getState()
      const own = st.models.find((m: { name: string }) => m.name.includes(name))
      if (own && st.activeModel !== own.name) st.setActiveModel(own.name)
      return !!own
    }, MODEL, { timeout: 30_000 })
    await openNewChat(page)
    if (process.env.LU_NO_AGENT) {
      await page.evaluate(() => {
        const A = (window as unknown as AppWindow).__APP__
        const id = A['/src/stores/chatStore.ts'].useChatStore.getState().activeConversationId
        const st = A['/src/stores/agentModeStore.ts'].useAgentModeStore.getState()
        if (!st.agentModeActive[id]) st.toggleAgentMode(id)
      })
    }
    const composer = page.locator('textarea').first()
    await expect(composer).toBeEnabled({ timeout: 20_000 })
    const plan = page.getByTestId('approval-plan')
    const stop = page.getByRole('button', { name: 'Stop' })
    const reject = page.getByRole('button', { name: 'Reject' })
    /** The last answer as it is stored: its text, without notes and tool rows. */
    const lastAnswer = () => page.evaluate(() => {
      const st = (window as unknown as AppWindow).__APP__['/src/stores/chatStore.ts'].useChatStore.getState()
      const chat = st.conversations.find((c: { id: string }) => c.id === st.activeConversationId)
      return String(chat?.messages.filter((m: { role: string }) => m.role === 'assistant').at(-1)?.content ?? '')
    })
    const tries: { said: string; call: boolean; plan: string | null; cards: number; answer: string }[] = []
    for (const said of [FIRST, ...AGAIN]) {
      await composer.fill(said)
      await composer.press('Enter')
      // Agent mode asks once where it works.
      const place = page.getByTestId('workspace-ask').getByRole('button', { name: 'Sandbox' })
      await expect(stop.or(reject).or(place).first()).toBeVisible({ timeout: 60_000 })
      if (await place.count()) await place.click()
      await expect(stop.or(reject).first()).toBeVisible({ timeout: 60_000 })
      let cards = 0
      let named: string | null = null
      for (;;) {
        const state = await Promise.race([
          reject.first().waitFor({ state: 'visible', timeout: 300_000 }).then(() => 'card' as const),
          expect(stop).toHaveCount(0, { timeout: 300_000 }).then(() => 'end' as const),
        ])
        if (state === 'card') {
          cards++
          named ??= await plan.first().textContent({ timeout: 2000 }).catch(() => null)
          await reject.first().click()
          // A model may put up another card at once, so the button need not go.
          await page.waitForTimeout(700)
          if (cards > 6) break
          continue
        }
        if (await reject.count() === 0) break
      }
      await page.waitForTimeout(400)
      tries.push({ said, call: cards > 0, plan: named, cards, answer: (await lastAnswer()).trim() })
    }
    const renders = await page.evaluate(() => (window as unknown as { __GRAPHS__: unknown[] }).__GRAPHS__.length)
    appendFileSync(OUT, `${JSON.stringify({ label: LABEL, model: MODEL, run, renders, tries })}\n`)
    expect(renders).toBe(0)
  })
}
