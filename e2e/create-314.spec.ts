import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { gradientPng } from './support/png'
import { appModules, type AppWindow } from './support/ui'

/**
 * 3.1.4, Create and ComfyUI, on a Windows desktop with a stand-in ComfyUI:
 *
 *   W71  a picture from the clipboard goes into Create with Ctrl+V
 *   W75  the Video tab names a model that runs under Animate only
 *   A82  a CivitAI download that does not start says why on the hit
 *   W66  folders left out of the gallery restore, in Settings and the dialog
 *
 * Every state in LU Light and LU Dark. LU_SHOTS=<folder> writes the
 * screenshots there.
 */

const SHOTS = process.env.LU_SHOTS
const PNG = gradientPng(768, 512).toString('base64')
const I2V_HIGH = 'wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors'
const I2V_LOW = 'wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors'
const SDXL = 'juggernautXL_v10.safetensors'
const THEMES = ['light', 'dark'] as const
type Theme = typeof THEMES[number]

async function boot(page: Page, theme: Theme, opts: { unets?: string[]; skip?: string[] } = {}) {
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.addInitScript(({ theme, skip, sdxl, png }) => {
    localStorage.setItem('chat-settings', JSON.stringify({ state: { settings: { onboardingDone: true, appMode: 'local', theme, galleryRestoreSkip: skip }, _version: 10 }, version: 10 }))
    if (!localStorage.getItem('create-store')) {
      localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', imageModel: sdxl }, version: 2 }))
    }
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a: Record<string, unknown> & { url?: string; method?: string }) => Promise<unknown> } }
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    bridge.invoke = (command, args) => {
      if (command === 'sniff_model_files') {
        const files = (args.files ?? []) as Array<{ folder: string; name: string }>
        return Promise.resolve(files.map((f) => ({ ...f, arch: /^h3_/.test(f.name) ? 'minimaxh3' : null })))
      }
      if (command === 'comfy_upload_image') return Promise.resolve(JSON.stringify({ name: 'pasted.png', subfolder: '', type: 'input' }))
      if (command === 'scan_comfy_output') {
        return Promise.resolve({
          reachable: true, folder: 'C:/ComfyUI/output', truncated: false,
          files: [
            { filename: 'castle.png', subfolder: '', kind: 'image', modifiedMs: 1_764_000_000_000, bytes: 10 },
            { filename: 'clip.mp4', subfolder: 'video', kind: 'video', modifiedMs: 1_764_000_100_000, bytes: 10 },
          ],
        })
      }
      if (command === 'fetch_external' && String(args?.url).includes('/api/v1/models?')) {
        const hit = (id: number, name: string, file: string, sizeKB: number) => ({
          id, name, stats: {}, type: 'Checkpoint',
          modelVersions: [{ downloadUrl: `https://civitai.com/api/download/models/${id}`, files: [{ name: file, sizeKB }] }],
        })
        return Promise.resolve(JSON.stringify({ items: [
          hit(301, 'MiniMax H3 NSFW', 'minimaxH3NSFW_v10Int8.safetensors', 19_000_000),
          hit(302, 'Wan 2.2 Rapid AIO', 'wan22RapidAIO_v10.safetensors', 14_000_000),
        ] }))
      }
      if (command === 'check_model_sizes') return Promise.resolve([])
      if (command !== 'proxy_localhost' || !String(args?.url).includes(':8188')) return invoke(command, args)
      const url = String(args.url)
      const combo = (v: string[]) => [v]
      const nodes: Record<string, unknown> = {
        UNETLoader: { input: { required: { unet_name: combo((window as unknown as { __UNETS__: string[] }).__UNETS__), weight_dtype: combo(['default']) } } },
        CheckpointLoaderSimple: { input: { required: { ckpt_name: combo([sdxl]) } } },
        CLIPLoader: { input: { required: { clip_name: combo(['umt5_xxl_fp8_e4m3fn_scaled.safetensors']), type: combo(['wan']), device: combo(['default']) } } },
        VAELoader: { input: { required: { vae_name: combo(['wan_2.1_vae.safetensors']) } } },
        WanImageToVideo: { input: { required: {} } }, WanFirstLastFrameToVideo: { input: { required: {} } },
        KSampler: { input: { required: { sampler_name: combo(['euler']), scheduler: combo(['simple']) } } },
        LoraLoader: { input: { required: { lora_name: combo(['film_grain.safetensors', 'motion_blur.safetensors']) } } },
        LoraLoaderModelOnly: { input: { required: { lora_name: combo(['film_grain.safetensors', 'motion_blur.safetensors']) } } },
        CLIPTextEncode: { input: { required: {} } }, VAEDecode: { input: { required: {} } }, LoadImage: { input: { required: { image: combo(['example.png', 'portrait.jpg']) } } },
        SaveImage: { input: { required: {} } }, EmptyLatentImage: { input: { required: {} } }, VHS_VideoCombine: { input: { required: {} } },
      }
      if (url.includes('/system_stats')) return Promise.resolve(JSON.stringify({ devices: [{ name: 'RTX 4090', type: 'cuda', vram_total: 24 * 1024 ** 3 }] }))
      const one = /\/object_info\/([^/?]+)/.exec(url)
      if (one) return Promise.resolve(JSON.stringify(one[1] in nodes ? { [one[1]]: nodes[one[1]] } : {}))
      if (url.includes('/object_info')) return Promise.resolve(JSON.stringify(nodes))
      if (url.includes('/queue')) return Promise.resolve(JSON.stringify({ queue_running: [], queue_pending: [] }))
      return Promise.resolve('{}')
    }
    void png
  }, { theme, skip: opts.skip ?? [], sdxl: SDXL, png: PNG })
  await page.addInitScript((unets) => { (window as unknown as { __UNETS__: string[] }).__UNETS__ = unets }, opts.unets ?? [])
  await page.route(/:8188\/view/, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(PNG, 'base64') }))
  await page.goto('/')
}

