/**
 * 3.1.4: the base models Character Studio trains for, in one place.
 *
 * The Rust side carries the same ids (`TrainBase` in
 * src-tauri/src/commands/trainer.rs and the Mac's in mlx_train.rs); a test
 * compares both. A trained file is `char_<name>_<id>.safetensors`, and the Use
 * shelf reads the id to find the image model the character runs on.
 *
 * Files, sizes and sha256 are the hub's own listing on 20.11.2026. The
 * diffusion models are the publishers' files byte for byte (same sha256 in
 * the Comfy-Org repackage and the publisher's repository).
 */
import type { ModelType } from '../api/comfyui'

export type TrainBaseId = 'zimage' | 'flux2klein' | 'qwenimage21' | 'krea2' | 'ideogram4'

export const TRAIN_BASE_DEFAULT: TrainBaseId = 'zimage'

export interface TrainBaseFile {
  filename: string
  subfolder: 'diffusion_models' | 'text_encoders' | 'vae'
  url: string
  label: string
  bytes: number
  sha256: string
}

export interface TrainBase {
  id: TrainBaseId
  /** What the picker and every sentence call it. */
  label: string
  /** The image model family a trained character runs on; null where LU has
   *  no image path for the base yet. */
  family: ModelType | null
  /** The installed file a character prefers when several of its family are
   *  there (matched on the start of the file name). */
  runsOn: string
  /** Shown when picking and before the download. Null for Apache 2.0. */
  license: { name: string; note: string } | null
  /** The CUDA trainer's floors in GB, as `TrainBase::vram_floor_mib`. */
  vramGb: { standard: number; lowVram: number }
  /** Whether those floors were measured on a card (Z-Image) or worked out
   *  from the trainer's docs and the file sizes (all others). */
  vramMeasured: boolean
  /** Why the CUDA trainer (Windows, Linux) does not train it, or null. */
  cudaBlock: string | null
  /** Why the Mac trainer does not train it, or null. */
  macBlock: string | null
  /** The memory in GB a Mac needs to train it; below that the row is greyed
   *  with the number. Same value as the Mac trainer's own check
   *  (`KREA2_MIN_RAM_GB` in mlx_train.rs). */
  macMinRamGb?: number
  /** The three files the CUDA trainer reads. */
  files: readonly TrainBaseFile[]
}

const HF = 'https://huggingface.co'

const QWEN3_4B: TrainBaseFile = {
  filename: 'qwen_3_4b.safetensors',
  subfolder: 'text_encoders',
  url: `${HF}/Comfy-Org/z_image/resolve/main/split_files/text_encoders/qwen_3_4b.safetensors`,
  label: 'Text encoder',
  bytes: 8_044_982_048,
  sha256: '6c671498573ac2f7a5501502ccce8d2b08ea6ca2f661c458e708f36b36edfc5a',
}

const FLUX2_VAE: TrainBaseFile = {
  filename: 'flux2-vae.safetensors',
  subfolder: 'vae',
  url: `${HF}/Comfy-Org/Flux-2-Klein-4B/resolve/main/split_files/vae/flux2-vae.safetensors`,
  label: 'VAE',
  bytes: 336_211_292,
  sha256: '868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3',
}

