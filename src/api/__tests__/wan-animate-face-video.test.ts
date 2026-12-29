// Wan 2.2 Animate (Swap and Motion on this computer) gets a face video, as
// the official ComfyUI template does: one DWPose pass with body and hands for
// the pose, one with the face only for WanAnimateToVideo's face_video. Without
// it Swap left the painted-out area around the person black.
import { describe, it, expect, vi } from 'vitest'
import { buildSwapWorkflow, buildMotionWorkflow, animatePoseInputs, type LocalOpParams } from '../dynamic-workflow'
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
  'WanAnimateToVideo', 'WanVaceToVideo', 'TrimVideoLatent', 'LoadVideo', 'GetVideoComponents', 'CreateVideo',
  'SaveVideo', 'VHS_LoadVideo', 'DWPreprocessor', 'UnetLoaderGGUF', 'UNETLoader', 'CLIPLoader', 'VAELoader',
  'CLIPTextEncode', 'KSampler', 'VAEDecode', 'ModelSamplingSD3', 'LoadImage', 'ImageScale', 'ImageToMask',
  'MaskComposite', 'ThresholdMask', 'GrowMask', 'EmptyImage', 'ImageCompositeMasked',
].map((n) => [n, {}]))

const params = (over: Partial<LocalOpParams>): LocalOpParams => ({
  op: 'swap', model: 'Wan2.2-Animate-14B-Q4_K_M.gguf', prompt: '', negativePrompt: '',
  seed: 7, steps: 20, cfgScale: 5, sampler: 'euler', scheduler: 'simple',
  width: 480, height: 832, frames: 17, fps: 16, drivingVideo: 'clip.mp4', refImage: 'char.png', ...over,
})

type Node = ComfyApiNode & { inputs: Record<string, unknown> }
const all = (wf: ComfyApiGraph, t: string) => Object.entries(wf).filter(([, n]) => n.class_type === t) as [string, Node][]
const parts = (n: Node) => [n.inputs.detect_body, n.inputs.detect_hand, n.inputs.detect_face]

describe('animatePoseInputs', () => {
  it('body and hands, face only, or everything', () => {
    expect(parts({ class_type: 'DWPreprocessor', inputs: animatePoseInputs(['1', 0], 480, 832, 'body') })).toEqual(['enable', 'enable', 'disable'])
    expect(parts({ class_type: 'DWPreprocessor', inputs: animatePoseInputs(['1', 0], 480, 832, 'face') })).toEqual(['disable', 'disable', 'enable'])
    expect(parts({ class_type: 'DWPreprocessor', inputs: animatePoseInputs(['1', 0], 480, 832, 'all') })).toEqual(['enable', 'enable', 'enable'])
    expect(animatePoseInputs(['1', 0], 480, 832, 'face').resolution).toBe(480)
  })
})

describe('Swap: face video for Wan 2.2 Animate', () => {
  it('feeds a face-only DWPose pass into face_video, body and hands into pose and mask', async () => {
    const wf = await buildSwapWorkflow(params({}), 7, NODES)
    const [[, cond]] = all(wf, 'WanAnimateToVideo')
    const poses = all(wf, 'DWPreprocessor')
    expect(poses).toHaveLength(2)
    const face = poses.find(([, n]) => n.inputs.detect_face === 'enable')!
    const body = poses.find(([, n]) => n.inputs.detect_face === 'disable')!
    expect(parts(face[1])).toEqual(['disable', 'disable', 'enable'])
    expect(parts(body[1])).toEqual(['enable', 'enable', 'disable'])
    // Both passes read the same scaled frames.
    expect(face[1].inputs.image).toEqual(body[1].inputs.image)
    const scaled = (src: string) => all(wf, 'ImageScale').find(([, n]) => (n.inputs.image as unknown[])[0] === src)![0]
    const poseId = scaled(body[0])
    const faceId = scaled(face[0])
    expect(cond.inputs.face_video).toEqual([faceId, 0])
    expect(cond.inputs.pose_video).toEqual([poseId, 0])
    // The mask still covers the whole skeleton: three body channels plus the face points.
    const masks = all(wf, 'ImageToMask')
    expect(masks.filter(([, m]) => (m.inputs.image as unknown[])[0] === poseId)).toHaveLength(3)
    const faceMask = masks.find(([, m]) => (m.inputs.image as unknown[])[0] === faceId)!
    const join = all(wf, 'MaskComposite').find(([, m]) => (m.inputs.source as unknown[])[0] === faceMask[0])!
    expect(all(wf, 'ThresholdMask')[0][1].inputs.mask).toEqual([join[0], 0])
  })
})

describe('Motion: face video for Wan 2.2 Animate, VACE unchanged', () => {
  it('Animate gets the face video', async () => {
    const wf = await buildMotionWorkflow(params({ op: 'motion' }), 7, NODES)
    const [[, cond]] = all(wf, 'WanAnimateToVideo')
    const poses = all(wf, 'DWPreprocessor')
    expect(poses).toHaveLength(2)
    const face = poses.find(([, n]) => n.inputs.detect_body === 'disable')!
    expect(cond.inputs.face_video).toEqual([face[0], 0])
    const body = poses.find(([, n]) => n.inputs.detect_body === 'enable')!
    expect(cond.inputs.pose_video).toEqual([body[0], 0])
    expect(parts(body[1])).toEqual(['enable', 'enable', 'disable'])
  })

  it('VACE keeps one pass with the whole skeleton as its control video', async () => {
    const wf = await buildMotionWorkflow(params({ op: 'motion', model: 'wan2.1_vace_1.3B_fp16.safetensors', width: 832, height: 480 }), 7, NODES)
    const poses = all(wf, 'DWPreprocessor')
    expect(poses).toHaveLength(1)
    expect(parts(poses[0][1])).toEqual(['enable', 'enable', 'enable'])
    expect(all(wf, 'WanVaceToVideo')[0][1].inputs.control_video).toEqual([poses[0][0], 0])
  })
})
