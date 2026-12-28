import { test, expect, type Page, type Locator } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'

/**
 * W46 (3.1.4): a long video made of scenes, in the real app, Tauri stubbed.
 *
 *   Settings  the Scenes control under Output: one scene, three scenes with
 *             their words, Length and "Made as" give way, the length in all.
 *   ComfyUI   (a stand-in on :8188) one graph per scene with its own words,
 *             every later one continuing the clip so far with grey padding
 *             (no ref_pad_image); the bars per scene, the whole clip and the
 *             time left while it runs; one clip in the gallery at the end.
 *             Without an image to video model it says what to install.
 *   Mac       every later scene starts from the last frame of the one
 *             before; the clips are joined (video_join_clips) into one.
 *             A model without a start image shows no Scenes.
 *
 * Renders are held by the spec and released one by one, so each state can
 * be looked at. LU_W46_SHOTS=<folder> receives screenshots, dark and light.
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIP = readFileSync(join(HERE, 'fixtures', 'scene-chain.webm'))
const SHOTS = process.env.LU_W46_SHOTS

const T2V_HIGH = 'Wan2.2-T2V-A14B-HighNoise-Q4_K_S.gguf'
const T2V_LOW = 'Wan2.2-T2V-A14B-LowNoise-Q4_K_S.gguf'
const I2V_HIGH = 'Wan2.2-I2V-A14B-HighNoise-Q4_K_S.gguf'
const I2V_LOW = 'Wan2.2-I2V-A14B-LowNoise-Q4_K_S.gguf'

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

async function expectClickable(loc: Locator) {
  await expect(loc).toBeVisible()
  const box = await loc.boundingBox()
  expect(box, 'on screen').not.toBeNull()
  const size = loc.page().viewportSize()!
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.y).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(size.width + 0.5)
  expect(box!.y + box!.height).toBeLessThanOrEqual(size.height + 0.5)
  const hit = await loc.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return !!top && (top === el || el.contains(top))
  })
  expect(hit, 'nothing covers it').toBe(true)
}

const createButton = (page: Page) => page.locator('[data-prompt-window]').getByRole('button', { name: /^Create/ })
const promptField = (page: Page) => page.locator('[data-prompt-window] textarea').first()
const drawer = (page: Page) => page.locator('aside').filter({ hasText: 'Advanced settings' })
const scenes = (page: Page) => drawer(page).getByTestId('video-scenes')
const sceneSlider = (page: Page) => scenes(page).getByText('Scenes', { exact: true }).locator('xpath=../following-sibling::div[1]//input[@type="range"]')

async function openDrawer(page: Page) {
  await page.getByRole('button', { name: 'Advanced settings' }).click()
  await expect(drawer(page).getByRole('button', { name: 'Output', exact: true })).toBeVisible({ timeout: 15_000 })
  // The drawer slides in; measure it once it stands.
  await expect.poll(async () => {
    const box = await drawer(page).boundingBox()
    return !!box && box.x + box.width <= page.viewportSize()!.width + 0.5
  }, { timeout: 5_000 }).toBe(true)
}

async function closeDrawer(page: Page) {
  await page.keyboard.press('Escape')
  await expect(drawer(page)).toHaveCount(0)
}

/** Three scenes: the prompt window is scene 1, two fields for the rest. */
async function fillScenes(page: Page) {
  await expectClickable(sceneSlider(page))
  await sceneSlider(page).fill('3')
  const fields = scenes(page).locator('textarea')
  await expect(fields).toHaveCount(2)
  await fields.nth(0).fill('the fox stops at the edge of a frozen lake')
  await fields.nth(1).fill('the fox walks out onto the ice as snow starts to fall')
  // Every scene has its own length; scene 2 is made short.
  for (const n of [1, 2, 3]) await expect(scenes(page).getByTestId(`video-scene-${n}`).getByText('Length', { exact: true })).toBeVisible()
  const length2 = scenes(page).getByTestId('video-scene-2').locator('input[type="range"]')
  await expectClickable(length2)
  await length2.fill('2')
  await expect(scenes(page).getByTestId('video-scene-2')).toContainText('2.0 s')
}

// ── ComfyUI ────────────────────────────────────────────────────────────────

