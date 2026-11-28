import { describe, expect, it } from 'vitest'
import { installResumeLine, resumeLine } from '../download-resume'
import { formatBytes } from '../formatters'

const GB = 1024 ** 3

describe('A84: a download that continues says so', () => {
  it('names what was already here for a resumed row', () => {
    expect(resumeLine([{ status: 'downloading', progress: 12 * GB, resumedFrom: 11.8 * GB }]))
      .toBe(`Resuming: ${formatBytes(11.8 * GB)} were already here.`)
  })

  it('adds up the files of a bundle that are still on their way', () => {
    const line = resumeLine([
      { status: 'downloading', progress: 2 * GB, resumedFrom: 1 * GB },
      { status: 'connecting', progress: 3 * GB, resumedFrom: 3 * GB },
      { status: 'complete', progress: 5 * GB, resumedFrom: 4 * GB },
    ])
    expect(line).toBe(`Resuming: ${formatBytes(4 * GB)} were already here.`)
  })

  it('says a dropped line goes on by itself, from where it is', () => {
    expect(resumeLine([{ status: 'connecting', progress: 2 * GB, reconnecting: true }]))
      .toBe(`Connection lost. Resuming at ${formatBytes(2 * GB)} on its own.`)
  })

  it('COUNTER-CHECK: a fresh, a paused and a finished download have no line', () => {
    expect(resumeLine([{ status: 'downloading', progress: 1 }])).toBeNull()
    expect(resumeLine([{ status: 'paused', progress: 5, resumedFrom: 5, reconnecting: true }])).toBeNull()
    expect(resumeLine([{ status: 'complete', progress: 5, resumedFrom: 5 }])).toBeNull()
    expect(resumeLine([])).toBeNull()
  })

  it('an install slot says it while it runs, and only then', () => {
    expect(installResumeLine('installing', 11.8 * GB)).toBe(`Resuming: ${formatBytes(11.8 * GB)} were already here.`)
    expect(installResumeLine('installing', 0)).toBeNull()
    expect(installResumeLine('installing', undefined)).toBeNull()
    expect(installResumeLine('complete', 11.8 * GB)).toBeNull()
  })
})
