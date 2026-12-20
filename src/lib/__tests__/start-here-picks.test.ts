/**
 * "Start here" recommends what this machine can fetch (persona walk,
 * 09.10.2026, Fund 18): with the LU Engine alone the first row recommended an
 * entry "(Ollama)". The rule holds on every platform.
 *
 * Run: npx vitest run src/lib/__tests__/start-here-picks.test.ts
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isExtraStartHerePick, mayBeStartHerePick, needsOllama } from '../start-here-picks'
import { modelFootprintGb, pickDefaultVariant } from '../../components/models/ModelTiles'
import { ollamaOnlyDownloadBlock } from '../text-download-target'
import { getMainstreamTextModels, getUncensoredTextModels } from '../../api/discover'

const OLLAMA_ONLY = { name: 'Qwen 3.8 27B (Ollama)', ollamaModel: 'qwen3.8' }
const GGUF: { name: string; downloadUrl: string; ollamaModel?: string } = { name: 'Qwen 3.8 27B', downloadUrl: 'https://huggingface.co/x/y/resolve/main/z.gguf' }

describe('a first pick', () => {
  it('without Ollama is never an entry only Ollama can pull', () => {
    expect(mayBeStartHerePick(OLLAMA_ONLY, { ollamaEnabled: false })).toBe(false)
    expect(mayBeStartHerePick(GGUF, { ollamaEnabled: false })).toBe(true)
  })

  it('COUNTER-CHECK: with Ollama it may be', () => {
    expect(mayBeStartHerePick(OLLAMA_ONLY, { ollamaEnabled: true })).toBe(true)
    expect(mayBeStartHerePick(GGUF, { ollamaEnabled: true })).toBe(true)
  })

  it('is refused exactly where Get would refuse the entry', () => {
    for (const ollamaEnabled of [true, false]) {
      const getRefuses = ollamaOnlyDownloadBlock(OLLAMA_ONLY.name, ollamaEnabled) !== null
      expect(mayBeStartHerePick(OLLAMA_ONLY, { ollamaEnabled })).toBe(!getRefuses)
    }
  })

  it('is never Inkling 2 Mini, with or without Ollama, and the list below keeps it', () => {
    const inkling = getMainstreamTextModels().filter((m) => /^Inkling 2 Mini/.test(m.name))
    expect(inkling.length).toBeGreaterThan(1)
    for (const m of inkling) {
      expect(mayBeStartHerePick(m, { ollamaEnabled: true }), m.name).toBe(false)
      expect(mayBeStartHerePick(m, { ollamaEnabled: false }), m.name).toBe(false)
    }
  })

  it('is never Qwen 4, plain or uncensored, and the list below keeps it', () => {
    const qwen4 = [...getMainstreamTextModels(), ...getUncensoredTextModels()].filter((m) => /^Qwen 4 35B-A3B/.test(m.name))
    expect(qwen4).toHaveLength(44)
    for (const m of qwen4) {
      expect(mayBeStartHerePick(m, { ollamaEnabled: true }), m.name).toBe(false)
      expect(mayBeStartHerePick(m, { ollamaEnabled: false }), m.name).toBe(false)
    }
  })

  it('Qwen 4 stands there as an extra entry, plain and uncensored, where its default size runs', () => {
    const groups = [getMainstreamTextModels(), getUncensoredTextModels()].map((list) => list.filter((m) => /^Qwen 4 35B-A3B/.test(m.name)))
    for (const g of groups) {
      expect(g).toHaveLength(22)
      for (const m of g) expect(m.startHereExtra, m.name).toBe(true)
      const at = (budgetGb: number | null, shared: boolean, ramGb: number | null, installed = false) => {
        const rep = pickDefaultVariant(g, budgetGb, () => false, () => null)
        return isExtraStartHerePick(rep, modelFootprintGb(rep), { shared, budgetGb, ramGb, installed })
      }
      // A Mac with 48 GB (33.6 GB for a model) and with 32 GB (22.4 GB): yes.
      expect(at(33.6, true, 48)).toBe(true)
      expect(at(22.4, true, 32)).toBe(true)
      // A PC with a 24, 16 or 12 GB card and 32 GB RAM: yes, whole or with
      // half or more on the card (B1, purple: 16 GB card, 31 GB RAM).
      expect(at(24, false, 32)).toBe(true)
      expect(at(16, false, 31)).toBe(true)
      expect(at(12, false, 32)).toBe(true)
      // COUNTER-CHECK (B1): an 8 GB card holds less than half of it. Its tile
      // would say "Runs on CPU, slower" and offer LU Cloud, so it is no pick.
      expect(at(8, false, 32)).toBe(false)
      expect(at(8, false, 64)).toBe(false)
      // COUNTER-CHECK: a 24 GB or 16 GB Mac, an 8 GB card with 16 GB RAM, an
      // unknown machine and an installed copy: no.
      expect(at(16.8, true, 24)).toBe(false)
      expect(at(11.2, true, 16)).toBe(false)
      expect(at(8, false, 16)).toBe(false)
      expect(at(null, false, null)).toBe(false)
      expect(at(33.6, true, 48, true)).toBe(false)
    }
  })

  it('COUNTER-CHECK: no other catalogue entry is an extra pick', () => {
    const others = [...getMainstreamTextModels(), ...getUncensoredTextModels()].filter((m) => !/^Qwen 4 35B-A3B/.test(m.name))
    for (const m of others) expect(m.startHereExtra, m.name).toBeUndefined()
    expect(isExtraStartHerePick({}, 5, { shared: true, budgetGb: 33.6, ramGb: 48, installed: false })).toBe(false)
  })

  it('COUNTER-CHECK: no other catalogue entry is held back', () => {
    const others = [...getMainstreamTextModels(), ...getUncensoredTextModels()].filter((m) => !/^(Inkling 2 Mini|Qwen 4 35B-A3B|Muse Glimmer 1\.5)/.test(m.name))
    expect(others.length).toBeGreaterThan(0)
    for (const m of others) expect(m.notFirstPick, m.name).toBeUndefined()
  })

  it('asks no platform', () => {
    const rule = readFileSync(resolve(__dirname, '../start-here-picks.ts'), 'utf-8')
    expect(rule).not.toMatch(/isMacOS|isMlxImageHost|hostIsMac|mac:/)
  })
})

describe('the catalogue', () => {
  it('names every entry "(Ollama)" by its Ollama tag, so the rule sees it', () => {
    const named = [...getMainstreamTextModels(), ...getUncensoredTextModels()].filter((m) => /\(Ollama\)/.test(m.name))
    expect(named.length).toBeGreaterThan(0)
    for (const m of named) expect(needsOllama(m), m.name).toBe(true)
  })

  it('and the page asks the rule before it scores a pick, with the answer Get uses', () => {
    const page = readFileSync(resolve(__dirname, '../../components/models/DiscoverModels.tsx'), 'utf-8')
    expect(page).toContain("if (!mayBeStartHerePick(rep, { ollamaEnabled: !!providers.ollama?.enabled })) return { g, score: -1 }")
    expect(page).toContain('ollamaOnlyDownloadBlock(model.name, !!providers.ollama?.enabled)')
    // A pick needs a score above 1.
    expect(page).toContain('scoredGroups.slice(0, 3).filter(s => s.score > 1)')
    // The extra entry comes after the three, so it pushes none out.
    expect(page).toContain('[...scoredGroups.slice(0, 3).filter(s => s.score > 1).map(s => s.g), ...extraPicks]')
  })
})
