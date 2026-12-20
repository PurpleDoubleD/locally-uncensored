/**
 * Muse Glimmer 1.5 30B as GGUF for the LU Engine.
 *
 * Meta's open 30B model (52 layers, image input, tools, thinking, Apache-2.0).
 * Every row comes from the file list of the repository at a fixed revision,
 * read on 2026-12-20: file name, exact byte count and SHA-256 (the LFS digest).
 *
 *   meta-models/Muse-Glimmer-1.5-30B-GGUF @ 916bf4e6737f6e99751310a7d4c569f21da516aa
 *     Meta's own conversion, one size (INT4, Q4_K) with its image part.
 *   unsloth/Muse-Glimmer-1.5-30B-GGUF @ ed6648bec6218743a833b54606b4ab8a6fce0d87
 *     the other sizes. Their heads name the same architecture, context, tensor
 *     count, sampling values and chat template as Meta's file.
 *
 * Left out: NVFP4 and BF16, and the DFlash draft model (the LU Engine starts
 * no draft model).
 *
 * The rows stay hidden until MUSE_GLIMMER_ENGINE_LOADED is true. The image part
 * (projector `muse-glimmer-1.5`) needs llama.cpp b13547: b12977 loads the text
 * model and refuses the part. Loaded on b13547 on 20 December 2026 (Mac,
 * Metal, Meta's Q4_K): chat, thinking on and off, tool calls and an image. LU's
 * patch 0006 makes thinking off and the thinking budget work. Taking the pin
 * back below b13547 means setting this to false.
 */
import type { DiscoverModel } from './model-bundles'

// Muse Glimmer 1.5 is Apache-2.0, and its model card adds this policy.
export const MUSE_GLIMMER_USAGE_POLICY = 'https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/USAGE_POLICY.md'
export const MUSE_GLIMMER_ENGINE_LOADED = true

const META = 'meta-models/Muse-Glimmer-1.5-30B-GGUF'
const UNSLOTH = 'unsloth/Muse-Glimmer-1.5-30B-GGUF'
const GROUP = 'Muse Glimmer 1.5 30B'
const GIB = 1_073_741_824

const gib = (bytes: number) => Math.round((bytes / GIB) * 100) / 100

function part(repo: string, file: string, bytes: number, sha256: string) {
  return {
    mmprojUrl: `https://huggingface.co/${repo}/resolve/main/${file}`,
    mmprojSizeGB: gib(bytes),
    mmprojBytes: bytes,
    mmprojSha256: sha256,
  }
}

const IMAGE_META = part(META, 'mmproj-Muse-Glimmer-1.5-30B-INT4.gguf', 1664293760, '7b7ccaf0d05732d42c6c41add16616086cffdf426c7c55b9460db82429da2827')
const IMAGE_UNSLOTH = part(UNSLOTH, 'mmproj-Muse-Glimmer-1.5-30B-Q4_K_M.gguf', 1664293824, '117d56155de6e58119cc05d29ec1a7a9870c27430ec519648c3323bd3179a629')

function row(repo: string, label: string, file: string, bytes: number, sha256: string, note: string): DiscoverModel {
  // Weights, image part, and what a 16K chat needs on top (cache, work buffers).
  const wants = Math.ceil(bytes / GIB + 1.55 + 1.5)
  return {
    name: `${GROUP} ${label}`,
    group: GROUP,
    description: `Meta Muse Glimmer 1.5 · vision, tools and thinking, up to 1M context. Apache-2.0. ${note}Wants about ${wants} GB of graphics or unified memory.`,
    pulls: '',
    tags: ['30B', 'Vision', label, `${Math.round(bytes / GIB)} GB`],
    updated: 'New',
    agent: true,
    released: '2026-12',
    downloadUrl: `https://huggingface.co/${repo}/resolve/main/${file}`,
    filename: file,
    sizeGB: gib(bytes),
    sizeBytes: bytes,
    sha256,
    ...(repo === META ? IMAGE_META : IMAGE_UNSLOTH),
    usagePolicyUrl: MUSE_GLIMMER_USAGE_POLICY,
    notFirstPick: true,
  }
}

const UNSLOTH_SIZES: ReadonlyArray<readonly [quant: string, bytes: number, sha256: string]> = [
  ['UD-IQ2_XXS', 10740580128, 'e47bd96abd79f277b86a73869b8cdcd29236b8a3a292940aff608cf5ea921339'],
  ['UD-IQ2_XS', 11508309792, '156983ef904295d7f4d729ea319eb59c305b182d9c58dd7659a256675c2b8909'],
  ['UD-IQ2_M', 12251578656, '83973dd66f8775abfddc37c5cf19c84be5e5834fd07ae50c1cfbe0dcfacd5043'],
  ['UD-Q2_K_XL', 12439331104, '757a054e63a25605232c29a333909737d67536b99e1ba04416fdcd706ce95b26'],
  ['UD-IQ3_XXS', 13124419872, '918bf98a2073289dae48e07bfcd3de764140a68ae1fda41e472cc99328ad4de1'],
  ['UD-IQ3_M', 13354025248, '35f3b01dde6e168d973ce8af4b6a7495acd92c4d05eb116af53f991168e71595'],
  ['UD-Q3_K_XL', 14115152160, '8a52c27e22b8b87391d601a379ba122d27dc7e23b97ac7a477e85ea34cf8e5e0'],
  ['UD-IQ4_XS', 15678766368, '99ffe674d68fe1fa100f27b635cf7f75387f08a1660accad96a27609b89f412b'],
  ['UD-Q4_K_XL', 15686273120, '638bff03d01a73b9a6efb869f8044e629f42664e947d1fc41956cdc192d584fa'],
  ['UD-Q5_K_M', 19194299168, '522167651d54599f1531eff28071d08617be6128256eb2079afae07f0662f349'],
  ['UD-Q5_K_L', 19768552224, '4f458a45a6bf5e9d58652ec482935ea43933432d017cec881510059433507ca4'],
  ['UD-Q5_K_XL', 21777060128, '875403b2b9fa8764ad62953b323f196814361ef3067f50e645f329f31869cb54'],
  ['UD-Q6_K_XL', 26245435936, '0ebdc4f468f57a18a26afb9bb1d62cef9afb8d98d88c2dc669a6632412606bfc'],
  ['Q8_0', 29612982336, '3ecb6a111c87cd1ebf51898b2f5472d2d4faeb639ca9dfa058d34fac19a3e77f'],
]

export function museGlimmerEntriesUngated(): DiscoverModel[] {
  return [
    row(META, 'Q4_K', 'Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf', 15686273440, 'ded20b3bb3e98b9872a53e6e4c59b4b2e4c77d793c9559ac5c534d415addeb91', "Meta's own build, recommended. "),
    ...UNSLOTH_SIZES.map(([quant, bytes, sha256]) => row(UNSLOTH, quant, `Muse-Glimmer-1.5-30B-${quant}.gguf`, bytes, sha256, '')),
  ]
}

export function museGlimmerCatalogEntries(engineLoaded: boolean = MUSE_GLIMMER_ENGINE_LOADED): DiscoverModel[] {
  return engineLoaded ? museGlimmerEntriesUngated() : []
}
