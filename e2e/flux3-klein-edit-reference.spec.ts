import { test, expect, type Page } from '@playwright/test'
import { writeFileSync } from 'fs'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { gradientPng } from './support/png'

/**
 * Follow-up to GH #359: an edit with FLUX.3 Image Klein changed the whole
 * picture, because the graph re-noised the source. From the picture that is
 * dropped into Edit to the graph that is posted, on a stand-in ComfyUI. The
 * expected graph is the one of ComfyUI's own templates
 * image_flux3_klein_distilled_image_edit and image_flux3_klein_image_edit.
 *
 * LU_SHOTS=<folder> writes the screenshots and the posted graphs there.
 */

const DISTILLED = 'flux3-image-klein-int8-convrot.safetensors'
const BASE = 'flux3-image-klein-base-int8-convrot.safetensors'
const SHOTS = process.env.LU_SHOTS
const PNG = gradientPng(1024, 768)

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>

async function boot(page: Page, model: string) {
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.addInitScript(([model, files]) => {
    const w = window as unknown as { __PROMPTS__: string[]; __TAURI_INTERNALS__: { invoke: (c: string, a: { url?: string; method?: string; body?: string; files?: { folder: string; name: string }[] }) => Promise<unknown> } }
    if (!localStorage.getItem('create-store')) {
      localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', imageModel: model }, version: 2 }))
    }
    w.__PROMPTS__ = []
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    const any = { input: { required: {} } }
    const nodes: Record<string, unknown> = {
      UNETLoader: { input: { required: { unet_name: [[...files]] } } },
      CLIPLoader: { input: { required: { clip_name: [['qwen3vl_4b_int8_convrot.safetensors']], type: [['flux2', 'flux3']] } } },
      VAELoader: { input: { required: { vae_name: [['flux2-vae.safetensors']] } } },
      KSampler: { input: { required: { sampler_name: [['euler']], scheduler: [['simple']] } } },
      CLIPTextEncode: any, EmptyFlux2LatentImage: any, EmptyLatentImage: any, VAEDecode: any, SaveImage: any,
      LoadImage: any, LoadImageMask: any, VAEEncode: any, VAEEncodeForInpaint: any, InpaintModelConditioning: any, ReferenceMultiLatent: any,
    }
    bridge.invoke = (command, args) => {
      if (command === 'sniff_model_files') {
        return Promise.resolve((args.files ?? []).map((f) => ({ ...f, arch: 'flux3', hasTextEncoder: false, hasVae: false })))
      }
      if (command === 'comfy_upload_image') return Promise.resolve(JSON.stringify({ name: 'bike.png', subfolder: '', type: 'input' }))
      if (command !== 'proxy_localhost' || !args?.url?.includes(':8188')) return invoke(command, args)
      const url = args.url
      if (url.includes('/system_stats')) return Promise.resolve(JSON.stringify({ devices: [{ name: 'RTX 4090', type: 'cuda', vram_total: 24 * 1024 ** 3 }] }))
      if (url.endsWith('/prompt') && args.method === 'POST') {
        w.__PROMPTS__.push(String(args.body))
        return Promise.resolve(JSON.stringify({ prompt_id: `p${w.__PROMPTS__.length}`, number: 1, node_errors: {} }))
      }
      const hist = /\/history\/(p\d+)/.exec(url)
      if (hist) {
        const images = [{ filename: `flux3_${hist[1]}.png`, subfolder: '', type: 'output' }]
        return Promise.resolve(JSON.stringify({ [hist[1]]: { status: { status_str: 'success', completed: true, messages: [] }, outputs: { '9': { images } } } }))
      }
      if (url.includes('/queue')) return Promise.resolve(JSON.stringify({ queue_running: [], queue_pending: [] }))
      const one = /\/object_info\/([^/?]+)/.exec(url)
      if (one) return Promise.resolve(JSON.stringify(one[1] in nodes ? { [one[1]]: nodes[one[1]] } : {}))
      if (url.includes('/object_info')) return Promise.resolve(JSON.stringify(nodes))
      return Promise.resolve('{}')
    }
  }, [model, [DISTILLED, BASE]] as const)
  await page.route(/:8188\/view/, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }))
}

const posted = (page: Page) => page.evaluate(() => (window as unknown as { __PROMPTS__: string[] }).__PROMPTS__.map((p) => (JSON.parse(p) as { prompt: Graph }).prompt))
const at = (g: Graph, link: unknown) => g[(link as [string, number])[0]]

for (const run of [
  { name: 'distilled', model: DISTILLED, steps: 16, cfg: 1 },
  { name: 'base', model: BASE, steps: 50, cfg: 3.5 },
]) {
  test(`FLUX.3 edit (${run.name}): Create posts the source as a reference`, async ({ page }) => {
    await boot(page, run.model)
    await page.goto('/')
    await page.getByRole('button', { name: /^Create$/ }).click()
    await page.getByRole('radio', { name: 'Edit / Image to Image' }).click()
    await expect(page.locator('button[aria-haspopup="listbox"]').first()).toContainText(/klein/i, { timeout: 20_000 })
    await page.locator('input[type="file"][accept*="image"]').first().setInputFiles({ name: 'bike.png', mimeType: 'image/png', buffer: PNG })
    await page.locator('textarea').first().fill('make the bicycle blue')
    const create = page.getByRole('button', { name: /^Create$/ }).last()
    await expect(create).toBeEnabled()
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/edit-${run.name}.png` })
    // The graph reads no strength, so no slider offers one.
    await expect.soft(page.getByText('Edit strength')).toHaveCount(0)
    await create.click()
    await expect.poll(async () => (await posted(page)).length, { timeout: 20_000 }).toBe(1)
    const g = (await posted(page))[0]
    if (SHOTS) writeFileSync(`${SHOTS}/graph-${run.name}.json`, JSON.stringify(g, null, 2))

    expect(Object.values(g).map((n) => n.class_type).sort()).toEqual(
      ['CLIPLoader', 'CLIPTextEncode', 'CLIPTextEncode', 'KSampler', 'LoadImage', 'ReferenceMultiLatent', 'SaveImage', 'UNETLoader', 'VAEDecode', 'VAELoader'])
    const [refId, ref] = Object.entries(g).find(([, n]) => n.class_type === 'ReferenceMultiLatent')!
    const sampler = Object.values(g).find((n) => n.class_type === 'KSampler')!
    expect(sampler.inputs).toMatchObject({
      positive: [refId, 0], negative: [refId, 1], latent_image: [refId, 2],
      denoise: 1, steps: run.steps, cfg: run.cfg, sampler_name: 'euler', scheduler: 'simple',
    })
    expect(ref.inputs).toMatchObject({ resolution: 'resize', 'resolution.megapixels': 1 })
    expect(at(g, ref.inputs['images.image0']).inputs.image).toBe('bike.png')
    expect(at(g, ref.inputs.positive).inputs.text).toBe('make the bicycle blue')
    expect(at(g, ref.inputs.vae).inputs.vae_name).toBe('flux2-vae.safetensors')
  })
}
