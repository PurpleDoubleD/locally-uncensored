/**
 * LTX 2.5 with its GGUF text encoder (gemma4-12b-with-proj-ltx-2.5-Q4_K_M.gguf).
 * On a 24 GB card with 28 GB of RAM the GGUF transformer plus this GGUF
 * encoder is the pair that fits; the int8 encoder LU offered does not. LU
 * looked for the encoder only in CLIPLoader's list, which never carries a
 * .gguf, and refused the run with "No LTX 2.5 text encoder found".
 *
 * Run: npx vitest run src/api/__tests__/ltx25-gguf-text-encoder.test.ts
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
import { getAllNodeInfo } from '../comfyui-nodes'
import { findMatchingCLIP, getGgufCLIPModels } from '../comfyui'
import { localFetch } from '../backend'
import { nodeOf } from './graph-test-support'

const GG = 'LTX-2.5-Distilled-Q4_K_M.gguf'
const ENCODER = 'gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors'
const GGUF_ENCODER = 'gemma4-12b-with-proj-ltx-2.5-Q4_K_M.gguf'
const VIDEO_VAE = 'ltx-2.5-video-vae-bf16.safetensors'
const AUDIO_VAE = 'ltx-2.5-audio-vae-bf16.safetensors'
const UPSCALER = 'ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors'

const NODES: Record<string, unknown> = Object.fromEntries([
  'CLIPTextEncode', 'LTXVConditioning', 'EmptyLTXVLatentVideo', 'LTXVEmptyLatentAudio', 'LTXVConcatAVLatent',
  'LTXVSeparateAVLatent', 'LTXVLatentUpsampler', 'LTXVAudioVAEDecode', 'LTXVDualCFGGuider', 'LTXVImgToVideoInplace',
  'LTXVPreprocess', 'ManualSigmas', 'KSamplerSelect', 'RandomNoise', 'SamplerCustomAdvanced', 'VAEDecodeTiled',
  'LoadImage', 'ImageScale', 'CreateVideo', 'SaveVideo',
].map((n) => [n, { input: { required: {} } }]))
Object.assign(NODES, {
  UNETLoader: { input: { required: { unet_name: [[]] } } },
  UnetLoaderGGUF: { input: { required: { unet_name: [[GG]] } } },
  CLIPLoader: { input: { required: { clip_name: [['umt5_xxl_fp8_e4m3fn_scaled.safetensors']] } } },
  CLIPLoaderGGUF: { input: { required: { clip_name: [['umt5_xxl_fp8_e4m3fn_scaled.safetensors', GGUF_ENCODER]] } } },
  VAELoader: { input: { required: { vae_name: [[VIDEO_VAE, AUDIO_VAE]] } } },
  LatentUpscaleModelLoader: { input: { required: { model_name: [[UPSCALER]] } } },
})

/** What ComfyUI answers on /object_info/<node>: CLIPLoader lists the
 *  safetensors encoders, CLIPLoaderGGUF (only with the pack) repeats them and
 *  adds the .gguf files. */
function serve(clips: string[], ggufClips: string[] | null) {
  vi.mocked(localFetch).mockImplementation(async (url: string) => {
    const node = String(url).split('/object_info/')[1]
    const lists: Record<string, unknown> = {
      CLIPLoader: { input: { required: { clip_name: [clips] } } },
      VAELoader: { input: { required: { vae_name: [[VIDEO_VAE, AUDIO_VAE]] } } },
    }
    if (ggufClips) lists.CLIPLoaderGGUF = { input: { required: { clip_name: [[...clips, ...ggufClips]] } } }
    return { ok: true, json: async () => (node && node in lists ? { [node]: lists[node] } : {}) } as never
  })
}

const run = (extra: Record<string, unknown> = {}) => ({
  model: GG, prompt: 'a red bicycle against a brick wall, leaves move in the wind', negativePrompt: '',
  sampler: 'euler_ancestral', scheduler: 'simple', steps: 8, cfgScale: 1,
  width: 768, height: 512, seed: 7, batchSize: 1, frames: 121, fps: 24, ...extra,
}) as never

