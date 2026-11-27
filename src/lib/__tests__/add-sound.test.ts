import { describe, it, expect } from 'vitest'
import { addSoundModel, addSoundNeed, addSoundNeedLine } from '../add-sound'

const pack = (name: string, talking: 'ready' | 'missing', talkingGB = 18.4) => ({ name, mlxVideo: { motion: true, talking, talkingGB } as never })
const other = { name: 'MLX Wan 2.2 5B', mlxVideo: { motion: false } as never }

describe('Add Sound on a Mac (W67)', () => {
  it('runs on an LTX-2.3 pack, the one with its full transformer first', () => {
    expect(addSoundModel([other])).toBeUndefined()
    expect(addSoundModel([other, pack('MLX LTX-2.3 q4', 'missing'), pack('MLX LTX-2.3 q8', 'ready')])?.name).toBe('MLX LTX-2.3 q8')
    expect(addSoundModel([pack('MLX LTX-2.3 q4', 'missing')])?.name).toBe('MLX LTX-2.3 q4')
    expect(addSoundModel(null)).toBeUndefined()
  })

  it('says the first thing missing, in the order it is offered', () => {
    expect(addSoundNeed([other], true)).toEqual({ kind: 'pack' })
    expect(addSoundNeed([pack('MLX LTX-2.3 q4', 'missing')], true)).toEqual({ kind: 'full', name: 'MLX LTX-2.3 q4', gb: 18.4 })
    expect(addSoundNeed([pack('MLX LTX-2.3 q4', 'ready')], false)).toEqual({ kind: 'lora' })
    expect(addSoundNeed([pack('MLX LTX-2.3 q4', 'ready')], true)).toBeNull()
  })

  it('the lines say where each piece comes from', () => {
    expect(addSoundNeedLine({ kind: 'pack' })).toContain('Model Manager under Video')
    expect(addSoundNeedLine({ kind: 'full', name: 'MLX LTX-2.3 q4', gb: 18.4 })).toContain('(18.4 GB)')
    const lora = addSoundNeedLine({ kind: 'lora' })
    // The gated repository: the user's own token and the terms, as LTX-2.5.
    expect(lora).toContain('Hugging Face token in Settings, AI Backends')
    expect(lora).toContain('accept the terms')
    expect(lora).toContain('227 MB')
  })
})
