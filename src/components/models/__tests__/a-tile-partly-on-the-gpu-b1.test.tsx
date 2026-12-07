// @vitest-environment jsdom
/**
 * B1 (07.12.2026, fresh install on purple: 16 GB card, 31 GB RAM). The Qwen 4
 * entry under "Start here" read "Runs on CPU, slower" and, under it, "Too big
 * for this graphics card ... Try LU Cloud", while the model answered in 15 s.
 * The tile compared the card alone with 21.1 GB. A chat tile now says one
 * thing: what really happens. Half or more on the card and the rest in RAM is
 * "Partly on the GPU", with no cloud line. Past that, the old verdict and the
 * offer stand. A Mac has no card to split across and is unchanged.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { ModelTile } from '../ModelTiles'
import { ClassicModelTile } from '../skin/ClassicTiles'
import type { DiscoverModel } from '../../../api/discover'
import { useSettingsStore } from '../../../stores/settingsStore'
import { runsPartlyOnCard, PARTLY_CARD_MAX } from '../../../lib/start-here-picks'

const noop = () => {}
const qwen4: DiscoverModel = { name: 'Qwen 4 35B-A3B Uncensored', description: 'x', pulls: '', tags: [], updated: '', sizeGB: 21.1, downloadUrl: 'x', filename: 'q4.gguf' }

function tile(vramGb: number, ramGb: number | null, opts: { classic?: boolean; shared?: boolean } = {}) {
  const Tile = opts.classic ? ClassicModelTile : ModelTile
  return render(
    <Tile
      variants={[qwen4]} vramGb={vramGb} ramGb={ramGb} sharedMemory={opts.shared}
      isInstalled={() => false} dlState={() => null}
      onDownload={noop} onInfo={noop} onOpenUrl={noop}
    />,
  )
}
const offer = () => screen.queryByTestId('cloud-offer-tile')
const text = () => document.body.textContent ?? ''

beforeEach(() => {
  useSettingsStore.getState().updateSettings({ appMode: 'local', cloudTeasersEnabled: true })
})
afterEach(cleanup)

describe('a PC chat tile bigger than the card', () => {
  it('16 GB card, 31 GB RAM (purple): "Partly on the GPU" and no cloud line, on both faces', () => {
    for (const classic of [false, true]) {
      tile(16, 31, { classic })
      expect(text()).toContain('Partly on the GPU')
      expect(text()).not.toContain('Runs on CPU, slower')
      expect(offer()).toBeNull()
      cleanup()
    }
  })

  it('12 GB card, 32 GB RAM: the same', () => {
    tile(12, 32)
    expect(text()).toContain('Partly on the GPU')
    expect(offer()).toBeNull()
  })

  it('24 GB card: tight on the card, no cloud line', () => {
    tile(24, 32)
    expect(text()).toContain('Tight fit')
    expect(text()).not.toContain('Partly on the GPU')
    expect(offer()).toBeNull()
  })

  it('COUNTER-CHECK: an 8 GB card holds less than half: CPU verdict and the offer, on both faces', () => {
    for (const classic of [false, true]) {
      tile(8, 32, { classic })
      expect(text()).toContain('Runs on CPU, slower')
      expect(text()).not.toContain('Partly on the GPU')
      expect(offer()).not.toBeNull()
      cleanup()
    }
  })

  it('COUNTER-CHECK: 16 GB card with 8 GB RAM, the rest does not fit in RAM: CPU verdict and the offer', () => {
    tile(16, 8)
    expect(text()).toContain('Runs on CPU, slower')
    expect(offer()).not.toBeNull()
  })

  it('COUNTER-CHECK: RAM unknown: no "Partly", as before', () => {
    tile(16, null)
    expect(text()).not.toContain('Partly on the GPU')
    expect(offer()).not.toBeNull()
  })
})

describe('a Mac is unchanged', () => {
  it('32 GB Mac (22.4 GB for a model): no card words, no cloud line', () => {
    tile(22.4, 32, { shared: true })
    expect(text()).not.toMatch(/GPU|graphics card|Partly/)
    expect(offer()).toBeNull()
  })

  it('24 GB Mac (16.8 GB): too big for its memory, the offer stays', () => {
    tile(16.8, 24, { shared: true })
    expect(text()).not.toContain('Partly on the GPU')
    expect(offer()?.textContent).toContain("Too big for this Mac's memory.")
  })
})

describe('the rule', () => {
  it('8 / 12 / 16 / 24 GB cards with 32 GB RAM and a 21.1 GB model', () => {
    expect(runsPartlyOnCard(21.1, 8, 32, false)).toBe(false)
    expect(runsPartlyOnCard(21.1, 12, 32, false)).toBe(true)
    expect(runsPartlyOnCard(21.1, 16, 32, false)).toBe(true)
    expect(runsPartlyOnCard(21.1, 24, 32, false)).toBe(false) // fits or tight, not "big"
  })

  it('never on a Mac, never without RAM, and half on the card is the border', () => {
    expect(runsPartlyOnCard(21.1, 16, 32, true)).toBe(false)
    expect(runsPartlyOnCard(21.1, 16, null, false)).toBe(false)
    expect(runsPartlyOnCard(10 * PARTLY_CARD_MAX, 10, 64, false)).toBe(true)
    expect(runsPartlyOnCard(10 * PARTLY_CARD_MAX + 0.1, 10, 64, false)).toBe(false)
  })
})
