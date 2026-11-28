/**
 * C55: the cast of a picture (lib/character-cast) and its store actions.
 * With one character nothing changes; with two or three every character
 * keeps its own place and prompt, and a cast that cannot run says why.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { CAST_NEEDS_ZIMAGE, CAST_ONLY_IMAGE, castRegions, castRunProblem, nextFreeArea } from '../character-cast'
import { useCreateStore } from '../../stores/createStore'
import type { CharacterRef } from '../character-ref'

const char = (t: string, prefix = 'local:'): CharacterRef => ({ id: `${prefix}char_${t}_zimage.safetensors`, name: t, triggerWord: t, family: 'zimage' })
const anna = char('anna')
const boris = char('boris')
const clara = char('clara')

describe('castRegions', () => {
  it('one character is no cast: the run stays the one it was', () => {
    expect(castRegions(anna, { area: 'left', prompt: '' }, [], () => 1)).toBeNull()
  })

  it('the Mac\'s characters make a cast too, with the files of its LoRA folder', () => {
    const r = castRegions(char('anna', 'mlx:'), { area: 'left', prompt: '' }, [{ character: char('boris', 'mlx:'), area: 'right', prompt: '' }], () => 1)
    expect(r?.map((x) => x.lora)).toEqual(['char_anna_zimage.safetensors', 'char_boris_zimage.safetensors'])
  })

  it('a character of no machine is no cast', () => {
    expect(castRegions(char('anna', 'cloud:'), { area: 'left', prompt: '' }, [{ character: boris, area: 'right', prompt: '' }], () => 1)).toBeNull()
  })

  it('lists the characters left to right with their files and strengths', () => {
    const r = castRegions(anna, { area: 'right', prompt: 'red coat' }, [{ character: boris, area: 'left', prompt: 'beard' }], (f) => (f.includes('anna') ? 0.8 : 1))
    expect(r).toEqual([
      { lora: 'char_boris_zimage.safetensors', strength: 1, trigger: 'boris', prompt: 'beard', area: 'left' },
      { lora: 'char_anna_zimage.safetensors', strength: 0.8, trigger: 'anna', prompt: 'red coat', area: 'right' },
    ])
  })
})

describe('castRunProblem', () => {
  const regions = castRegions(anna, { area: 'left', prompt: '' }, [{ character: boris, area: 'right', prompt: '' }], () => 1)!
  it('runs on the Image tab with Z Image', () => {
    expect(castRunProblem(regions, { intent: 'image', imageModelType: 'zimage' })).toBeNull()
  })
  it('says why elsewhere, never runs one character silently', () => {
    expect(castRunProblem(regions, { intent: 'edit', imageModelType: 'zimage' })).toBe(CAST_ONLY_IMAGE)
    expect(castRunProblem(regions, { intent: 'image', imageModelType: 'sdxl' })).toBe(CAST_NEEDS_ZIMAGE)
  })
})

describe('nextFreeArea', () => {
  it('two stand left and right, the third in the center', () => {
    expect(nextFreeArea(['left'])).toBe('right')
    expect(nextFreeArea(['right'])).toBe('left')
    expect(nextFreeArea(['left', 'right'])).toBe('center')
  })
})

describe('the cast in the store', () => {
  beforeEach(() => {
    useCreateStore.setState({ selectedCharacter: null, castExtras: [], castLead: { area: 'left', prompt: '' } })
  })

  it('adds up to two more characters on free places', () => {
    const s = useCreateStore.getState
    s().setSelectedCharacter(anna)
    s().addCastExtra(boris)
    s().addCastExtra(clara)
    s().addCastExtra(char('dora'))
    expect(s().castExtras.map((e) => [e.character.name, e.area])).toEqual([['boris', 'right'], ['clara', 'center']])
  })

  it('removing the last extra ends the cast and keeps the chip', () => {
    const s = useCreateStore.getState
    s().setSelectedCharacter(anna)
    s().setCastLead({ area: 'right', prompt: 'x' })
    s().addCastExtra(boris)
    s().removeCastExtra(0)
    expect(s().castExtras).toEqual([])
    expect(s().castLead).toEqual({ area: 'left', prompt: '' })
    expect(s().selectedCharacter).toEqual(anna)
  })

  it('no character on the chip ends the cast', () => {
    const s = useCreateStore.getState
    s().setSelectedCharacter(anna)
    s().addCastExtra(boris)
    s().setSelectedCharacter(null)
    expect(s().castExtras).toEqual([])
  })

  it('a deleted LoRA leaves the cast', () => {
    const s = useCreateStore.getState
    s().setSelectedCharacter(anna)
    s().addCastExtra(boris)
    s().addCastExtra(clara)
    s().keepListedLoras(['char_anna_zimage.safetensors', 'char_clara_zimage.safetensors'])
    expect(s().castExtras.map((e) => e.character.name)).toEqual(['clara'])
  })
})
