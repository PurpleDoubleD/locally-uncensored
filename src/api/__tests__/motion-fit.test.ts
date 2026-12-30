// GitHub #453: the measuring run in front of Motion with Wan 2.2 Animate, on
// the graph LU's own builder makes.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ComfyApiGraph } from '../../types/comfy-graph'

const comfy = vi.hoisted(() => ({
  submitWorkflow: vi.fn(), getHistory: vi.fn(), abandonPrompt: vi.fn(async () => {}), promptQueueState: vi.fn(async () => 'queued'),
  uploadMediaFile: vi.fn(async (_b: Blob, name: string) => name),
}))
vi.mock('../comfyui', async (orig) => ({
  ...(await orig<typeof import('../comfyui')>()),
  ...comfy,
  findMatchingCLIP: vi.fn(async () => 'umt5_xxl_fp8_e4m3fn_scaled.safetensors'),
  findMatchingVAE: vi.fn(async () => 'wan_2.1_vae.safetensors'),
}))
const drawn = vi.hoisted(() => vi.fn(async () => new Blob(['png'])))
vi.mock('../../lib/render/motion-fit-picture', () => ({ drawFittedPicture: drawn }))

import { buildMotionWorkflow, type LocalOpParams } from '../dynamic-workflow'
import { fitMotionPicture, motionMeasureGraph, MOTION_FIT_FAILED, withMotionFit } from '../motion-fit'

const NODES = Object.fromEntries([
  'WanAnimateToVideo', 'WanVaceToVideo', 'TrimVideoLatent', 'LoadVideo', 'GetVideoComponents', 'CreateVideo', 'SaveVideo',
  'DWPreprocessor', 'UnetLoaderGGUF', 'UNETLoader', 'CLIPLoader', 'VAELoader', 'CLIPTextEncode', 'KSampler', 'VAEDecode',
  'ModelSamplingSD3', 'LoadImage', 'ImageScale', 'ResizeAndPadImage', 'Video Slice', 'VideoFrameSample', 'ComfyMathExpression',
].map((n) => [n, {}]))
const params = (over: Partial<LocalOpParams> = {}): LocalOpParams => ({
  op: 'motion', model: 'Wan2.2-Animate-14B-Q4_K_M.gguf', prompt: '', negativePrompt: '', seed: 7, steps: 20, cfgScale: 5,
  sampler: 'euler', scheduler: 'simple', width: 480, height: 832, frames: 17, fps: 16, drivingVideo: 'clip.mp4', refImage: 'char.png', ...over,
})
const build = (over?: Partial<LocalOpParams>) => buildMotionWorkflow(params(over), 7, NODES)
const idOf = (g: ComfyApiGraph, t: string) => Object.keys(g).find((id) => g[id].class_type === t)!
const poseId = (g: ComfyApiGraph) => (g[idOf(g, 'WanAnimateToVideo')].inputs!.pose_video as [string, number])[0]
const picture = async () => new Blob(['char'])

/** Nose to ankles `tall`, as DWPose writes it. */
const pose = (w: number, h: number, cx: number, top: number, tall: number) => {
  const p: Record<number, [number, number]> = { 0: [0, 0], 1: [0, 0.14], 2: [-0.11, 0.14], 5: [0.11, 0.14], 8: [-0.07, 0.47], 9: [-0.07, 0.73], 10: [-0.07, 1], 11: [0.07, 0.47], 12: [0.07, 0.73], 13: [0.07, 1] }
  const flat = Array.from({ length: 18 }, (_, i) => (p[i] ? [cx + p[i][0] * tall, top + p[i][1] * tall, 1] : [0, 0, 0])).flat()
  return { openpose_json: [JSON.stringify([{ people: [{ pose_keypoints_2d: flat }], canvas_width: w, canvas_height: h }])] }
}
const answers = (outputs: Record<string, unknown>) => comfy.getHistory.mockResolvedValue({ status: { status_str: 'success' }, outputs })

beforeEach(() => { vi.clearAllMocks(); comfy.submitWorkflow.mockResolvedValue('p1') })