async function openComfy(page: Page, opts: { models: string[] }) {
  await page.setViewportSize({ width: 1296, height: 900 })
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.addInitScript(({ models, clip }) => {
    const w = window as unknown as {
      fetch: typeof fetch
      __PROMPTS__: string[]; __RELEASED__: number; __UPLOADS__: string[]
      __TAURI_INTERNALS__: { invoke: (c: string, a: { url?: string; method?: string; body?: string; filename?: string; files?: Array<{ filename: string }> }) => Promise<unknown> }
    }
    if (!localStorage.getItem('create-store')) {
      localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', mode: 'video', videoModel: models[0], frames: 49, fps: 16 }, version: 2 }))
    }
    w.__PROMPTS__ = []
    w.__UPLOADS__ = []
    w.__RELEASED__ = 0
    // The test bridge refuses loopback fetches; the clip so far is read
    // from ComfyUI's /view, so that one answers here.
    const bytes = Uint8Array.from(atob(clip), (c) => c.charCodeAt(0))
    const pageFetch = w.fetch
    w.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (/:8188\/view\?/.test(url)) return Promise.resolve(new Response(bytes, { status: 200, headers: { 'content-type': 'video/webm' } }))
      return pageFetch(input, init)
    }
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    const combo = (v: string[]) => [v]
    const plain = [
      'CLIPLoader', 'VAELoader', 'CLIPTextEncode', 'ModelSamplingSD3', 'KSampler', 'KSamplerAdvanced', 'VAEDecode', 'VAEDecodeTiled',
      'CreateVideo', 'SaveVideo', 'LoadImage', 'ImageScale', 'ImageFromBatch', 'ImageBatch', 'BatchImagesNode', 'LoadVideo',
      'GetVideoComponents', 'EmptyHunyuanLatentVideo', 'Wan22ImageToVideoLatent', 'LoraLoaderModelOnly',
    ]
    const nodes: Record<string, unknown> = Object.fromEntries(plain.map((n) => [n, { input: { required: {} } }]))
    nodes.UNETLoader = { input: { required: { unet_name: combo([]), weight_dtype: combo(['default']) } } }
    nodes.UnetLoaderGGUF = { input: { required: { unet_name: combo(models) } } }
    nodes.CLIPLoader = { input: { required: { clip_name: combo(['umt5_xxl_fp8_e4m3fn_scaled.safetensors']), type: combo(['wan']), device: combo(['default']) } } }
    nodes.VAELoader = { input: { required: { vae_name: combo(['wan_2.1_vae.safetensors']) } } }
    nodes.KSampler = { input: { required: { sampler_name: combo(['euler']), scheduler: combo(['simple']) } } }
    // Fast mode (the default for the A14B pair) runs on lightx2v's LoRAs.
    const speed = ['t2v', 'i2v'].flatMap((k) => ['high', 'low'].map((h) => `wan2.2_${k}_A14b_${h}_noise_lora_rank64_lightx2v_4step_${k === 't2v' ? '1217' : '1022'}.safetensors`))
    nodes.LoraLoaderModelOnly = { input: { required: { lora_name: combo(speed) } } }
    nodes.LoraLoader = { input: { required: { lora_name: combo(speed) } } }
    nodes.WanImageToVideo = {
      input: {
        required: { positive: ['CONDITIONING'], negative: ['CONDITIONING'], vae: ['VAE'], width: ['INT'], height: ['INT'], length: ['INT'], batch_size: ['INT'] },
        optional: { start_image: ['IMAGE'], clip_vision_output: ['CLIP_VISION_OUTPUT'], ref_pad_image: ['IMAGE'] },
      },
      output: ['CONDITIONING', 'CONDITIONING', 'LATENT'],
    }
    bridge.invoke = (command, args) => {
      if (command === 'sniff_model_files') return Promise.resolve([])
      if (command === 'comfy_upload_image') { w.__UPLOADS__.push(String(args?.filename)); return Promise.resolve(JSON.stringify({ name: args?.filename, subfolder: '', type: 'input' })) }
      if (command === 'check_model_sizes') return Promise.resolve((args?.files ?? []).map((f) => ({ filename: f.filename, exists: true, complete: true })))
      if (command === 'video_color_settle') return Promise.reject(new Error('not in this test'))
      if (command !== 'proxy_localhost' || !args?.url?.includes(':8188')) return invoke(command, args)
      const url = args.url
      if (url.includes('/system_stats')) return Promise.resolve(JSON.stringify({ devices: [{ name: 'RTX 4090', type: 'cuda', vram_total: 24 * 1024 ** 3 }] }))
      if (url.endsWith('/prompt') && args.method === 'POST') {
        w.__PROMPTS__.push(String(args.body))
        return Promise.resolve(JSON.stringify({ prompt_id: `p${w.__PROMPTS__.length}`, number: 1, node_errors: {} }))
      }
      if (url.includes('/upload/image')) { w.__UPLOADS__.push('upload'); return Promise.resolve(JSON.stringify({ name: `lu_long_${w.__UPLOADS__.length}.mp4`, subfolder: '', type: 'input' })) }
      const hist = /\/history\/p(\d+)/.exec(url)
      if (hist) {
        // Held until the spec releases this render.
        if (Number(hist[1]) > w.__RELEASED__) return Promise.resolve('{}')
        const images = [{ filename: `clip_p${hist[1]}.webm`, subfolder: '', type: 'output' }]
        return Promise.resolve(JSON.stringify({ [`p${hist[1]}`]: { status: { status_str: 'success', completed: true, messages: [] }, outputs: { '20': { images, animated: [true] } } } }))
      }
      if (url.includes('/queue')) return Promise.resolve(JSON.stringify({ queue_running: [], queue_pending: [] }))
      const one = /\/object_info\/([^/?]+)/.exec(url)
      if (one) return Promise.resolve(JSON.stringify(one[1] in nodes ? { [one[1]]: nodes[one[1]] } : {}))
      if (url.includes('/object_info')) return Promise.resolve(JSON.stringify(nodes))
      return Promise.resolve('{}')
    }
  }, { ...opts, clip: CLIP.toString('base64') })
  await page.route(/:8188\/view/, (route) => route.fulfill({ status: 200, contentType: 'video/webm', headers: { 'access-control-allow-origin': '*' }, body: CLIP }))
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).click()
  await page.getByRole('radio', { name: 'Video', exact: true }).click()
}

