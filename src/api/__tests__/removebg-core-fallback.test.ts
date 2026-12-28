/**
 * GH #436: Remove Background on a ComfyUI without ComfyUI-RMBG runs on
 * ComfyUI's own cutout nodes (LoadBackgroundRemovalModel + RemoveBackground,
 * v0.42.x), the ones local 3D already uses, when models/background_removal
 * lists a model. RMBG stays the first choice when it is installed.
 *
 * Run: npx vitest run src/api/__tests__/removebg-core-fallback.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../comfyui-nodes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../comfyui-nodes')>()
  return { ...actual, getAllNodeInfo: vi.fn() }
})

import { buildDynamicWorkflow, coreCutoutModel, WorkflowUnavailableError } from '../dynamic-workflow'
import { getAllNodeInfo } from '../comfyui-nodes'
import { TRELLIS2_FILES } from '../model-bundles'

/** The core nodes as ComfyUI 0.50.0 lists them in /object_info. */
function coreNodes(models: string[]) {
  return {
    LoadImage: { input: { required: { image: [[]] } } },
    SaveImage: { input: { required: {} } },
    LoadBackgroundRemovalModel: { input: { required: { bg_removal_name: [models] } }, output: ['BACKGROUND_REMOVAL'] },
    RemoveBackground: {
      input: { required: { bg_removal_model: ['BACKGROUND_REMOVAL'], image: ['IMAGE'] }, optional: { resolution: ['INT', { default: 1024 }] } },
      output: ['MASK'],
    },
    InvertMask: { input: { required: { mask: ['MASK'] } }, output: ['MASK'] },
    JoinImageWithAlpha: { input: { required: { image: ['IMAGE'], alpha: ['MASK'] } }, output: ['IMAGE'] },
  }
}

const RMBG = {
  input: { required: { image: ['IMAGE'], model: [['RMBG-2.0'], { default: 'RMBG-2.0' }] } },
  output: ['IMAGE', 'MASK'],
}

const params = {
  model: 'sdxl.safetensors',
  prompt: '', negativePrompt: '',
  width: 1024, height: 1024, steps: 20, cfgScale: 7, seed: 1, batchSize: 1,
  removebg: true,
  inputImage: 'photo.png',
} as never

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>
const byClass = (g: Graph, c: string) => Object.entries(g).find(([, n]) => n.class_type === c)

describe('coreCutoutModel', () => {
  it('prefers the BiRefNet file of the 3D bundle', () => {
    expect(coreCutoutModel(coreNodes(['other.safetensors', TRELLIS2_FILES.cutout]))).toBe(TRELLIS2_FILES.cutout)
  })
  it('takes the only listed model', () => {
    expect(coreCutoutModel(coreNodes(['BiRefNet_HR.safetensors']))).toBe('BiRefNet_HR.safetensors')
  })
  it('is null without a model in models/background_removal', () => {
    expect(coreCutoutModel(coreNodes([]))).toBeNull()
  })
  it('is null when a core node is missing (an older ComfyUI)', () => {
    const nodes: Record<string, unknown> = coreNodes([TRELLIS2_FILES.cutout])
    delete nodes.RemoveBackground
    expect(coreCutoutModel(nodes)).toBeNull()
  })
})

describe('buildDynamicWorkflow: Remove Background without ComfyUI-RMBG', () => {
  beforeEach(() => vi.clearAllMocks())

  it('builds the core cutout with the foreground kept opaque', async () => {
    vi.mocked(getAllNodeInfo).mockResolvedValue(coreNodes([TRELLIS2_FILES.cutout]) as never)
    const g = (await buildDynamicWorkflow(params, 'sdxl')) as unknown as Graph

    expect(Object.values(g).map((n) => n.class_type).sort()).toEqual(
      ['InvertMask', 'JoinImageWithAlpha', 'LoadBackgroundRemovalModel', 'LoadImage', 'RemoveBackground', 'SaveImage'].sort(),
    )
    const [loadId, load] = byClass(g, 'LoadImage')!
    expect(load.inputs.image).toBe('photo.png')
    const [modelId, model] = byClass(g, 'LoadBackgroundRemovalModel')!
    expect(model.inputs.bg_removal_name).toBe(TRELLIS2_FILES.cutout)
    const [cutId, cut] = byClass(g, 'RemoveBackground')!
    expect(cut.inputs).toEqual({ bg_removal_model: [modelId, 0], image: [loadId, 0] })
    // RemoveBackground gives a foreground mask; JoinImageWithAlpha stores
    // 1 - mask, so the mask has to be inverted on the way.
    const [invId, inv] = byClass(g, 'InvertMask')!
    expect(inv.inputs.mask).toEqual([cutId, 0])
    const [joinId, join] = byClass(g, 'JoinImageWithAlpha')!
    expect(join.inputs).toEqual({ image: [loadId, 0], alpha: [invId, 0] })
    expect(byClass(g, 'SaveImage')![1].inputs.images).toEqual([joinId, 0])
  })

  it('keeps RMBG when it is installed', async () => {
    vi.mocked(getAllNodeInfo).mockResolvedValue({ ...coreNodes([TRELLIS2_FILES.cutout]), RMBG } as never)
    const g = (await buildDynamicWorkflow(params, 'sdxl')) as unknown as Graph
    expect(byClass(g, 'RMBG')).toBeDefined()
    expect(byClass(g, 'RemoveBackground')).toBeUndefined()
  })

  it('still names ComfyUI-RMBG when the core nodes have no model', async () => {
    vi.mocked(getAllNodeInfo).mockResolvedValue(coreNodes([]) as never)
    await expect(buildDynamicWorkflow(params, 'sdxl')).rejects.toBeInstanceOf(WorkflowUnavailableError)
    await expect(buildDynamicWorkflow(params, 'sdxl')).rejects.toThrow(/ComfyUI-RMBG/)
  })
})
