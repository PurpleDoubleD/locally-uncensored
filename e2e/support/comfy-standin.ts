import type { Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME, type TauriMockOptions } from './tauri-mock'
import { seedOnboardingDone } from './cloud-mock'
import { gradientPng } from './png'

/**
 * The app on Windows with a stand-in ComfyUI (its lists, /prompt, /history,
 * /view) and Create set to a picked model at 1440 x 2560. Every graph it is
 * sent stands in `window.__GRAPHS__`, so a spec counts real renders.
 */
export async function bootWithComfy(page: Page, agentTurns: TauriMockOptions['agentTurns'], more: Partial<TauriMockOptions> = {}) {
  const png = gradientPng(144, 256)
  const opts: TauriMockOptions = {
    assistantReply: 'unused', modelName: DEFAULT_MODEL_NAME, platform: 'windows', replyChunkDelayMs: 5,
    agentTurns, ...more,
  }
  await page.addInitScript(tauriMockInit, opts)
  await page.addInitScript(() => {
    const w = window as unknown as {
      __TAURI_INTERNALS__: { invoke: (c: string, a: { url?: string; method?: string; body?: string }) => Promise<unknown> }
      __GRAPHS__: unknown[]
    }
    w.__GRAPHS__ = []
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    const one = (v: string[]) => [v]
    const nodes: Record<string, unknown> = {
      CheckpointLoaderSimple: { input: { required: { ckpt_name: one(['aOldest_sdxl.safetensors', 'picked_sdxl.safetensors']) } }, output: ['MODEL', 'CLIP', 'VAE'] },
      LoraLoader: { input: { required: { lora_name: one(['watercolor_v2.safetensors']) } }, output: ['MODEL', 'CLIP'] },
      CLIPTextEncode: { input: { required: {} }, output: ['CONDITIONING'] },
      EmptyLatentImage: { input: { required: {} }, output: ['LATENT'] },
      KSampler: { input: { required: { sampler_name: one(['euler', 'dpmpp_2m']), scheduler: one(['simple', 'karras']) } }, output: ['LATENT'] },
      VAEDecode: { input: { required: {} }, output: ['IMAGE'] },
      SaveImage: { input: { required: {} }, output: [] },
    }
    const json = (v: unknown) => Promise.resolve(JSON.stringify(v))
    bridge.invoke = (command, args) => {
      if (command === 'sniff_model_files') return Promise.resolve([])
      if (command === 'comfyui_status') return Promise.resolve({ running: true, starting: false, found: true })
      if (command !== 'proxy_localhost' || !args?.url?.includes(':8188')) return invoke(command, args)
      const url = args.url
      const node = /\/object_info\/([^/?]+)/.exec(url)?.[1]
      if (node) return json(node in nodes ? { [node]: nodes[node] } : {})
      if (url.includes('/object_info')) return json(nodes)
      if (url.endsWith('/prompt') && args.method === 'POST') {
        w.__GRAPHS__.push(JSON.parse(args.body ?? '{}').prompt)
        return json({ prompt_id: 'p1', number: 1, node_errors: {} })
      }
      if (url.includes('/history/')) {
        return json({ p1: { status: { completed: true, status_str: 'success', messages: [] }, outputs: { 9: { images: [{ filename: 'LU_00001_.png', subfolder: '', type: 'output' }] } } } })
      }
      if (url.includes('/queue')) return json({ queue_running: [], queue_pending: [] })
      return json({})
    }
  })
  await page.route(/:8188\/view/, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: png }))
  await page.addInitScript(() => {
    if (localStorage.getItem('create-store')) return
    localStorage.setItem('create-store', JSON.stringify({ version: 2, state: {
      mode: 'image', imageModel: 'picked_sdxl.safetensors', imageModelType: 'sdxl', width: 1440, height: 2560,
      steps: 22, cfgScale: 6, sampler: 'euler', scheduler: 'simple', gallery: [],
    } }))
  })
  await seedOnboardingDone(page)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/')
}
