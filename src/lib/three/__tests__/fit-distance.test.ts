/**
 * 3.1.4: on a phone the large 3D view sat too close, parts of the model stood
 * out of the picture. The camera fitted the model's height only; a tall
 * screen is narrower than it is high.
 */
import { describe, it, expect } from 'vitest'
import { fitDistance } from '../mesh-viewer'

/** Half the angle the model takes from `dist`, against the narrower half angle of the view. */
function fits(radius: number, fov: number, aspect: number): boolean {
  const dist = fitDistance(radius, fov, aspect)
  const seen = Math.asin(radius / dist)
  const v = (fov * Math.PI) / 360
  const h = Math.atan(Math.tan(v) * aspect)
  return seen < Math.min(v, h)
}

describe('the camera stands far enough back', () => {
  it('the whole model fits a wide view, a square one and a tall phone screen', () => {
    for (const aspect of [16 / 9, 1, 390 / 560, 390 / 844, 0.3]) expect(fits(1, 35, aspect)).toBe(true)
  })
  it('a tall screen moves the camera back, a wide one does not', () => {
    expect(fitDistance(1, 35, 390 / 700)).toBeGreaterThan(fitDistance(1, 35, 1) * 1.5)
    expect(fitDistance(1, 35, 16 / 9)).toBeCloseTo(fitDistance(1, 35, 1), 6)
  })
  it('the old distance (height only) left the sides out on a phone', () => {
    const old = 1 / Math.sin((35 * Math.PI) / 360)
    const h = Math.atan(Math.tan((35 * Math.PI) / 360) * (390 / 700))
    expect(Math.asin(1 / old)).toBeGreaterThan(h)
  })
})