interface Node { class_type: string; inputs: Record<string, unknown> }
const posted = (page: Page) => page.evaluate(() => (window as unknown as { __PROMPTS__: string[] }).__PROMPTS__.map((p) => (JSON.parse(p) as { prompt: Record<string, Node> }).prompt))
const release = (page: Page, n: number) => page.evaluate((k) => { (window as unknown as { __RELEASED__: number }).__RELEASED__ = k }, n)

test('ComfyUI: three scenes, each with its words, continue one clip and end as one', async ({ page }) => {
  await openComfy(page, { models: [T2V_HIGH, T2V_LOW, I2V_HIGH, I2V_LOW] })
  await openDrawer(page)
  // One scene: the control and its line, Length and Made as as before.
  await expect(scenes(page)).toContainText('One scene. Add more for a longer clip that comes out in one piece.')
  await expect(drawer(page).getByTestId('long-video-controls').getByText('Length', { exact: true })).toBeVisible()
  await shoot(page, 'comfy-01-one-scene')
  await fillScenes(page)
  await expect(scenes(page)).toContainText('Scene 1 · your prompt')
  // Frames at Wan's 81: a scene starts at 4.5 s (73 frames, so a later one
  // with its overlap fits 81). Scene 2 at 2 s: 33 frames, rendered as 41
  // with the overlap. 73 + 36 + 76 = 185 frames at 16 fps.
  await expect(scenes(page)).toContainText('About 11.6 s in all.')
  // The scenes set the length: no Length, no Made as.
  await expect(drawer(page).getByTestId('long-video-controls').getByText('Length', { exact: true })).toHaveCount(0)
  await expect(drawer(page).getByRole('radiogroup', { name: 'Made as' })).toHaveCount(0)
  await shoot(page, 'comfy-02-three-scenes')
  await closeDrawer(page)

  // The prompt window's length slider gives way to a line.
  await expect(page.getByTestId('scenes-length-line')).toHaveText('3 scenes, each with its length in Advanced settings')
  await promptField(page).fill('a red fox trots through deep snow in a pine forest')
  await expectClickable(createButton(page))
  await createButton(page).click()

  // Scene 1 runs: the bars, the whole clip, no time yet.
  await expect(page.getByTestId('scene-progress')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText(/^Scene 1 of 3/)).toBeVisible()
  await expect(page.getByTestId('scene-bar')).toHaveCount(3)
  await expect(page.getByTestId('scene-time-left')).toHaveText('Estimating time…')
  await expect.poll(async () => (await posted(page)).length, { timeout: 20_000 }).toBe(1)
  await shoot(page, 'comfy-03-scene-1')

  // Scene 2: continued from the clip so far, with its own words and grey padding.
  await page.waitForTimeout(1200)
  await release(page, 1)
  await expect(page.getByText(/^Scene 2 of 3/)).toBeVisible({ timeout: 20_000 })
  await expect.poll(async () => (await posted(page)).length, { timeout: 20_000 }).toBe(2)
  await expect(page.getByTestId('scene-time-left')).toHaveText(/^About \d+s left$/)
  await expect(page.getByText(/^Whole clip · 3\d %$/)).toBeVisible()
  await shoot(page, 'comfy-04-scene-2')

  await release(page, 2)
  await expect.poll(async () => (await posted(page)).length, { timeout: 20_000 }).toBe(3)
  await expect(page.getByText(/^Scene 3 of 3/)).toBeVisible()
  await release(page, 3)
  await expect(page.getByTestId('scene-progress')).toHaveCount(0, { timeout: 20_000 })
  await expect(page.locator('video').first()).toBeVisible({ timeout: 20_000 })
  await shoot(page, 'comfy-05-result')

  const graphs = await posted(page)
  const texts = graphs.map((g) => Object.values(g).filter((n) => n.class_type === 'CLIPTextEncode').map((n) => n.inputs.text))
  expect(texts[0]).toContain('a red fox trots through deep snow in a pine forest')
  expect(texts[1]).toContain('the fox stops at the edge of a frozen lake')
  expect(texts[2]).toContain('the fox walks out onto the ice as snow starts to fall')
  // Scene 1 is new; 2 and 3 load the clip so far, start on its last five
  // frames, and pad grey.
  expect(Object.values(graphs[0]).some((n) => n.class_type === 'LoadVideo')).toBe(false)
  for (const [k, g] of graphs.slice(1).entries()) {
    const i2v = Object.values(g).find((n) => n.class_type === 'WanImageToVideo')!
    expect(i2v.inputs.ref_pad_image).toBeUndefined()
    expect(i2v.inputs.length).toBe([41, 81][k])
    expect(Object.values(g).some((n) => n.class_type === 'LoadVideo')).toBe(true)
  }
  // One clip in the gallery, not three.
  const gallery = await page.evaluate(() => JSON.parse(localStorage.getItem('create-store') ?? '{}')?.state?.gallery?.length ?? null)
  if (gallery !== null) expect(gallery).toBe(1)
})

