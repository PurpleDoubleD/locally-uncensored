import { test, expect, type Page } from '@playwright/test'
import { writeFileSync } from 'fs'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { gradientPng } from './support/png'

/**
 * GH #359: FLUX.3 Image Klein ran the FLUX.1 graph (T5 + CLIP-L, ae VAE) and
 * ComfyUI stopped at the KSampler with "mat1 and mat2 shapes cannot be
 * multiplied (256x4096 and 20480x3072)". From the model picker to the graph
 * that is posted, on a stand-in ComfyUI that holds the files of FLUX.1 and
 * FLUX.3 side by side: the wrong pair is there to be taken.
 *
 * The expected numbers are those of ComfyUI's own templates
 * image_flux3_klein_distilled_t2i and image_flux3_klein_t2i.
 *
 * LU_SHOTS=<folder> writes the screenshots and the posted graphs there.
 */

const DISTILLED = 'flux3-image-klein-int8-convrot.safetensors'
const BASE = 'flux3-image-klein-base-int8-convrot.safetensors'
/** A finetune whose name does not say FLUX.3; its header does. */
const RENAMED = 'kleinRealism_v1.safetensors'
const SHOTS = process.env.LU_SHOTS
const PNG = gradientPng(1024, 1024).toString('base64')

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>

async function boot(page: Page, model: string) {
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.addInitScript(([model, renamed, files]) => {
    const w = window as unknown as { __PROMPTS__: string[]; __TAURI_INTERNALS__: { invoke: (c: string, a: { url?: string; method?: string; body?: string; files?: { folder: string; name: string }[] }) => Promise<unknown> } }
    if (!localStorage.getItem('create-store')) {
      localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', imageModel: model }, version: 2 }))
    }
    w.__PROMPTS__ = []
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    const combo = (v: string[]) => [v]
    const clips = ['clip_l.safetensors', 'qwen3vl_4b_int8_convrot.safetensors', 'qwen3vl_8b_int8_convrot.safetensors', 'qwen_3_4b.safetensors', 't5xxl_fp8_e4m3fn.safetensors']
    const types = ['flux', 'flux2', 'flux3', 'krea2', 'qwen_image']
    const any = { input: { required: {} } }
    const nodes: Record<string, unknown> = {
      UNETLoader: { input: { required: { unet_name: combo([...files]) } } },
      CLIPLoader: { input: { required: { clip_name: combo(clips), type: combo(types) } } },
      DualCLIPLoader: { input: { required: { clip_name1: combo(clips), clip_name2: combo(clips), type: combo(types) } } },
      VAELoader: { input: { required: { vae_name: combo(['ae.safetensors', 'flux2-vae.safetensors']) } } },
      KSampler: { input: { required: { sampler_name: combo(['euler']), scheduler: combo(['simple']) } } },
      CLIPTextEncode: any, EmptyFlux2LatentImage: any, EmptySD3LatentImage: any, EmptyLatentImage: any, VAEDecode: any, SaveImage: any,
    }
    bridge.invoke = (command, args) => {
      if (command === 'sniff_model_files') {
        return Promise.resolve((args.files ?? []).map((f) => ({ ...f, arch: f.name === renamed ? 'flux3' : null, hasTextEncoder: false, hasVae: false })))
      }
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
  }, [model, RENAMED, [DISTILLED, BASE, RENAMED, 'flux1-dev.safetensors'] as string[]] as const)
  await page.route(/:8188\/view/, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(PNG, 'base64') }))
}

const posted = (page: Page) => page.evaluate(() => (window as unknown as { __PROMPTS__: string[] }).__PROMPTS__.map((p) => (JSON.parse(p) as { prompt: Graph }).prompt))

/** The node a link points at. */
const at = (g: Graph, link: unknown) => g[(link as [string, number])[0]]

for (const run of [
  { name: 'distilled', model: DISTILLED, steps: 16, cfg: 1 },
  { name: 'base', model: BASE, steps: 50, cfg: 3.5 },
  { name: 'renamed', model: RENAMED, steps: 16, cfg: 1 },
]) {
  test(`#359: Create posts the FLUX.3 graph for the ${run.name} model`, async ({ page }) => {
    await boot(page, run.model)
    await page.goto('/')
    await page.getByRole('button', { name: /^Create$/ }).click()
    await page.getByRole('radio', { name: 'Image', exact: true }).click()
    await expect(page.locator('button[aria-haspopup="listbox"]').first()).toContainText(/klein/i, { timeout: 20_000 })
    await page.locator('textarea').first().fill('a red bicycle against a brick wall')
    await page.getByRole('button', { name: /^Create$/ }).last().click()
    await expect.poll(async () => (await posted(page)).length, { timeout: 20_000 }).toBe(1)
    const g = (await posted(page))[0]
    if (SHOTS) {
      writeFileSync(`${SHOTS}/graph-${run.name}.json`, JSON.stringify(g, null, 2))
      await page.waitForTimeout(1500)
      await page.screenshot({ path: `${SHOTS}/create-${run.name}.png` })
    }

    // Exactly the nodes of the official template, nothing on top.
    expect(Object.values(g).map((n) => n.class_type).sort()).toEqual(
      ['CLIPLoader', 'CLIPTextEncode', 'CLIPTextEncode', 'EmptyFlux2LatentImage', 'KSampler', 'SaveImage', 'UNETLoader', 'VAEDecode', 'VAELoader'])

    const save = Object.values(g).find((n) => n.class_type === 'SaveImage')!
    const decode = at(g, save.inputs.images)
    expect(at(g, decode.inputs.vae).inputs.vae_name).toBe('flux2-vae.safetensors')
    const sampler = at(g, decode.inputs.samples)
    expect(sampler.inputs).toMatchObject({ steps: run.steps, cfg: run.cfg, sampler_name: 'euler', scheduler: 'simple', denoise: 1 })
    expect(at(g, sampler.inputs.model).inputs).toMatchObject({ unet_name: run.model, weight_dtype: 'default' })
    expect(at(g, sampler.inputs.latent_image).class_type).toBe('EmptyFlux2LatentImage')
    expect(at(g, sampler.inputs.latent_image).inputs).toMatchObject({ width: 1024, height: 1024, batch_size: 1 })
    expect(at(g, sampler.inputs.positive).inputs.text).toBe('a red bicycle against a brick wall')
    expect(at(g, sampler.inputs.negative).inputs.text).toBe('')
    for (const side of ['positive', 'negative']) {
      expect(at(g, at(g, sampler.inputs[side]).inputs.clip).inputs).toMatchObject({ clip_name: 'qwen3vl_4b_int8_convrot.safetensors', type: 'flux3' })
    }
  })
}
