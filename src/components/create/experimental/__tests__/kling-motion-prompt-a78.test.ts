/**
 * A78 (web 27.11.2026): the service refuses Kling 3.0 Pro Motion Control
 * without a prompt. Motion shows the field in the cloud only on a model that
 * requires words; Swap Character on Kling writes its own sentence.
 */
import { describe, expect, it } from 'vitest'
import { intentTakesPrompt } from '../intents'
import { SWAP_KLING_MODEL, SWAP_KLING_PROMPT, swapPrompt, swapWritesPrompt } from '../../../../lib/render/swap'
import { studioNeedsPrompt } from '../../../../lib/render/studio-contract'

describe('A78: Kling Motion Control needs words', () => {
  it('Motion shows the prompt field in the cloud only on a model that requires words', () => {
    expect(studioNeedsPrompt(SWAP_KLING_MODEL)).toBe(true)
    expect(intentTakesPrompt('motion', false, 'image', SWAP_KLING_MODEL)).toBe(true)
    expect(intentTakesPrompt('motion', false, 'image', 'scail-2')).toBe(false)
    expect(intentTakesPrompt('motion')).toBe(false)
  })

  it('Swap Character on Kling sends its own sentence, SCAIL 2 none', () => {
    expect(swapWritesPrompt('swap_character', SWAP_KLING_MODEL)).toBe(true)
    expect(swapPrompt('swap_character', SWAP_KLING_MODEL, 'leftover')).toBe(SWAP_KLING_PROMPT)
    expect(swapPrompt('swap_character', 'scail-2', 'leftover')).toBe('')
  })
})