test('ComfyUI: without the image to video model the scenes say what to install', async ({ page }) => {
  await openComfy(page, { models: [T2V_HIGH, T2V_LOW] })
  await openDrawer(page)
  await fillScenes(page)
  await closeDrawer(page)
  await promptField(page).fill('a red fox trots through deep snow')
  await createButton(page).click()
  await expect(page.getByText(/needs an image to video model of the same family/)).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText(/or make it one scene\./)).toBeVisible()
  expect(await posted(page)).toHaveLength(0)
  await shoot(page, 'comfy-06-no-i2v')
})

// ── Mac ────────────────────────────────────────────────────────────────────

async function openMac(page: Page, installed: string[], opts: { joinFails?: boolean } = {}) {
  await page.setViewportSize({ width: 1296, height: 900 })
  await page.addInitScript(tauriMockInit, {
    assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'mac' as const,
    mlx: { installedVideos: installed, ltx2EngineInstalled: true, videoEngineInstalled: true },
  })
  await seedOnboardingDone(page)
  await page.addInitScript(({ clip, joinFails }) => {
    const w = window as unknown as {
      __E2E_MEDIA_FILES__: Record<string, string>; __GEN__: Array<Record<string, unknown>>; __JOINS__: string[][]; __RELEASED__: number
      __TAURI_INTERNALS__: { invoke: (c: string, a: Record<string, unknown>) => Promise<unknown> }
    }
    if (!localStorage.getItem('create-store')) localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', mode: 'video' }, version: 2 }))
    w.__GEN__ = []
    w.__JOINS__ = []
    w.__RELEASED__ = 0
    w.__E2E_MEDIA_FILES__ = {}
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    bridge.invoke = (command, args) => {
      const a = ((args as { args?: Record<string, unknown> })?.args ?? args) as Record<string, unknown>
      if (command === 'video_generate') {
        w.__GEN__.push(a)
        const out = `/tmp/lu-e2e/videos/scene-${w.__GEN__.length}.mp4`
        w.__E2E_MEDIA_FILES__[out] = clip
        return Promise.resolve({ ok: true, jobId: `j${w.__GEN__.length}`, pid: 1, output: out })
      }
      if (command === 'video_progress') {
        return Promise.resolve(w.__GEN__.length > w.__RELEASED__
          ? { running: true, status: 'running', logs: [], error: null }
          : { running: false, status: 'complete', logs: ['done'], error: null })
      }
      if (command === 'video_join_clips') {
        if (joinFails) return Promise.reject(new Error('ffmpeg: Invalid data found when processing input'))
        w.__JOINS__.push((a.paths as string[]) ?? [])
        const out = '/tmp/lu-e2e/videos/scenes-joined.mp4'
        w.__E2E_MEDIA_FILES__[out] = clip
        return Promise.resolve({ path: out })
      }
      return invoke(command, args)
    }
  }, { clip: CLIP.toString('base64'), joinFails: !!opts.joinFails })
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).click()
  await page.getByRole('radio', { name: 'Video', exact: true }).click()
}

