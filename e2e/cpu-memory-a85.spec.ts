import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { gradientPng } from './support/png'

/**
 * A85 (GitHub #276): a Windows PC without a graphics card to render on, 32 GB
 * of memory, and a ComfyUI that LU did not start this session (an orphan of an
 * earlier one), so `startedCpu` is null and only ComfyUI's own /system_stats
 * says it runs on the processor.
 *
 *   1. Create says the processor, and before the run whether the model fits
 *      (too big, tight, fits).
 *   2. A run that fails in the allocator shows words, not the allocator line.
 *   3. Settings → Hardware says what a list without a render card means.
 *
 * Every state in LU Light and LU Dark. LU_SHOTS=<folder> writes the screenshots.
 */

const SHOTS = process.env.LU_SHOTS
const PNG = gradientPng(768, 512).toString('base64')
const GIB = 1024 ** 3
const FLUX = 'flux1-dev-fp16.safetensors'
const SDXL = 'juggernautXL_v10.safetensors'
const SD15 = 'Realistic_Vision_V6.0_NV_B1_fp16.safetensors'
const THEMES = ['light', 'dark'] as const
type Theme = typeof THEMES[number]
const REPORTED = '[enforce fail at alloc_cpu.cpp:117] data. DefaultCPUAllocator: not enough memory: you tried to allocate 3276800 bytes.'

async function boot(page: Page, theme: Theme, opts: { model: string; freeGb: number; fail?: boolean }) {
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.addInitScript(({ theme, model, freeGb, fail, sizes, reported, GIB }) => {
    localStorage.setItem('chat-settings', JSON.stringify({ state: { settings: { onboardingDone: true, appMode: 'local', theme }, _version: 10 }, version: 10 }))
    localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', imageModel: model }, version: 2 }))
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a: Record<string, unknown> & { url?: string; method?: string }) => Promise<unknown> } }
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    bridge.invoke = (command, args) => {
      // The reporter's PC: the processor's own graphics and nothing else.
      if (command === 'detect_gpus') return Promise.resolve([{ index: 0, vendor: 'intel', name: 'Intel(R) UHD Graphics 770', memory_mib: null, source: 'wmic', note: null }])
      // An orphan of an earlier session: LU did not start this ComfyUI.
      if (command === 'get_comfy_gpu_status') return Promise.resolve({ mode: 'auto', startedCpu: null, hasAmd: false })
      if (command === 'sniff_model_files') return Promise.resolve([])
      if (command === 'check_model_sizes') {
        const files = (args.files ?? []) as Array<{ filename: string }>
        return Promise.resolve(files.map((f) => ({ filename: f.filename, exists: f.filename in sizes, actualBytes: sizes[f.filename] ?? 0, complete: true })))
      }
      if (command !== 'proxy_localhost' || !String(args?.url).includes(':8188')) return invoke(command, args)
      const url = String(args.url)
      const combo = (v: string[]) => [v]
      const nodes: Record<string, unknown> = {
        CheckpointLoaderSimple: { input: { required: { ckpt_name: combo(Object.keys(sizes)) } } },
        KSampler: { input: { required: { sampler_name: combo(['euler']), scheduler: combo(['simple']) } } },
        CLIPTextEncode: { input: { required: {} } }, VAEDecode: { input: { required: {} } },
        SaveImage: { input: { required: {} } }, EmptyLatentImage: { input: { required: {} } },
      }
      if (url.includes('/system_stats')) {
        return Promise.resolve(JSON.stringify({
          system: { os: 'nt', ram_total: 32 * GIB, ram_free: freeGb * GIB, comfyui_version: '0.44.2' },
          devices: [{ name: 'cpu', type: 'cpu', index: null, vram_total: 32 * GIB, vram_free: freeGb * GIB }],
        }))
      }
      if (url.endsWith('/prompt') && args.method === 'POST') return Promise.resolve(JSON.stringify({ prompt_id: 'p1', number: 1, node_errors: {} }))
      if (/\/history\/p1/.test(url) && fail) {
        return Promise.resolve(JSON.stringify({ p1: { status: { status_str: 'error', completed: false, messages: [
          ['execution_start', { prompt_id: 'p1' }],
          ['execution_error', { prompt_id: 'p1', node_type: 'CheckpointLoaderSimple', exception_type: 'RuntimeError', exception_message: reported }],
        ] }, outputs: {} } }))
      }
      const one = /\/object_info\/([^/?]+)/.exec(url)
      if (one) return Promise.resolve(JSON.stringify(one[1] in nodes ? { [one[1]]: nodes[one[1]] } : {}))
      if (url.includes('/object_info')) return Promise.resolve(JSON.stringify(nodes))
      if (url.includes('/queue')) return Promise.resolve(JSON.stringify({ queue_running: [], queue_pending: [] }))
      return Promise.resolve('{}')
    }
  }, {
    theme, model: opts.model, freeGb: opts.freeGb, fail: opts.fail === true, reported: REPORTED, GIB,
    sizes: { [FLUX]: Math.round(23.8 * GIB), [SDXL]: Math.round(6.6 * GIB), [SD15]: 2132625894 } as Record<string, number>,
  })
  await page.route(/:8188\/view/, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(PNG, 'base64') }))
  await page.goto('/')
}

