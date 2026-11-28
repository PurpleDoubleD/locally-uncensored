// The line of a running Mac media install says how long it still takes.
// Seen on 28.11.2026 in the test app: Z-Image Turbo 4-bit at 0.9 MB/s read
// "1% · 32.7 MB of 5.5 GB, 889.9 KB/s", with no word on the hour and a half
// ahead. The rule is bar, bytes, speed and time left on every download.

import { describe, expect, it } from 'vitest'
import { mlxProgressDetail, mlxProgressText } from '../mlx-progress'

const MB = 1024 * 1024

describe('the Mac install line', () => {
  it('ends on the time left once a speed is known', () => {
    const e = { progress: 500 * MB, total: 5500 * MB, speed: 1 * MB, lastLog: '' }
    expect(mlxProgressDetail(e)).toMatch(/of .*, .*\/s, ~1 h 23 min left$/)
    expect(mlxProgressText(e)).toMatch(/^9%, /)
  })

  it('says nothing about time without a speed, and nothing when it is done', () => {
    expect(mlxProgressDetail({ progress: 500 * MB, total: 5500 * MB, speed: 0, lastLog: '' })).not.toContain('left')
    expect(mlxProgressDetail({ progress: 5500 * MB, total: 5500 * MB, speed: MB, lastLog: '' })).not.toContain('left')
  })

  it('keeps the log line while no bytes are counted', () => {
    expect(mlxProgressDetail({ progress: 0, total: 0, speed: 0, lastLog: 'creating the environment' })).toBe('creating the environment')
  })
})
