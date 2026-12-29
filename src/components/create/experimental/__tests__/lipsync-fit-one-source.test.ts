import { describe, it, expect } from 'vitest'
import { lipsyncFitLine } from '../lipsyncFit'
import { getLipsyncBundles } from '../../../../api/model-bundles'

// The box, 03.10.2026: the talking character stage said "Comfortable on 12 GB
// VRAM", the card of the same bundle in the Model Manager said "Tight on your
// 12 GB card". Both now say the same sentence, and since GitHub #463 (24 GB ran
// out at the default size) that is what is known, not a verdict on the card.
describe('the talking character stage and its Model Manager card', () => {
  const bundle = getLipsyncBundles()[0]

  it('say the same thing on every card, and without a detected one', () => {
    expect(bundle.name).toBe('Wan 2.2 S2V Q4 (Talking Character, GGUF)')
    for (const card of [null, 6, 8, 12, 16, 24]) {
      const line = lipsyncFitLine(card)
      expect(line).toContain('a 24 GB AMD card ran out at 480p')
      expect(bundle.description).toContain(line.trim())
    }
  })
})
