import { test, expect } from '@playwright/test'
import { tauriMockInit, DEFAULT_ASSISTANT_REPLY, DEFAULT_MODEL_NAME } from './support/tauri-mock'
import { seedOnboardingDone } from './support/cloud-mock'

/**
 * GH #400: MiniMax H3 (int8) on an AMD RX 6650 XT, Fedora. The run ended in
 * AMD's own error line, which told the reporter nothing. ComfyUI is a stand-in
 * here and answers with that line, word for word: nobody at LU has the card.
 *
 * LU_SHOTS=<folder> writes the screenshot.
 */
const H3 = 'minimax_h3_fl2va_pruned_int8_convrot.safetensors'
const REPORTED = 'CUDA error: HIPBLAS_STATUS_INVALID_VALUE when calling `hipblasLtMatmulAlgoGetHeuristic( ltHandle, computeDesc.descriptor(), Adesc.descriptor(), Bdesc.descriptor(), Cdesc.descriptor(), Cdesc.descriptor(), preference.descriptor(), 1, &heuristicResult, &returnedResult)`'

test('an int8 model on an AMD card that cannot run it: words and a way on, not the raw line', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.addInitScript(tauriMockInit, { assistantReply: DEFAULT_ASSISTANT_REPLY, modelName: DEFAULT_MODEL_NAME })
  await seedOnboardingDone(page)
  await page.addInitScript(({ model, reported }) => {
    localStorage.setItem('create-store', JSON.stringify({ state: { backend: 'local', mode: 'video', videoModel: model }, version: 2 }))
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a: { url?: string; method?: string; files?: Array<{ filename: string }> }) => Promise<unknown> } }
    const bridge = w.__TAURI_INTERNALS__
    const invoke = bridge.invoke
    const combo = (v: string[]) => [v]
    const nodes: Record<string, unknown> = Object.fromEntries([
      'BasicGuider', 'BasicScheduler', 'RandomNoise', 'SamplerCustomAdvanced', 'VAEDecode', 'VAEDecodeAudio', 'CreateVideo', 'SaveVideo',
      'LoadImage', 'ImageScale', 'CLIPTextEncode', 'LoraLoaderModelOnly',
    ].map((n) => [n, { input: { required: {} } }]))
    Object.assign(nodes, {
      UNETLoader: { input: { required: { unet_name: combo([model]), weight_dtype: combo(['default']) } } },
      CLIPLoader: { input: { required: { clip_name: combo(['qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors']), type: combo(['minimax']), device: combo(['default']) } } },
      VAELoader: { input: { required: { vae_name: combo(['minimax_h3_video_vae_int8_convrot.safetensors', 'minimax_h3_audio_vae_fp32.safetensors']) } } },
      KSampler: { input: { required: { sampler_name: combo(['res_multistep']), scheduler: combo(['simple']) } } },
      KSamplerSelect: { input: { required: { sampler_name: combo(['res_multistep']) } } },
      MiniMaxH3ImageToVideo: { input: { required: {}, optional: { first_frame: ['IMAGE'], last_frame: ['IMAGE'] } }, output: ['CONDITIONING', 'LATENT'] },
    })
    bridge.invoke = (command, args) => {
      if (command === 'detect_gpus') return Promise.resolve([{ index: 0, vendor: 'amd', name: 'AMD Radeon RX 6650 XT', memory_mib: 8192, source: 'rocm-smi', note: null }])
      if (command === 'sniff_model_files') return Promise.resolve([])
      if (command === 'check_model_sizes') return Promise.resolve((args?.files ?? []).map((f) => ({ filename: f.filename, exists: true, complete: true })))
      if (command !== 'proxy_localhost' || !args?.url?.includes(':8188')) return invoke(command, args)
      const url = args.url
      if (url.includes('/system_stats')) return Promise.resolve(JSON.stringify({ system: { os: 'posix', comfyui_version: '0.46.0' }, devices: [{ name: 'cuda:0 AMD Radeon RX 6650 XT', type: 'cuda', vram_total: 8 * 1024 ** 3, vram_free: 7 * 1024 ** 3 }] }))
      if (url.endsWith('/prompt') && args.method === 'POST') return Promise.resolve(JSON.stringify({ prompt_id: 'p1', number: 1, node_errors: {} }))
      if (/\/history\/p1/.test(url)) {
        return Promise.resolve(JSON.stringify({ p1: { status: { status_str: 'error', completed: false, messages: [
          ['execution_start', { prompt_id: 'p1' }],
          ['execution_error', { prompt_id: 'p1', node_type: 'SamplerCustomAdvanced', exception_type: 'RuntimeError', exception_message: reported }],
        ] }, outputs: {} } }))
      }
      if (url.includes('/queue')) return Promise.resolve(JSON.stringify({ queue_running: [], queue_pending: [] }))
      const one = /\/object_info\/([^/?]+)/.exec(url)
      if (one) return Promise.resolve(JSON.stringify(one[1] in nodes ? { [one[1]]: nodes[one[1]] } : {}))
      if (url.includes('/object_info')) return Promise.resolve(JSON.stringify(nodes))
      return Promise.resolve('{}')
    }
  }, { model: H3, reported: REPORTED })
  await page.goto('/')
  await page.getByRole('button', { name: /^Create$/ }).first().click()
  await page.getByRole('radio', { name: 'Video', exact: true }).click()
  await page.locator('[data-prompt-window] textarea').first().fill('a fox walks through the snow')
  await page.locator('[data-prompt-window]').getByRole('button', { name: /^Create/ }).click()

  const error = page.getByText(/^Generation failed/).first()
  await expect(error).toBeVisible({ timeout: 40_000 })
  if (process.env.LU_SHOTS) {
    await page.waitForTimeout(700)
    await page.screenshot({ path: `${process.env.LU_SHOTS}/amd-int8.png` })
  }
  await expect(error).toContainText('This ComfyUI cannot run the model on your AMD card')
  await expect(error).toContainText('start ComfyUI from Create in LU')
  await expect(error).toContainText('FramePack F1')
  await expect(error).toContainText('Force CPU')
  await expect(page.getByText(/hipblas|descriptor/i)).toHaveCount(0)
})
