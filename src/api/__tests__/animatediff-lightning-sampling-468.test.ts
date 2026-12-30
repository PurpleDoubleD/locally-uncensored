/**
 * GH #468: a clip with the "AnimateDiff Lightning" motion model came out burnt
 * and took three times as long. Lightning is distilled for a few steps at
 * CFG 1; LU sampled it with the SD 1.5 checkpoint's 25 steps at CFG 7, because
 * nothing read MODEL_TYPE_DEFAULTS.animatediff_lightning.
 *
 * The numbers are the official ones (huggingface.co/ByteDance/
 * AnimateDiff-Lightning @ 027c893e, comfyui/animatediff_lightning_workflow.json:
 * KSampler 4 steps, CFG 1, euler, sgm_uniform). Its note: "Make sure using the
 * correct inference step corresponding to the loaded checkpoint", and the
 * repository ships 1, 2, 4 and 8 step files.
 *
 * Run: npx vitest run src/api/__tests__/animatediff-lightning-sampling-468.test.ts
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
import { buildTxt2VidWorkflow, MODEL_TYPE_DEFAULTS, type ModelType, type VideoParams } from '../comfyui'
import { MODEL_TYPE_DEFAULTS as CREATE_DEFAULTS } from '../../stores/createStore'
import { getAllNodeInfo } from '../comfyui-nodes'
import { localFetch } from '../backend'
import { nodeOf } from './graph-test-support'

const LIGHTNING = 'animatediff_lightning_4step_comfyui.safetensors'
const V3 = 'v3_sd15_mm.ckpt'
const CHECKPOINT = 'dreamshaper_8.safetensors'

function serve(motion: string[]) {
  const nodes: Record<string, unknown> = {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [[CHECKPOINT]] } } },
    ADE_LoadAnimateDiffModel: { input: { required: { model_name: [motion] } } },
    ADE_ApplyAnimateDiffModelSimple: { input: { required: {} } },
    ADE_UseEvolvedSampling: { input: { required: {} } },
    CLIPTextEncode: { input: { required: {} } },
    EmptyLatentImage: { input: { required: {} } },
    KSampler: { input: { required: {} } },
    VAEDecode: { input: { required: {} } },
    SaveImage: { input: { required: {} } },
    VHS_VideoCombine: { input: { required: {} } },
  }
  vi.mocked(getAllNodeInfo).mockResolvedValue(nodes as never)
  vi.mocked(localFetch).mockResolvedValue({ ok: true, json: async () => nodes } as never)
}

/** LU's start values for an SD 1.5 checkpoint nobody touched. */
const params = (extra: Partial<VideoParams> = {}): VideoParams => ({
  model: CHECKPOINT, prompt: 'a red bicycle', negativePrompt: '',
  steps: 25, cfgScale: 7, sampler: 'euler_ancestral', scheduler: 'normal',
  width: 512, height: 512, seed: 1, batchSize: 1, frames: 16, fps: 8, ...extra,
})

const builders: Array<[string, (p: VideoParams, type?: ModelType) => ReturnType<typeof buildDynamicWorkflow>]> = [
  ['the builder of Create', (p, type = 'sd15') => buildDynamicWorkflow(p, type)],
  ['the older builder', (p) => buildTxt2VidWorkflow(p, 'animatediff')],
]

const sampling = (wf: Awaited<ReturnType<typeof buildDynamicWorkflow>>) => {
  const { steps, cfg, sampler_name, scheduler, denoise } = nodeOf(wf, 'KSampler')![1].inputs
  return { steps, cfg, sampler_name, scheduler, denoise }
}

beforeEach(() => vi.clearAllMocks())

