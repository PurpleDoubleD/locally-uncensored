/**
 * A69 (Discord help-chat, 24.11.2026): Animate with Wan 2.2 Rapid AIO v10 Q4
 * and a start plus an end picture stopped in the KSampler, with the Qwen VAE
 * in the run instead of the Wan one.
 *
 * Cause: the VAE override of the advanced settings is an image setting (its
 * field only shows for pictures), but the pick is remembered, and the video
 * run carried it along. A Qwen VAE chosen once for Krea or Qwen-Image then
 * replaced the Wan VAE the builder picks for the model, and its latent does
 * not fit the Wan sampler.
 *
 * Run: npx vitest run src/api/__tests__/animate-keeps-the-wan-vae-a69.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../comfyui-nodes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../comfyui-nodes')>()
  return { ...actual, getAllNodeInfo: vi.fn() }
})
vi.mock('../backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../backend')>()
  return { ...actual, localFetch: vi.fn(), comfyuiUrl: (p: string) => `http://test${p}` }
})

import { buildDynamicWorkflow } from '../dynamic-workflow'
import { getAllNodeInfo } from '../comfyui-nodes'
import { localFetch } from '../backend'
import { nodeAt, nodeOf } from './graph-test-support'
import { localEndFrame } from '../../lib/frame-refs'

const RAPID = 'wan2.2-i2v-rapid-aio-v10-Q4_K_M.gguf'
const QWEN_VAE = 'qwen_image_vae.safetensors'
const QWEN21_VAE = 'qwen_image_2.1_vae_bf16.safetensors'
const WAN_VAE = 'wan_2.1_vae.safetensors'
const SDXL = 'juggernautXL_v10.safetensors'

const wanCond = (optional: Record<string, unknown>) => ({
  input: {
    required: { positive: ['CONDITIONING'], negative: ['CONDITIONING'], vae: ['VAE'], width: ['INT'], height: ['INT'], length: ['INT'], batch_size: ['INT'] },
    optional,
  },
  output: ['CONDITIONING', 'CONDITIONING', 'LATENT'],
})

const NODES = {
  UnetLoaderGGUF: { input: { required: { unet_name: [[RAPID]] } } },
  UNETLoader: { input: { required: { unet_name: [[RAPID]] } } },
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [[SDXL]] } } },
  CLIPLoader: { input: { required: { clip_name: [['umt5_xxl_fp8_e4m3fn_scaled.safetensors']] } } },
  VAELoader: { input: { required: { vae_name: [[QWEN21_VAE, QWEN_VAE, WAN_VAE]] } } },
  WanImageToVideo: wanCond({ start_image: ['IMAGE'] }),
  WanFirstLastFrameToVideo: wanCond({ start_image: ['IMAGE'], end_image: ['IMAGE'] }),
  EmptyHunyuanLatentVideo: { input: { required: {} } },
  EmptyLatentImage: { input: { required: {} } },
  ModelSamplingSD3: { input: { required: { model: ['MODEL'], shift: ['FLOAT'] } } },
  KSampler: { input: { required: {} } },
  CLIPTextEncode: { input: { required: {} } },
  CLIPSetLastLayer: { input: { required: {} } },
  VAEDecode: { input: { required: {} } },
  LoadImage: { input: { required: {} } },
  VHS_VideoCombine: { input: { required: {} } },
  SaveAnimatedWEBP: { input: { required: {} } },
  SaveImage: { input: { required: {} } },
}

beforeEach(() => {
  vi.mocked(getAllNodeInfo).mockResolvedValue(NODES as never)
  vi.mocked(localFetch).mockImplementation((async () => ({
    ok: true, status: 200, json: async () => NODES, text: async () => JSON.stringify(NODES),
  })) as never)
})

const animate = (extra: Record<string, unknown> = {}) => ({
  model: RAPID, prompt: 'she turns and smiles', negativePrompt: '',
  sampler: 'euler', scheduler: 'simple', steps: 4, cfgScale: 1, width: 832, height: 480,
  seed: 42, batchSize: 1, frames: 81, fps: 16, inputImage: 'start.png', endImage: 'end.png', ...extra,
}) as never

/** The VAE file a node's `vae` input (or a VAEDecode's) is wired to. */
const vaeFileOf = (wf: Parameters<typeof nodeAt>[0], ref: unknown) => {
  const [id] = ref as [string, number]
  return nodeAt(wf, id)!.inputs.vae_name
}

describe('A69: Animate keeps the Wan VAE whatever the image VAE override says', () => {
  it('the Rapid AIO file takes a start and an end picture', () => {
    expect(localEndFrame(RAPID)).toBe(true)
  })

  it('a remembered Qwen VAE does not reach the first and last frame run', async () => {
    const wf = await buildDynamicWorkflow(animate({ vae: QWEN_VAE }))
    const flf = nodeOf(wf, 'WanFirstLastFrameToVideo')![1]
    expect(vaeFileOf(wf, flf.inputs.vae)).toBe(WAN_VAE)
    expect(vaeFileOf(wf, nodeOf(wf, 'VAEDecode')![1].inputs.vae)).toBe(WAN_VAE)
    const loaders = Object.values(wf).filter((n) => n.class_type === 'VAELoader').map((n) => n.inputs?.vae_name)
    expect(loaders).toEqual([WAN_VAE])
  })

  it('nor the Qwen-Image 2.1 one, nor a start picture alone', async () => {
    const wf = await buildDynamicWorkflow(animate({ vae: QWEN21_VAE, endImage: undefined }))
    expect(vaeFileOf(wf, nodeOf(wf, 'WanImageToVideo')![1].inputs.vae)).toBe(WAN_VAE)
    expect(vaeFileOf(wf, nodeOf(wf, 'VAEDecode')![1].inputs.vae)).toBe(WAN_VAE)
  })

  it('a remembered clip skip stays off the video run too', async () => {
    const wf = await buildDynamicWorkflow(animate({ clipSkip: 2 }))
    expect(Object.values(wf).some((n) => n.class_type === 'CLIPSetLastLayer')).toBe(false)
  })

  it('COUNTER-CHECK: a picture still takes the VAE picked in the advanced settings', async () => {
    const wf = await buildDynamicWorkflow({
      model: SDXL, prompt: 'a house', negativePrompt: '', sampler: 'euler', scheduler: 'normal',
      steps: 20, cfgScale: 7, width: 1024, height: 1024, seed: 1, batchSize: 1, vae: QWEN_VAE,
    } as never)
    expect(vaeFileOf(wf, nodeOf(wf, 'VAEDecode')![1].inputs.vae)).toBe(QWEN_VAE)
  })
})
