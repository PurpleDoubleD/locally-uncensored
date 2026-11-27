/**
 * C55 (phreaky_p, Discord 08.11.2026): two or three trained characters in one
 * picture. Each LoRA rides as a ComfyUI hook on its own masked area, never on
 * the model as a whole, so the faces do not melt into one person.
 *
 * Run: npx vitest run src/api/__tests__/two-characters-in-one-picture.test.ts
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

import { buildDynamicWorkflow, WorkflowUnavailableError } from '../dynamic-workflow'
import { getAllNodeInfo } from '../comfyui-nodes'
import { localFetch } from '../backend'
import { areaSpan, castProblem, regionPrompt, type CharacterRegion } from '../character-regions'
import type { ComfyApiGraph } from '../../types/comfy-graph'

const UNET = 'z_image_bf16.safetensors'
const ENCODER = 'qwen_3_4b.safetensors'
const VAE = 'ae.safetensors'
const ANNA = 'char_anna_zimage.safetensors'
const BORIS = 'char_boris_zimage.safetensors'
const CLARA = 'char_clara_zimage.safetensors'
const LORAS = [ANNA, BORIS, CLARA]

const loraEnum = { input: { required: { lora_name: [LORAS], strength_model: ['FLOAT', {}] } } }
const plain = { input: { required: {} } }
const NODES: Record<string, unknown> = {
  UNETLoader: { input: { required: { unet_name: [[UNET]], weight_dtype: [['default']] } } },
  CLIPLoader: { input: { required: { clip_name: [[ENCODER]], type: [['qwen_image']] } } },
  VAELoader: { input: { required: { vae_name: [[VAE]] } } },
  LoraLoader: loraEnum,
  CreateHookLoraModelOnly: loraEnum,
  LoraLoaderModelOnly: loraEnum,
  DifferentialDiffusion: { input: { required: {} } },
  SetLatentNoiseMask: { input: { required: {} } },
  EmptySD3LatentImage: plain, KSampler: plain, CLIPTextEncode: plain, VAEDecode: plain, SaveImage: plain,
  ConditioningSetProperties: plain, ConditioningCombine: plain,
  SolidMask: plain, MaskComposite: plain, FeatherMask: plain, InvertMask: plain,
}

const run = (regions?: CharacterRegion[], extra: Record<string, unknown> = {}) => ({
  model: UNET, prompt: 'two friends on a park bench, golden hour', negativePrompt: '',
  sampler: 'res_multistep', scheduler: 'simple', steps: 8, cfgScale: 1,
  width: 1216, height: 832, seed: 7, batchSize: 1,
  ...(regions ? { characterRegions: regions } : {}),
  ...extra,
}) as never

const anna: CharacterRegion = { lora: ANNA, strength: 0.9, trigger: 'anna', prompt: 'red coat, laughing', area: 'left' }
const boris: CharacterRegion = { lora: BORIS, strength: 1, trigger: 'boris', prompt: 'grey beard, reading', area: 'right' }

const of = (wf: ComfyApiGraph, cls: string) => Object.entries(wf).filter(([, v]) => v.class_type === cls)

beforeEach(() => {
  vi.mocked(getAllNodeInfo).mockResolvedValue(NODES as never)
  vi.mocked(localFetch).mockResolvedValue({ ok: true, json: async () => NODES } as never)
})

describe('two characters in one picture', () => {
  it('without a cast the graph has no hooks or masks (one character stays as it was)', async () => {
    const wf = await buildDynamicWorkflow(run(), 'zimage')
    expect(of(wf, 'CreateHookLoraModelOnly')).toHaveLength(0)
    expect(of(wf, 'ConditioningSetProperties')).toHaveLength(0)
    expect(of(wf, 'SolidMask')).toHaveLength(0)
  })

  it("'areas' hooks each LoRA onto its own masked area, never on the model", async () => {
    const wf = await buildDynamicWorkflow(run([anna, boris], { characterMode: 'areas' }), 'zimage')
    expect(of(wf, 'LoraLoader')).toHaveLength(0)
    const hooks = of(wf, 'CreateHookLoraModelOnly').map(([, v]) => v.inputs ?? {})
    expect(hooks).toEqual([
      { lora_name: ANNA, strength_model: 0.9 },
      { lora_name: BORIS, strength_model: 1 },
    ])
    const props = of(wf, 'ConditioningSetProperties').map(([, v]) => v.inputs ?? {})
    // Two character areas with a hook and a mask, plus the scene with a mask and no hook.
    expect(props.filter((p) => p.hooks)).toHaveLength(2)
    expect(props.filter((p) => !p.hooks && p.mask)).toHaveLength(1)
    const texts = of(wf, 'CLIPTextEncode').map(([, v]) => (v.inputs ?? {}).text)
    expect(texts).toContain('anna, red coat, laughing. two friends on a park bench, golden hour')
    expect(texts).toContain('boris, grey beard, reading. two friends on a park bench, golden hour')
  })

  it('the sampler reads the combined conditioning', async () => {
    const wf = await buildDynamicWorkflow(run([anna, boris]), 'zimage')
    const [, sampler] = of(wf, 'KSampler')[0]
    const pos = sampler.inputs!.positive as [string, number]
    expect(wf[pos[0]].class_type).toBe('ConditioningCombine')
  })

  it('places the areas left and right with a soft inner seam only', async () => {
    const wf = await buildDynamicWorkflow(run([anna, boris]), 'zimage')
    const feathers = of(wf, 'FeatherMask').map(([, v]) => v.inputs ?? {})
    expect(feathers[0]).toMatchObject({ left: 0, right: 73 })
    expect(feathers[1]).toMatchObject({ left: 73, right: 0 })
    const placed = of(wf, 'MaskComposite').map(([, v]) => v.inputs ?? {}).filter((i) => typeof i.x === 'number' && i.x > 0)
    expect(placed.map((p) => p.x)).toEqual([608])
  })

  it('fades the seam on the area itself, not on the edges of the picture', async () => {
    // FeatherMask fades the edges of the mask it is handed. Handed the whole
    // canvas, the fade lands on the picture's edges and the seam stays hard.
    const wf = await buildDynamicWorkflow(run([anna, boris]), 'zimage')
    for (const [, f] of of(wf, 'FeatherMask')) {
      const fed = wf[(f.inputs!.mask as [string, number])[0]]
      expect(fed.class_type).toBe('SolidMask')
      expect(fed.inputs!.value).toBe(1)
      expect(fed.inputs!.width).toBe(608)
    }
    // And the faded block is what goes onto the canvas at its place.
    const feathered = new Set(of(wf, 'FeatherMask').map(([id]) => id))
    const onto = of(wf, 'MaskComposite').filter(([, v]) => feathered.has(((v.inputs ?? {}).source as [string, number])[0]))
    expect(onto.map(([, v]) => v.inputs!.x)).toEqual([0, 608])
  })

  it('three characters split the picture in thirds', () => {
    expect(areaSpan('left', 3)).toEqual({ x0: 0, x1: 1 / 3 })
    expect(areaSpan('center', 3)).toEqual({ x0: 1 / 3, x1: 2 / 3 })
    expect(areaSpan('center', 2)).toEqual({ x0: 0.25, x1: 0.75 })
  })

  it('refuses two characters on one place and a fourth one', async () => {
    expect(castProblem([anna, { ...boris, area: 'left' }])).toMatch(/own place/)
    expect(castProblem([anna, { ...anna, area: 'right' }])).toMatch(/twice/)
    const four = ['left', 'center', 'right', 'left'].map((area, i) => ({ ...anna, lora: `x${i}`, area })) as CharacterRegion[]
    expect(castProblem(four)).toMatch(/up to 3/)
    const err = await buildDynamicWorkflow(run([anna, { ...boris, area: 'left' }]), 'zimage').catch((e) => e)
    expect(err).toBeInstanceOf(WorkflowUnavailableError)
  })

  it('says so on a model other than Z Image instead of dropping the cast', async () => {
    vi.mocked(getAllNodeInfo).mockResolvedValue({ ...NODES, CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sdxl.safetensors']] } } } } as never)
    const err = await buildDynamicWorkflow({ ...(run([anna, boris]) as object), model: 'sdxl.safetensors' } as never, 'sdxl').catch((e) => e)
    expect(err).toBeInstanceOf(WorkflowUnavailableError)
    expect(err.message).toMatch(/Z Image/)
  })

  it('an older ComfyUI without hook nodes is told to update for a hooked mode', async () => {
    const { CreateHookLoraModelOnly: _gone, ...older } = NODES
    vi.mocked(getAllNodeInfo).mockResolvedValue(older as never)
    const err = await buildDynamicWorkflow(run([anna, boris], { characterMode: 'areas' }), 'zimage').catch((e) => e)
    expect(err).toBeInstanceOf(WorkflowUnavailableError)
    expect(err.message).toMatch(/CreateHookLoraModelOnly/)
  })

  it('the default needs no hook node at all', async () => {
    const { CreateHookLoraModelOnly: _gone, ...older } = NODES
    vi.mocked(getAllNodeInfo).mockResolvedValue(older as never)
    const wf = await buildDynamicWorkflow(run([anna, boris]), 'zimage')
    expect(of(wf, 'LoraLoaderModelOnly').map(([, v]) => v.inputs?.lora_name)).toEqual([ANNA, BORIS])
  })

  it("'areas' is one pass, no paint-over", async () => {
    const wf = await buildDynamicWorkflow(run([anna, boris], { characterMode: 'areas' }), 'zimage')
    expect(of(wf, 'KSampler')).toHaveLength(1)
    expect(of(wf, 'LoraLoaderModelOnly')).toHaveLength(0)
  })

  it("'refine' paints each character over in its own area with only its LoRA", async () => {
    const wf = await buildDynamicWorkflow(run([anna, boris], { characterMode: 'refine' }), 'zimage')
    // The composition pass has the areas' prompts, but no hook.
    expect(of(wf, 'CreateHookLoraModelOnly')).toHaveLength(0)
    const samplers = of(wf, 'KSampler')
    expect(samplers).toHaveLength(3)
    const loras = of(wf, 'LoraLoaderModelOnly').map(([, v]) => v.inputs ?? {})
    expect(loras.map((l) => l.lora_name)).toEqual([ANNA, BORIS])
    // Each LoRA loads on the plain model, not on the one before it.
    expect(new Set(loras.map((l) => JSON.stringify(l.model))).size).toBe(1)
    const [, second] = samplers[1]
    const [, third] = samplers[2]
    expect(second.inputs?.denoise).toBe(0.55)
    // The paint-overs chain: the third reads the second's latent through its mask.
    const masked = wf[(third.inputs!.latent_image as [string, number])[0]]
    expect(masked.class_type).toBe('SetLatentNoiseMask')
    expect((masked.inputs!.samples as [string, number])[0]).toBe(samplers[1][0])
    // The picture is decoded from the last paint-over.
    const [, decode] = of(wf, 'VAEDecode')[0]
    expect((decode.inputs!.samples as [string, number])[0]).toBe(samplers[2][0])
  })

  it("the default is 'refine': no hooks, a composition pass, then one paint-over per character", async () => {
    const wf = await buildDynamicWorkflow(run([anna, boris]), 'zimage')
    expect(of(wf, 'CreateHookLoraModelOnly')).toHaveLength(0)
    expect(of(wf, 'KSampler')).toHaveLength(3)
  })

  it("'areas+refine' still hooks the first pass, then paints over", async () => {
    const wf = await buildDynamicWorkflow(run([anna, boris], { characterMode: 'areas+refine' }), 'zimage')
    expect(of(wf, 'CreateHookLoraModelOnly')).toHaveLength(2)
    expect(of(wf, 'KSampler')).toHaveLength(3)
  })

  it('the trigger word leads the area prompt once', () => {
    expect(regionPrompt('anna', 'anna in a red coat', 'park')).toBe('anna in a red coat. park')
    expect(regionPrompt('anna', '', 'park')).toBe('anna. park')
  })
})
