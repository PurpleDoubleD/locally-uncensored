/**
 * GH #436: Remove Background stopped without the ComfyUI-RMBG pack, although
 * ComfyUI has its own cutout nodes and LU uses them for local 3D. The pack is
 * still the first choice; without it LU builds the graph on the core nodes.
 *
 * Run: npx vitest run src/api/__tests__/cutout-on-core-nodes-436.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../comfyui-nodes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../comfyui-nodes')>()
  return { ...actual, getAllNodeInfo: vi.fn() }
})

import { buildDynamicWorkflow } from '../dynamic-workflow'
import { getAllNodeInfo } from '../comfyui-nodes'
import { cutoutReady } from '../../lib/cutout-way'
import { cutoutModelOf } from '../cutout-model'
import { phaseForExecutingNode, phaseForExecutionStart } from '../../lib/render-phase-labels'
import type { ComfyApiGraph } from '../../types/comfy-graph'
import { classTypes, nodeOf } from './graph-test-support'

const node = { input: { required: {} } }
/** ComfyUI 0.46.0, the version LU sets up. The loader lists its files. */
const core = (files: string[]) => ({
  LoadImage: node, SaveImage: node, RemoveBackground: node, InvertMask: node, JoinImageWithAlpha: node,
  LoadBackgroundRemovalModel: { input: { required: { bg_removal_name: ['COMBO', { options: files }] } } },
})
const RMBG = { RMBG: { input: { required: { image: ['IMAGE'], model: [['RMBG-2.0'], { default: 'RMBG-2.0' }] } } } }
const params = {
  model: 'sdxl.safetensors', prompt: '', negativePrompt: '', width: 1024, height: 1024,
  steps: 20, cfgScale: 7, seed: 1, batchSize: 1, removebg: true, inputImage: 'photo.png',
} as never
const listed = (nodes: object) => vi.mocked(getAllNodeInfo).mockResolvedValue(nodes as never)

/**
 * The alpha the saved picture gets, worked out with what the three ComfyUI
 * nodes do (read in v0.46.0): RemoveBackground gives 1 on the object,
 * InvertMask is 1 - mask, JoinImageWithAlpha writes 1 - mask as alpha.
 */
function savedAlpha(graph: ComfyApiGraph, foreground: number[]): number[] {
  const at = (ref: unknown): number[] => {
    const n = graph[(ref as [string, number])[0]] as { class_type: string; inputs: Record<string, unknown> }
    if (n.class_type === 'RemoveBackground') return foreground
    if (n.class_type === 'InvertMask') return at(n.inputs.mask).map((v) => 1 - v)
    if (n.class_type === 'JoinImageWithAlpha') return at(n.inputs.alpha).map((v) => 1 - v)
    throw new Error(`no alpha from ${n.class_type}`)
  }
  return at(nodeOf(graph, 'SaveImage')![1].inputs.images)
}

beforeEach(() => vi.clearAllMocks())

describe('Remove Background without ComfyUI-RMBG', () => {
  it('runs on the core nodes and keeps the object, not the background', async () => {
    listed(core(['birefnet.safetensors']))
    const graph = await buildDynamicWorkflow(params)
    expect(classTypes(graph).sort()).toEqual(['InvertMask', 'JoinImageWithAlpha', 'LoadBackgroundRemovalModel', 'LoadImage', 'RemoveBackground', 'SaveImage'])
    expect(savedAlpha(graph, [1, 0.25, 0])).toEqual([1, 0.25, 0])
    const nodes = Object.values(graph) as { class_type: string; inputs: Record<string, unknown> }[]
    expect(nodes.find((n) => n.class_type === 'LoadImage')!.inputs.image).toBe('photo.png')
    expect(nodes.find((n) => n.class_type === 'LoadBackgroundRemovalModel')!.inputs.bg_removal_name).toBe('birefnet.safetensors')
  })

  it('names the file the way ComfyUI lists it, and takes no other one', async () => {
    listed(core(['BiRefNet_lite.safetensors', 'cut\\birefnet.safetensors']))
    const graph = await buildDynamicWorkflow(params)
    const loader = Object.values(graph).find((n) => (n as { class_type: string }).class_type === 'LoadBackgroundRemovalModel') as { inputs: Record<string, unknown> }
    expect(loader.inputs.bg_removal_name).toBe('cut\\birefnet.safetensors')
    expect(cutoutReady(core(['BiRefNet_lite.safetensors']))).toBe(false)
  })

  it('without the model file it asks for the model, not for the pack', async () => {
    listed(core([]))
    await expect(buildDynamicWorkflow(params)).rejects.toThrow(/BiRefNet/)
    await expect(buildDynamicWorkflow(params)).rejects.not.toThrow(/RMBG/)
  })

  it('COUNTER-CHECK: with the pack nothing changes, core nodes or not', async () => {
    listed({ ...core(['birefnet.safetensors']), ...RMBG })
    const graph = await buildDynamicWorkflow(params)
    expect(classTypes(graph).sort()).toEqual(['LoadImage', 'RMBG', 'SaveImage'])
    expect(cutoutReady({ ...RMBG })).toBe(true)
  })

  it('COUNTER-CHECK: a ComfyUI without cutout nodes still asks for the pack', async () => {
    const { RemoveBackground: _gone, ...old } = core(['birefnet.safetensors'])
    listed(old)
    await expect(buildDynamicWorkflow(params)).rejects.toThrow(/ComfyUI-RMBG/)
    expect(cutoutReady(old)).toBe(false)
  })

  it('names its model under the result and says what it does while it runs', async () => {
    listed(core(['birefnet.safetensors']))
    expect(cutoutModelOf(await buildDynamicWorkflow(params))).toBe('BiRefNet')
    expect(phaseForExecutingNode('LoadBackgroundRemovalModel', 'image')?.label).toBe('Loading model...')
    expect(phaseForExecutingNode('RemoveBackground', 'image')?.label).toBe('Removing the background...')
    expect(phaseForExecutionStart('queued', ['RemoveBackground'])?.label).toBe('Saving...')
  })
})
