import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'

/**
 * GH #368, A209: after a crash LU went on as if ComfyUI ran, until somebody
 * started it by hand under Settings, and a look there during a run called it
 * stopped. ComfyUI is a stand-in on :8188; the event is the one the Rust tests
 * in comfy_alive.rs hold.
 */

type Win = {
  __COMFY__: { up: boolean; busy: boolean; ollama: boolean; dieOnPrompt: boolean; prompts: number; known: boolean }
  __E2E_EMIT__: (event: string, payload: unknown) => void
}
const END = { state: 'exited', exit: { kind: 'crash', code: '0xC0000409' }, restarted: false, limited: false }

const set = (page: Page, part: Partial<Win['__COMFY__']>) =>
  page.evaluate((p) => { Object.assign((window as unknown as Win).__COMFY__, p) }, part)
const tell = (page: Page, payload: Record<string, unknown>) =>
  page.evaluate((p) => (window as unknown as Win).__E2E_EMIT__('lu-comfyui-ended', p), payload)

async function open(page: Page) {
  await page.setViewportSize({ width: 1296, height: 900 })
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.addInitScript(() => {
    const w = window as unknown as Win & { __TAURI_INTERNALS__: { invoke: (c: string, a: { url?: string; method?: string; files?: Array<{ filename: string }> }) => Promise<unknown> } }
    if (!localStorage.getItem('create-store')) localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local' }, version: 2 }))
    const c: Win['__COMFY__'] = { up: true, busy: false, ollama: true, dieOnPrompt: false, prompts: 0, known: true }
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
      if (command === 'comfyui_status') {
        return Promise.resolve({ running: c.up, busy: c.up && c.busy, starting: false, stalled: false, isLocal: true, found: true, complete: true, ownedByApp: c.up, host: 'localhost', port: 8188, path: 'C:\\ComfyUI' })
      }
      if (command === 'comfyui_after_crash') return Promise.resolve({ state: 'unknown' })
      if (command !== 'proxy_localhost') return invoke(command, args)
      const url = args?.url ?? ''
      if (url.includes(':11434') && !c.ollama) return Promise.reject(new Error(`proxy_localhost: error sending request for url (${url})`))
      if (!url.includes(':8188')) return invoke(command, args)
      if (!c.up) return Promise.reject(new Error(`proxy_localhost: error sending request for url (${url})`))
      if (url.includes('/system_stats')) {
        // The graphics card is held by the run: this answer does not come.
        return c.busy ? new Promise(() => {}) : Promise.resolve(JSON.stringify({ devices: [{ name: 'RTX 3000', type: 'cuda', vram_total: 6 * 1024 ** 3 }] }))
      }
      if (url.endsWith('/prompt') && args.method === 'POST') {
        c.prompts++
        return Promise.resolve(JSON.stringify({ prompt_id: `p${c.prompts}`, number: 1, node_errors: {} }))
      }
      if (url.includes('/history/')) return Promise.resolve('{}')
      if (url.includes('/queue')) return Promise.resolve(JSON.stringify({ queue_running: c.known && c.prompts ? [[1, `p${c.prompts}`]] : [], queue_pending: [] }))
      const one = /\/object_info\/([^/?]+)/.exec(url)
      if (one) return Promise.resolve(JSON.stringify(one[1] in nodes ? { [one[1]]: nodes[one[1]] } : {}))
      if (url.includes('/object_info')) return Promise.resolve(JSON.stringify(nodes))
      return Promise.resolve('{}')
    }
  })
  await page.route(/:8188\//, (route) => route.abort('connectionrefused'))
  await page.goto('/')
}

const createTab = (page: Page) => page.getByRole('button', { name: /^Create$/ })
const settingsPage = async (page: Page, name: string) => {
  await page.getByRole('button', { name: 'Settings', exact: true }).first().click()
  await page.getByRole('button', { name, exact: true }).first().click()
}

test('Create says at once that ComfyUI ended, and stops saying it when it is back', async ({ page }) => {
  await open(page)
  await createTab(page).click()
  await expect(page.locator('[data-prompt-window]')).toBeVisible()
  await page.waitForTimeout(1500)

  await set(page, { up: false })
  await tell(page, { ...END, restarting: true })
  await expect(page.getByText('ComfyUI stopped. It will restart with your next render.')).toBeVisible({ timeout: 3_000 })

  await set(page, { up: true })
  await tell(page, { ...END, restarted: true })
  await expect(page.getByText('ComfyUI stopped. It will restart with your next render.')).toBeHidden({ timeout: 6_000 })
})

test('a run ends with the reason when ComfyUI is back before the next look', async ({ page }) => {
  await open(page)
  await createTab(page).click()
  await page.locator('[data-prompt-window] textarea').first().fill('a lighthouse at dusk')
  await page.locator('[data-prompt-window]').getByRole('button', { name: /^Create/ }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as Win).__COMFY__.prompts), { timeout: 30_000 }).toBe(1)
  await page.waitForTimeout(1000)

  // It died and answers again already, without the run.
  await set(page, { known: false })
  await tell(page, { ...END, restarting: true })
  await tell(page, { ...END, restarted: true })
  await expect(page.getByText('ComfyUI crashed (error 0xC0000409). LU is starting it again.', { exact: false }).first()).toBeVisible({ timeout: 8_000 })
})

test('Settings follows the end at once, and a ComfyUI in the middle of a run is not offered for repair', async ({ page }) => {
  await open(page)
  await settingsPage(page, 'Pictures and video')
  const running = page.getByText('Running', { exact: true })
  await expect(running).toBeVisible()

  await set(page, { up: false })
  await tell(page, { ...END, restarting: false, limited: true })
  await expect(page.getByTestId('comfy-ended-line')).toContainText('ComfyUI crashed (error 0xC0000409).', { timeout: 2_000 })
  await expect(page.getByText('Stopped', { exact: true })).toBeVisible({ timeout: 2_000 })

  await set(page, { up: true, busy: true })
  await expect(page.getByText('Running, busy', { exact: true })).toBeVisible({ timeout: 10_000 })
  await expect(page.getByTestId('comfy-ended-line')).toBeHidden()
  await expect(page.getByRole('button', { name: 'Repair environment' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0)
})

test('the dot of an Ollama that went away while the page is open does not stay green', async ({ page }) => {
  await open(page)
  await settingsPage(page, 'Providers')
  const row = page.locator('.set-block', { hasText: 'Ollama' }).first()
  if (await row.getByRole('button', { name: 'Enable', exact: true }).isVisible()) await row.getByRole('button', { name: 'Enable', exact: true }).click()
  await page.reload()
  await settingsPage(page, 'Providers')
  await expect(row.getByLabel(/connected|reachable/i).first()).toBeVisible({ timeout: 10_000 })
  await set(page, { ollama: false })
  await expect(row.getByLabel(/connected|reachable/i)).toHaveCount(0, { timeout: 12_000 })
  await set(page, { ollama: true })
  await expect(row.getByLabel(/connected|reachable/i).first()).toBeVisible({ timeout: 12_000 })
})
