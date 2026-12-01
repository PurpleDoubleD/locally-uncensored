import { test, expect, type Page } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'
import { openCharacterTraining, openCharacterHub, openTrainMore } from './support/character-hub'

/**
 * 3.1.4 (David, 20.11.2026): Character Studio trains for more than Z-Image.
 * The model chip of the Train page is the base picker: Z-Image (default),
 * FLUX.2 Klein 4B, Qwen-Image 2.1, Krea 2 and Ideogram 4. A base the trainer
 * cannot train, or a card too small for it, stays in the list, greyed, with
 * the reason; Krea 2 and Ideogram 4 carry their license. The training call
 * carries the picked base, and the base files the panel asks for are that
 * base's. A Windows desktop with a stand-in ComfyUI; nothing is downloaded.
 *
 * LU_SHOTS=<folder> writes the screens (dark and light) there.
 */

const SHOTS = process.env.LU_SHOTS
const CHARACTERS = ['char_opa_zimage.safetensors', 'char_mia_flux2klein.safetensors', 'char_ben_krea2.safetensors']

async function boot(page: Page, opts: { loras: string[]; cardMib: number }) {
  await page.setViewportSize({ width: 1296, height: 900 })
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'windows' as const })
  await seedOnboardingDone(page)
  await page.addInitScript(({ loras, cardMib }) => {
    const w = window as unknown as {
      __STATUS_ASKED__: string[]
      __TRAIN_CALLS__: unknown[]
      __TAURI_INTERNALS__: { invoke: (c: string, a: Record<string, unknown> & { url?: string }) => Promise<unknown> }
    }
    if (!localStorage.getItem('create-store')) {
      localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', imageModel: 'z_image_turbo_bf16.safetensors' }, version: 2 }))
    }
    w.__STATUS_ASKED__ = []
    w.__TRAIN_CALLS__ = []
    const combo = (v: string[]) => [v]
    const nodes: Record<string, unknown> = {
      UNETLoader: { input: { required: { unet_name: combo(['z_image_turbo_bf16.safetensors', 'flux-2-klein-4b.safetensors', 'krea2_turbo_fp8_scaled.safetensors']), weight_dtype: combo(['default']) } } },
      LoraLoader: { input: { required: { model: ['MODEL'], clip: ['CLIP'], lora_name: combo(loras), strength_model: ['FLOAT'], strength_clip: ['FLOAT'] } } },
      LoraLoaderModelOnly: { input: { required: { model: ['MODEL'], lora_name: combo(loras), strength_model: ['FLOAT'] } } },
    }
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    bridge.invoke = (command, args) => {
      if (command === 'detect_gpus') return Promise.resolve([{ index: 0, vendor: 'nvidia', name: 'RTX test card', memory_mib: cardMib, source: 'e2e' }])
      if (command === 'sniff_model_files') return Promise.resolve([])
      if (command === 'character_trainer_status') {
        const base = String(args?.base ?? 'zimage')
        w.__STATUS_ASKED__.push(base)
        // Z-Image and FLUX.2 Klein are on disk, Krea 2 misses its 26 GB base.
        const ready = base === 'zimage' || base === 'flux2klein'
        return Promise.resolve({
          envReady: true, basesReady: ready, dit: ready ? 'x' : null, textEncoder: 'x', vae: ready ? 'x' : null,
          missingBases: ready ? [] : [{ filename: 'krea2_raw_bf16.safetensors', subfolder: 'diffusion_models', bytes: 26_283_332_608 }, { filename: 'qwen_image_vae.safetensors', subfolder: 'vae', bytes: 253_806_246 }],
          root: 'C:\\test-trainer', customized: false, suggestedRoot: null, base,
          baseRefusal: base === 'qwenimage21' ? 'Qwen-Image 2.1 cannot be trained locally: the trainer LU uses (musubi-tuner) has it only in its development branch, not in a release.' : null,
          install: { status: 'idle', logs: [] },
        })
      }
      if (command === 'start_character_training') { w.__TRAIN_CALLS__.push(args); return Promise.resolve({ status: 'running' }) }
      if (command !== 'proxy_localhost' || !args?.url?.includes(':8188')) return invoke(command, args)
      const url = args.url
      if (url.includes('/system_stats')) return Promise.resolve(JSON.stringify({ devices: [{ name: 'RTX test card', type: 'cuda', vram_total: cardMib * 1024 ** 2 }] }))
      if (url.includes('/queue')) return Promise.resolve(JSON.stringify({ queue_running: [], queue_pending: [] }))
      const one = /\/object_info\/([^/?]+)/.exec(url)
      if (one) {
        const type = decodeURIComponent(one[1])
        return Promise.resolve(JSON.stringify(type in nodes ? { [type]: nodes[type] } : {}))
      }
      if (url.includes('/object_info')) return Promise.resolve(JSON.stringify(nodes))
      return Promise.resolve('{}')
    }
  }, opts)
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).click()
}

