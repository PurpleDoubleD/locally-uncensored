/**
 * An own workflow whose sampler is a KSamplerAdvanced never took the run's
 * seed. That node has no `seed` input, it is `noise_seed` (ComfyUI nodes.py,
 * KSamplerAdvanced.INPUT_TYPES), and the map named `seed` for it as for a
 * KSampler. ComfyUI drops an input a node does not declare, so every run
 * sampled with the seed saved in the file: the same picture or clip each
 * time, while the gallery showed the seed LU had thrown.
 *
 * The two-stage Wan 2.2 14B templates of Comfy-Org are built this way, and in
 * them only the first stage adds noise. The second one continues its latent
 * (add_noise "disable") and never reads its seed, so the seed belongs to the
 * stage that adds the noise, whichever of the two has the lower id.
 *
 * Run: npx vitest run src/api/__tests__/own-workflow-with-ksampler-advanced-takes-the-seed.test.ts
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { convertUiGraph, type ComfyNodeDefs, type UiGraph } from '../comfy-ui-format'
import { autoDetectParameterMap, injectLaneParameters, injectParameters, parseImportedWorkflow } from '../workflows'
import { listWorkflowParams } from '../workflow-params'
import type { VideoParams } from '../comfyui'
import type { ComfyApiGraph } from '../../types/comfy-graph'
import type { ParameterMap } from '../../types/workflows'

const DIR = join(process.cwd(), 'src/api/__tests__/fixtures/comfy-ui')
const load = <T>(name: string): T => JSON.parse(readFileSync(join(DIR, name), 'utf8')) as T

/** The Wan 2.2 i2v file as ComfyUI saves it: 11 adds the noise, 12 continues. */
function wan22(): ComfyApiGraph {
  const r = convertUiGraph(load<UiGraph>('wan22-i2v.ui.json'), load<ComfyNodeDefs>('object-info.json'))
  if (!r.ok) throw new Error(r.reason)
  return r.graph
}

const params: VideoParams = {
  prompt: 'a fox runs through snow', negativePrompt: '', model: 'wan2.2_i2v_high_noise_14B.safetensors',
  sampler: 'euler', scheduler: 'simple', steps: 20, cfgScale: 3.5, width: 640, height: 640,
  seed: 4242, batchSize: 1, frames: 81, fps: 16, inputImage: 'portrait.jpg',
}

describe('an own workflow with KSamplerAdvanced', () => {
  it('the map names noise_seed, the input the node has', () => {
    expect(autoDetectParameterMap(wan22()).seed).toEqual({ nodeId: '11', inputKey: 'noise_seed' })
  })

  it('a run samples with its own seed, not with the one saved in the file', async () => {
    const t = parseImportedWorkflow('Wan 2.2 i2v', wan22())
    expect(t.workflow['11'].inputs?.noise_seed).toBe(438230291)
    const run = await injectParameters(t.workflow, t.parameterMap, params, 'wan')
    expect(run['11'].inputs?.noise_seed).toBe(4242)
    // No input the node does not have is left behind.
    expect(run['11'].inputs).not.toHaveProperty('seed')
    // The stage that adds no noise keeps its file.
    expect(run['12'].inputs?.noise_seed).toBe(0)
  })

  it('the seed goes to the stage that adds the noise, also when it has the higher id', async () => {
    const swapped = wan22()
    // The same two stages under ids where the continuing one sorts first.
    swapped['20'] = { ...swapped['11'] }
    swapped['5'] = { ...swapped['12'], inputs: { ...swapped['12'].inputs, latent_image: ['20', 0] } }
    swapped['13'] = { ...swapped['13'], inputs: { ...swapped['13'].inputs, samples: ['5', 0] } }
    delete swapped['11']
    delete swapped['12']
    const t = parseImportedWorkflow('Wan 2.2 i2v', swapped)
    expect(t.parameterMap.seed).toEqual({ nodeId: '20', inputKey: 'noise_seed' })
    const run = await injectParameters(t.workflow, t.parameterMap, params, 'wan')
    expect(run['20'].inputs?.noise_seed).toBe(4242)
    expect(run['5'].inputs?.noise_seed).toBe(0)
  })

  it('an import saved with `seed` in its map is mended on the run', async () => {
    const wf = wan22()
    const stored: ParameterMap = { ...autoDetectParameterMap(wf), seed: { nodeId: '11', inputKey: 'seed' } }
    const run = await injectParameters(wf, stored, params, 'wan')
    expect(run['11'].inputs?.noise_seed).toBe(4242)
    expect(run['11'].inputs).not.toHaveProperty('seed')
    const lane = injectLaneParameters(wf, stored, { model: 'm.safetensors', seed: 7 })
    expect(lane['11'].inputs?.noise_seed).toBe(7)
    expect(lane['11'].inputs).not.toHaveProperty('seed')
  })

  it('the list says "Set by LU: Seed" and a value kept for noise_seed does not beat the run', async () => {
    const wf = wan22()
    const stored: ParameterMap = { ...autoDetectParameterMap(wf), seed: { nodeId: '11', inputKey: 'seed' } }
    for (const map of [autoDetectParameterMap(wf), stored]) {
      for (const path of ['workflow', 'lane'] as const) {
        const node = listWorkflowParams(wf, map, null, path).find((n) => n.nodeId === '11')!
        expect(node.setByLu).toContain('Seed')
        expect(node.fields.map((f) => f.inputKey)).not.toContain('noise_seed')
      }
    }
    const run = await injectParameters(wf, stored, params, 'wan', { '11': { noise_seed: 99 } })
    expect(run['11'].inputs?.noise_seed).toBe(4242)
  })

  it('a KSampler keeps `seed`', async () => {
    const wf: ComfyApiGraph = {
      '1': { class_type: 'KSampler', inputs: { seed: 5, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal' } },
    }
    const map = autoDetectParameterMap(wf)
    expect(map.seed).toEqual({ nodeId: '1', inputKey: 'seed' })
    const run = await injectParameters(wf, map, params, 'sdxl')
    expect(run['1'].inputs?.seed).toBe(4242)
  })
})