describe.each(builders)('AnimateDiff Lightning, %s', (_name, build) => {
  it('samples with the numbers of the official workflow', async () => {
    serve([LIGHTNING])
    const wf = await build(params())
    expect(nodeOf(wf, 'ADE_LoadAnimateDiffModel')![1].inputs.model_name).toBe(LIGHTNING)
    expect(sampling(wf)).toEqual({ steps: 4, cfg: 1, sampler_name: 'euler', scheduler: 'sgm_uniform', denoise: 1 })
  })

  it.each([
    ['animatediff_lightning_1step_comfyui.safetensors', 1],
    ['animatediff_lightning_2step_comfyui.safetensors', 2],
    ['animatediff_lightning_8step_comfyui.safetensors', 8],
    ['SD15\\AnimateDiff-Lightning-8-Step.safetensors', 8],
    ['animatediff_lightning.safetensors', 4],
  ])('%s runs the steps it was made for', async (file, steps) => {
    serve([file])
    expect(sampling(await build(params()))).toMatchObject({ steps, cfg: 1 })
  })

  it('a value the user changed stays, the untouched ones are Lightning\'s', async () => {
    serve([LIGHTNING])
    expect(sampling(await build(params({ cfgScale: 2 }))))
      .toEqual({ steps: 4, cfg: 2, sampler_name: 'euler', scheduler: 'sgm_uniform', denoise: 1 })
    expect(sampling(await build(params({ steps: 6, sampler: 'dpmpp_2m', scheduler: 'karras' }))))
      .toEqual({ steps: 6, cfg: 1, sampler_name: 'dpmpp_2m', scheduler: 'karras', denoise: 1 })
  })

  it.each([V3, 'mm_sd_v15_v2.ckpt', 'AnimateLCM_sd15_t2v.ckpt'])('COUNTER-CHECK: %s samples exactly what was sent', async (file) => {
    // Lightning is installed too, but it is not the one in the graph.
    serve([file, LIGHTNING])
    const wf = await build(params())
    expect(nodeOf(wf, 'ADE_LoadAnimateDiffModel')![1].inputs.model_name).toBe(file)
    expect(sampling(wf)).toEqual({ steps: 25, cfg: 7, sampler_name: 'euler_ancestral', scheduler: 'normal', denoise: 1 })
  })
})

it('everything but the four sampler values is the graph of any other motion model', async () => {
  const strip = (wf: Awaited<ReturnType<typeof buildDynamicWorkflow>>) => {
    const copy = structuredClone(wf)
    const s = nodeOf(copy, 'KSampler')![1].inputs as Record<string, unknown>
    for (const k of ['steps', 'cfg', 'sampler_name', 'scheduler']) delete s[k]
    delete (nodeOf(copy, 'ADE_LoadAnimateDiffModel')![1].inputs as Record<string, unknown>).model_name
    return copy
  }
  serve([LIGHTNING])
  const fast = await buildDynamicWorkflow(params(), 'sd15')
  serve([V3])
  expect(strip(fast)).toEqual(strip(await buildDynamicWorkflow(params(), 'sd15')))
})

it('a picture from the same checkpoint keeps its values', async () => {
  serve([LIGHTNING])
  const { frames: _f, fps: _r, ...picture } = params()
  expect(sampling(await buildDynamicWorkflow(picture, 'sd15')))
    .toEqual({ steps: 25, cfg: 7, sampler_name: 'euler_ancestral', scheduler: 'normal', denoise: 1 })
})

it.each(['sd15', 'unknown'] as const)('the values Create starts a %s checkpoint with count as untouched', async (family) => {
  serve([LIGHTNING])
  const { steps, cfgScale, sampler, scheduler } = CREATE_DEFAULTS[family]
  expect(sampling(await buildDynamicWorkflow(params({ model: 'my_merge.safetensors', steps, cfgScale, sampler, scheduler }), 'sd15')))
    .toMatchObject({ steps: 4, cfg: 1, sampler_name: 'euler', scheduler: 'sgm_uniform' })
  const chat = MODEL_TYPE_DEFAULTS[family]
  expect(sampling(await buildDynamicWorkflow(params({ model: 'my_merge.safetensors', steps: chat.steps, cfgScale: chat.cfg, sampler: chat.sampler, scheduler: chat.scheduler }), family)))
    .toMatchObject({ steps: 4, cfg: 1, sampler_name: 'euler', scheduler: 'sgm_uniform' })
})
