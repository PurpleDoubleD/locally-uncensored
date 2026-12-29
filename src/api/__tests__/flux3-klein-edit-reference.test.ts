/**
 * Editing with FLUX.3 Image Klein (follow-up to GH #359): "make the bicycle
 * blue" changed the whole picture. LU encoded the source and re-noised it at
 * denoise 0.7 (img2img), so nothing told the model what the picture was before.
 *
 * The official templates image_flux3_klein_distilled_image_edit and
 * image_flux3_klein_image_edit (Comfy-Org/workflow_templates 0b7d926a) hand the
 * source to ReferenceMultiLatent instead: positive, negative and the VAE go in,
 * resolution is "resize" at 1 megapixel, and all three outputs go to the
 * KSampler: both conditionings with the reference on them, and an empty latent
 * of the reference's size, sampled at denoise 1.
 *
 * Run: npx vitest run src/api/__tests__/flux3-klein-edit-reference.test.ts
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
import { applyEditBatch } from '../edit-batch'
import { applyNativeHiresFix } from '../hires-fix'
import { getAllNodeInfo } from '../comfyui-nodes'
import { localFetch } from '../backend'
import { editHiresBase } from '../../lib/edit-hires'
import { classTypes, nodeAt, nodeOf, nodesOf } from './graph-test-support'

const DISTILLED = 'flux3-image-klein-int8-convrot.safetensors'
const BASE = 'flux3-image-klein-base-int8-convrot.safetensors'
const FLUX2 = 'flux2-klein-4b-fp8.safetensors'

const NODES: Record<string, unknown> = {
  UNETLoader: { input: { required: { unet_name: [[DISTILLED, BASE, FLUX2]] } } },
  CLIPLoader: { input: { required: { clip_name: [['qwen3vl_4b_int8_convrot.safetensors', 'qwen_3_4b.safetensors']], type: [['flux2', 'flux3']] } } },
  VAELoader: { input: { required: { vae_name: [['flux2-vae.safetensors']] } } },
  EmptyFlux2LatentImage: { input: { required: {} } },
  KSampler: { input: { required: {} } },
  CLIPTextEncode: { input: { required: {} } },
  VAEDecode: { input: { required: {} } },
  VAEEncode: { input: { required: {} } },
  SaveImage: { input: { required: {} } },
  LoadImage: { input: { required: {} } },
  ReferenceMultiLatent: { input: { required: {} } },
}
const serve = (nodes: Record<string, unknown>) => {
  vi.mocked(getAllNodeInfo).mockResolvedValue(nodes as never)
  vi.mocked(localFetch).mockResolvedValue({ ok: true, json: async () => nodes } as never)
}

const params = (extra: Record<string, unknown> = {}) => ({
  model: DISTILLED, prompt: 'make the bicycle blue', negativePrompt: '',
  sampler: 'euler', scheduler: 'simple',
  width: 1024, height: 1024, steps: 16, cfgScale: 1, seed: 1, batchSize: 1, ...extra,
}) as never
const edit = (extra: Record<string, unknown> = {}) => params({ inputImage: 'bike.png', denoise: 0.7, ...extra })

beforeEach(() => {
  vi.clearAllMocks()
  serve(NODES)
})

describe('FLUX.3 Image Klein edits from the source as a reference', () => {
  it.each([['distilled', DISTILLED], ['base', BASE]])('%s: the graph of the official edit template', async (_name, model) => {
    const wf = await buildDynamicWorkflow(edit({ model }))

    const [refId, ref] = nodeOf(wf, 'ReferenceMultiLatent')!
    expect(nodesOf(wf, 'ReferenceMultiLatent')).toHaveLength(1)
    const [loadId, load] = nodeOf(wf, 'LoadImage')!
    expect(load.inputs.image).toBe('bike.png')
    const [vaeId] = nodeOf(wf, 'VAELoader')!
    expect(ref.inputs).toMatchObject({
      vae: [vaeId, 0], resolution: 'resize', 'resolution.megapixels': 1, 'images.image0': [loadId, 0],
    })
    const text = nodeAt(wf, (ref.inputs.positive as [string, number])[0])!
    expect(text).toMatchObject({ class_type: 'CLIPTextEncode', inputs: { text: 'make the bicycle blue' } })
    expect((ref.inputs.negative as [string, number])[0]).not.toBe((ref.inputs.positive as [string, number])[0])

    // All three outputs go to the sampler, which starts from nothing but noise.
    const [, sampler] = nodeOf(wf, 'KSampler')!
    expect(sampler.inputs).toMatchObject({ positive: [refId, 0], negative: [refId, 1], latent_image: [refId, 2], denoise: 1 })
    // The source is never the starting point, and no unused latent is left.
    expect(classTypes(wf)).not.toContain('VAEEncode')
    expect(classTypes(wf)).not.toContain('EmptyFlux2LatentImage')
  })

  it.each([0.05, 0.95, 1, undefined])('a stored strength of %s changes nothing', async (denoise) => {
    expect(await buildDynamicWorkflow(edit({ denoise }))).toEqual(await buildDynamicWorkflow(edit()))
  })

  it('a batch and Native HiRes keep the reference', async () => {
    const wf = applyEditBatch(await buildDynamicWorkflow(edit({ batchSize: 3 })), 3)
    const [refId] = nodeOf(wf, 'ReferenceMultiLatent')!
    const [, repeat] = nodeOf(wf, 'RepeatLatentBatch')!
    expect(repeat.inputs).toMatchObject({ samples: [refId, 2], amount: 3 })

    const big = applyNativeHiresFix(wf, {
      baseWidth: 1024, baseHeight: 1024, scale: 1.5, denoise: 0.5, steps: 12, upscaleMethod: 'nearest-exact', latentDownscale: 16,
    }).workflow
    const samplers = nodesOf(big, 'KSampler')
    expect(samplers).toHaveLength(2)
    for (const [, s] of samplers) expect(s.inputs).toMatchObject({ positive: [refId, 0], negative: [refId, 1] })
  })

  it('the HiRes size line counts from one megapixel in the shape of the source', () => {
    const base = (width: number, height: number) => editHiresBase({ source: { width, height }, width: 1024, height: 1024, modelType: 'flux3' })
    expect(base(4000, 3000)).toEqual({ width: 1168, height: 880 })
    expect(base(512, 512)).toEqual({ width: 1024, height: 1024 })
  })

  it('asks for the update on a ComfyUI without the node instead of repainting the picture', async () => {
    const { ReferenceMultiLatent: _gone, ...old } = NODES
    serve(old)
    await expect(buildDynamicWorkflow(edit())).rejects.toThrow('Editing with FLUX.3 needs a newer ComfyUI. Update ComfyUI, then try again.')
    // Text to image does not need it.
    await expect(buildDynamicWorkflow(params())).resolves.toBeTruthy()
  })
})

describe('COUNTER-CHECK: nothing else moves', () => {
  it('FLUX.3 text to image has no reference', async () => {
    const wf = await buildDynamicWorkflow(params())
    expect(classTypes(wf)).toContain('EmptyFlux2LatentImage')
    expect(classTypes(wf)).not.toContain('ReferenceMultiLatent')
    expect(classTypes(wf)).not.toContain('LoadImage')
  })

  it('a FLUX.2 edit is built as before', async () => {
    const wf = await buildDynamicWorkflow(edit({ model: FLUX2 }))
    expect(classTypes(wf)).toContain('VAEEncode')
    expect(classTypes(wf)).not.toContain('ReferenceMultiLatent')
    expect(nodeOf(wf, 'KSampler')![1].inputs.denoise).toBe(0.7)
  })

  it('a FLUX.3 edit with a mask is still refused, not run without the mask', async () => {
    await expect(buildDynamicWorkflow(edit({ maskImage: 'mask.png' }))).rejects.toThrow(/with a mask needs/)
  })
})