export const TRAIN_BASES: readonly TrainBase[] = [
  {
    id: 'zimage',
    label: 'Z-Image',
    family: 'zimage',
    runsOn: 'z_image',
    license: null,
    vramGb: { standard: 11, lowVram: 7.5 },
    vramMeasured: true,
    cudaBlock: null,
    macBlock: null,
    files: [
      {
        filename: 'z_image_bf16.safetensors',
        subfolder: 'diffusion_models',
        url: `${HF}/Comfy-Org/z_image/resolve/main/split_files/diffusion_models/z_image_bf16.safetensors`,
        label: 'Z Image base model',
        bytes: 12_309_866_400,
        sha256: '996a67d3ff666946b1c25cbc16d1b1918b6cc0ac166309e23fe3b3d830263dee',
      },
      QWEN3_4B,
      {
        filename: 'ae.safetensors',
        subfolder: 'vae',
        url: `${HF}/Comfy-Org/z_image/resolve/main/split_files/vae/ae.safetensors`,
        label: 'VAE',
        bytes: 335_304_388,
        sha256: 'afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38',
      },
    ],
  },
  {
    id: 'flux2klein',
    label: 'FLUX.2 Klein 4B',
    family: 'flux2',
    runsOn: 'flux-2-klein-4b',
    license: null,
    vramGb: { standard: 11, lowVram: 7.5 },
    vramMeasured: false,
    cudaBlock: null,
    macBlock: null,
    files: [
      {
        filename: 'flux-2-klein-base-4b.safetensors',
        subfolder: 'diffusion_models',
        url: `${HF}/Comfy-Org/Flux-2-Klein-4B/resolve/main/split_files/diffusion_models/flux-2-klein-base-4b.safetensors`,
        label: 'FLUX.2 Klein base model',
        bytes: 7_751_105_712,
        sha256: '9c5fed22b76baea749d88fc2abe3ad53245e7b21a0d353a762665eea00043b92',
      },
      QWEN3_4B,
      FLUX2_VAE,
    ],
  },
  {
    id: 'qwenimage21',
    label: 'Qwen-Image 2.1',
    family: 'qwenimage',
    runsOn: 'qwen_image_2.1',
    license: {
      name: 'Qwen Research License',
      note: 'Qwen-Image 2.1 is under the Qwen Research License: research and evaluation only, no commercial use.',
    },
    vramGb: { standard: 23, lowVram: 11 },
    vramMeasured: false,
    cudaBlock: 'Not trainable locally: the trainer LU uses has Qwen-Image 2.1 only in its development branch, not in a release.',
    macBlock: 'Not trainable on a Mac: the Mac image engine has no Qwen-Image 2.1 trainer.',
    files: [
      {
        filename: 'qwen_image_2.1_bf16.safetensors',
        subfolder: 'diffusion_models',
        url: `${HF}/Comfy-Org/Qwen-Image-2.1/resolve/main/diffusion_models/qwen_image_2.1_bf16.safetensors`,
        label: 'Qwen-Image 2.1 base model',
        bytes: 14_230_280_616,
        sha256: '89f4158d066cc33906a199fca85634f766892dd78f49b6698dabf187ac86c4bc',
      },
      {
        filename: 'qwen3vl_8b_bf16.safetensors',
        subfolder: 'text_encoders',
        url: `${HF}/Comfy-Org/Qwen-Image-2.1/resolve/main/text_encoders/qwen3vl_8b_bf16.safetensors`,
        label: 'Text encoder',
        bytes: 17_534_334_616,
        sha256: '68bdc82bc1b66851162ae656225e7e2068166b603db19bd5d5a3b90eb12669a9',
      },
      {
        filename: 'qwen_image_2.1_vae_bf16.safetensors',
        subfolder: 'vae',
        url: `${HF}/Comfy-Org/Qwen-Image-2.1/resolve/main/vae/qwen_image_2.1_vae_bf16.safetensors`,
        label: 'VAE',
        bytes: 675_509_688,
        sha256: 'bb21f7473051e1ac368515dd3f2e15cd44d7a11748ee8823e1ddca3e4876b7c9',
      },
    ],
  },
  {
    id: 'krea2',
    label: 'Krea 2',
    family: 'krea2',
    runsOn: 'krea2_turbo',
    license: {
      name: 'Krea 2 Community License',
      note: 'Krea 2 Community License: free up to $1M yearly revenue. Characters trained on it fall under the same license.',
    },
    vramGb: { standard: 15, lowVram: 11 },
    vramMeasured: false,
    cudaBlock: null,
    // 29.11.2026: a real run on a 48 GB M5 Pro passed (402 steps, 1 h 55 min,
    // the character hit 3 of 3 at 0.8). The Zentrale opened it from 48 GB.
    macBlock: null,
    macMinRamGb: 48,
    files: [
      {
        filename: 'krea2_raw_bf16.safetensors',
        subfolder: 'diffusion_models',
        url: `${HF}/Comfy-Org/Krea-2/resolve/main/diffusion_models/krea2_raw_bf16.safetensors`,
        label: 'Krea 2 Raw base model',
        bytes: 26_283_332_608,
        sha256: 'f99bb0ff8e362b77342bc4994e0c50906fe7ef7074864b181b7d48d2fa6d03d7',
      },
      {
        filename: 'qwen3vl_4b_bf16.safetensors',
        subfolder: 'text_encoders',
        url: `${HF}/Comfy-Org/Krea-2/resolve/main/text_encoders/qwen3vl_4b_bf16.safetensors`,
        label: 'Text encoder',
        bytes: 8_875_719_384,
        sha256: '36f3ff447ef59201722e8f9ce6020c9819fdcfba6aa2608c4e09b1c0ce114e34',
      },
      {
        filename: 'qwen_image_vae.safetensors',
        subfolder: 'vae',
        url: `${HF}/Comfy-Org/Krea-2/resolve/main/vae/qwen_image_vae.safetensors`,
        label: 'VAE',
        bytes: 253_806_246,
        sha256: 'a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f',
      },
    ],
  },
  {
    id: 'ideogram4',
    label: 'Ideogram 4',
    family: null,
    runsOn: 'ideogram4',
    license: {
      name: 'Ideogram Non-Commercial Model Agreement',
      note: 'Ideogram 4 weights are non-commercial only (Ideogram Non-Commercial Model Agreement), and so is anything trained on them.',
    },
    vramGb: { standard: 15, lowVram: 11 },
    vramMeasured: false,
    cudaBlock: 'Not trainable: LU has no Ideogram 4 image model to use the character with.',
    macBlock: 'Not trainable on a Mac: the Mac image engine has no Ideogram 4 trainer.',
    files: [
      {
        filename: 'ideogram4_fp8_scaled.safetensors',
        subfolder: 'diffusion_models',
        url: `${HF}/Comfy-Org/Ideogram-4/resolve/main/diffusion_models/ideogram4_fp8_scaled.safetensors`,
        label: 'Ideogram 4 base model',
        bytes: 9_280_741_285,
        sha256: '49a946f1b0f8bcf5eab7d3b1ecc7b453c104e034cb1b592032745692724bd306',
      },
      {
        filename: 'qwen3vl_8b_fp8_scaled.safetensors',
        subfolder: 'text_encoders',
        url: `${HF}/Comfy-Org/Ideogram-4/resolve/main/text_encoders/qwen3vl_8b_fp8_scaled.safetensors`,
        label: 'Text encoder',
        bytes: 10_588_637_512,
        sha256: '4ba424cf62e51392e4d1a39933e803706f4e823c1065f36aaf149c6453f66bcd',
      },
      FLUX2_VAE,
    ],
  },
]

