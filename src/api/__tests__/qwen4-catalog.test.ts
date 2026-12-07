/**
 * Qwen 4 35B-A3B as GGUF, plain and uncensored: the rows are exact, each brings
 * its own image part, and they stay hidden until the pinned engine has really
 * loaded the model.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  QWEN4_ENGINE_LOADED, qwen4CatalogEntries, qwen4PlainUngated, qwen4UncensoredCatalogEntries, qwen4UncensoredUngated,
} from '../qwen4-catalog'
import { getMainstreamTextModels, getUncensoredTextModels, planModelDownload } from '../discover'
import { parsePinnedLlamaTag } from '../gguf-arch'
import { isAgentCompatible, isThinkingCompatible, isVisionCompatible } from '../../lib/model-compatibility'

const NORMAL = 'bartowski/Qwen4-35B-A3B-GGUF'
const UNCENSORED = 'bartowski/OpenUncensored_Qwen4-35B-A3B-Uncensored-GGUF'
const plain = qwen4PlainUngated()
const uncensored = qwen4UncensoredUngated()

describe('the Qwen 4 catalog rows', () => {
  it.each([
    ['plain', plain, NORMAL, /^Qwen4-35B-A3B-[A-Z0-9_]+\.gguf$/],
    ['uncensored', uncensored, UNCENSORED, /^OpenUncensored_Qwen4-35B-A3B-Uncensored-[A-Z0-9_]+\.gguf$/],
  ] as const)('names each %s file of its pinned repository once, with exact size and digest', (_kind, rows, repo, pattern) => {
    expect(rows).toHaveLength(22)
    expect(new Set(rows.map((m) => m.filename)).size).toBe(rows.length)
    for (const m of rows) {
      expect(m.downloadUrl).toBe(`https://huggingface.co/${repo}/resolve/main/${m.filename}`)
      expect(m.filename).toMatch(pattern)
      expect(m.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(Number.isSafeInteger(m.sizeBytes)).toBe(true)
      expect(m.sizeGB).toBeCloseTo(m.sizeBytes! / 1024 ** 3, 2)
    }
  })

  it('offers Q4_K_M first and leaves out split sets, bf16 and the imatrix file', () => {
    expect(plain[0].name).toBe('Qwen 4 35B-A3B Q4_K_M')
    expect(uncensored[0].name).toBe('Qwen 4 35B-A3B Uncensored Q4_K_M')
    for (const m of [...plain, ...uncensored]) {
      expect(m.filename).not.toMatch(/-0000\d-of-|bf16|imatrix|mmproj/i)
      expect(m.downloadUrl).not.toMatch(/resolve\/main\/[^/]+\/[^/]+$/)
    }
  })

  it('brings the image part of its own repository with every row', () => {
    for (const [rows, repo, file] of [
      [plain, NORMAL, 'mmproj-Qwen4-35B-A3B-f16.gguf'],
      [uncensored, UNCENSORED, 'mmproj-OpenUncensored_Qwen4-35B-A3B-Uncensored-f16.gguf'],
    ] as const) {
      for (const m of rows) {
        expect(m.tags).toContain('Vision')
        expect(m.mmprojUrl).toBe(`https://huggingface.co/${repo}/resolve/main/${file}`)
        expect(m.mmprojSha256).toMatch(/^[0-9a-f]{64}$/)
        const plan = planModelDownload(m, m.downloadUrl!, m.filename!, m.sizeBytes)
        expect(plan.map((p) => p.sha256)).toEqual([m.sha256, m.mmprojSha256])
      }
    }
  })

  it('keeps plain and uncensored apart', () => {
    for (const m of plain) expect(`${m.name} ${m.description} ${m.filename}`).not.toMatch(/uncensored|abliterat|heretic/i)
    for (const m of uncensored) expect(m.name).toMatch(/Uncensored/)
  })

  it('counts as agent, thinking and vision model under its real file name', () => {
    for (const m of [...plain, ...uncensored]) {
      const local = m.filename!.replace(/\.gguf$/, '')
      expect(isAgentCompatible(local), local).toBe(true)
      expect(isThinkingCompatible(local), local).toBe(true)
      expect(isVisionCompatible(local), local).toBe(true)
    }
  })

  it('does not take older Qwen 4B models for Qwen 4', () => {
    for (const name of ['Qwen-4B-Thai-Reasoning-Q4_K_M', 'qwen-4b-2507-rp-mahou.Q4_K_M', 'Qwen4b-DS-Critic-SFT-Max']) {
      expect(isVisionCompatible(name), name).toBe(false)
    }
  })

  it('is open only on a pin that knows qwen4exp', () => {
    const script = readFileSync(fileURLToPath(new URL('../../../scripts/build-llama.sh', import.meta.url)), 'utf8')
    const build = Number(parsePinnedLlamaTag(script)?.replace(/^b/, ''))
    if (QWEN4_ENGINE_LOADED) expect(build).toBeGreaterThanOrEqual(12977)
  })

  it('shows nothing until the engine has loaded it, then each family in its own list', () => {
    expect(qwen4CatalogEntries(false)).toEqual([])
    expect(qwen4UncensoredCatalogEntries(false)).toEqual([])
    const shownPlain = getMainstreamTextModels().filter((m) => m.group === 'Qwen 4 35B-A3B')
    const shownUnc = getUncensoredTextModels().filter((m) => m.group === 'Qwen 4 35B-A3B Uncensored')
    expect(shownPlain).toHaveLength(QWEN4_ENGINE_LOADED ? 22 : 0)
    expect(shownUnc).toHaveLength(QWEN4_ENGINE_LOADED ? 22 : 0)
    expect(getMainstreamTextModels().some((m) => m.group === 'Qwen 4 35B-A3B Uncensored')).toBe(false)
  })
})