const shot = async (page: Page, name: string, theme: Theme) => {
  if (!SHOTS) return
  await page.waitForTimeout(700)
  await page.screenshot({ path: `${SHOTS}/${name}-${theme === 'light' ? 'hell' : 'dunkel'}.png` })
}

async function openCreate(page: Page, tab: string) {
  await page.getByRole('button', { name: /^Create$/ }).first().click()
  await page.getByRole('radio', { name: tab, exact: true }).click()
}

/** Ctrl+V with a picture on the clipboard, as the WebView hands it over. */
const pastePicture = (page: Page) => page.evaluate((png) => {
  const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0))
  const data = new DataTransfer()
  data.items.add(new File([bytes], 'screenshot.png', { type: 'image/png' }))
  document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
}, PNG)

for (const theme of THEMES) {
  test.describe(`3.1.4 Create, LU ${theme === 'light' ? 'Light' : 'Dark'}`, () => {
    test(`W71: Ctrl+V puts a screenshot on the Animate stage (${theme})`, async ({ page }) => {
      await boot(page, theme, { unets: [I2V_HIGH, I2V_LOW] })
      await openCreate(page, 'Animate Image')
      await expect(page.getByText(/or click to browse, or paste with Ctrl\+V/)).toBeVisible({ timeout: 20_000 })
      await shot(page, 'w71-1-leer-mit-hinweis', theme)
      await pastePicture(page)
      await expect(page.getByRole('img', { name: 'source' }).first()).toBeVisible({ timeout: 15_000 })
      await shot(page, 'w71-2-eingefuegt', theme)
    })

    test(`W75: the Video tab names the I2V model and opens Animate (${theme})`, async ({ page }) => {
      await boot(page, theme, { unets: [I2V_HIGH, I2V_LOW] })
      await openCreate(page, 'Video')
      const hint = page.getByTestId('video-model-under-animate')
      await expect(hint).toBeVisible({ timeout: 20_000 })
      await expect(hint).toContainText('make a video from a picture, so they are under Animate.')
      await shot(page, 'w75-1-video-reiter', theme)
      await hint.getByRole('button', { name: 'Open Animate' }).click()
      await expect(page.getByRole('radio', { name: /^Animate/ }).first()).toHaveAttribute('aria-checked', 'true')
      await shot(page, 'w75-2-animate-offen', theme)
    })

    test(`W58: an H3 repack under its own name gets the LoRA stack in Animate (${theme})`, async ({ page }) => {
      await boot(page, theme, { unets: ['h3_nsfw_v2_int8.safetensors'] })
      await openCreate(page, 'Animate Image')
      await page.getByRole('button', { name: 'Advanced settings' }).click()
      const drawer = page.locator('aside').filter({ hasText: 'Advanced settings' })
      const expert = drawer.getByRole('button', { name: 'Expert', exact: true })
      await expert.waitFor({ timeout: 15_000 })
      if (!(await drawer.getByText(/^LoRA stack/).isVisible())) await expert.click()
      await expect(drawer.getByText(/^LoRA stack/)).toBeVisible({ timeout: 15_000 })
      await drawer.getByRole('button', { name: /film_grain/ }).first().click()
      await drawer.getByText(/^LoRA stack/).scrollIntoViewIfNeeded()
      await shot(page, 'w58-lora-stapel-bei-h3-ableger', theme)
    })

    test(`W74: an own Animate workflow takes Picture 2, its image input has Browse (${theme})`, async ({ page }) => {
      await boot(page, theme, { unets: [I2V_HIGH, I2V_LOW] })
      await openCreate(page, 'Animate Image')
      await appModules(page, ['/src/stores/workflowStore.ts', '/src/api/workflows.ts', '/src/stores/createStore.ts'])
      await page.evaluate(({ model, png }) => {
        const app = (window as unknown as AppWindow).__APP__
        const graph = {
          '1': { class_type: 'LoadImage', inputs: { image: 'example.png' }, _meta: { title: 'Start picture' } },
          '2': { class_type: 'LoadImage', inputs: { image: 'portrait.jpg' }, _meta: { title: 'Face' } },
          '3': { class_type: 'CLIPTextEncode', inputs: { text: 'she turns', clip: ['9', 1] } },
          '4': { class_type: 'VHS_VideoCombine', inputs: { images: ['8', 0], frame_rate: 16 } },
        }
        const parameterMap = app['/src/api/workflows.ts'].autoDetectParameterMap(graph)
        app['/src/stores/workflowStore.ts'].useWorkflowStore.setState({
          installedWorkflows: [{ id: 'wf-face', name: 'Animate with a face', description: '', source: 'manual', modelTypes: ['wan'], mode: 'video', workflow: graph, parameterMap, installedAt: 1 }],
          modelNameAssignments: { [model]: 'wf-face' }, paramOverrides: {},
        })
        app['/src/stores/createStore.ts'].useCreateStore.setState({ source: { filename: 'start.png', url: `data:image/png;base64,${png}`, width: 768, height: 512 }, sourceSetAt: Date.now() })
      }, { model: I2V_HIGH, png: PNG })
      await expect(page.getByText(/Picture 2|reference/i).first()).toBeVisible({ timeout: 15_000 })
      await shot(page, 'w74-1-animate-bild-2-frei', theme)
      await page.getByRole('button', { name: 'Advanced settings' }).click()
      const drawer = page.locator('aside').filter({ hasText: 'Advanced settings' })
      await drawer.getByRole('button', { name: /Face/ }).first().click()
      const row = drawer.getByTestId('wf-param-2-image')
      await expect(row.getByRole('button', { name: 'Browse…' })).toBeVisible({ timeout: 15_000 })
      await row.scrollIntoViewIfNeeded()
      await shot(page, 'w74-2-browse-am-bildeingang', theme)
    })

    test(`W58: an off-grid size and length say what runs (${theme})`, async ({ page }) => {
      await boot(page, theme, { unets: [I2V_HIGH, I2V_LOW] })
      await openCreate(page, 'Animate Image')
      await page.getByRole('button', { name: 'Advanced settings' }).click()
      const drawer = page.locator('aside').filter({ hasText: 'Advanced settings' })
      await expect(drawer.getByTestId('video-grid-line')).toHaveCount(0)
      await shot(page, 'w58-raster-1-auf-dem-raster', theme)
      await appModules(page, ['/src/stores/createStore.ts'])
      await page.evaluate(() => {
        const s = (window as unknown as AppWindow).__APP__['/src/stores/createStore.ts'].useCreateStore
        s.setState({ width: 840, height: 470, frames: 82 })
      })
      const line = drawer.getByTestId('video-grid-line')
      await expect(line).toHaveText('Runs at 848×464 px and 81 frames. ComfyUI takes Wan in steps of 16 px and 4 frames.')
      await line.scrollIntoViewIfNeeded()
      await shot(page, 'w58-raster-2-gerundet-mit-hinweis', theme)
    })

    test(`A82: a refused CivitAI download says why on the hit (${theme})`, async ({ page }) => {
      await boot(page, theme)
      await page.getByRole('button', { name: 'Models', exact: true }).click()
      await page.getByRole('button', { name: /^Image \d/ }).first().click()
      const field = page.getByRole('textbox', { name: /^Search CivitAI/ }).first()
      await expect(field).toBeVisible({ timeout: 15_000 })
      await field.fill('h3')
      await page.getByRole('button', { name: 'Search CivitAI' }).first().click()
      const h3 = page.getByTestId('civitai-hit').filter({ hasText: 'MiniMax H3 NSFW' })
      await expect(h3).toBeVisible({ timeout: 15_000 })
      await shot(page, 'a82-1-treffer', theme)
      await h3.getByRole('button', { name: 'Download' }).click()
      await expect(h3.getByRole('alert')).toContainText('no longer offers MiniMax H3 for download because of its license')
      await shot(page, 'a82-2-abgelehnt-mit-grund', theme)
    })

    test(`W66: folders left out of the gallery restore (${theme})`, async ({ page }) => {
      await boot(page, theme)
      await page.getByRole('button', { name: 'Settings' }).first().click()
      await page.getByRole('button', { name: 'AI Backends' }).first().click()
      const section = page.getByRole('button', { name: /ComfyUI \(Image & Video\)/ }).first()
      await section.click()
      const setting = page.getByTestId('gallery-restore-skip')
      await setting.scrollIntoViewIfNeeded()
      await expect(setting).toBeVisible({ timeout: 15_000 })
      await shot(page, 'w66-1-einstellung-leer', theme)
      const field = setting.getByRole('textbox', { name: 'Folder to leave out of the gallery restore' })
      await field.fill('my_workflows')
      await field.press('Enter')
      await field.fill('tests\\old')
      await setting.getByRole('button', { name: 'Leave out' }).click()
      await expect(setting.getByText('tests/old')).toBeVisible()
      await setting.scrollIntoViewIfNeeded()
      await shot(page, 'w66-2-einstellung-zwei-ordner', theme)

      await openCreate(page, 'Image')
      await page.getByRole('button', { name: 'Open the gallery' }).click()
      await page.getByRole('button', { name: 'Restore from the output folder' }).click()
      const dialog = page.getByTestId('gallery-restore')
      await expect(dialog.getByTestId('gallery-restore-leaves-out')).toHaveText('Leaves out my_workflows, tests/old. Change this in Settings, ComfyUI.')
      await shot(page, 'w66-3-dialog-vorher', theme)
      await dialog.getByRole('button', { name: 'Look now' }).click()
      await expect(dialog.getByRole('status')).toContainText('Found 2 files')
      await shot(page, 'w66-4-dialog-nachher', theme)
    })
  })
}