export function trainBase(id: TrainBaseId): TrainBase {
  return TRAIN_BASES.find((b) => b.id === id) ?? TRAIN_BASES[0]
}

export function isTrainBaseId(v: unknown): v is TrainBaseId {
  return typeof v === 'string' && TRAIN_BASES.some((b) => b.id === v)
}

/** The suffixes as one alternation, longest first, for the file-name readers. */
export const TRAIN_BASE_SUFFIX_PATTERN = TRAIN_BASES.map((b) => b.id).sort((a, b) => b.length - a.length).join('|')

/**
 * Why `base` cannot be picked on this machine, or null. `mac` picks the Mac
 * trainer's verdict. `cardGb` is the graphics card's memory (null when
 * unknown), `macRamGb` the Mac's memory (null when unknown); below the Low
 * VRAM floor or a Mac's memory floor the base is greyed with the number,
 * never dropped from the list.
 */
export function trainBaseBlock(base: TrainBase, mac: boolean, cardGb: number | null, macRamGb: number | null = null): string | null {
  const block = mac ? base.macBlock : base.cudaBlock
  if (block) return block
  if (mac && base.macMinRamGb && macRamGb !== null && macRamGb > 0 && Math.round(macRamGb) < base.macMinRamGb) {
    return `${base.label} trains on a Mac with ${base.macMinRamGb} GB of memory or more. This Mac has ${Math.round(macRamGb)} GB.`
  }
  if (!mac && cardGb !== null && cardGb > 0 && cardGb + 0.25 < base.vramGb.lowVram) {
    return `Needs about ${base.vramGb.lowVram} GB of graphics memory${base.vramMeasured ? '' : ' (estimate)'}, this card has ${Math.round(cardGb)} GB.`
  }
  return null
}

/** The reason in a few words, for the picker row (the whole sentence of
 *  `trainBaseBlock` stays its tooltip). Null when the base can be picked. */
export function trainBaseBlockShort(base: TrainBase, mac: boolean, cardGb: number | null, macRamGb: number | null = null): string | null {
  const block = trainBaseBlock(base, mac, cardGb, macRamGb)
  if (!block) return null
  if (block.includes('trains on a Mac with')) return `Needs a Mac with ${base.macMinRamGb} GB`
  if (block.startsWith('Needs about')) return `Needs ${base.vramGb.lowVram} GB${base.vramMeasured ? '' : ' (est.)'}, card has ${Math.round(cardGb ?? 0)} GB`
  if (base.id === 'qwenimage21') return mac ? 'No Mac trainer' : 'Not in a trainer release'
  if (base.id === 'ideogram4') return mac ? 'No Mac trainer' : 'No Ideogram 4 image path in LU'
  return 'Not trainable here'
}

/** The line under the picker: the license where there is one to know about,
 *  and the card memory the CUDA recipe asks for. */
export function trainBaseNote(base: TrainBase, mac: boolean): string {
  const parts: string[] = []
  if (base.license) parts.push(base.license.note)
  if (!mac && base.id !== 'zimage') {
    parts.push(`Needs about ${base.vramGb.standard} GB of graphics memory, ${base.vramGb.lowVram} GB with Low VRAM (estimate, not measured on a card).`)
  }
  return parts.join(' ')
}
