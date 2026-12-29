// GitHub #450: Wan 2.2 Animate reads the face through an adapter fed by
// WanAnimateToVideo's face_video. LU never set it, and Swap left the area
// painted out around the person black. VACE has no such input and keeps its
// one pass over the whole skeleton.
import { describe, it, expect, vi } from 'vitest'
import { buildMotionWorkflow, buildSwapWorkflow, type LocalOpParams } from '../dynamic-workflow'
import type { ComfyApiGraph, ComfyApiNode } from '../../types/comfy-graph'

vi.mock('../comfyui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../comfyui')>()
  return {
    ...actual,
    findMatchingCLIP: vi.fn(async () => 'umt5_xxl_fp8_e4m3fn_scaled.safetensors'),
    findMatchingVAE: vi.fn(async () => 'wan_2.1_vae.safetensors'),
  }
})

const NODES = Object.fromEntries([
  'WanAnimateToVideo', 'WanVaceToVideo', 'TrimVideoLatent', 'LoadVideo', 'GetVideoComponents', 'CreateVideo', 'SaveVideo',
  'VHS_LoadVideo', 'DWPreprocessor', 'UnetLoaderGGUF', 'UNETLoader', 'CLIPLoader', 'VAELoader', 'CLIPTextEncode', 'KSampler',
  'VAEDecode', 'ModelSamplingSD3', 'LoadImage', 'ImageScale', 'ImageToMask', 'MaskComposite', 'ThresholdMask', 'GrowMask',
  'EmptyImage', 'ImageCompositeMasked', 'ResizeAndPadImage',
].map((n) => [n, {}]))

const params = (over: Partial<LocalOpParams> = {}): LocalOpParams => ({
  op: 'swap', model: 'Wan2.2-Animate-14B-Q4_K_M.gguf', prompt: '', negativePrompt: '',
  seed: 7, steps: 20, cfgScale: 5, sampler: 'euler', scheduler: 'simple',
  width: 480, height: 832, frames: 17, fps: 16, drivingVideo: 'clip.mp4', refImage: 'char.png', ...over,
})

type Node = ComfyApiNode & { inputs: Record<string, unknown> }
const all = (wf: ComfyApiGraph, t: string) => Object.entries(wf).filter(([, n]) => n.class_type === t) as [string, Node][]
const from = (wf: ComfyApiGraph, link: unknown) => wf[(link as [string, number])[0]] as Node
const drawn = (n: Node) => (['body', 'hand', 'face'] as const).filter((p) => n.inputs[`detect_${p}`] === 'enable')
/** Every node a link hangs on, back to the loaders. */
const upstream = (wf: ComfyApiGraph, link: unknown): Node[] => {
  const node = from(wf, link)
  return [node, ...Object.values(node.inputs).filter((v) => Array.isArray(v)).flatMap((v) => upstream(wf, v))]
}

describe('Wan 2.2 Animate gets the face of the driving video', () => {
  it.each([['Swap', buildSwapWorkflow], ['Motion', buildMotionWorkflow]] as const)('%s', async (_name, build) => {
    const wf = await build(params(), 7, NODES)
    const cond = all(wf, 'WanAnimateToVideo')[0][1]
    // The node cuts the middle square out of face_video, so the whole frame
    // is fitted into a square first.
    const square = from(wf, cond.inputs.face_video)
    expect(square.class_type).toBe('ResizeAndPadImage')
    expect(square.inputs).toMatchObject({ target_width: 512, target_height: 512, padding_color: 'black' })
    const face = from(wf, square.inputs.image)
    expect(face.class_type).toBe('DWPreprocessor')
    expect(drawn(face)).toEqual(['face'])
    const pose = upstream(wf, cond.inputs.pose_video).find((n) => n.class_type === 'DWPreprocessor')!
    expect(drawn(pose)).toEqual(['body', 'hand'])
    // Both passes read the same frames.
    expect(face.inputs.image).toEqual(pose.inputs.image)
    expect(all(wf, 'DWPreprocessor')).toHaveLength(2)
  })

  it('the mask of Swap covers body, hands and face, as the one full pass did', async () => {
    const wf = await buildSwapWorkflow(params(), 7, NODES)
    const cond = all(wf, 'WanAnimateToVideo')[0][1]
    const passes = upstream(wf, cond.inputs.character_mask).filter((n) => n.class_type === 'DWPreprocessor').map((n) => drawn(n).join())
    expect([...new Set(passes)].sort()).toEqual(['body,hand', 'face'])
  })

  it('VACE keeps one pass with the whole skeleton and no face video', async () => {
    const wf = await buildMotionWorkflow(params({ op: 'motion', model: 'wan2.1_vace_1.3B_fp16.safetensors' }), 7, NODES)
    const passes = all(wf, 'DWPreprocessor')
    expect(passes.map(([, n]) => drawn(n))).toEqual([['body', 'hand', 'face']])
    const cond = all(wf, 'WanVaceToVideo')[0][1]
    expect(cond.inputs.control_video).toEqual([passes[0][0], 0])
    expect(all(wf, 'ResizeAndPadImage')).toHaveLength(0)
  })
})
