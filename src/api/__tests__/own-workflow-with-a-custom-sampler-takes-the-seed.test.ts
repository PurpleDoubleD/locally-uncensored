/**
 * An own workflow that samples with SamplerCustomAdvanced never took the
 * run's seed. That node has no seed of its own: its `noise` input takes a
 * RandomNoise node, and the seed is `noise_seed` there (ComfyUI
 * comfy_extras/nodes_custom_sampler.py). The map only looked for a KSampler,
 * so such a workflow had no seed in it and every run sampled with the seed
 * saved in the file: the same picture or clip each time, while the gallery
 * showed the seed LU had thrown.
 *
 * The LTX 2.5 image-to-video template of Comfy-Org (GitHub #196) is built
 * this way, and so are LU's own LTX 2.5, MiniMax H3 and Qwen-Image 2.1 Turbo
 * graphs, which do write the seed to their RandomNoise. The template has two
 * stages, each with a RandomNoise of its own: the first on "randomize", the
 * second, which continues the upscaled latent of the first, on a fixed 42.
 * The seed belongs to the stage that starts from the empty latent.
 *
 * Run: npx vitest run src/api/__tests__/own-workflow-with-a-custom-sampler-takes-the-seed.test.ts
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import type { ComfyNodeDefs } from '../comfy-ui-format'
import type { VideoParams } from '../comfyui'
import type { ComfyApiGraph } from '../../types/comfy-graph'
import type { ParameterMap } from '../../types/workflows'

vi.mock('../comfyui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../comfyui')>()),
  getVAEModels: vi.fn(async () => ['ltx-2.5-audio-vae-bf16.safetensors', 'ltx-2.5-video-vae-bf16.safetensors']),
  getCLIPModels: vi.fn(async () => ['gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors', 'gemma4_e2b_it_int8_convrot.safetensors', 't5xxl_fp8.safetensors']),
}))

const { autoDetectParameterMap, injectLaneParameters, injectParameters, parseImportedWorkflow } = await import('../workflows')
const { readWorkflowText } = await import('../workflow-import')
const { listWorkflowParams } = await import('../workflow-params')

const DIR = join(process.cwd(), 'src/api/__tests__/fixtures/comfy-ui')
const defs = JSON.parse(readFileSync(join(DIR, 'object-info-ltx25.json'), 'utf8')) as ComfyNodeDefs

/** The LTX 2.5 i2v file of Comfy-Org as LU imports it: 398:344 samples the
 *  half size with the noise of 398:339, 398:368 the full size with 398:338. */
async function ltx25(): Promise<ComfyApiGraph> {
  const text = readFileSync(join(DIR, 'templates/video_ltx2_5_i2v.json'), 'utf8')
  const read = await readWorkflowText(text, async (types: string[]) => {
    const out: ComfyNodeDefs = {}
    for (const t of types) if (defs[t]) out[t] = defs[t]
    return out
  })
  if (!read.ok) throw new Error(read.reason)
  return read.graph
}

/** Two stages under plain ids, the continuing one with the lower ids. */
function twoStages(): ComfyApiGraph {
  const chain = { guider: ['10', 0], sampler: ['11', 0], sigmas: ['12', 0] }
  return {
    '2': { class_type: 'RandomNoise', inputs: { noise_seed: 42 } },
    '3': { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['2', 0], ...chain, latent_image: ['7', 0] } },
    '4': { class_type: 'EmptySD3LatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    '5': { class_type: 'RandomNoise', inputs: { noise_seed: 111 } },
    '6': { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['5', 0], ...chain, latent_image: ['4', 0] } },
    '7': { class_type: 'LatentUpscaleBy', inputs: { samples: ['6', 0], upscale_method: 'bislerp', scale_by: 2 } },
    '8': { class_type: 'UNETLoader', inputs: { unet_name: 'flux1-dev.safetensors', weight_dtype: 'default' } },
    '9': { class_type: 'CLIPTextEncode', inputs: { text: 'a fox', clip: ['13', 0] } },
    '10': { class_type: 'BasicGuider', inputs: { model: ['8', 0], conditioning: ['9', 0] } },
    '11': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    '12': { class_type: 'BasicScheduler', inputs: { model: ['8', 0], scheduler: 'simple', steps: 20, denoise: 1 } },
    '13': { class_type: 'CLIPLoader', inputs: { clip_name: 't5xxl_fp8.safetensors', type: 'flux', device: 'default' } },
  }
}

const params: VideoParams = {
  prompt: 'a lighthouse at dusk', negativePrompt: '', model: 'ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors',
  sampler: 'euler', scheduler: 'simple', steps: 8, cfgScale: 1, width: 832, height: 480,
  seed: 4242, batchSize: 1, frames: 121, fps: 24, inputImage: 'upload_1.png',
}

