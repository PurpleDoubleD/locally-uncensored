/**
 * W124 (GH #361): a diffusion model that is too big for the card loads as fp8.
 *
 * FLUX.1-dev ships at bf16, 23.8 GB of weights. LU built every safetensors
 * model with `UNETLoader { weight_dtype: 'default' }`, so ComfyUI held the
 * whole bf16 file, and on a 24 GB card with 28 GB of RAM that ran the machine
 * out of memory before the first step. ComfyUI's own loader takes
 * `weight_dtype: 'fp8_e4m3fn'` and stores the weights at half the size (the
 * maths still runs at 16 bit), which is how the official templates tell
 * people with smaller cards to load it.
 *
 * LU now picks fp8 on its own when all of this holds:
 *   - the file is mostly 16 or 32 bit weights (from its header,
 *     model_sniff.rs): an fp8, int8, fp4 or GGUF file gains nothing;
 *   - its weights take more than FP8_SHARE_OF_VRAM of the card, the rest is
 *     what the text encoder, the VAE and the picture itself need;
 *   - the machine has a graphics card with its own memory: Apple's GPU has no
 *     fp8 type in torch, and a CPU run has no card to fit;
 *   - the running ComfyUI offers fp8_e4m3fn in UNETLoader's list.
 * Everything else keeps 'default', exactly as before.
 */
import { backendCall, isMacOS, isTauri } from './backend'
import { nodeComboOptions } from './comfyui-enum'
import { getSystemVRAM } from './comfyui'
import { log } from '../lib/logger'

export const FP8_WEIGHT_DTYPE = 'fp8_e4m3fn'

/** Weights above this share of the card load as fp8. */
export const FP8_SHARE_OF_VRAM = 0.8

const GIB = 1024 * 1024 * 1024

export interface WeightFacts {
  /** Bytes of the model's own weights, from the header. */
  weightBytes: number
  /** Of those, the bytes at 16 or 32 bit. */
  wideWeightBytes: number
}

/** The pure rule, for the tests. */
export function loadsAsFp8(facts: WeightFacts | null, vramGb: number | null, opts: { mac: boolean; fp8Offered: boolean }): boolean {
  if (opts.mac || !opts.fp8Offered) return false
  if (!facts || facts.weightBytes <= 0 || !vramGb || vramGb <= 0) return false
  if (facts.wideWeightBytes * 2 < facts.weightBytes) return false
  return facts.weightBytes > vramGb * GIB * FP8_SHARE_OF_VRAM
}

/** The header facts of one diffusion_models file, or null where they cannot
 *  be read (browser build, ComfyUI on another machine, a GGUF). */
async function weightFacts(model: string): Promise<WeightFacts | null> {
  if (!isTauri() || model.toLowerCase().endsWith('.gguf')) return null
  try {
    const answers = await backendCall<Array<{ weightBytes?: number; wideWeightBytes?: number }>>('sniff_model_files', {
      files: [{ folder: 'diffusion_models', name: model }],
    })
    const a = answers?.[0]
    if (!a?.weightBytes) return null
    return { weightBytes: a.weightBytes, wideWeightBytes: a.wideWeightBytes ?? 0 }
  } catch (err) {
    log.warn('comfyui.weight_facts_failed', { err })
    return null
  }
}

/** The `weight_dtype` UNETLoader gets for this file on this machine. */
export async function unetWeightDtype(model: string, allNodes: Record<string, unknown>): Promise<string> {
  const fp8Offered = nodeComboOptions(allNodes, 'UNETLoader', 'weight_dtype').includes(FP8_WEIGHT_DTYPE)
  const mac = isMacOS()
  if (mac || !fp8Offered || model.toLowerCase().endsWith('.gguf')) return 'default'
  const [facts, vramGb] = await Promise.all([weightFacts(model), getSystemVRAM()])
  if (!loadsAsFp8(facts, vramGb, { mac, fp8Offered })) return 'default'
  log.info('comfyui.weights_as_fp8', { model, weightBytes: facts?.weightBytes, vramGb })
  return FP8_WEIGHT_DTYPE
}