const macGens = (page: Page) => page.evaluate(() => (window as unknown as { __GEN__: Array<Record<string, unknown>> }).__GEN__)

test('Mac: each later scene starts on the last frame of the one before; one joined clip', async ({ page }) => {
  await openMac(page, ['ltx-2.3-q4'])
  await openDrawer(page)
  await expect(scenes(page)).toBeVisible({ timeout: 15_000 })
  await fillScenes(page)
  // The one Length slider gives way to a length per scene; scene 3 is 1 s.
  await expect(drawer(page).getByTestId('video-scenes').locator('xpath=following-sibling::*').getByText('Length', { exact: true })).toHaveCount(0)
  await scenes(page).getByTestId('video-scene-3').locator('input[type="range"]').fill('1')
  await expect(scenes(page).getByTestId('video-scene-3')).toContainText('1.0 s')
  await expect(scenes(page)).toContainText('starts on the last frame of the one before')
  await shoot(page, 'mac-01-three-scenes')
  await closeDrawer(page)
  await promptField(page).fill('a red fox trots through deep snow in a pine forest')
  await createButton(page).click()

  await expect(page.getByTestId('scene-progress')).toBeVisible({ timeout: 20_000 })
  await expect.poll(async () => (await macGens(page)).length, { timeout: 20_000 }).toBe(1)
  await shoot(page, 'mac-02-scene-1')
  await page.waitForTimeout(1200)
  await page.evaluate(() => { (window as unknown as { __RELEASED__: number }).__RELEASED__ = 1 })
  await expect.poll(async () => (await macGens(page)).length, { timeout: 20_000 }).toBe(2)
  await expect(page.getByText(/^Scene 2 of 3/)).toBeVisible()
  await shoot(page, 'mac-03-scene-2')
  await page.evaluate(() => { (window as unknown as { __RELEASED__: number }).__RELEASED__ = 3 })
  await expect.poll(async () => (await macGens(page)).length, { timeout: 20_000 }).toBe(3)
  await expect(page.getByTestId('scene-progress')).toHaveCount(0, { timeout: 20_000 })
  await expect(page.locator('video').first()).toBeVisible({ timeout: 20_000 })
  await shoot(page, 'mac-04-result')

  const gens = await macGens(page)
  expect(gens.map((g) => g.prompt)).toEqual([
    'a red fox trots through deep snow in a pine forest',
    'the fox stops at the edge of a frozen lake',
    'the fox walks out onto the ice as snow starts to fall',
  ])
  // At 24 fps: 49, 49 and 25 frames (Rust gets the half frame of margin).
  expect(gens.map((g) => Math.round(Number(g.seconds) * 24 - 0.5))).toEqual([49, 49, 25])
  // Scene 1 from words; 2 and 3 from a staged frame.
  expect(gens[0].init_image ?? gens[0].initImage).toBeFalsy()
  expect(gens[1].init_image ?? gens[1].initImage).toBeTruthy()
  expect(gens[2].init_image ?? gens[2].initImage).toBeTruthy()
  const joins = await page.evaluate(() => (window as unknown as { __JOINS__: string[][] }).__JOINS__)
  expect(joins).toEqual([['/tmp/lu-e2e/videos/scene-1.mp4', '/tmp/lu-e2e/videos/scene-2.mp4', '/tmp/lu-e2e/videos/scene-3.mp4']])
})

