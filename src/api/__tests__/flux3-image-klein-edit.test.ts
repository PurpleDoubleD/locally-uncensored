/**
 * FLUX.3 Image Klein edits by reference (official template
 * image_flux3_klein_distilled_image_edit): the source, scaled to about a
 * megapixel and encoded, goes onto both conditionings, and the sampler starts
 * from that latent times 0.0 at denoise 1.0. Before, an input image took the
 * img2img path (VAEEncode of the source, denoise 0.7), which re-noised the
 * whole picture: asked to turn a red bicycle blue, the run on a 7900 XTX
 * (29.12.2026) also changed the wall, the leaves and the bicycle's shape.
 *
 * Run: npx vitest run src/api/__tests__/flux3-image-klein-edit.test.ts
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
import { editsByReference, readsEditStrength } from '../../lib/edit-references'
import { classTypes, nodeAt, nodeOf, nodesOf } from './graph-test-support'

const DISTILLED = 'flux3-image-klein-int8-convrot.safetensors'

const NODES = {
  UNETLoader: { input: { required: { unet_name: [[DISTILLED]] } } },
  CLIPLoader: { input: { required: { clip_name: [['qwen3vl_4b_int8_convrot.safetensors']], type: [['flux2', 'flux3']] } } },
  VAELoader: { input: { required: { vae_name: [['flux2-vae.safetensors']] } } },
  EmptyFlux2LatentImage: { input: { required: {} } },
  KSampler: { input: { required: {} } },
  CLIPTextEncode: { input: { required: {} } },
  VAEDecode: { input: { required: {} } },
  VAEEncode: { input: { required: {} } },
  SaveImage: { input: { required: {} } },
  LoadImage: { input: { required: {} } },
  ImageScaleToTotalPixels: { input: { required: {} } },
  ReferenceLatent: { input: { required: {} } },
  LatentMultiply: { input: { required: {} } },
}

const params = (extra: Record<string, unknown> = {}) => ({
  model: DISTILLED,
  prompt: 'the same bicycle, painted blue', negativePrompt: '',
  sampler: 'euler', scheduler: 'simple',
  width: 1024, height: 1024, steps: 16, cfgScale: 1, seed: 1, batchSize: 1,
  ...extra,
}) as never

describe('FLUX.3 Image Klein edit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getAllNodeInfo).mockResolvedValue(NODES as never)
    vi.mocked(localFetch).mockResolvedValue({ ok: true, json: async () => NODES } as never)
  })

  it('puts the scaled source on both conditionings and samples an empty latent of its size at denoise 1', async () => {
    const wf = await buildDynamicWorkflow(params({ inputImage: 'bike.png', denoise: 0.7 }))
    expect(classTypes(wf)).not.toContain('EmptyFlux2LatentImage')

    const [loadId, load] = nodeOf(wf, 'LoadImage')!
    expect(load.inputs.image).toBe('bike.png')
    const [scaleId, scale] = nodeOf(wf, 'ImageScaleToTotalPixels')!
    expect(scale.inputs).toMatchObject({ image: [loadId, 0], megapixels: 1 })
    const [vaeId] = nodeOf(wf, 'VAELoader')!
    const [encId, enc] = nodeOf(wf, 'VAEEncode')!
    expect(enc.inputs).toEqual({ pixels: [scaleId, 0], vae: [vaeId, 0] })

    const refs = nodesOf(wf, 'ReferenceLatent')
    expect(refs).toHaveLength(2)
    for (const [, ref] of refs) expect(ref.inputs.latent).toEqual([encId, 0])

    const [, sampler] = nodeOf(wf, 'KSampler')!
    expect(sampler.inputs.denoise).toBe(1)
    const pos = nodeAt(wf, (sampler.inputs.positive as [string, number])[0])!
    const neg = nodeAt(wf, (sampler.inputs.negative as [string, number])[0])!
    expect(pos.class_type).toBe('ReferenceLatent')
    expect(neg.class_type).toBe('ReferenceLatent')
    expect(nodeAt(wf, (pos.inputs.conditioning as [string, number])[0])!.class_type).toBe('CLIPTextEncode')

    const latent = nodeAt(wf, (sampler.inputs.latent_image as [string, number])[0])!
    expect(latent).toMatchObject({ class_type: 'LatentMultiply', inputs: { samples: [encId, 0], multiplier: 0 } })
  })

  it('text to image is unchanged', async () => {
    const wf = await buildDynamicWorkflow(params())
    expect(classTypes(wf)).toContain('EmptyFlux2LatentImage')
    expect(classTypes(wf)).not.toContain('ReferenceLatent')
    expect(classTypes(wf)).not.toContain('VAEEncode')
  })

  it('asks for a newer ComfyUI without the reference nodes', async () => {
    const { ReferenceLatent: _r, LatentMultiply: _l, ...old } = NODES
    vi.mocked(getAllNodeInfo).mockResolvedValue(old as never)
    vi.mocked(localFetch).mockResolvedValue({ ok: true, json: async () => old } as never)
    await expect(buildDynamicWorkflow(params({ inputImage: 'bike.png', denoise: 0.7 }))).rejects.toThrow(/newer ComfyUI/)
  })

  it('Create shows no strength slider for it', () => {
    expect(editsByReference('flux3')).toBe(true)
    expect(readsEditStrength('flux3', DISTILLED)).toBe(false)
    expect(editsByReference('flux2')).toBe(false)
    expect(editsByReference('sdxl')).toBe(false)
  })
})
