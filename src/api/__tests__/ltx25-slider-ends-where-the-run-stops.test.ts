/**
 * LTX 2.5 on the desktop: the Frames slider went to 257 while the run took
 * at most 242 frames (api/comfyui-nodes frame cap, api/vram-handoff
 * videoFrameReject), so the last two stops of the slider, 249 and 257, were
 * refused. The phone already stopped at 241 (GH #287). Both now read the
 * same end, LTX25_MAX_FRAMES in lib/video-length, and a length kept from the
 * old slider runs at 241.
 *
 * Run: npx vitest run src/api/__tests__/ltx25-slider-ends-where-the-run-stops.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../comfyui-node-info', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../comfyui-node-info')>()
  return { ...actual, getAllNodeInfo: vi.fn() }
})
vi.mock('../backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../backend')>()
  return { ...actual, localFetch: vi.fn(), comfyuiUrl: (p: string) => `http://test${p}` }
})

import { LTX25_MAX_FRAMES, frameRangeFor, framesOnRange, remoteFrameRange } from '../../lib/video-length'
import { sectionSpec } from '../../lib/long-video'
import { getModelCapabilities, clearNodeCache } from '../comfyui-nodes'
import { getAllNodeInfo } from '../comfyui-node-info'
import { videoFrameReject } from '../vram-handoff'
import { buildDynamicWorkflow } from '../dynamic-workflow'
import { localFetch } from '../backend'
import { nodeOf } from './graph-test-support'

const DIT = 'ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors'
const ENCODER = 'gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors'
const VIDEO_VAE = 'ltx-2.5-video-vae-bf16.safetensors'
const AUDIO_VAE = 'ltx-2.5-audio-vae-bf16.safetensors'
const UPSCALER = 'ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors'

const EMPTY = { input: { required: {} } }
const NODES: Record<string, unknown> = {
  KSampler: { input: { required: { steps: ['INT', { default: 20, min: 1, max: 100 }], cfg: ['FLOAT', { default: 7, min: 0, max: 30 }] } } },
  UNETLoader: { input: { required: { unet_name: [[DIT]] } } },
  CLIPLoader: { input: { required: { clip_name: [[ENCODER]] } } },
  VAELoader: { input: { required: { vae_name: [[VIDEO_VAE, AUDIO_VAE]] } } },
  LatentUpscaleModelLoader: { input: { required: { model_name: [[UPSCALER]] } } },
  ...Object.fromEntries([
    'CLIPTextEncode', 'LTXVConditioning', 'EmptyLTXVLatentVideo', 'LTXVEmptyLatentAudio', 'LTXVConcatAVLatent',
    'LTXVSeparateAVLatent', 'LTXVLatentUpsampler', 'LTXVAudioVAEDecode', 'LTXVDualCFGGuider', 'LTXVImgToVideoInplace',
    'LTXVPreprocess', 'ManualSigmas', 'KSamplerSelect', 'RandomNoise', 'SamplerCustomAdvanced', 'VAEDecodeTiled',
    'LoadImage', 'ImageScale', 'CreateVideo', 'SaveVideo', 'LTXVContextWindows',
  ].map((n) => [n, EMPTY])),
}

const run = (frames: number, extra: Record<string, unknown> = {}) => ({
  model: DIT, prompt: 'a ranger walks along the lake at dawn', negativePrompt: '',
  sampler: 'euler_ancestral', scheduler: 'simple', steps: 8, cfgScale: 1,
  width: 1280, height: 704, seed: 7, batchSize: 1, frames, fps: 24, ...extra,
}) as never

const stops = (r: { min: number; max: number; step: number }) => {
  const out: number[] = []
  for (let f = r.min; f <= r.max; f += r.step) out.push(f)
  return out
}

beforeEach(() => {
  clearNodeCache()
  vi.mocked(getAllNodeInfo).mockResolvedValue(NODES as never)
  vi.mocked(localFetch).mockResolvedValue({
    ok: true,
    json: async () => ({
      CLIPLoader: { input: { required: { clip_name: [[ENCODER]] } } },
      VAELoader: { input: { required: { vae_name: [[VIDEO_VAE, AUDIO_VAE]] } } },
    }),
  } as never)
})

describe('LTX 2.5: the desktop slider ends where the run stops', () => {
  it('the slider ends at 241, ten seconds at 24 fps, on its grid of eight', () => {
    expect(LTX25_MAX_FRAMES).toBe(241)
    expect(frameRangeFor('ltx25')).toEqual({ min: 9, max: LTX25_MAX_FRAMES, step: 8 })
  })

  it('every stop of the slider is a length the run takes', async () => {
    const caps = await getModelCapabilities(DIT)
    expect(caps?.frameRange?.max).toBe(LTX25_MAX_FRAMES)
    for (const f of stops(frameRangeFor('ltx25'))) {
      expect(videoFrameReject(DIT, { frames: f } as never, caps), `${f} frames`).toBeNull()
    }
    // Past the end the run still says no, in plain words.
    expect(videoFrameReject(DIT, { frames: 257 } as never, caps)).toMatch(/at most 241 frames/)
  })

  it('the phone and the sections of a long clip read the same end', async () => {
    const caps = await getModelCapabilities(DIT)
    expect(remoteFrameRange('ltx25', { defaultFrames: 121, fps: 24, cap: caps?.frameRange?.max }).max).toBe(LTX25_MAX_FRAMES)
    expect(sectionSpec('ltx25')?.native).toBe(LTX25_MAX_FRAMES)
  })

  it('a length kept from the old slider shows as 241 and runs as 241', async () => {
    expect(framesOnRange(257, frameRangeFor('ltx25'))).toBe(241)
    expect(framesOnRange(249, frameRangeFor('ltx25'))).toBe(241)
    const wf = await buildDynamicWorkflow(run(257), 'ltx25')
    expect(nodeOf(wf, 'EmptyLTXVLatentVideo')![1].inputs.length).toBe(241)
    expect(nodeOf(wf, 'LTXVEmptyLatentAudio')![1].inputs.frames_number).toBe(241)
  })

  it('one long pass with context windows keeps its whole length', async () => {
    const wf = await buildDynamicWorkflow(run(361, { contextWindows: true }), 'ltx25')
    expect(nodeOf(wf, 'EmptyLTXVLatentVideo')![1].inputs.length).toBe(361)
  })
})