beforeEach(() => {
  vi.mocked(getAllNodeInfo).mockResolvedValue(NODES as never)
})

describe('the GGUF text encoders come from CLIPLoaderGGUF', () => {
  it('lists only the .gguf files of its list, and nothing without the pack', async () => {
    serve(['umt5_xxl_fp8_e4m3fn_scaled.safetensors'], [GGUF_ENCODER])
    expect(await getGgufCLIPModels()).toEqual([GGUF_ENCODER])
    serve(['umt5_xxl_fp8_e4m3fn_scaled.safetensors'], null)
    expect(await getGgufCLIPModels()).toEqual([])
  })
})

describe('LTX 2.5 finds its Gemma 4 encoder as a GGUF quant', () => {
  it('takes the GGUF encoder when no safetensors one is installed', async () => {
    serve(['umt5_xxl_fp8_e4m3fn_scaled.safetensors'], [GGUF_ENCODER])
    expect(await findMatchingCLIP('ltx25', GG)).toBe(GGUF_ENCODER)
  })

  it('also when it is the only text encoder there is', async () => {
    serve([], [GGUF_ENCODER])
    expect(await findMatchingCLIP('ltx25', GG)).toBe(GGUF_ENCODER)
  })

  it('the safetensors encoder still goes first when both are there', async () => {
    serve([ENCODER], [GGUF_ENCODER])
    expect(await findMatchingCLIP('ltx25', GG)).toBe(ENCODER)
  })

  it('a plain Gemma 4 GGUF is not the LTX encoder, and without any the message names the file', async () => {
    serve([], ['gemma-4-12b-it-Q4_K_M.gguf'])
    await expect(findMatchingCLIP('ltx25', GG)).rejects.toThrow(/gemma4-12b-with-proj-ltx-2\.5/)
    serve([], null)
    await expect(findMatchingCLIP('ltx25', GG)).rejects.toThrow(/gemma4-12b-with-proj-ltx-2\.5/)
  })

  it('other families never get a GGUF encoder from this list', async () => {
    serve(['umt5_xxl_fp8_e4m3fn_scaled.safetensors'], ['umt5-xxl-encoder-Q5_K_M.gguf'])
    expect(await findMatchingCLIP('wan', 'wan2.1_t2v_14B_fp8.safetensors')).toBe('umt5_xxl_fp8_e4m3fn_scaled.safetensors')
  })
})

describe('the graph loads a GGUF encoder through CLIPLoaderGGUF', () => {
  it('GGUF transformer and GGUF encoder, as in the GGUF smoke graph', async () => {
    serve(['umt5_xxl_fp8_e4m3fn_scaled.safetensors'], [GGUF_ENCODER])
    const wf = await buildDynamicWorkflow(run(), 'ltx25')
    expect(nodeOf(wf, 'UnetLoaderGGUF')![1].inputs.unet_name).toBe(GG)
    expect(nodeOf(wf, 'CLIPLoaderGGUF')![1].inputs).toEqual({ clip_name: GGUF_ENCODER, type: 'ltxv' })
    expect(nodeOf(wf, 'CLIPLoader')).toBeUndefined()
    // Both prompts read the GGUF encoder.
    const clipId = nodeOf(wf, 'CLIPLoaderGGUF')![0]
    const encoders = Object.values(wf).filter((n) => n.class_type === 'CLIPTextEncode')
    expect(encoders).toHaveLength(2)
    for (const e of encoders) expect(e.inputs?.clip).toEqual([clipId, 0])
  })

  it('a safetensors encoder still loads through CLIPLoader', async () => {
    serve([ENCODER], [GGUF_ENCODER])
    const wf = await buildDynamicWorkflow(run(), 'ltx25')
    expect(nodeOf(wf, 'CLIPLoader')![1].inputs).toMatchObject({ clip_name: ENCODER, type: 'ltxv' })
    expect(nodeOf(wf, 'CLIPLoaderGGUF')).toBeUndefined()
  })
})