const picker = (page: Page) => page.getByRole('button', { name: 'Base model to train for' })

async function shoot(page: Page, name: string) {
  if (!SHOTS) return
  for (const theme of ['dark', 'light'] as const) {
    await page.evaluate((t) => {
      document.documentElement.classList.toggle('dark', t === 'dark')
      document.documentElement.classList.toggle('light', t === 'light')
    }, theme)
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${SHOTS}/basis-${name}-${theme}.png` })
  }
  await page.evaluate(() => { document.documentElement.classList.add('dark'); document.documentElement.classList.remove('light') })
}

test('the Train page picks the base: greyed with the reason, the license said, the status asks for it', async ({ page }) => {
  await boot(page, { loras: [], cardMib: 12 * 1024 })
  await openCharacterTraining(page)
  // 3.1.3 layout: the picker stands under More options of a ready trainer.
  await openTrainMore(page)
  await expect(picker(page)).toContainText('Z-Image')
  await shoot(page, 'ohne-charaktere-zu')

  await picker(page).click()
  const list = page.getByRole('listbox')
  await expect(list).toContainText('FLUX.2 Klein 4B')
  await expect(list).toContainText('Krea 2 Community License')
  await expect(list).toContainText('Not in a trainer release')
  await expect(list).toContainText('No Ideogram 4 image path in LU')
  await expect(page.getByRole('option', { name: /Qwen-Image 2\.1/ })).toHaveAttribute('title', /only in its development branch/)
  await expect(page.getByRole('option', { name: /Qwen-Image 2\.1/ })).toBeDisabled()
  await expect(page.getByRole('option', { name: /Ideogram 4/ })).toBeDisabled()
  await expect(page.getByRole('option', { name: /Krea 2/ })).toBeEnabled()
  await shoot(page, 'ohne-charaktere-offen')

  // Krea 2: its own base files, and the license before the download.
  await page.getByRole('option', { name: /Krea 2/ }).click()
  await expect(page.getByText('Missing for Krea 2 training: Krea 2 Raw base model, VAE (about 25 GB, one time).')).toBeVisible()
  await expect(page.getByTestId('train-base-license')).toContainText('free up to $1M yearly revenue')
  await shoot(page, 'krea2-download')

  // FLUX.2 Klein: ready, and the line under the trainer names it.
  await picker(page).click()
  await page.getByRole('option', { name: /FLUX\.2 Klein 4B/ }).click()
  await openTrainMore(page)
  await expect(page.getByTestId('local-train-family-note')).toHaveText('The local trainer makes a FLUX.2 Klein 4B character. Use it with a FLUX.2 Klein 4B model.')
  const asked = await page.evaluate(() => (window as unknown as { __STATUS_ASKED__: string[] }).__STATUS_ASKED__)
  expect(asked).toEqual(expect.arrayContaining(['zimage', 'krea2', 'flux2klein']))
})

test('an 8 GB card greys Krea 2 with the number, never drops it', async ({ page }) => {
  await boot(page, { loras: [], cardMib: 8 * 1024 })
  await openCharacterTraining(page)
  // 3.1.3 layout: the picker stands under More options of a ready trainer.
  await openTrainMore(page)
  await picker(page).click()
  const krea = page.getByRole('option', { name: /Krea 2/ })
  await expect(krea).toBeDisabled()
  await expect(krea).toContainText('Needs 11 GB (est.), card has 8 GB')
  await expect(krea).toHaveAttribute('title', 'Needs about 11 GB of graphics memory (estimate), this card has 8 GB.')
  await expect(page.getByRole('option', { name: /FLUX\.2 Klein 4B/ })).toBeEnabled()
  await shoot(page, '8gb-offen')
})

test('with characters of three bases on the shelf, each is a character and the picker is the same', async ({ page }) => {
  await boot(page, { loras: CHARACTERS, cardMib: 12 * 1024 })
  await openCharacterHub(page)
  for (const name of ['opa', 'mia', 'ben']) await expect(page.locator('[data-character-hub]')).toContainText(name)
  await shoot(page, 'mit-charakteren-ablage')
  await openCharacterTraining(page)
  // 3.1.3 layout: the picker stands under More options of a ready trainer.
  await openTrainMore(page)
  await picker(page).click()
  await expect(page.getByRole('listbox')).toContainText('FLUX.2 Klein 4B')
  await shoot(page, 'mit-charakteren-offen')
})

// ── The Mac: Krea 2 from 48 GB of memory (its real run passed on 29.11.2026),
//    greyed with the reason below that, and a fetched base (FLUX.2 Klein) counted in bytes, speed and time left ──

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

async function bootMac(page: Page, memoryGb: number) {
  await page.setViewportSize({ width: 1296, height: 900 })
  await page.addInitScript(tauriMockInit, {
    assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME, platform: 'mac' as const,
    mlx: { engineInstalled: true, mfluxEngineInstalled: true, installedImages: ['z-image-turbo-4bit'] },
  })
  await seedOnboardingDone(page)
  await page.addInitScript((memoryGb) => {
    const w = window as unknown as {
      __MAC_STARTS__: unknown[]
      __TAURI_INTERNALS__: { invoke: (c: string, a: Record<string, unknown>) => Promise<unknown> }
    }
    w.__MAC_STARTS__ = []
    let polls = 0
    const GB = 1024 ** 3
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    bridge.invoke = (command, args) => {
      if (command === 'detect_gpus') {
        return Promise.resolve([{ index: 0, name: 'Apple M5 Pro', vendor: 'apple', vram_mib: 0, shared_memory_mib: memoryGb * 1024 }])
      }
      // The media commands carry their arguments one level down (api/mlx-invoke.ts).
      const inner = (args?.args ?? {}) as Record<string, unknown>
      if (command === 'mlx_train_status') {
        const base = String(inner.trainBase ?? 'zimage')
        const refusal = base === 'qwenimage21'
          ? "Qwen-Image 2.1 cannot be trained on a Mac: the Mac's image engine (mflux 0.22) has no trainer for it."
          : base === 'ideogram4' ? "Ideogram 4 cannot be trained on a Mac: the Mac's image engine has no trainer for it." : null
        return Promise.resolve({
          engineReady: true, base: 'z-image-turbo-4bit', adapterReady: true, adapterBytes: 340_194_488, minRamGB: 24, memoryRefusal: null, running: false,
          trainBase: base, trainBaseRefusal: refusal,
          fetchedBase: base === 'flux2klein' ? { label: 'FLUX.2 Klein base 4B', ready: false, bytes: 15_964_212_614 } : null,
        })
      }
      if (command === 'mlx_train_start') { w.__MAC_STARTS__.push(inner); polls = 0; return Promise.resolve({ ok: true, jobId: 'e2e-flux2', steps: 100 }) }
      if (command === 'mlx_train_progress') {
        polls += 1
        // Two polls of the download (2 MB/s between them), then the steps.
        if (polls <= 3) {
          return Promise.resolve({ job: 'e2e-flux2', status: 'running', phase: 'Downloading FLUX.2 Klein base 4B (one time)', percent: 2, step: 0, steps: 0, trigger: 'corgiflux', error: null, output: null, logs: [], running: true, bytesDone: 3 * GB + polls * 6 * 1024 ** 2, bytesTotal: 15_964_212_614, baseLabel: 'FLUX.2 Klein base 4B' })
        }
        return Promise.resolve({ job: 'e2e-flux2', status: 'running', phase: 'Training', percent: 40, step: 10 + (polls - 3), steps: 100, trigger: 'corgiflux', error: null, output: null, logs: [], running: true, bytesDone: 0, bytesTotal: 0 })
      }
      return invoke(command, args)
    }
  }, memoryGb)
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).click()
}

test('a Mac with 32 GB greys Krea 2 and says from how much memory it trains', async ({ page }) => {
  await bootMac(page, 32)
  await openCharacterTraining(page)
  await openTrainMore(page)
  await picker(page).click()
  const krea = page.getByRole('option', { name: /Krea 2/ })
  await expect(krea).toBeDisabled()
  await expect(krea).toContainText('Needs a Mac with 48 GB')
  await expect(krea).toHaveAttribute('title', 'Krea 2 trains on a Mac with 48 GB of memory or more. This Mac has 32 GB.')
})

test('a Mac with 48 GB offers Krea 2 with its license and counts a fetched base in bytes with speed and time left, then the steps', async ({ page }) => {
  test.setTimeout(90_000)
  await bootMac(page, 48)
  await openCharacterTraining(page)
  // 3.1.3 layout: the picker stands under More options of a ready trainer.
  await openTrainMore(page)
  await picker(page).click()
  const krea = page.getByRole('option', { name: /Krea 2/ })
  await expect(krea).toBeEnabled()
  await expect(krea).toContainText('Krea 2 Community License')
  await expect(page.getByRole('option', { name: /FLUX\.2 Klein/ })).toBeEnabled()
  await expect(page.getByRole('option', { name: /Qwen-Image 2\.1/ })).toBeDisabled()
  await expect(page.getByRole('option', { name: /Qwen-Image 2\.1/ })).toContainText('No Mac trainer')
  await expect(page.getByRole('option', { name: /Ideogram 4/ })).toBeDisabled()
  await shoot(page, 'mac-offen')
  await page.getByRole('option', { name: /FLUX\.2 Klein/ }).click()
  const controls = page.getByTestId('mac-train-controls')
  await expect(page.getByTestId('mac-train-hint')).toContainText('downloads the FLUX.2 Klein base 4B base model')
  await shoot(page, 'mac-flux2')

  await controls.getByPlaceholder('Trigger word, e.g. davechar').fill('corgiflux')
  await page.locator('input[type="file"][accept="image/*"]').first().setInputFiles(
    Array.from({ length: 4 }, (_, i) => ({ name: `photo-${i}.png`, mimeType: 'image/png', buffer: ONE_PIXEL_PNG })),
  )
  await page.getByRole('button', { name: 'Start training' }).last().click()
  await expect.poll(async () => page.evaluate(() => (window as unknown as { __MAC_STARTS__: Array<{ trainBase?: string }> }).__MAC_STARTS__.map((s) => s.trainBase)), { timeout: 30_000 }).toEqual(['flux2klein'])
  await expect(page.getByText(/Downloading FLUX\.2 Klein base 4B \(one time\) \(3\.\d GB of 14\.9 GB, 2\.0 MB\/s, ~\d+ h \d+ min left\)/).first()).toBeVisible({ timeout: 20_000 })
  await shoot(page, 'mac-flux2-download')
  await expect(page.getByText(/Training 1\d\/100, [\d.]+ s per step, ~\d+ min left/).first()).toBeVisible({ timeout: 20_000 })
  await shoot(page, 'mac-flux2-training')
})
