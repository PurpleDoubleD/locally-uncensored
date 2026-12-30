// Which file a run loads when ComfyUI holds one text encoder in several
// sizes: the pure half, no stores, no network. api/comfyui.ts
// (findMatchingCLIP) and qwen-text-encoder.ts ask it, for every family whose
// official template runs on the small file.
//
// ComfyUI lists files by name, and "bf16", "fp16" and a name without a size
// all sort before "fp8" and "int8". Taking the first hit therefore loaded the
// big file whenever both were there (GH #471: out of memory on 24 GB).

/** A small file. A bare fp8_e4m3fn is a plain cast without scales and loses
 *  quality, so it does not count. */
const SMALL = /int8|fp8(?!_e4m3fn(?!_scaled))/i
const SIZE_WORDS = /fp32|fp16|bf16|fp8|int8|e4m3fn|scaled|convrot|mixed/g

/** The files LU itself downloads for training a character (train-bases.ts).
 *  The trainer opens them by exact name; a picture is made with them only
 *  when nothing else is there. */
const TRAINING_FILE = /(^|[\\/])qwen3vl_[48]b_bf16\.safetensors$/i

/** The name without folder, ending and size. Two files with the same rest are
 *  one encoder in two sizes; a community edition has a word of its own. */
function edition(file: string): string {
  const base = (file.split(/[\\/]/).pop() ?? file).toLowerCase().replace(/\.[a-z]+$/, '')
  return base.replace(SIZE_WORDS, '').replace(/[^a-z0-9]/g, '')
}

/** The file to load out of the ones that fit a model, in ComfyUI's order. The
 *  first one, unless it is a big file and the same encoder is there as a
 *  small one. Never swaps one edition for another: somebody who put an
 *  uncensored bf16 encoder there keeps it next to the official fp8. */
export function pickEncoderFile(fitting: readonly string[]): string | undefined {
  const first = fitting.find((f) => !TRAINING_FILE.test(f)) ?? fitting[0]
  if (first === undefined || SMALL.test(first)) return first
  return fitting.find((f) => SMALL.test(f) && edition(f) === edition(first)) ?? first
}