describe('the measuring graph', () => {
  it('holds the pose pass of the run node for node, so ComfyUI keeps its result', async () => {
    const run = await build()
    const m = motionMeasureGraph(run)!
    const own = Object.keys(m).filter((id) => !(id in run))
    expect(own.sort()).toEqual(['figure', 'figure-end', 'pose-end'])
    for (const id of Object.keys(m)) if (id in run) expect(m[id]).toBe(run[id])
    expect(m[poseId(run)].class_type).toBe('DWPreprocessor')
    expect(m.figure.class_type).toBe('DWPreprocessor')
    expect(m[(m.figure.inputs!.image as [string, number])[0]].inputs!.image).toBe('char.png')
    // Nothing that draws or loads a model.
    expect(Object.values(m).map((n) => n.class_type)).not.toEqual(expect.arrayContaining(['UnetLoaderGGUF']))
    expect(Object.values(m).some((n) => /KSampler|CLIPLoader|VAELoader|WanAnimate/.test(n.class_type))).toBe(false)
    // Every link leads somewhere.
    for (const n of Object.values(m)) for (const v of Object.values(n.inputs ?? {})) if (Array.isArray(v)) expect(m[String(v[0])]).toBeTruthy()
  })

  it('VACE takes any size: nothing is measured', async () => {
    const vace = await build({ model: 'wan2.1_vace_1.3B_fp16.safetensors' })
    expect(motionMeasureGraph(vace)).toBeNull()
    expect(await fitMotionPicture(vace, picture)).toEqual({ graph: vace, line: null })
    expect(comfy.submitWorkflow).not.toHaveBeenCalled()
  })
})

describe('the run after it', () => {
  it('only the picture is another one, the pose pass is the same', async () => {
    const run = await build()
    answers({ [poseId(run)]: pose(512, 768, 300, 300, 180), figure: pose(512, 768, 256, 70, 660) })
    const out = await fitMotionPicture(run, picture, { clientId: 'lu' })
    expect(out.line).toBe('Your character was made smaller to match the person in the video.')
    expect(comfy.submitWorkflow).toHaveBeenCalledWith(motionMeasureGraph(run), 'lu')
    const [, place, w, h] = drawn.mock.calls[0] as unknown as [Blob, { width: number }, number, number]
    expect([w, h]).toEqual([480, 832])
    expect(place.width).toBe(Math.round(512 * (180 / 660) * (832 / 768)))
    const load = idOf(run, 'LoadImage')
    expect(out.graph).toEqual({ ...run, [load]: { ...run[load], inputs: { image: 'lu-motion-character.png' } } })
    expect(run[load].inputs!.image).toBe('char.png')
  })

  it('an upright clip in a landscape run is fitted in whole, not cut', async () => {
    const run = await build({ width: 832, height: 480 })
    answers({ [poseId(run)]: pose(480, 832, 240, 90, 660), figure: pose(512, 768, 256, 70, 660) })
    const { graph } = await fitMotionPicture(run, picture)
    const link = graph[idOf(graph, 'WanAnimateToVideo')].inputs!.pose_video as [string, number]
    expect(graph[link[0]]).toEqual({
      class_type: 'ResizeAndPadImage',
      inputs: { image: [poseId(run), 0], target_width: 832, target_height: 480, padding_color: 'black', interpolation: 'area' },
    })
    expect(Object.keys(withMotionFit(run, 'x.png', false)).length).toBe(Object.keys(run).length)
  })
})

describe('when it does not work out, the run goes on as it is', () => {
  it.each([
    ['ComfyUI reports an error', () => comfy.getHistory.mockResolvedValue({ status: { status_str: 'error' } })],
    ['the job is refused', () => comfy.submitWorkflow.mockRejectedValue(new Error('no PreviewAny'))],
    ['the picture cannot be drawn', async () => { drawn.mockRejectedValueOnce(new Error('decode')); const run = await build(); answers({ [poseId(run)]: pose(512, 768, 300, 300, 180), figure: pose(512, 768, 256, 70, 660) }) }],
  ])('%s', async (_n, set) => {
    await set()
    const run = await build()
    expect(await fitMotionPicture(run, picture)).toEqual({ graph: run, line: MOTION_FIT_FAILED })
  })

  it('no body in the picture', async () => {
    const run = await build()
    answers({ [poseId(run)]: pose(512, 768, 300, 300, 180), figure: { openpose_json: ['[{"people":[],"canvas_width":512,"canvas_height":768}]'] } })
    const out = await fitMotionPicture(run, picture)
    expect(out.graph).toBe(run)
    expect(out.line).toMatch(/no body in your character picture/)
    expect(comfy.uploadMediaFile).not.toHaveBeenCalled()
  })

  it('Cancel takes the measuring job out of the queue', async () => {
    comfy.getHistory.mockResolvedValue(null)
    const stop = new AbortController()
    const run = await build()
    const going = fitMotionPicture(run, picture, { signal: stop.signal })
    setTimeout(() => stop.abort(), 20)
    await going
    expect(comfy.abandonPrompt).toHaveBeenCalledWith('p1')
    expect(drawn).not.toHaveBeenCalled()
  })
})