test('Mac: a failed join keeps the scenes and says so', async ({ page }) => {
  await openMac(page, ['ltx-2.3-q4'], { joinFails: true })
  await page.evaluate(() => { (window as unknown as { __RELEASED__: number }).__RELEASED__ = 99 })
  await openDrawer(page)
  await sceneSlider(page).fill('2')
  await closeDrawer(page)
  await promptField(page).fill('a red fox in snow')
  await createButton(page).click()
  await expect(page.getByText(/The scenes are in the gallery one by one; joining them failed/)).toBeVisible({ timeout: 30_000 })
  await shoot(page, 'mac-05-join-failed')
})

test('Mac: a model that only makes clips from words shows no Scenes', async ({ page }) => {
  await openMac(page, ['wan21-t2v-1.3b'])
  await openDrawer(page)
  await expect(drawer(page).getByText('Length', { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(scenes(page)).toHaveCount(0)
  await shoot(page, 'mac-06-no-start-image')
})

// GH #375: 720p on Extend came out at the size of the clip that was extended,
// and Frames set nothing. The tab says so now.
test('ComfyUI: Extend says that the result keeps the size of the clip, and shows no Frames it does not read (#375)', async ({ page }) => {
  await openComfy(page, { models: [I2V_HIGH, I2V_LOW] })
  await page.getByRole('radio', { name: 'Extend Video', exact: true }).click()
  await page.locator('input[type="file"][accept^="video/"]').setInputFiles({ name: 'fox.webm', mimeType: 'video/webm', buffer: CLIP })
  await expect(page.getByText('Continues: fox.webm')).toBeVisible({ timeout: 20_000 })
  await page.getByRole('radio', { name: '720p', exact: true }).click()
  await promptField(page).fill('the fox keeps running')
  await shoot(page, 'extend-01-row')
  await expect(page.getByTestId('extend-size-line')).toHaveText("The result keeps your clip's size, 320×180 px. Length is in Advanced settings.")
  await expect(page.getByText('Frames', { exact: true })).toHaveCount(0)

  await openDrawer(page)
  await shoot(page, 'extend-02-settings')
  await expect(drawer(page).getByTestId('extend-size')).toHaveText("The result keeps your clip's size, 320×180 px. Width and Height set what the new part is made at.")
  await expect(drawer(page).getByText('Frames', { exact: true })).toHaveCount(0)
  // What the run reads stays.
  for (const live of ['Steps', 'Width', 'Height', 'FPS', 'Add']) await expect(drawer(page).getByText(live, { exact: true })).toBeVisible()
  await closeDrawer(page)

  // The graph does what the line says: the new part at 720p, joined behind
  // the clip. ComfyUI brings the second batch to the size of the first.
  await createButton(page).click()
  await expect.poll(async () => (await posted(page)).length, { timeout: 30_000 }).toBe(1)
  const graph = (await posted(page))[0]
  const of = (t: string) => Object.entries(graph).filter(([, n]) => n.class_type === t)
  expect(of('WanImageToVideo')[0][1].inputs).toMatchObject({ width: 1280, height: 720, length: 81 })
  const [clip] = of('GetVideoComponents')[0]
  const [join, joined] = of('BatchImagesNode')[0]
  expect(joined.inputs['images.image0']).toEqual([clip, 0])
  expect(of('CreateVideo')[0][1].inputs.images).toEqual([join, 0])
})
