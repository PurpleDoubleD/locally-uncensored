/**
 * FLUX.3 Image Klein (black-forest-labs/flux-3-image-klein-comfy) is its own
 * architecture: Qwen3-VL 4B through CLIPLoader(type "flux3"), the FLUX 2 VAE
 * and EmptyFlux2LatentImage (official templates image_flux3_klein_t2i and
 * image_flux3_klein_distilled_t2i). Its file name contains "flux", so it used
 * to be classified as FLUX.1 and ran the T5 + CLIP-L graph; ComfyUI stopped at
 * the KSampler with "mat1 and mat2 shapes cannot be multiplied (256x4096 and
 * 20480x3072)".
 *
 * Run: npx vitest run src/api/__tests__/flux3-image-klein.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../comfyui-nodes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../comfyui-nodes')>()
  return { ...actual, getAllNodeInfo: vi.fn() }
})
vi.mock('../backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../backend')>()
  return { ...actual, localFetch: vi.fn(), comfyuiUrl: (p: string) => `http://test${p}`, backendCall: vi.fn(), isTauri: () => true }
})

import { buildDynamicWorkflow } from '../dynamic-workflow'
import { getAllNodeInfo } from '../comfyui-nodes'
import { backendCall, localFetch } from '../backend'
import { applyHeaderSniff, classifyModel, flux3Sampling, isImageModelType, MODEL_TYPE_DEFAULTS, type ClassifiedModel } from '../comfyui'
import { COMPONENT_REGISTRY } from '../component-registry'
import { classTypes, nodeOf } from './graph-test-support'

const DISTILLED = 'flux3-image-klein-int8-convrot.safetensors'
const BASE = 'flux3-image-klein-base-int8-convrot.safetensors'

// A box that holds the encoders and VAEs of several families side by side,
// as the one the bug was found on did: the FLUX.1 pair, Z-Image's Qwen3 4B,
// Qwen-Image 2.1's Qwen3-VL 8B and the FLUX.3 prompt upsampler.
const CLIPS = [
  'clip_l.safetensors',
  'qwen3.5_9b_flux3_prompt_upsampler_w4a8.safetensors',
  'qwen3vl_4b_int8_convrot.safetensors',
  'qwen3vl_8b_int8_convrot.safetensors',
  'qwen_3_4b.safetensors',
  't5xxl_fp8_e4m3fn.safetensors',
]
const VAES = ['ae.safetensors', 'flux2-vae.safetensors', 'qwen_image_2.1_vae_bf16.safetensors']
const CLIP_TYPES = ['flux', 'flux2', 'flux3', 'krea2', 'qwen_image']

const NODES = {
  UNETLoader: { input: { required: { unet_name: [[DISTILLED, BASE]] } } },
  CLIPLoader: { input: { required: { clip_name: [CLIPS], type: [CLIP_TYPES] } } },
  DualCLIPLoader: { input: { required: { clip_name1: [CLIPS], clip_name2: [CLIPS], type: [CLIP_TYPES] } } },
  VAELoader: { input: { required: { vae_name: [VAES] } } },
  EmptyFlux2LatentImage: { input: { required: {} } },
  EmptySD3LatentImage: { input: { required: {} } },
  KSampler: { input: { required: {} } },
  CLIPTextEncode: { input: { required: {} } },
  VAEDecode: { input: { required: {} } },
  SaveImage: { input: { required: {} } },
}

const params = (model: string) => ({
  model,
  prompt: 'a red bicycle against a brick wall', negativePrompt: '',
  sampler: 'euler', scheduler: 'simple',
  width: 1024, height: 1024, steps: 16, cfgScale: 1, seed: 1, batchSize: 1,
}) as never

describe('FLUX.3 Image Klein', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getAllNodeInfo).mockResolvedValue(NODES as never)
    vi.mocked(localFetch).mockResolvedValue({ ok: true, json: async () => NODES } as never)
  })

  it('is classified as its own image family, not as FLUX.1', () => {
    expect(classifyModel(DISTILLED)).toBe('flux3')
    expect(classifyModel(BASE)).toBe('flux3')
    expect(classifyModel('FLUX-3-image-klein.safetensors')).toBe('flux3')
    expect(isImageModelType('flux3')).toBe(true)
    // The neighbours keep their families.
    expect(classifyModel('flux1-dev.safetensors')).toBe('flux')
    expect(classifyModel('flux2-klein-4b-fp8.safetensors')).toBe('flux2')
  })

  it('builds the template graph: Qwen3-VL 4B as flux3, the FLUX 2 VAE, a Flux2 latent', async () => {
    const wf = await buildDynamicWorkflow(params(DISTILLED))
    expect(classTypes(wf)).not.toContain('DualCLIPLoader')

    const [unetId, unet] = nodeOf(wf, 'UNETLoader')!
    expect(unet.inputs.unet_name).toBe(DISTILLED)
    const [clipId, clip] = nodeOf(wf, 'CLIPLoader')!
    expect(clip.inputs).toMatchObject({ clip_name: 'qwen3vl_4b_int8_convrot.safetensors', type: 'flux3' })
    const [vaeId, vae] = nodeOf(wf, 'VAELoader')!
    expect(vae.inputs.vae_name).toBe('flux2-vae.safetensors')

    const [latentId, latent] = nodeOf(wf, 'EmptyFlux2LatentImage')!
    expect(latent.inputs).toMatchObject({ width: 1024, height: 1024 })
    const [, sampler] = nodeOf(wf, 'KSampler')!
    expect(sampler.inputs.model).toEqual([unetId, 0])
    expect(sampler.inputs.latent_image).toEqual([latentId, 0])
    const [posId, pos] = nodeOf(wf, 'CLIPTextEncode')!
    expect(pos.inputs.clip).toEqual([clipId, 0])
    expect(sampler.inputs.positive).toEqual([posId, 0])
    const [, decode] = nodeOf(wf, 'VAEDecode')!
    expect(decode.inputs.vae).toEqual([vaeId, 0])
  })

  it('names the missing encoder instead of loading another width', async () => {
    const withoutVl4b = CLIPS.filter((c) => !c.startsWith('qwen3vl_4b'))
    const nodes = { ...NODES, CLIPLoader: { input: { required: { clip_name: [withoutVl4b], type: [CLIP_TYPES] } } } }
    vi.mocked(getAllNodeInfo).mockResolvedValue(nodes as never)
    vi.mocked(localFetch).mockResolvedValue({ ok: true, json: async () => nodes } as never)
    await expect(buildDynamicWorkflow(params(DISTILLED))).rejects.toThrow(/qwen3vl_4b/)
  })

  it('defaults follow the official templates: distilled 16 steps at CFG 1, base 50 steps at CFG 3.5', () => {
    expect(MODEL_TYPE_DEFAULTS.flux3).toMatchObject({ steps: 16, cfg: 1, sampler: 'euler', scheduler: 'simple', width: 1024, height: 1024 })
    expect(flux3Sampling(DISTILLED)).toEqual({ steps: 16, cfg: 1, sampler: 'euler', scheduler: 'simple' })
    expect(flux3Sampling(BASE)).toEqual({ steps: 50, cfg: 3.5, sampler: 'euler', scheduler: 'simple' })
  })

  it('a FLUX.3 file under a name without the tag gets its family from the header', async () => {
    // model_sniff.rs answers "flux3" for the content_mode_blocks layout.
    vi.mocked(backendCall).mockImplementation(async (_cmd: string, args: unknown) =>
      (args as { files: Array<{ folder: string; name: string }> }).files.map((f) => ({ ...f, arch: 'flux3', hasTextEncoder: false, hasVae: false })) as never)
    const models: ClassifiedModel[] = [{ name: 'kleinRealism_v1.safetensors', type: classifyModel('kleinRealism_v1.safetensors'), source: 'diffusion_model' }]
    await applyHeaderSniff(models)
    expect(models[0].type).toBe('flux3')
  })

  it('offers the companions from repos that download without a login', () => {
    // black-forest-labs/flux-3-image-klein-comfy is gated (401 without a
    // token). The same files sit ungated at Comfy-Org.
    const spec = COMPONENT_REGISTRY.flux3
    expect(spec.vae?.downloadUrl).toMatch(/^https:\/\/huggingface\.co\/Comfy-Org\/.+\/flux2-vae\.safetensors$/)
    expect(spec.clip?.downloadUrl).toMatch(/^https:\/\/huggingface\.co\/Comfy-Org\/.+\/qwen3vl_4b_int8_convrot\.safetensors$/)
    expect(JSON.stringify(spec)).not.toContain('black-forest-labs')
  })
})

describe('FLUX.3 in an own workflow', () => {
  it('loads through UNETLoader when the folder is not known', async () => {
    const { modelNeedsUnetLoader } = await import('../../lib/own-workflow-fit')
    expect(modelNeedsUnetLoader('flux3')).toBe(true)
  })
})
