/**
 * GH #313: the output shape of a Qwen-Image 2.1 or MiniMax H3 Image edit.
 *
 * - "Custom size" names the canvas the graph builds. The size line said
 *   1376x768 for a 1360x768 canvas (Qwen-Image 2.1) and something else for
 *   1632x1024 (MiniMax H3): it ran the fields through the pixel budget of
 *   "Like the picture".
 * - Two new shapes: "Same as input" keeps the picture's own size and only
 *   makes it smaller to fit the fields; "Scale up to fit" makes it as large
 *   as the fields hold, in its own shape.
 *
 * Run: npx vitest run src/lib/__tests__/edit-shape-313.test.ts
 */
import { describe, expect, it } from 'vitest'
import { editHiresBase } from '../edit-hires'
import { asEditShape, boxedEditCanvas, customEditCanvas } from '../edit-shape'

const picture = { width: 800, height: 1200 }

describe('"Custom size" names the canvas the graph builds (the report)', () => {
  it('Qwen-Image 2.1 at 1360x768 is 1360x768', () => {
    expect(editHiresBase({ source: picture, width: 1360, height: 768, modelType: 'qwenimage', editShape: 'canvas' })).toEqual({ width: 1360, height: 768 })
  })

  it('MiniMax H3 Image at 1632x1024 is 1632x1024', () => {
    expect(editHiresBase({ source: picture, width: 1632, height: 1024, modelType: 'minimaxh3image', editShape: 'canvas' })).toEqual({ width: 1632, height: 1024 })
  })

  it('on the node grid: H3 snaps to 32 as its builder does', () => {
    expect(customEditCanvas(1000, 1000, 'minimaxh3image')).toEqual({ width: 992, height: 992 })
    expect(customEditCanvas(1000, 1000, 'qwenimage')).toEqual({ width: 1008, height: 1008 })
  })

  it('COUNTER-CHECK: "Like the picture" still spends the fields\' pixels in the picture\'s shape', () => {
    expect(editHiresBase({ source: picture, width: 1024, height: 1024, modelType: 'qwenimage' })).toEqual({ width: 832, height: 1248 })
  })
})

describe('"Same as input"', () => {
  it('a small picture keeps its size', () => {
    expect(boxedEditCanvas('input', picture, 1600, 1600, 'qwenimage')).toEqual({ width: 800, height: 1200 })
  })

  it('a big picture is made smaller to fit the fields, in its shape', () => {
    expect(boxedEditCanvas('input', { width: 4000, height: 3000 }, 1600, 1600, 'qwenimage')).toEqual({ width: 1600, height: 1200 })
  })

  it('never larger than a field', () => {
    for (const source of [{ width: 4031, height: 3023 }, { width: 1999, height: 3001 }, { width: 517, height: 4096 }]) {
      const out = boxedEditCanvas('input', source, 1360, 768, 'qwenimage')!
      expect(out.width).toBeLessThanOrEqual(1360)
      expect(out.height).toBeLessThanOrEqual(768)
      expect(out.width % 16).toBe(0)
      expect(out.height % 16).toBe(0)
    }
  })
})

describe('"Scale up to fit"', () => {
  it('a small picture grows until one side reaches its field (the reporter\'s 1600)', () => {
    expect(boxedEditCanvas('fit', picture, 1600, 1600, 'qwenimage')).toEqual({ width: 1072, height: 1600 })
    expect(boxedEditCanvas('fit', { width: 1024, height: 576 }, 1600, 1600, 'qwenimage')).toEqual({ width: 1600, height: 896 })
  })

  it('a big picture comes down to the fields as with "Same as input"', () => {
    expect(boxedEditCanvas('fit', { width: 4000, height: 3000 }, 1600, 1600, 'qwenimage')).toEqual({ width: 1600, height: 1200 })
  })

  it('on MiniMax H3 the grid is 32', () => {
    expect(boxedEditCanvas('fit', picture, 1600, 1600, 'minimaxh3image')).toEqual({ width: 1056, height: 1600 })
  })

  it('the size line names it', () => {
    expect(editHiresBase({ source: picture, width: 1600, height: 1600, modelType: 'qwenimage', editShape: 'fit' })).toEqual({ width: 1072, height: 1600 })
  })
})

describe('COUNTER-CHECK', () => {
  it('the other shapes and a missing picture size give no box', () => {
    expect(boxedEditCanvas('source', picture, 1600, 1600, 'qwenimage')).toBeNull()
    expect(boxedEditCanvas('canvas', picture, 1600, 1600, 'qwenimage')).toBeNull()
    expect(boxedEditCanvas('fit', null, 1600, 1600, 'qwenimage')).toBeNull()
    expect(boxedEditCanvas('fit', { width: 0, height: 0 }, 1600, 1600, 'qwenimage')).toBeNull()
  })

  it('a stored shape that is not known is the default', () => {
    expect(asEditShape('fit')).toBe('fit')
    expect(asEditShape('input')).toBe('input')
    expect(asEditShape('cover')).toBe('source')
    expect(asEditShape(undefined)).toBe('source')
  })
})
