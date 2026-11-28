import { describe, it, expect } from 'vitest'
import {
  MUSIC_GUIDE_DEFAULTS, fmtSeconds, guideSetsLength, musicGuideProblem, musicGuideRequest, parseSeconds,
} from '../music-guide'
import { musicHowtoLines } from '../render/music-ui'

const s = (over: Partial<typeof MUSIC_GUIDE_DEFAULTS> = {}) => ({ ...MUSIC_GUIDE_DEFAULTS, ...over })

describe('a guide track for the music engine (W68)', () => {
  it('Follow and Redo take the length of the guide, Style and no guide keep the slider', () => {
    const g = { name: 'a', path: '/a.wav' }
    expect(guideSetsLength(g, 'follow')).toBe(true)
    expect(guideSetsLength(g, 'redo')).toBe(true)
    expect(guideSetsLength(g, 'style')).toBe(false)
    expect(guideSetsLength(null, 'follow')).toBe(false)
  })

  it('a run is refused before anything loads where the guide cannot lead', () => {
    expect(musicGuideProblem(null, s())).toBeNull()
    expect(musicGuideProblem({ name: 'a' }, s())).toContain('gone')
    expect(musicGuideProblem({ name: 'a', path: '/a.wav' }, s())).toBeNull()
    const redo = (from: number, to: number) => musicGuideProblem({ name: 'a', path: '/a.wav' }, s({ mode: 'redo', from, to }))
    expect(redo(10, 20)).toBeNull()
    expect(redo(10, 11)).toBeNull()
    expect(redo(10, 10.5)).toContain('From has to be')
    expect(redo(20, 10)).toContain('From has to be')
    expect(redo(-1, 10)).toContain('From has to be')
    expect(redo(0, 601)).toContain('From has to be')
    expect(redo(Number.NaN, 10)).toContain('From has to be')
  })

  it('the request carries what its mode needs and nothing else, as music.rs reads it', () => {
    expect(musicGuideRequest('/g.wav', s({ strength: 0.456 }))).toEqual({ path: '/g.wav', mode: 'follow', strength: 0.46 })
    expect(musicGuideRequest('/g.wav', s({ strength: 0 }))).toEqual({ path: '/g.wav', mode: 'follow', strength: 0.1 })
    expect(musicGuideRequest('/g.wav', s({ mode: 'style' }))).toEqual({ path: '/g.wav', mode: 'style' })
    expect(musicGuideRequest('/g.wav', s({ mode: 'redo', from: 12.5, to: 30 }))).toEqual({ path: '/g.wav', mode: 'redo', from: 12.5, to: 30 })
  })

  it('seconds read as m:ss or plain, to the tenth', () => {
    expect(fmtSeconds(75.5)).toBe('1:15.5')
    expect(fmtSeconds(60)).toBe('1:00')
    expect(fmtSeconds(9.96)).toBe('0:10')
    expect(parseSeconds('1:15.5')).toBe(75.5)
    expect(parseSeconds('75,5')).toBe(75.5)
    expect(parseSeconds(' 30 ')).toBe(30)
    expect(parseSeconds('1:')).toBeNull()
    expect(parseSeconds('1:75')).toBeNull()
    expect(parseSeconds('abc')).toBeNull()
    for (const v of [0, 5, 59.9, 61.2, 240]) expect(parseSeconds(fmtSeconds(v))).toBe(v)
  })

  it('the how-to tells of the guide only where the engine takes one', () => {
    expect(musicHowtoLines('local').join(' ')).not.toContain('Guide')
    const mac = musicHowtoLines('local', undefined, true).join(' ')
    expect(mac).toContain('Follow keeps its structure and melody')
    expect(mac).toContain('Redo seconds')
  })
})
