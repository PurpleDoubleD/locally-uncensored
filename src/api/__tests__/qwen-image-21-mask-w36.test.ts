/**
 * W36 (Discord general, 15.11.2026): the mask of Edit for Qwen-Image 2.1 on
 * ComfyUI. Until 3.1.9 a masked edit ran only on SD 1.5 / SDXL; Qwen-Image
 * 2.1 refused it, because its encode node takes no mask.
 *
 * The graph, core nodes only (wrapper-node-names.test.ts names their
 * sources): the source and the mask are scaled to the canvas alike, the
 * source is VAE-encoded and SetLatentNoiseMask lets the sampler change only
 * the painted area; the encode node still reads the instruction with the
 * whole picture as reference. After the decode ImageCompositeMasked puts
 * the unpainted pixels back as they were.
 *
 * Run: npx vitest run src/api/__tests__/qwen-image-21-mask-w36.test.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
import { nodeOf } from './graph-test-support'
import { QWEN21_OFFICIAL_MODEL as MODEL } from './qwen21-weights'
import { applyNativeHiresFix } from '../hires-fix'
import { applyEditBatch } from '../edit-batch'
import type { ComfyApiGraph } from '../../types/comfy-graph'

const ENCODER = 'qwen3vl_8b_int8_convrot.safetensors'
const VAE_FILE = 'qwen_image_2.1_vae_bf16.safetensors'
const plain = { input: { required: {} } }
const NODES = {
  UNETLoader: { input: { required: { unet_name: [[MODEL]] } } },
  CLIPLoader: { input: { required: { clip_name: [[ENCODER]] } } },
  VAELoader: { input: { required: { vae_name: [[VAE_FILE]] } } },
  TextEncodeQwenImage21: { input: { required: { clip: ['CLIP'], prompt: ['STRING'], negative_prompt: ['STRING'], resolution: ['INT'] }, optional: { vae: ['VAE'], 'images.image_1': ['IMAGE'] } } },
  EmptyLatentImage: plain, KSampler: plain, CLIPTextEncode: plain, VAEDecode: plain, LoadImage: plain, SaveImage: plain,
  LoadImageMask: plain, ImageScale: plain, MaskToImage: plain, ImageToMask: plain, GrowMask: plain,
  VAEEncode: plain, SetLatentNoiseMask: plain, ImageCompositeMasked: plain, RepeatImageBatch: plain, RepeatLatentBatch: plain,
}

const edit = (extra: Record<string, unknown> = {}) => ({
  model: MODEL, prompt: 'make the jacket red', negativePrompt: '', sampler: 'euler', scheduler: 'simple',
  steps: 25, cfgScale: 1, width: 832, height: 1248, seed: 42, batchSize: 1,
  inputImage: 'lu_source.png', maskImage: 'lu_mask.png', growMaskBy: 6, denoise: 0.7, editShape: 'canvas', ...extra,
})

const input = (wf: ComfyApiGraph, cls: string, key: string) => nodeOf(wf, cls)![1].inputs[key]

beforeEach(() => {
  vi.mocked(getAllNodeInfo).mockResolvedValue(NODES as never)
  vi.mocked(localFetch).mockResolvedValue({
    ok: true,
    json: async () => ({ CLIPLoader: { input: { required: { clip_name: [[ENCODER]] } } }, VAELoader: { input: { required: { vae_name: [[VAE_FILE]] } } } }),
  } as never)
})

describe('a masked Qwen-Image 2.1 edit', () => {
  it('THE WISH: it builds instead of being refused', async () => {
    await expect(buildDynamicWorkflow(edit() as never)).resolves.toBeTruthy()
  })

  it('the sampler starts from the encoded source with the mask as its noise mask', async () => {
    const wf = await buildDynamicWorkflow(edit() as never)
    const [maskedId, masked] = nodeOf(wf, 'SetLatentNoiseMask')!
    expect(input(wf, 'KSampler', 'latent_image')).toEqual([maskedId, 0])
    const [encId] = nodeOf(wf, 'VAEEncode')!
    expect(masked.inputs.samples).toEqual([encId, 0])
    expect(masked.inputs.mask).toEqual([nodeOf(wf, 'GrowMask')![0], 0])
    expect(input(wf, 'GrowMask', 'expand')).toBe(6)
    expect(nodeOf(wf, 'EmptyLatentImage')).toBeUndefined()
  })

  it('source and mask are scaled to the canvas alike, the mask read from its red channel', async () => {
    const wf = await buildDynamicWorkflow(edit() as never)
    const scales = Object.values(wf).filter((node) => node.class_type === 'ImageScale')
    expect(scales).toHaveLength(2)
    for (const scale of scales) expect(scale.inputs).toMatchObject({ width: 832, height: 1248, crop: 'center' })
    expect(input(wf, 'LoadImageMask', 'image')).toBe('lu_mask.png')
    expect(input(wf, 'LoadImageMask', 'channel')).toBe('red')
    expect(input(wf, 'ImageToMask', 'channel')).toBe('red')
  })

  it('the instruction still reads the whole picture as its reference', async () => {
    const wf = await buildDynamicWorkflow(edit() as never)
    const enc = nodeOf(wf, 'TextEncodeQwenImage21')![1]
    const loads = Object.entries(wf).filter(([, node]) => node.class_type === 'LoadImage')
    expect(loads.map(([, node]) => node.inputs?.image)).toEqual(['lu_source.png', 'lu_source.png'])
    expect(loads.some(([id]) => JSON.stringify(enc.inputs['images.image_1']) === JSON.stringify([id, 0]))).toBe(true)
    expect(enc.inputs.prompt).toBe('make the jacket red')
  })

  it('outside the mask the saved picture is the source as it was', async () => {
    const wf = await buildDynamicWorkflow(edit() as never)
    const [compositeId, composite] = nodeOf(wf, 'ImageCompositeMasked')!
    expect(composite.inputs).toMatchObject({ x: 0, y: 0, resize_source: false })
    expect(composite.inputs.source).toEqual([nodeOf(wf, 'VAEDecode')![0], 0])
    expect(composite.inputs.mask).toEqual([nodeOf(wf, 'GrowMask')![0], 0])
    const [sourceScaleId] = Object.entries(wf).find(([, node]) => node.class_type === 'ImageScale' && node.inputs?.upscale_method === 'lanczos')!
    expect(composite.inputs.destination).toEqual([sourceScaleId, 0])
    expect(input(wf, 'SaveImage', 'images')).toEqual([compositeId, 0])
  })

  it('a batch gets the source once per picture, and the edit batch repeats the masked latent', async () => {
    const wf = applyEditBatch(await buildDynamicWorkflow(edit({ batchSize: 3 }) as never), 3)
    expect(input(wf, 'RepeatImageBatch', 'amount')).toBe(3)
    expect(input(wf, 'ImageCompositeMasked', 'destination')).toEqual([nodeOf(wf, 'RepeatImageBatch')![0], 0])
    const [repeatId, repeat] = nodeOf(wf, 'RepeatLatentBatch')!
    expect(repeat.inputs.samples).toEqual([nodeOf(wf, 'SetLatentNoiseMask')![0], 0])
    expect(input(wf, 'KSampler', 'latent_image')).toEqual([repeatId, 0])
  })

  it('Native HiRes is refused for it, as for every masked edit', async () => {
    const wf = await buildDynamicWorkflow(edit() as never)
    expect(() => applyNativeHiresFix(wf, { baseWidth: 832, baseHeight: 1248, scale: 1.5, denoise: 0.4, steps: 10, upscaleMethod: 'bislerp', latentDownscale: 16 }))
      .toThrow(/Clear the mask/)
  })
})

describe('COUNTER-CHECK', () => {
  it('without a mask the edit is the one it was: latent from the encode node, nothing composited', async () => {
    const wf = await buildDynamicWorkflow(edit({ maskImage: undefined, editShape: undefined }) as never)
    expect(nodeOf(wf, 'SetLatentNoiseMask')).toBeUndefined()
    expect(nodeOf(wf, 'ImageCompositeMasked')).toBeUndefined()
    expect(input(wf, 'KSampler', 'latent_image')).toEqual([nodeOf(wf, 'TextEncodeQwenImage21')![0], 2])
  })

  it('a ComfyUI without the mask nodes refuses with their names, it never drops the mask', async () => {
    const { SetLatentNoiseMask: _gone, ...older } = NODES
    vi.mocked(getAllNodeInfo).mockResolvedValue(older as never)
    await expect(buildDynamicWorkflow(edit() as never)).rejects.toThrow(/SetLatentNoiseMask/)
  })
})
