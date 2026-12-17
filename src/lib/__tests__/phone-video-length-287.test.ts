/**
 * GH #287: a clip made from the phone over LU Remote had no length control.
 * The desktop now tells the phone, per video model, the Frames range of the
 * desktop slider (lib/video-length), cut to what a run from the phone can
 * make: the generation cap of the family (a cap below the slider ends the
 * range at the grid point under it) and, for Wan, the 81 frames it holds steady in one
 * piece (longer Wan clips are made in sections on the desktop only).
 */
import { describe, it, expect } from 'vitest'
import { frameRangeFor, framesOnRange, remoteFrameRange } from '../video-length'

describe('the length a phone may ask for', () => {
  it('is the desktop slider for MiniMax H3, 5 to 362 on its grid of 17', () => {
    expect(remoteFrameRange('minimaxh3', { defaultFrames: 124, fps: 24 })).toEqual({ min: 5, max: 362, step: 17, default: 124, fps: 24 })
  })

  it('ends at the last grid point the run takes when the cap is below the slider (LTX 2.5)', () => {
    const r = remoteFrameRange('ltx25', { defaultFrames: 121, fps: 24, cap: 242 })
    expect(r).toMatchObject({ min: 9, max: 241, step: 8, default: 121 })
    // Every value it offers stays on the desktop slider's grid.
    expect(framesOnRange(r.max, frameRangeFor('ltx25'))).toBe(r.max)
  })

  it('stops Wan at 81, the longest clip it makes in one piece', () => {
    expect(remoteFrameRange('wan', { defaultFrames: 81, fps: 16, cap: 161 })).toMatchObject({ min: 1, max: 81, step: 4, default: 81 })
  })

  it('keeps the plain slider for the other families and puts the default on it', () => {
    expect(remoteFrameRange('hunyuan', { defaultFrames: 45, fps: 24, cap: 161 })).toMatchObject({ min: 1, max: 121, step: 4, default: 45 })
    expect(remoteFrameRange('svd', { defaultFrames: 25, fps: 8, cap: 4096 })).toMatchObject({ min: 1, max: 121, step: 1, default: 25 })
    expect(remoteFrameRange('cosmos', { defaultFrames: 121, fps: 24, cap: 242 })).toMatchObject({ max: 121, default: 121 })
  })
})
