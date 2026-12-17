/**
 * W124 (GH #361): FLUX.1-dev (23.8 GB at bf16) and Qwen-Image (20.4 GB plus a
 * 9.4 GB encoder) did not fit a 24 GB card with 28 GB of RAM, because LU
 * loaded every model and encoder at its full file size.
 *
 *   - a mostly 16 bit diffusion model that takes more than 80 % of the card
 *     loads with UNETLoader weight_dtype fp8_e4m3fn (half the size);
 *   - a GGUF T5 for FLUX.1 loads through DualCLIPLoaderGGUF, a GGUF
 *     Qwen2.5-VL for Qwen-Image through CLIPLoaderGGUF.
 *
 * Run: npx vitest run src/api/__tests__/big-image-models-load-smaller.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const host = vi.hoisted(() => ({ tauri: true, mac: false, vramBytes: 24 * 1024 ** 3, sniff: { weightBytes: 23_802_932_552, wideWeightBytes: 23_802_932_552 } }))

vi.mock('../comfyui-nodes', async (o) => ({ ...(await o<typeof import('../comfyui-nodes')>()), getAllNodeInfo: vi.fn() }))
vi.mock('../backend', async (o) => ({
  ...(await o<typeof import('../backend')>()),
  isTauri: () => host.tauri,
  isMacOS: () => host.mac,
  comfyuiUrl: (p: string) => `http://test${p}`,
  backendCall: vi.fn(async (cmd: string, args: { files: Array<{ folder: string; name: string }> }) =>
    cmd === 'sniff_model_files' ? args.files.map((f) => ({ ...f, arch: 'flux', ...host.sniff })) : null),
  localFetch: vi.fn(),
}))

import { buildDynamicWorkflow } from '../dynamic-workflow'
import { getAllNodeInfo } from '../comfyui-nodes'
import { localFetch, backendCall } from '../backend'
import { pickGgufQwen25VL, pickGgufT5, resetVramCacheForTests } from '../comfyui'
import { loadsAsFp8 } from '../weight-dtype'
import { nodeOf, nodesOf } from './graph-test-support'

const GB = 1e9
const FLUX_DEV = 'flux1-dev.safetensors'
const T5_GGUF = 't5-v1_1-xxl-encoder-Q5_K_M.gguf'
const QWEN_GGUF = 'Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf'
const QWEN_MMPROJ = 'Qwen2.5-VL-7B-Instruct-mmproj-BF16.gguf'
const SAFE_CLIPS = ['clip_l.safetensors', 't5xxl_fp8_e4m3fn.safetensors', 'qwen_2.5_vl_7b_fp8_scaled.safetensors']

function comfy(opts: { ggufClips?: string[]; fp8?: boolean; unets?: string[] } = {}) {
  const unets = opts.unets ?? [FLUX_DEV, 'flux1-dev-fp8.safetensors', 'qwen_image_fp8_e4m3fn.safetensors', 'qwen_image_edit_2509_fp8_e4m3fn.safetensors']
  const n: Record<string, unknown> = {}
  for (const k of ['CLIPTextEncode', 'KSampler', 'KSamplerAdvanced', 'EmptySD3LatentImage', 'EmptyLatentImage', 'VAEDecode', 'SaveImage',
    'ModelSamplingAuraFlow', 'ModelSamplingSD3', 'TextEncodeQwenImageEditPlus', 'CFGNorm', 'FluxGuidance', 'LoadImage', 'VAEEncode'])
    n[k] = { input: { required: {} } }
  n.UNETLoader = { input: { required: { unet_name: [unets], weight_dtype: [opts.fp8 === false ? ['default'] : ['default', 'fp8_e4m3fn', 'fp8_e4m3fn_fast', 'fp8_e5m2']] } } }
  n.CLIPLoader = { input: { required: { clip_name: [SAFE_CLIPS], type: [['stable_diffusion', 'qwen_image', 'flux2']] } } }
  n.DualCLIPLoader = { input: { required: { clip_name1: [SAFE_CLIPS], clip_name2: [SAFE_CLIPS], type: [['flux']] } } }
  n.VAELoader = { input: { required: { vae_name: [['ae.safetensors', 'qwen_image_vae.safetensors']] } } }
  if (opts.ggufClips) {
    const all = [...SAFE_CLIPS, ...opts.ggufClips].sort()
    n.CLIPLoaderGGUF = { input: { required: { clip_name: [all], type: [['stable_diffusion', 'qwen_image', 'flux']] } } }
    n.DualCLIPLoaderGGUF = { input: { required: { clip_name1: [all], clip_name2: [all], type: [['flux']] } } }
  }
  vi.mocked(getAllNodeInfo).mockResolvedValue(n as never)
  vi.mocked(localFetch).mockImplementation((async (url: string) => {
    const u = String(url)
    const body = u.includes('/system_stats')
      ? { devices: [{ name: 'cuda:0 AMD Radeon RX 7900 XTX', type: 'cuda', vram_total: host.vramBytes }] }
      : u.includes('/object_info/') ? { [u.split('/object_info/')[1]]: n[u.split('/object_info/')[1]] } : n
    return { ok: true, status: 200, json: async () => body } as never
  }) as never)
}

const run = (model: string, extra: Record<string, unknown> = {}) => ({
  model, prompt: 'a red door', negativePrompt: '', sampler: 'euler', scheduler: 'simple',
  width: 1024, height: 1024, steps: 20, cfgScale: 1, seed: 1, batchSize: 1, ...extra,
}) as never

beforeEach(() => {
  host.tauri = true
  host.mac = false
  host.vramBytes = 24 * 1024 ** 3
  host.sniff = { weightBytes: 23_802_932_552, wideWeightBytes: 23_802_932_552 }
  resetVramCacheForTests()
  vi.mocked(backendCall).mockClear()
})

describe('the fp8 rule', () => {
  const bf16Dev = { weightBytes: 23.8 * GB, wideWeightBytes: 23.8 * GB }
  const on = { mac: false, fp8Offered: true }
  it('FLUX.1-dev at bf16 goes fp8 on a 24 GB card, not on a 32 GB one', () => {
    expect(loadsAsFp8(bf16Dev, 24, on)).toBe(true)
    expect(loadsAsFp8(bf16Dev, 32, on)).toBe(false)
  })
  it('a file that is already fp8, int8 or fp4 stays as it is', () => {
    expect(loadsAsFp8({ weightBytes: 20.4 * GB, wideWeightBytes: 0.3 * GB }, 16, on)).toBe(false)
  })
  it('never on a Mac, without a card size, without header facts or without the option', () => {
    expect(loadsAsFp8(bf16Dev, 24, { mac: true, fp8Offered: true })).toBe(false)
    expect(loadsAsFp8(bf16Dev, null, on)).toBe(false)
    expect(loadsAsFp8(null, 24, on)).toBe(false)
    expect(loadsAsFp8(bf16Dev, 24, { mac: false, fp8Offered: false })).toBe(false)
  })
})

describe('the built graph', () => {
  it('loads a bf16 FLUX.1-dev as fp8 on a 24 GB card', async () => {
    comfy()
    const wf = await buildDynamicWorkflow(run(FLUX_DEV), 'flux')
    expect(nodeOf(wf, 'UNETLoader')![1].inputs).toEqual({ unet_name: FLUX_DEV, weight_dtype: 'fp8_e4m3fn' })
    expect(backendCall).toHaveBeenCalledWith('sniff_model_files', { files: [{ folder: 'diffusion_models', name: FLUX_DEV }] })
  })

  it('keeps the default where the card is big enough, on a Mac, or outside the desktop app', async () => {
    comfy()
    host.vramBytes = 32 * 1024 ** 3
    resetVramCacheForTests()
    expect(nodeOf(await buildDynamicWorkflow(run(FLUX_DEV), 'flux'), 'UNETLoader')![1].inputs.weight_dtype).toBe('default')
    host.vramBytes = 24 * 1024 ** 3
    resetVramCacheForTests()
    host.mac = true
    expect(nodeOf(await buildDynamicWorkflow(run(FLUX_DEV), 'flux'), 'UNETLoader')![1].inputs.weight_dtype).toBe('default')
    host.mac = false
    host.tauri = false
    expect(nodeOf(await buildDynamicWorkflow(run(FLUX_DEV), 'flux'), 'UNETLoader')![1].inputs.weight_dtype).toBe('default')
  })

  it('keeps the default for an fp8 file of the same size', async () => {
    comfy()
    host.sniff = { weightBytes: 20.4 * GB, wideWeightBytes: 0.2 * GB }
    const wf = await buildDynamicWorkflow(run('qwen_image_fp8_e4m3fn.safetensors'), 'qwenimage1')
    expect(nodeOf(wf, 'UNETLoader')![1].inputs.weight_dtype).toBe('default')
  })

  it('a ComfyUI without the fp8 option keeps the default', async () => {
    comfy({ fp8: false })
    expect(nodeOf(await buildDynamicWorkflow(run(FLUX_DEV), 'flux'), 'UNETLoader')![1].inputs.weight_dtype).toBe('default')
  })

  it('FLUX.1 with a GGUF T5 loads it through DualCLIPLoaderGGUF next to clip_l', async () => {
    comfy({ ggufClips: [T5_GGUF] })
    const wf = await buildDynamicWorkflow(run(FLUX_DEV), 'flux')
    expect(nodeOf(wf, 'DualCLIPLoaderGGUF')![1].inputs).toEqual({ clip_name1: T5_GGUF, clip_name2: 'clip_l.safetensors', type: 'flux' })
    expect(nodeOf(wf, 'DualCLIPLoader')).toBeUndefined()
  })

  it('FLUX.1 without a GGUF T5 keeps the safetensors pair', async () => {
    comfy({ ggufClips: ['umt5-xxl-encoder-Q5_K_M.gguf'] })
    const wf = await buildDynamicWorkflow(run(FLUX_DEV), 'flux')
    expect(nodeOf(wf, 'DualCLIPLoader')![1].inputs).toMatchObject({ clip_name1: 't5xxl_fp8_e4m3fn.safetensors', clip_name2: 'clip_l.safetensors' })
  })

  it('Qwen-Image takes a GGUF Qwen2.5-VL through CLIPLoaderGGUF', async () => {
    comfy({ ggufClips: [QWEN_GGUF] })
    host.sniff = { weightBytes: 20.4 * GB, wideWeightBytes: 0.2 * GB }
    const wf = await buildDynamicWorkflow(run('qwen_image_fp8_e4m3fn.safetensors'), 'qwenimage1')
    expect(nodeOf(wf, 'CLIPLoaderGGUF')![1].inputs).toEqual({ clip_name: QWEN_GGUF, type: 'qwen_image' })
    expect(nodeOf(wf, 'CLIPLoader')).toBeUndefined()
  })
})

describe('which GGUF encoder fits', () => {
  it('the T5 for FLUX.1, never Wan umt5 or a projector', () => {
    expect(pickGgufT5(['umt5-xxl-encoder-Q5_K_M.gguf', T5_GGUF])).toBe(T5_GGUF)
    expect(pickGgufT5(['umt5-xxl-encoder-Q5_K_M.gguf'])).toBeUndefined()
  })
  it('Qwen2.5-VL for an edit model only with its projector in the same folder', () => {
    const edit = 'qwen_image_edit_2509_fp8_e4m3fn.safetensors'
    expect(pickGgufQwen25VL([QWEN_GGUF], 'qwen_image_fp8_e4m3fn.safetensors')).toBe(QWEN_GGUF)
    expect(pickGgufQwen25VL([QWEN_GGUF], edit)).toBeUndefined()
    expect(pickGgufQwen25VL([QWEN_GGUF, QWEN_MMPROJ], edit)).toBe(QWEN_GGUF)
    expect(pickGgufQwen25VL([`qwen/${QWEN_GGUF}`, QWEN_MMPROJ], edit)).toBeUndefined()
    // A Gemma 4 or Qwen3 quant is no Qwen2.5-VL.
    expect(pickGgufQwen25VL(['gemma4-12b-with-proj-ltx-2.5-Q4_K_M.gguf', 'Qwen3-4B-Q4_K_M.gguf'], 'qwen_image_fp8_e4m3fn.safetensors')).toBeUndefined()
  })
})

describe('the Wan 2.2 A14B pair loads both halves the same way', () => {
  it('both halves fp8 when the high half is too big for the card', async () => {
    const halves = ['wan2.2_i2v_high_noise_14B_fp16.safetensors', 'wan2.2_i2v_low_noise_14B_fp16.safetensors']
    comfy({ unets: halves })
    host.sniff = { weightBytes: 28.6 * GB, wideWeightBytes: 28.6 * GB }
    const nodes = await getAllNodeInfo()
    Object.assign(nodes as Record<string, unknown>, {
      CLIPLoader: { input: { required: { clip_name: [['umt5_xxl_fp8_e4m3fn_scaled.safetensors']], type: [['wan']] } } },
      VAELoader: { input: { required: { vae_name: [['wan_2.1_vae.safetensors']] } } },
      WanImageToVideo: { input: { required: {} }, output: ['CONDITIONING', 'CONDITIONING', 'LATENT'] },
      EmptyHunyuanLatentVideo: { input: { required: {} } },
      ImageScale: { input: { required: {} } },
      CreateVideo: { input: { required: {} } },
      SaveVideo: { input: { required: {} } },
    })
    const wf = await buildDynamicWorkflow({ ...(run(halves[0]) as object), frames: 33, fps: 16, width: 480, height: 480, inputImage: 'start.png' } as never)
    expect(nodesOf(wf, 'UNETLoader').map(([, node]) => node.inputs)).toEqual([
      { unet_name: halves[0], weight_dtype: 'fp8_e4m3fn' },
      { unet_name: halves[1], weight_dtype: 'fp8_e4m3fn' },
    ])
  })
})
