/**
 * D23 (the Zentrale, 27.11.2026): a character run shows bytes of bytes or
 * step of steps, the speed and the time left, for the download of the base
 * and for the training alike.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RunRate, trainDownloadLine, trainStepLine } from '../train-progress'

const GIB = 1024 ** 3

describe('the speed of a run', () => {
  it('is measured from the first sample and starts over in the next phase', () => {
    const r = new RunRate()
    expect(r.sample(0, 100, 0)).toBe(0)
    expect(r.sample(10, 100, 100_000)).toBeCloseTo(0.1)
    expect(r.sample(30, 100, 200_000)).toBeCloseTo(0.15)
    // A counter that goes back, or a new total, is the next phase.
    expect(r.sample(2, 100, 210_000)).toBe(0)
    expect(r.sample(5, 50, 220_000)).toBe(0)
    expect(r.sample(10, 50, 230_000)).toBeCloseTo(0.5)
  })
})

describe('the lines', () => {
  it('a download says bytes of bytes, the speed and the time left', () => {
    expect(trainDownloadLine('Downloading Krea 2 Raw 4-bit (one time)', 3 * GIB, 15 * GIB, 2 * 1024 ** 2))
      .toBe('Downloading Krea 2 Raw 4-bit (one time) (3.0 GB of 15.0 GB, 2.0 MB/s, ~1 h 42 min left)')
    expect(trainDownloadLine('Downloading Krea 2 Raw 4-bit (one time)', 0, 15 * GIB, 0))
      .toBe('Downloading Krea 2 Raw 4-bit (one time) (0 B of 15.0 GB)')
  })

  it('a training says step of steps, the pace and the time left', () => {
    expect(trainStepLine(12, 100, 0)).toBe('Training 12/100...')
    expect(trainStepLine(12, 100, 0.1)).toBe('Training 12/100, 10.0 s per step, ~15 min left...')
    expect(trainStepLine(50, 100, 2)).toBe('Training 50/100, 2.0 steps per s, ~25s left...')
  })

  it('the training poll of Create uses both', () => {
    const hook = readFileSync(join(__dirname, '..', '..', 'hooks', 'useCreate.ts'), 'utf8')
    expect(hook).toContain('trainStepLine(s.step, s.totalSteps, perSec)')
    expect(hook).toContain('trainDownloadLine(s.phase ||')
  })
})
