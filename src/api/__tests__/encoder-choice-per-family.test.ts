/**
 * Which text encoder ends up in the graph when a folder holds more than one
 * (follow-up to GH #471). Two faults came from "take the first name":
 *   - HunyuanVideo took any file with "qwen" in its name. "qwen3vl_4b" sorts
 *     before "qwen_2.5_vl_7b", so Krea 2's encoder went into the video run.
 *   - Every other family took the big file, because "bf16", "fp16" and a name
 *     without a size sort before "fp8" and "int8".
 * The lists are sorted the way ComfyUI sorts them, and the checks read the
 * finished graph.
 *
 * Run: npx vitest run src/api/__tests__/encoder-choice-per-family.test.ts
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../comfyui-nodes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../comfyui-nodes')>()
  return { ...actual, getAllNodeInfo: vi.fn() }
})
vi.mock('../backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../backend')>()
  return { ...actual, localFetch: vi.fn(), comfyuiUrl: (p: string) => `http://test${p}` }
})

import { buildDynamicWorkflow, WorkflowUnavailableError } from '../dynamic-workflow'
import { getAllNodeInfo } from '../comfyui-nodes'
import { localFetch } from '../backend'
import { findMatchingCLIP, type ModelType } from '../comfyui'
import { nodeOf } from './graph-test-support'
import { TRAIN_BASES } from '../../lib/train-bases'

const MODEL = {
  hunyuan: 'hunyuanvideo1.5_720p_t2v_fp8.safetensors',
  qwenimage: 'qwen_image_2.1_int8_convrot.safetensors',
  wan: 'wan2.1_t2v_14B_fp8_scaled.safetensors',
  ltx: 'ltx-2.3-22b-distilled-fp8.safetensors',
  krea2: 'krea2_turbo_int8_convrot.safetensors',
  flux3: 'flux3-image-klein-int8-convrot.safetensors',
  flux: 'flux1-dev-fp8.safetensors',
  mochi: 'mochi_preview_fp8_scaled.safetensors',
} as const
type Family = keyof typeof MODEL

const HUNYUAN = 'qwen_2.5_vl_7b_fp8_scaled.safetensors'
const LLAVA = 'llava_llama3_fp8_scaled.safetensors'
const KREA_SMALL = 'qwen3vl_4b_fp8_scaled.safetensors'
const KREA_BIG = 'qwen3vl_4b_bf16.safetensors'
const QWEN21_SMALL = 'qwen3vl_8b_int8_convrot.safetensors'
const QWEN21_BIG = 'qwen3vl_8b_bf16.safetensors'
const QWEN21_FREE = 'qwen3vl_8b_int8_convrot_heretic.safetensors'
const WAN_SMALL = 'umt5_xxl_fp8_e4m3fn_scaled.safetensors'
const WAN_BIG = 'umt5_xxl_fp16.safetensors'
const LTX_SMALL = 'gemma_3_12B_it_fp8_scaled.safetensors'
const LTX_BIG = 'gemma_3_12B_it.safetensors'

function serve(encoders: string[]) {
  const clips = [...encoders].sort()
  const any = { input: { required: {} } }
  const types = ['wan', 'flux', 'flux3', 'krea2', 'qwen_image', 'ltxv', 'mochi']
  const nodes = {
    UNETLoader: { input: { required: { unet_name: [Object.values(MODEL)] } } },
    CLIPLoader: { input: { required: { clip_name: [clips], type: [types] } } },
    DualCLIPLoader: { input: { required: { clip_name1: [clips], clip_name2: [clips], type: [types] } } },
    VAELoader: { input: { required: { vae_name: [[
      'ae.safetensors', 'flux2-vae.safetensors', 'hunyuanvideo15_vae_fp16.safetensors', 'ltx_vae.safetensors',
      'mochi_vae.safetensors', 'qwen_image_2.1_vae_bf16.safetensors', 'qwen_image_vae.safetensors', 'wan_2.1_vae.safetensors',
    ]] } } },
    EmptyLatentImage: any, EmptySD3LatentImage: any, EmptyFlux2LatentImage: any, EmptyHunyuanLatentVideo: any,
    EmptyLTXVLatentVideo: any, EmptyMochiLatentVideo: any, TextEncodeQwenImage21: any, ConditioningZeroOut: any,
    KSampler: any, CLIPTextEncode: any, VAEDecode: any, SaveImage: any, SaveAnimatedWEBP: any,
  }
  vi.mocked(getAllNodeInfo).mockResolvedValue(nodes as never)
  vi.mocked(localFetch).mockImplementation((async () => ({
    ok: true, status: 200, json: async () => nodes, text: async () => JSON.stringify(nodes),
  })) as never)
}

async function encoderInGraph(family: Family, encoders: string[], extra: Record<string, unknown> = {}): Promise<unknown> {
  serve(encoders)
  const wf = await buildDynamicWorkflow({
    model: MODEL[family], prompt: 'a lighthouse at dusk', negativePrompt: '', sampler: 'euler', scheduler: 'simple',
    width: 512, height: 512, steps: 20, cfgScale: 5, seed: 471, batchSize: 1,
    ...(['hunyuan', 'wan', 'ltx', 'mochi'].includes(family) ? { frames: 25, fps: 24 } : {}),
    ...extra,
  } as never, family)
  const dual = nodeOf(wf, 'DualCLIPLoader')
  return dual ? dual[1].inputs.clip_name1 : nodeOf(wf, 'CLIPLoader')![1].inputs.clip_name
}

beforeEach(() => vi.clearAllMocks())

describe('HunyuanVideo reads its own encoder, never one of another model', () => {
  it.each([
    ['Krea 2, small', KREA_SMALL],
    ['Krea 2, big', KREA_BIG],
    ['Qwen-Image 2.1', QWEN21_SMALL],
    ['the FLUX.3 prompt upsampler', 'qwen3.5_9b_flux3_prompt_upsampler_w4a8.safetensors'],
  ])('with the encoder of %s next to it', async (_name, other) => {
    expect(await encoderInGraph('hunyuan', [other, HUNYUAN])).toBe(HUNYUAN)
    expect(await encoderInGraph('hunyuan', [other, LLAVA])).toBe(LLAVA)
  })

  it.each([[KREA_SMALL], [QWEN21_SMALL], ['qwen_3_4b.safetensors'], [WAN_SMALL]])('only %s there: names the file to download', async (other) => {
    const err = await encoderInGraph('hunyuan', [other]).catch((e) => e) as WorkflowUnavailableError
    expect(err).toBeInstanceOf(WorkflowUnavailableError)
    expect(err.message).toContain(HUNYUAN)
    expect(err.missing).toEqual([expect.objectContaining({ downloadFilename: HUNYUAN })])
  })

  it('FramePack does not take a Qwen encoder either', async () => {
    serve([KREA_SMALL, HUNYUAN, LLAVA])
    expect(await findMatchingCLIP('framepack')).toBe(LLAVA)
    serve([KREA_SMALL, WAN_SMALL])
    await expect(findMatchingCLIP('framepack')).rejects.toThrow(LLAVA)
  })
})

describe('both sizes installed: the small file reads the prompt', () => {
  const PAIRS: Array<[Family, string, string]> = [
    ['hunyuan', 'qwen_2.5_vl_7b.safetensors', HUNYUAN],
    ['qwenimage', QWEN21_BIG, QWEN21_SMALL],
    ['wan', WAN_BIG, WAN_SMALL],
    ['ltx', LTX_BIG, LTX_SMALL],
    ['krea2', KREA_BIG, KREA_SMALL],
    ['flux3', KREA_BIG, 'qwen3vl_4b_int8_convrot.safetensors'],
  ]
  it.each(PAIRS)('%s: %s and %s', async (family, big, small) => {
    expect(await encoderInGraph(family, [big, small])).toBe(small)
  })
  it.each(PAIRS)('%s: only %s there, the run goes on with it', async (family, big) => {
    expect(await encoderInGraph(family, [big])).toBe(big)
  })
  it.each(PAIRS)('%s: only the small one there (%s missing)', async (family, _big, small) => {
    expect(await encoderInGraph(family, [small])).toBe(small)
  })
})

describe('an edition the user chose is never swapped for another one', () => {
  it('Wan and LTX keep a community bf16 encoder next to the official fp8', async () => {
    const wan = 'nsfw_wan_umt5-xxl_bf16.safetensors'
    expect(await encoderInGraph('wan', [wan, WAN_SMALL])).toBe(wan)
    const gemma = 'gemma-3-12b-it-heretic.safetensors'
    expect(await encoderInGraph('ltx', [gemma, LTX_SMALL])).toBe(gemma)
  })
  it('and take the small file of that same edition when it is there', async () => {
    const small = 'nsfw_wan_umt5-xxl_fp8_scaled.safetensors'
    expect(await encoderInGraph('wan', ['nsfw_wan_umt5-xxl_bf16.safetensors', small, WAN_SMALL])).toBe(small)
  })
  it('Krea 2: the training file gives way to a community edition, small or big', async () => {
    const small = 'qwen3vl_4b_heretic_fp8_scaled.safetensors'
    expect(await encoderInGraph('krea2', [KREA_BIG, small])).toBe(small)
    const big = 'qwen3vl_4b_heretic_bf16.safetensors'
    expect(await encoderInGraph('krea2', [KREA_BIG, big])).toBe(big)
  })
  it('Qwen-Image 2.1: the setting still decides the edition', async () => {
    const all = [QWEN21_BIG, QWEN21_SMALL, QWEN21_FREE]
    expect(await encoderInGraph('qwenimage', all)).toBe(QWEN21_SMALL)
    expect(await encoderInGraph('qwenimage', all, { qwenTextEncoder: 'official' })).toBe(QWEN21_SMALL)
    expect(await encoderInGraph('qwenimage', all, { qwenTextEncoder: 'unfiltered' })).toBe(QWEN21_FREE)
  })
  it('a bare fp8 cast without scales does not replace the full file', async () => {
    expect(await encoderInGraph('wan', [WAN_BIG, 'umt5_xxl_fp8_e4m3fn.safetensors'])).toBe(WAN_BIG)
  })
})

describe('left as it was', () => {
  // ComfyUI's own pages: FLUX.1 "the fp16 one is recommended if you have more
  // than 32GB ram", Mochi "the fp8 files will give lower quality".
  it('FLUX.1 and Mochi keep the fp16 T5', async () => {
    const t5 = ['clip_l.safetensors', 't5xxl_fp16.safetensors', 't5xxl_fp8_e4m3fn.safetensors', 't5xxl_fp8_e4m3fn_scaled.safetensors']
    expect(await encoderInGraph('flux', t5)).toBe('t5xxl_fp16.safetensors')
    expect(await encoderInGraph('mochi', t5)).toBe('t5xxl_fp16.safetensors')
  })

  it('every training base keeps the encoder the trainer opens by exact name', () => {
    const rust = readFileSync(resolve(__dirname, '../../../src-tauri/src/commands/trainer.rs'), 'utf8')
    const encoders = TRAIN_BASES.map((b) => b.files.find((f) => f.subfolder === 'text_encoders')!.filename)
    expect(encoders).toEqual(expect.arrayContaining([KREA_BIG, QWEN21_BIG]))
    for (const name of encoders) expect(rust, name).toContain(`"${name}"`)
  })

  it('FLUX 2 and Z-Image still read the full Qwen3 4B', async () => {
    serve(['qwen_3_4b.safetensors', 'qwen_3_4b_fp4_flux2.safetensors', KREA_SMALL])
    const pick = (t: ModelType, m?: string) => findMatchingCLIP(t, m)
    expect(await pick('zimage')).toBe('qwen_3_4b.safetensors')
    expect(await pick('flux2', 'flux-2-klein-4b.safetensors')).toBe('qwen_3_4b.safetensors')
  })
})
