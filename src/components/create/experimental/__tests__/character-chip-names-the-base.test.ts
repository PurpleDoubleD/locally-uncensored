// 3.1.4 (29.11.2026, Mac test build): a character trained on Krea 2 was
// listed as "kreafilzi, Z Image character". The picker names the family the
// character's file was trained for.
import { describe, expect, it } from 'vitest'
import { characterSublabel } from '../CharacterChip'
import { TRAIN_BASES } from '../../../../lib/train-bases'

describe('the character picker names the base', () => {
  it('a Z Image character', () => {
    expect(characterSublabel({ id: 'mlx:char_filzi_zimage.safetensors' })).toBe('Z Image character')
  })
  it('a Krea 2 character', () => {
    expect(characterSublabel({ id: 'mlx:char_kreafilzi_krea2.safetensors' })).not.toBe('Z Image character')
    expect(characterSublabel({ id: 'mlx:char_kreafilzi_krea2.safetensors' })).toMatch(/Krea.?2 character/)
  })
  it('an old file without a base suffix stays Z Image', () => {
    expect(characterSublabel({ id: 'local:char_anna.safetensors' })).toBe('Z Image character')
  })
  it('every trainable base other than Z Image has its own name', () => {
    // Ideogram 4 has no family: nothing trains on it, so no file has its suffix.
    for (const b of TRAIN_BASES.filter((t) => t.family !== null)) {
      const l = characterSublabel({ id: `mlx:char_x_${b.id}.safetensors` })
      if (b.id !== 'zimage') expect(l).not.toBe('Z Image character')
    }
  })
})
