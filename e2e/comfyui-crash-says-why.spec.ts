import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'

/**
 * GH #368: ComfyUI ends in the middle of a picture. The Create tab said
 * "ComfyUI stopped responding during generation" and left it off. Now it says
 * how ComfyUI ended, starts it again twice, and says when it no longer does.
 *
 * ComfyUI is a stand-in on :8188 that goes away with every prompt. The answers
 * of `comfyui_after_crash` are the ones the Rust tests in process.rs
 * (comfy_crash_tests) hold. LU_368_SHOTS=<folder> receives screenshots.
 */

const SHOTS = process.env.LU_368_SHOTS

async function shoot(page: Page, name: string) {
  if (!SHOTS) return
  for (const theme of ['dark', 'light'] as const) {
    await page.evaluate((t) => {
      document.documentElement.classList.toggle('dark', t === 'dark')
      document.documentElement.classList.toggle('light', t === 'light')
    }, theme)
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${SHOTS}/${name}-${theme}.png` })
  }
  await page.evaluate(() => { document.documentElement.classList.add('dark'); document.documentElement.classList.remove('light') })
}

type Win = { __COMFY__: { up: boolean; prompts: number; starts: number; asked: number } }
const comfy = (page: Page) => page.evaluate(() => (window as unknown as Win).__COMFY__)

const ENDS = [
  { state: 'exited', exit: { kind: 'graphicsMemory', code: '1' }, restarted: true, limited: false, startError: null },
  { state: 'exited', exit: { kind: 'crash', code: '0xC0000005' }, restarted: true, limited: false, startError: null },
  { state: 'exited', exit: { kind: 'systemMemory', code: '1' }, restarted: false, limited: true, startError: null },
]

async function open(page: Page) {
  await page.setViewportSize({ width: 1296, height: 900 })
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.addInitScript((ends) => {
    const w = window as unknown as Win & { __TAURI_INTERNALS__: { invoke: (c: string, a: { url?: string; method?: string; files?: Array<{ filename: string }> }) => Promise<unknown> } }
    if (!localStorage.getItem('create-store')) localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local' }, version: 2 }))
    const c: Win['__COMFY__'] = { up: true, prompts: 0, starts: 0, asked: 0 }
    w.__COMFY__ = c
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    const combo = (v: string[]) => [v]
    const nodes: Record<string, unknown> = Object.fromEntries(
      ['CLIPTextEncode', 'EmptyLatentImage', 'VAEDecode', 'SaveImage', 'LoadImage', 'ImageScale'].map((n) => [n, { input: { required: {} } }]),
    )
    nodes.CheckpointLoaderSimple = { input: { required: { ckpt_name: combo(['juggernaut_xl.safetensors']) } } }
    nodes.KSampler = { input: { required: { sampler_name: combo(['euler']), scheduler: combo(['simple']) } } }
    bridge.invoke = (command, args) => {
      if (command === 'sniff_model_files') return Promise.resolve([])
      if (command === 'check_model_sizes') return Promise.resolve((args?.files ?? []).map((f) => ({ filename: f.filename, exists: true, complete: true })))
      if (command === 'comfyui_status') return Promise.resolve({ running: c.up, starting: false, isLocal: true, found: true, complete: true, host: 'localhost', port: 8188, path: 'C:\\ComfyUI' })
      if (command === 'start_comfyui') { c.starts++; c.up = true; return Promise.resolve({ status: 'started' }) }
      if (command === 'comfyui_after_crash') {
        const answer = ends[c.asked++]
        if (answer?.restarted) c.up = true
        return Promise.resolve(answer ?? { state: 'unknown' })
      }
      if (command !== 'proxy_localhost' || !args?.url?.includes(':8188')) return invoke(command, args)
      if (!c.up) return Promise.reject(new Error(`proxy_localhost: error sending request for url (${args.url})`))
      const url = args.url
      if (url.includes('/system_stats')) return Promise.resolve(JSON.stringify({ devices: [{ name: 'RTX 3000', type: 'cuda', vram_total: 6 * 1024 ** 3 }] }))
      if (url.endsWith('/prompt') && args.method === 'POST') {
        c.prompts++
        // It takes the picture on and goes away while it works.
        setTimeout(() => { c.up = false }, 1500)
        return Promise.resolve(JSON.stringify({ prompt_id: `p${c.prompts}`, number: 1, node_errors: {} }))
      }
      if (url.includes('/history/')) return Promise.resolve('{}')
      if (url.includes('/queue')) return Promise.resolve(JSON.stringify({ queue_running: [[1, `p${c.prompts}`]], queue_pending: [] }))
      const one = /\/object_info\/([^/?]+)/.exec(url)
      if (one) return Promise.resolve(JSON.stringify(one[1] in nodes ? { [one[1]]: nodes[one[1]] } : {}))
      if (url.includes('/object_info')) return Promise.resolve(JSON.stringify(nodes))
      return Promise.resolve('{}')
    }
  }, ENDS)
  await page.route(/:8188\//, (route) => route.abort('connectionrefused'))
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).click()
}

const createButton = (page: Page) => page.locator('[data-prompt-window]').getByRole('button', { name: /^Create/ })

test('ComfyUI ends in every run: each end is named, two restarts, then it is left off (#368)', async ({ page }) => {
  test.setTimeout(180_000)
  await open(page)
  await page.locator('[data-prompt-window] textarea').first().fill('a lighthouse at dusk')

  await createButton(page).click()
  await expect.poll(async () => (await comfy(page)).up, { timeout: 30_000 }).toBe(false)
  await expect(page.getByText(/ComfyUI (ran out|stopped responding)/).first()).toBeVisible({ timeout: 60_000 })
  await shoot(page, '1-graphics')
  await expect(page.getByText('ComfyUI ran out of graphics memory and closed. LU is starting it again.', { exact: false }).first()).toBeVisible()
  expect(await comfy(page)).toMatchObject({ up: true, prompts: 1, asked: 1 })

  await createButton(page).click()
  await expect(page.getByText('ComfyUI crashed (error 0xC0000005). LU is starting it again.', { exact: false }).first()).toBeVisible({ timeout: 60_000 })
  await shoot(page, '2-crash')

  await createButton(page).click()
  await expect(page.getByText('ComfyUI ran out of memory and closed. It has now closed three times within ten minutes, so LU leaves it off for now.', { exact: false }).first()).toBeVisible({ timeout: 60_000 })
  await shoot(page, '3-left-off')
  // The runs were not repeated, and nothing started it a third time.
  expect(await comfy(page)).toMatchObject({ up: false, prompts: 3, asked: 3, starts: 0 })

  // "Create starts it again" is true.
  await createButton(page).click()
  await expect.poll(async () => comfy(page), { timeout: 60_000 }).toMatchObject({ starts: 1, prompts: 4 })
})