const shot = async (page: Page, name: string, theme: Theme) => {
  if (!SHOTS) return
  await page.waitForTimeout(700)
  await page.screenshot({ path: `${SHOTS}/${name}-${theme === 'light' ? 'hell' : 'dunkel'}.png` })
}

async function openImage(page: Page) {
  await page.getByRole('button', { name: /^Create$/ }).first().click()
  await page.getByRole('radio', { name: 'Image', exact: true }).click()
}

for (const theme of THEMES) {
  test.describe(`A85 CPU memory, LU ${theme === 'light' ? 'Light' : 'Dark'}`, () => {
    test(`a model larger than the PC: said before the run (${theme})`, async ({ page }) => {
      await boot(page, theme, { model: FLUX, freeGb: 24 })
      await openImage(page)
      await expect(page.getByText('ComfyUI is running on the CPU (it reports no graphics card).', { exact: false })).toBeVisible({ timeout: 20_000 })
      const line = page.getByTestId('cpu-fit-line')
      await expect(line).toHaveText('flux1-dev-fp16 needs about 52 GB of memory on the processor, more than the 32 GB this computer has, so the run would fail. Pick juggernautXL_v10 (6.6 GB), or render on a graphics card. A larger Windows page file lets it start, but very slowly.', { timeout: 20_000 })
      await shot(page, 'a85-1-zu-gross-vor-dem-lauf', theme)
    })

    test(`a model larger than what is free: tight (${theme})`, async ({ page }) => {
      await boot(page, theme, { model: SDXL, freeGb: 12 })
      await openImage(page)
      await expect(page.getByTestId('cpu-fit-line')).toHaveText('juggernautXL_v10 needs about 17 GB of memory on the processor, and 12 GB of 32 GB are free. LU unloads the chat model before the run. Close other programs too, or pick Realistic_Vision_V6.0_NV_B1_fp16 (2.0 GB).', { timeout: 20_000 })
      await shot(page, 'a85-2-knapp-vor-dem-lauf', theme)
    })

    test(`COUNTER-CHECK: a model that fits gets no line, the banner stays (${theme})`, async ({ page }) => {
      await boot(page, theme, { model: SD15, freeGb: 24 })
      await openImage(page)
      await expect(page.getByText('ComfyUI is running on the CPU (it reports no graphics card).', { exact: false })).toBeVisible({ timeout: 20_000 })
      await page.waitForTimeout(1500)
      await expect(page.getByTestId('cpu-fit-line')).toHaveCount(0)
      await shot(page, 'a85-3-passt-nur-cpu-hinweis', theme)
    })

    test(`the run fails in the allocator: words, never the allocator line (${theme})`, async ({ page }) => {
      // A checkpoint, so the stand-in ComfyUI's node list builds the run.
      await boot(page, theme, { model: SDXL, freeGb: 12, fail: true })
      await openImage(page)
      await expect(page.getByTestId('cpu-fit-line')).toBeVisible({ timeout: 20_000 })
      await page.getByRole('textbox').filter({ hasText: '' }).first().fill('a lighthouse at dusk')
      await page.getByRole('button', { name: /^Create$/ }).last().click()
      const error = page.getByText(/^Generation failed: ComfyUI runs this model on the processor/)
      await expect(error).toBeVisible({ timeout: 40_000 })
      await expect(error).toHaveText('Generation failed: ComfyUI runs this model on the processor, and the computer ran out of memory while it loaded the model. This model needs about 17 GB there, the computer has 32 GB. Pick Realistic_Vision_V6.0_NV_B1_fp16 (2.0 GB), or render on a graphics card. Letting Windows manage the page file also helps.')
      await expect(page.getByText(/alloc_cpu|DefaultCPUAllocator/)).toHaveCount(0)
      await shot(page, 'a85-4-fehler-in-worten', theme)
    })

    test(`Settings → Hardware: no render card, and what it means (${theme})`, async ({ page }) => {
      await boot(page, theme, { model: SD15, freeGb: 24 })
      await page.getByRole('banner').getByRole('button', { name: 'Settings' }).click()
      await page.getByRole('button', { name: 'Hardware (GPU picker)' }).click()
      const line = page.getByTestId('no-render-card')
      await expect(line).toHaveText('No graphics card LU can render on was found (only Intel(R) UHD Graphics 770, which shares the system memory). Create runs images and video on the processor: many times slower, and each model has to fit into system memory, where it takes about twice its file size. Local 3D needs a graphics card.', { timeout: 20_000 })
      await line.scrollIntoViewIfNeeded()
      await shot(page, 'a85-5-hardware-keine-karte', theme)
    })
  })
}
