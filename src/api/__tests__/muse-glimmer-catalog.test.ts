/**
 * Muse Glimmer 1.5 30B: exact rows, each with the image part of its own
 * repository, open only on a pinned engine that reads that part, and known as
 * agent, thinking and vision model under every name it arrives with.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MUSE_GLIMMER_ENGINE_LOADED, MUSE_GLIMMER_USAGE_POLICY, museGlimmerCatalogEntries, museGlimmerEntriesUngated } from '../muse-glimmer-catalog'
import { getMainstreamTextModels, getUncensoredTextModels, planModelDownload, searchHuggingFaceModels } from '../discover'
import { parsePinnedLlamaTag } from '../gguf-arch'
import { isAgentCompatible, isThinkingCompatible, isVisionCompatible } from '../../lib/model-compatibility'
import { modelFamily } from '../../lib/model-family'

const META = 'meta-models/Muse-Glimmer-1.5-30B-GGUF'
const UNSLOTH = 'unsloth/Muse-Glimmer-1.5-30B-GGUF'
const rows = museGlimmerEntriesUngated()
const script = readFileSync(fileURLToPath(new URL('../../../scripts/build-llama.sh', import.meta.url)), 'utf8')

afterEach(() => vi.unstubAllGlobals())

describe('the Muse Glimmer 1.5 catalog rows', () => {
  it('names each file once, with exact size and digest', () => {
    expect(rows).toHaveLength(15)
    expect(new Set(rows.map((m) => m.filename)).size).toBe(rows.length)
    expect(new Set(rows.map((m) => m.sha256)).size).toBe(rows.length)
    expect(new Set(rows.map((m) => m.group)).size).toBe(1)
    for (const m of rows) {
      expect(m.filename).toMatch(/^Muse-Glimmer-1\.5-30B-[A-Z0-9_-]+\.gguf$/)
      expect(m.filename).not.toMatch(/-0000\d-of-|BF16|NVFP4|mmproj|dflash/i)
      expect(m.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(m.sizeGB).toBeCloseTo(m.sizeBytes! / 1024 ** 3, 2)
      expect(m.usagePolicyUrl).toBe(MUSE_GLIMMER_USAGE_POLICY)
      expect(m.notFirstPick).toBe(true)
    }
  })

  it("offers Meta's own build first, the other sizes from unsloth", () => {
    expect(rows[0].downloadUrl).toBe(`https://huggingface.co/${META}/resolve/main/Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf`)
    for (const m of rows.slice(1)) expect(m.downloadUrl).toBe(`https://huggingface.co/${UNSLOTH}/resolve/main/${m.filename}`)
  })

  it('brings the image part of its own repository with every row', () => {
    for (const m of rows) {
      const repo = m.downloadUrl!.split('/resolve/')[0]
      expect(m.mmprojUrl!.startsWith(`${repo}/resolve/main/mmproj-`), m.name).toBe(true)
      const plan = planModelDownload(m, m.downloadUrl!, m.filename!, m.sizeBytes)
      expect(plan.map((p) => p.sha256)).toEqual([m.sha256, m.mmprojSha256])
    }
  })

  it('is open only on a pin that reads its image part, with the patch that switches thinking off', () => {
    const build = Number(parsePinnedLlamaTag(script)?.replace(/^b/, ''))
    if (MUSE_GLIMMER_ENGINE_LOADED) {
      expect(build).toBeGreaterThanOrEqual(13547)
      const patch = readFileSync(fileURLToPath(new URL('../../../scripts/llama-patches/0006-muse-thinking-off-and-budget.patch', import.meta.url)), 'utf8')
      expect(patch).toMatch(/muse-spark\.cpp/)
      expect(patch).toMatch(/muse-glimmer\.cpp/)
    }
  })

  it('shows nothing until the engine has loaded it, then one group and the Ollama row under Mainstream', () => {
    expect(museGlimmerCatalogEntries(false)).toEqual([])
    const shown = getMainstreamTextModels().filter((m) => /muse/i.test(m.name))
    expect(shown.filter((m) => m.group === 'Muse Glimmer 1.5 30B')).toHaveLength(MUSE_GLIMMER_ENGINE_LOADED ? 15 : 0)
    const ollama = shown.filter((m) => m.ollamaModel)
    expect(ollama.map((m) => [m.ollamaModel, m.minOllama])).toEqual([['muse-glimmer-1.5', '0.40.25']])
    expect(getUncensoredTextModels().filter((m) => /muse[-_ ]?glimmer/i.test(`${m.name} ${m.downloadUrl ?? ''}`))).toEqual([])
  })
})

describe('Muse Glimmer by name', () => {
  it.each([
    ...rows.map((m) => m.filename!.replace(/\.gguf$/, '')),
    'muse-glimmer-1.5', 'muse-glimmer-1.5:30b-q4_K', 'muse-glimmer:30b',
    'unsloth/Muse-Glimmer-1.5-30B-GGUF:UD-Q4_K_XL', 'openai::Muse-Glimmer-1.5-30B-INT4-Q4_K',
  ])('%s can use tools, think and see, and stands under Muse', (name) => {
    expect(isAgentCompatible(name)).toBe(true)
    expect(isThinkingCompatible(name)).toBe(true)
    expect(isVisionCompatible(name)).toBe(true)
    expect(modelFamily(name)).toBe('Muse')
  })

  it.each(['museum-7b', 'glimmer-2b', 'amuse-13b'])('leaves %s alone', (name) => {
    expect(isVisionCompatible(name)).toBe(false)
    expect(modelFamily(name)).toBe('Other')
  })
})

describe('Muse Glimmer in the Hugging Face search', () => {
  it("shows Meta's usage policy on every conversion of 1.5 and on nothing else", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([
      { id: META, downloads: 3 }, { id: UNSLOTH, downloads: 2 }, { id: 'unsloth/Qwen3.8-27B-GGUF', downloads: 1 },
    ]), { status: 200 })))
    const hits = await searchHuggingFaceModels('muse glimmer')
    expect(hits.map((h) => h.usagePolicyUrl)).toEqual([MUSE_GLIMMER_USAGE_POLICY, MUSE_GLIMMER_USAGE_POLICY, undefined])
  })
})
