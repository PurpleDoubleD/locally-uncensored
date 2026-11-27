/**
 * W58 (Discord feature-requests, 23./25.11.2026): Animate with a size and a
 * length of one's own. ComfyUI's Wan nodes take width and height in steps of
 * 16 and the length in steps of 4 from 1 (ComfyUI 0.44 nodes_wan.py), and
 * made an off-grid value into another one without a word. LU now puts the
 * run on the nearest valid value and says which.
 *
 * Run: npx vitest run src/lib/__tests__/animate-size-and-length-on-comfy-grid-w58.test.ts
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('../../api/comfyui-nodes', async (orig) => ({ ...(await orig<typeof import('../../api/comfyui-nodes')>()), getAllNodeInfo: vi.fn() }))
vi.mock('../../api/backend', async (orig) => ({ ...(await orig<typeof import('../../api/backend')>()), localFetch: vi.fn(), comfyuiUrl: (p: string) => `http://test${p}` }))

import { comfyVideoGrid, comfyVideoGridLine, onComfyVideoGrid, onFrameGrid, onSideGrid } from '../comfy-video-grid'
import { frameRangeFor, framesOnRange } from '../video-length'
import { buildDynamicWorkflow } from '../../api/dynamic-workflow'
import { getAllNodeInfo } from '../../api/comfyui-nodes'
import { localFetch } from '../../api/backend'

const WAN = { side: 16, frameStep: 4 }
const I2V = 'wan2.1_i2v_480p_14B_fp16.safetensors'
const NODES = {
  UNETLoader: { input: { required: { unet_name: [[I2V]] } } },
  CLIPLoader: { input: { required: { clip_name: [['umt5_xxl_fp8_e4m3fn_scaled.safetensors']] } } },
  VAELoader: { input: { required: { vae_name: [['wan_2.1_vae.safetensors']] } } },
  WanImageToVideo: { input: { required: { positive: ['CONDITIONING'], negative: ['CONDITIONING'], vae: ['VAE'], width: ['INT'], height: ['INT'], length: ['INT'], batch_size: ['INT'] }, optional: { start_image: ['IMAGE'] } }, output: ['CONDITIONING', 'CONDITIONING', 'LATENT'] },
  EmptyHunyuanLatentVideo: { input: { required: {} } }, ModelSamplingSD3: { input: { required: {} } }, KSampler: { input: { required: {} } },
  CLIPTextEncode: { input: { required: {} } }, VAEDecode: { input: { required: {} } }, LoadImage: { input: { required: {} } },
  VHS_VideoCombine: { input: { required: {} } }, SaveAnimatedWEBP: { input: { required: {} } },
}

beforeEach(() => {
  vi.mocked(getAllNodeInfo).mockResolvedValue(NODES as never)
  vi.mocked(localFetch).mockImplementation((async () => ({ ok: true, status: 200, json: async () => NODES, text: async () => JSON.stringify(NODES) })) as never)
})

describe('W58: Animate size and length on the grid ComfyUI takes', () => {
  it('Wan and Hunyuan have a grid, families LU already snaps itself have none here', () => {
    expect(comfyVideoGrid('wan')).toEqual(WAN)
    expect(comfyVideoGrid('hunyuan')).toEqual(WAN)
    expect(comfyVideoGrid('minimaxh3')).toBeNull()
    expect(comfyVideoGrid('ltx25')).toBeNull()
  })

  it('the nearest valid value', () => {
    expect(onSideGrid(840, WAN)).toBe(848)
    expect(onSideGrid(470, WAN)).toBe(464)
    expect(onSideGrid(3, WAN)).toBe(16)
    expect(onFrameGrid(82, WAN)).toBe(81)
    expect(onFrameGrid(84, WAN)).toBe(85)
    expect(onFrameGrid(0, WAN)).toBe(1)
  })

  it('the Frames slider of Wan goes in steps of 4 from 1, 81 and 121 on it', () => {
    const r = frameRangeFor('wan')
    expect(r.step).toBe(4)
    expect(framesOnRange(81, r)).toBe(81)
    expect(framesOnRange(121, r)).toBe(121)
    expect(framesOnRange(82, r)).toBe(81)
  })

  it('the run goes out on the grid (red before the fix: 840x470 and 82 frames went to ComfyUI as they were)', async () => {
    const wf = await buildDynamicWorkflow({
      model: I2V, prompt: 'she turns', negativePrompt: '', sampler: 'euler', scheduler: 'simple', steps: 20, cfgScale: 5,
      width: 840, height: 470, seed: 1, batchSize: 1, frames: 82, fps: 16, inputImage: 'start.png',
    } as never)
    const i2v = Object.values(wf).find((n) => n.class_type === 'WanImageToVideo')!
    expect([i2v.inputs?.width, i2v.inputs?.height, i2v.inputs?.length]).toEqual([848, 464, 81])
  })

  it('Create says what runs, and nothing when the values are on the grid', () => {
    expect(comfyVideoGridLine(840, 470, 82, 'wan', 'Wan')).toBe('Runs at 848×464 px and 81 frames. ComfyUI takes Wan in steps of 16 px and 4 frames.')
    expect(comfyVideoGridLine(832, 480, 81, 'wan', 'Wan')).toBeNull()
  })

  it('COUNTER-CHECK: a picture and a family without a grid stay as they are', () => {
    const picture = { width: 1000, height: 700 }
    expect(onComfyVideoGrid(picture, 'wan')).toBe(picture)
    const h3 = { width: 1000, height: 700, frames: 82 }
    expect(onComfyVideoGrid(h3, 'minimaxh3')).toBe(h3)
  })
})
