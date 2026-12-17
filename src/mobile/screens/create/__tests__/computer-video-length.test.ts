/**
 * GH #287: a clip made on the computer from the phone was always the same
 * length. Each video model now brings its Frames range from the computer;
 * the phone reads it, sends a length only when the user set one, on the
 * model's grid and inside its range, and the summary says how long it runs.
 */
import { describe, expect, it } from 'vitest'
import { readCapabilities, readModelFrames } from '../../../remote/desktopCreate'
import { jobBodyOf, shownFrames, summaryOf } from '../parts/computer-form'

const H3 = { min: 5, max: 362, step: 17, default: 124, fps: 24 }
const caps = readCapabilities({
  kinds: [
    {
      kind: 'video',
      available: true,
      models: [
        { id: 'h3', name: 'MiniMax H3', frames: H3 },
        { id: 'old', name: 'From an older computer' },
        { id: 'odd', name: 'Odd', frames: { min: 50, max: 10, step: 1, default: 20, fps: 24 } },
      ],
      schema: { type: 'object', properties: { prompt: { type: 'string' }, seed: { type: 'integer', minimum: 0, maximum: 9 } } },
    },
    { kind: 'image', available: true, models: [{ id: 'flux', name: 'FLUX', frames: H3 }], schema: { type: 'object', properties: {} } },
  ],
})
const video = caps.kinds.find((k) => k.kind === 'video')!
const image = caps.kinds.find((k) => k.kind === 'image')!

describe('the length of a clip made on the computer', () => {
  it('reads the range at the model; a range that is no range is dropped, a picture has none', () => {
    expect(video.models.map((m) => m.frames)).toEqual([H3, undefined, undefined])
    expect(image.models[0].frames).toBeUndefined()
    expect(readModelFrames({ min: 1, max: 'x', step: 1, default: 1, fps: 1 })).toBeUndefined()
  })

  it('shows the usual length until the user sets one', () => {
    const h3 = video.models[0]
    expect(shownFrames(h3, {})).toBe(124)
    expect(shownFrames(h3, { frames: 240 })).toBe(243)
    expect(shownFrames(video.models[1], { frames: 240 })).toBeUndefined()
  })

  it('sends no length unless set, then one on the grid of the model', () => {
    const form = { models: { video: 'h3' }, values: {} as Record<string, number | undefined>, negative: '' }
    expect(jobBodyOf('video', video, form, 'a cat')).not.toHaveProperty('frames')
    expect(jobBodyOf('video', video, { ...form, values: { frames: 400 } }, 'a cat').frames).toBe(362)
    expect(jobBodyOf('video', video, { ...form, values: { frames: 240 } }, 'a cat').frames).toBe(243)
    // A model without a range takes none, and neither does a picture.
    expect(jobBodyOf('video', video, { ...form, models: { video: 'old' }, values: { frames: 240 } }, 'a cat')).not.toHaveProperty('frames')
    expect(jobBodyOf('image', image, { ...form, values: { frames: 240 } }, 'a cat')).not.toHaveProperty('frames')
  })

  it('the summary says how long the clip runs', () => {
    expect(summaryOf(video, { models: { video: 'h3' }, values: {} }, 'video')).toEqual(['MiniMax H3', '5.2 s'])
    expect(summaryOf(video, { models: { video: 'h3' }, values: { frames: 362 } }, 'video')).toEqual(['MiniMax H3', '15.1 s'])
  })
})
