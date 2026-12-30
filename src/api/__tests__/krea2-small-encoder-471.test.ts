/**
 * GH #471: a Krea 2 run with a style reference ran out of video memory on a
 * 24 GB card when both sizes of the Qwen3-VL 4B text encoder were installed.
 * LU took the first name in ComfyUI's list, and "bf16" sorts before "fp8" and
 * "int8". LU downloads the bf16 file itself, for training a character on
 * Krea 2 (train-bases.ts), so everyone who trained has both.
 *
 * The checks read the finished graph, not the picker.
 *
 * Run: npx vitest run src/api/__tests__/krea2-small-encoder-471.test.ts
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

import { buildDynamicWorkflow } from '../dynamic-workflow'
import { getAllNodeInfo } from '../comfyui-nodes'
import { localFetch } from '../backend'
import { nodeOf } from './graph-test-support'
import { KREA2_STYLE_LORA } from '../../lib/frame-refs'
import { trainBase } from '../../lib/train-bases'

const KREA = 'krea2_turbo_int8_convrot.safetensors'
const FLUX3 = 'flux3-image-klein-int8-convrot.safetensors'
const BIG = 'qwen3vl_4b_bf16.safetensors'
const FP8 = 'qwen3vl_4b_fp8_scaled.safetensors'
const INT8 = 'qwen3vl_4b_int8_convrot.safetensors'
const EIGHT_B = 'qwen3vl_8b_int8_convrot.safetensors'

function serve(clips: string[]) {
  const any = { input: { required: {} } }
  const nodes = {
    UNETLoader: { input: { required: { unet_name: [[KREA, FLUX3]] } } },
    CLIPLoader: { input: { required: { clip_name: [clips], type: [['krea2', 'flux3', 'qwen_image']] } } },
    VAELoader: { input: { required: { vae_name: [['qwen_image_vae.safetensors', 'flux2-vae.safetensors']] } } },
    LoraLoaderModelOnly: { input: { required: { lora_name: [[KREA2_STYLE_LORA.filename]] } } },
    LoraLoader: { input: { required: { lora_name: [[KREA2_STYLE_LORA.filename]] } } },
    TextEncodeQwenImageEditPlus: any, FluxKontextMultiReferenceLatentMethod: any, ModelSamplingFlux: any,
    EmptyLatentImage: any, EmptySD3LatentImage: any, EmptyFlux2LatentImage: any, ConditioningZeroOut: any,
    KSampler: any, CLIPTextEncode: any, VAEDecode: any, LoadImage: any, SaveImage: any,
  }
  vi.mocked(getAllNodeInfo).mockResolvedValue(nodes as never)
  vi.mocked(localFetch).mockImplementation((async () => ({
    ok: true, status: 200, json: async () => nodes, text: async () => JSON.stringify(nodes),
  })) as never)
}

async function encoderInGraph(model: string, referenceImages: string[] = []): Promise<unknown> {
  const wf = await buildDynamicWorkflow({
    model, prompt: 'a lighthouse at dusk', negativePrompt: '', sampler: 'euler', scheduler: 'simple',
    width: 1024, height: 1024, steps: 8, cfgScale: 1, seed: 471, batchSize: 1, referenceImages,
  } as never)
  // The graph of the report: with a reference the style LoRA is in it.
  expect(!!nodeOf(wf, 'TextEncodeQwenImageEditPlus')).toBe(referenceImages.length > 0)
  return nodeOf(wf, 'CLIPLoader')![1].inputs.clip_name
}

describe('GH #471: the small Qwen3-VL 4B encoder reads the prompt when both sizes are installed', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    ['int8', INT8],
    ['fp8', FP8],
  ])('Krea 2 with a style reference loads the %s file, not bf16', async (_tier, small) => {
    serve([BIG, small, EIGHT_B])
    expect(await encoderInGraph(KREA, ['style.png'])).toBe(small)
  })

  it('Krea 2 without a reference loads the small file too', async () => {
    serve([BIG, INT8])
    expect(await encoderInGraph(KREA)).toBe(INT8)
  })

  it('FLUX.3 Klein, which reads the same encoder, loads the small file too', async () => {
    serve([BIG, INT8, EIGHT_B])
    expect(await encoderInGraph(FLUX3)).toBe(INT8)
  })

  it('works for files in a subfolder', async () => {
    serve([`krea\\${BIG}`, `krea\\${FP8}`])
    expect(await encoderInGraph(KREA, ['style.png'])).toBe(`krea\\${FP8}`)
  })

  it.each([[KREA], [FLUX3]])('%s still runs with the big file when it is the only one', async (model) => {
    serve([BIG, EIGHT_B])
    expect(await encoderInGraph(model)).toBe(BIG)
  })

  it('between two small files the first in the list stays the pick', async () => {
    serve([FP8, INT8])
    expect(await encoderInGraph(KREA)).toBe(FP8)
  })

  it('a small file of another width never answers for the 4B', async () => {
    serve([EIGHT_B, BIG])
    expect(await encoderInGraph(KREA)).toBe(BIG)
    serve([EIGHT_B])
    await expect(encoderInGraph(KREA)).rejects.toThrow(/Krea 2 text encoder/)
  })

  it('training keeps naming the bf16 file by its exact name, in the download and in the trainer', () => {
    expect(trainBase('krea2').files.find((f) => f.subfolder === 'text_encoders')?.filename).toBe(BIG)
    const rust = readFileSync(resolve(__dirname, '../../../src-tauri/src/commands/trainer.rs'), 'utf8')
    expect(rust).toContain(`TrainBase::Krea2 => &["${BIG}"]`)
  })
})
