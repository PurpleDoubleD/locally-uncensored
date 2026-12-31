import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_MODEL_NAME, type TauriMockOptions } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { gradientPng } from './support/png'
import { openNewChat } from './support/ui'

/**
 * A picture asked for in the chat, from the sentence to the gallery (A201,
 * A204, A205, reported on 3.1.9). Create stands on a picked model at
 * 1440 x 2560. The chat model sends the call broken, the way Qwen3-4B did:
 * the LoRA as the model, its strength one level down, a garbled key.
 *
 * What must hold: the approval says what will be made, ComfyUI gets the
 * model and the size of Create and the LoRA and steps of the user, the
 * picture stands in the chat and in the gallery, after a restart too.
 *
 * ComfyUI is a stand-in (its lists, /prompt, /history, /view).
 */

const ASK = 'Make an image of a red lighthouse with the LoRA "watercolor_v2.safetensors" at strength 0.8 and 30 steps.'
const BROKEN = {
  name: 'image_generate',
  args: { prompt: 'a red lighthouse', model: 'watercolor_v2.safetensors', character: 'none', settings: { strength: 0.8, 'steps}: 30}[': 30 } },
}

async function boot(page: Page, agentTurns: TauriMockOptions['agentTurns'] = [{ toolCalls: [BROKEN] }, { text: 'Your lighthouse is ready.' }]) {
  const png = gradientPng(144, 256)
  const opts: TauriMockOptions = {
    assistantReply: 'unused', modelName: DEFAULT_MODEL_NAME, platform: 'windows', replyChunkDelayMs: 5,
    agentTurns,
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

test('a broken call becomes the picture the user asked for, at the model and size of Create, and is in the gallery', async ({ page }) => {
  await boot(page)
  await openNewChat(page)
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  await composer.fill(ASK)
  await composer.press('Enter')

  const plan = 'picked_sdxl · 1440 × 2560 · 30 steps · LoRA watercolor_v2 0.8'
  await expect(page.getByTestId('approval-plan')).toHaveText(plan, { timeout: 30_000 })
  await page.waitForTimeout(process.env.LU_SHOT ? 800 : 0)
  if (process.env.LU_SHOT) await page.screenshot({ path: `${process.env.LU_SHOT}/chat-create-freigabe.png` })
  await page.getByRole('button', { name: 'Approve' }).first().click()
  await expect(page.getByText('Your lighthouse is ready.')).toBeVisible({ timeout: 45_000 })
  if (process.env.LU_SHOT) await page.screenshot({ path: `${process.env.LU_SHOT}/chat-create-bild.png` })

  const graph = await page.evaluate(() => (window as unknown as { __GRAPHS__: Record<string, { class_type: string; inputs: Record<string, unknown> }>[] }).__GRAPHS__.at(-1)!)
  const of = (type: string) => Object.values(graph).find((n) => n.class_type === type)?.inputs
  expect(of('CheckpointLoaderSimple')?.ckpt_name).toBe('picked_sdxl.safetensors')
  expect(of('EmptyLatentImage')).toMatchObject({ width: 1440, height: 2560 })
  expect(of('LoraLoader')).toMatchObject({ lora_name: 'watercolor_v2.safetensors', strength_model: 0.8 })
  expect(of('KSampler')).toMatchObject({ steps: 30, cfg: 6, sampler_name: 'euler' })

  // On Create's shelf, and still there after a restart.
  const shelf = () => page.evaluate(() => JSON.parse(localStorage.getItem('create-store') ?? '{}').state?.gallery ?? [])
  await expect.poll(shelf).toMatchObject([{ filename: 'LU_00001_.png', prompt: 'a red lighthouse', steps: 30, width: 1440, height: 2560 }])
  await page.reload()
  await expect(page.locator('textarea').first()).toBeVisible({ timeout: 20_000 })
  expect(await shelf()).toHaveLength(1)
})

/**
 * The other half of the report: "decline twice, then it works". A call as
 * Qwen3.8 27B sends it, declined twice, then approved. The approval must name
 * the same picture each time, nothing may render before the yes, and the
 * identical call must still run after two declines.
 */
test('declined twice, then approved: the same right picture each time, and one render', async ({ page }) => {
  const call = { name: 'image_generate', args: { prompt: 'a red lighthouse', negativePrompt: 'blurry, deformed', lora: 'watercolor_v2.safetensors', loraStrength: 0.8, steps: 30 } }
  await boot(page, [{ toolCalls: [call] }, { text: 'What should I change?' }, { toolCalls: [call] }, { text: 'Tell me what to change.' }, { toolCalls: [call] }, { text: 'Here it is.' }])
  await openNewChat(page)
  const composer = page.locator('textarea').first()
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  const graphs = () => page.evaluate(() => (window as unknown as { __GRAPHS__: unknown[] }).__GRAPHS__.length)
  const plan = page.getByTestId('approval-plan')

  // Two different words: the field drops the same message sent again
  // within 700 ms (a double Enter), and the stand-in model answers at once.
  for (const [say, answer] of [[ASK, 'What should I change?'], ['Try again.', 'Tell me what to change.'], ['And again.', 'Here it is.']]) {
    await composer.fill(say)
    await composer.press('Enter')
    await expect(plan).toHaveText('picked_sdxl · 1440 × 2560 · 30 steps · LoRA watercolor_v2 0.8', { timeout: 30_000 })
    expect(await graphs()).toBe(0)
    await page.getByRole('button', { name: answer === 'Here it is.' ? 'Approve' : 'Reject' }).first().click()
    await expect(page.getByText(answer)).toBeVisible({ timeout: 45_000 })
    await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0, { timeout: 20_000 })
  }
  expect(await graphs()).toBe(1)
})