describe('an own workflow with SamplerCustomAdvanced', () => {
  it('the map names noise_seed of the RandomNoise the first stage takes its noise from', async () => {
    expect(autoDetectParameterMap(await ltx25()).seed).toEqual({ nodeId: '398:339', inputKey: 'noise_seed' })
  })

  it('a run samples with its own seed, not with the one saved in the file', async () => {
    const t = parseImportedWorkflow('LTX 2.5 i2v', await ltx25())
    expect(t.workflow['398:339'].inputs?.noise_seed).toBe(875362541677469)
    const run = await injectParameters(t.workflow, t.parameterMap, params, 'ltx25')
    expect(run['398:339'].inputs?.noise_seed).toBe(4242)
    // The stage that continues the first keeps its file, as it does in ComfyUI.
    expect(run['398:338'].inputs?.noise_seed).toBe(42)
    // The sampler itself gains no input it does not have.
    expect(run['398:344'].inputs).not.toHaveProperty('seed')
    expect(run['398:344'].inputs).not.toHaveProperty('noise_seed')
  })

  it('the seed goes to the stage that starts the latent, also when it has the higher id', async () => {
    const t = parseImportedWorkflow('two stages', twoStages())
    expect(t.parameterMap.seed).toEqual({ nodeId: '5', inputKey: 'noise_seed' })
    const run = await injectParameters(t.workflow, t.parameterMap, params, 'flux')
    expect(run['5'].inputs?.noise_seed).toBe(4242)
    expect(run['2'].inputs?.noise_seed).toBe(42)
  })

  it('an import saved without a seed in its map is mended on the run', async () => {
    const wf = await ltx25()
    const stored: ParameterMap = { ...autoDetectParameterMap(wf) }
    delete stored.seed
    const run = await injectParameters(wf, stored, params, 'ltx25')
    expect(run['398:339'].inputs?.noise_seed).toBe(4242)
    const lane = injectLaneParameters(wf, stored, { model: 'm.safetensors', seed: 7 })
    expect(lane['398:339'].inputs?.noise_seed).toBe(7)
    expect(lane['398:338'].inputs?.noise_seed).toBe(42)
  })

  it('the list says "Set by LU: Seed" there and a value kept for noise_seed does not beat the run', async () => {
    const wf = await ltx25()
    const stored: ParameterMap = { ...autoDetectParameterMap(wf) }
    delete stored.seed
    for (const map of [autoDetectParameterMap(wf), stored]) {
      for (const path of ['workflow', 'lane'] as const) {
        const list = listWorkflowParams(wf, map, defs, path)
        const first = list.find((n) => n.nodeId === '398:339')!
        expect(first.setByLu).toEqual(['Seed'])
        expect(first.fields).toEqual([])
        // The second stage's seed stays a value of the workflow.
        expect(list.find((n) => n.nodeId === '398:338')!.fields.map((f) => f.inputKey)).toEqual(['noise_seed'])
      }
    }
    const run = await injectParameters(wf, stored, params, 'ltx25', { '398:339': { noise_seed: 99 }, '398:338': { noise_seed: 43 } })
    expect(run['398:339'].inputs?.noise_seed).toBe(4242)
    expect(run['398:338'].inputs?.noise_seed).toBe(43)
  })

  it('a custom sampler without a RandomNoise has no seed to take', async () => {
    const wf = twoStages()
    wf['2'] = { class_type: 'DisableNoise', inputs: {} }
    wf['5'] = { class_type: 'DisableNoise', inputs: {} }
    expect(autoDetectParameterMap(wf).seed).toBeUndefined()
    const run = await injectParameters(wf, autoDetectParameterMap(wf), params, 'flux')
    expect(run['2'].inputs).toEqual({})
    expect(run['5'].inputs).toEqual({})
  })

  it('a KSampler next to it keeps the seed', async () => {
    const wf: ComfyApiGraph = {
      ...twoStages(),
      '20': { class_type: 'KSampler', inputs: { seed: 5, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal', latent_image: ['3', 0] } },
    }
    const map = autoDetectParameterMap(wf)
    expect(map.seed).toEqual({ nodeId: '20', inputKey: 'seed' })
    const run = await injectParameters(wf, map, params, 'flux')
    expect(run['20'].inputs?.seed).toBe(4242)
    expect(run['5'].inputs?.noise_seed).toBe(111)
    expect(run['2'].inputs?.noise_seed).toBe(42)
  })

  it('SamplerCustom, the older custom sampler, takes it on its own noise_seed', async () => {
    const chain = { model: ['8', 0], positive: ['9', 0], negative: ['9', 0], sampler: ['11', 0], sigmas: ['12', 0] }
    const wf: ComfyApiGraph = {
      ...twoStages(),
      '30': { class_type: 'SamplerCustom', inputs: { add_noise: false, noise_seed: 1, cfg: 1, ...chain, latent_image: ['31', 0] } },
      '31': { class_type: 'SamplerCustom', inputs: { add_noise: true, noise_seed: 77, cfg: 1, ...chain, latent_image: ['4', 0] } },
    }
    delete wf['3']
    delete wf['6']
    const map = autoDetectParameterMap(wf)
    expect(map.seed).toEqual({ nodeId: '31', inputKey: 'noise_seed' })
    const run = await injectParameters(wf, map, params, 'flux')
    expect(run['31'].inputs?.noise_seed).toBe(4242)
    expect(run['30'].inputs?.noise_seed).toBe(1)
  })
})
