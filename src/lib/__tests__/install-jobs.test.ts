import { describe, expect, it } from 'vitest'
import { jobLine, visibleJobs, type InstallJob, type InstallJobStatus, jobSecondsLeft } from '../install-jobs'

const job = (id: string, status: InstallJobStatus, phase = ''): InstallJob => ({
  id, label: id, status, phase, progress: 0, total: 0, speed: 0, canCancel: status === 'running', note: '',
})
const empty = { seen: [], dismissed: [] }

describe('the installs the Downloads tray lists', () => {
  it('shows a running install without anyone registering it', () => {
    expect(visibleJobs([job('trainer', 'running')], empty).jobs.map((j) => j.id)).toEqual(['trainer'])
  })

  it('does not bring back an install that ended before this session watched it', () => {
    expect(visibleJobs([job('comfyui', 'complete')], empty).jobs).toEqual([])
  })

  it('keeps a finished install it watched, so the row survives a change of screen', () => {
    const first = visibleJobs([job('trainer', 'running')], empty)
    const after = visibleJobs([job('trainer', 'complete')], first.memory)
    expect(after.jobs.map((j) => j.status)).toEqual(['complete'])
  })

  it('leaves a cleared row away until the install runs again', () => {
    const cleared = { seen: ['trainer'], dismissed: ['trainer'] }
    expect(visibleJobs([job('trainer', 'error')], cleared).jobs).toEqual([])
    const again = visibleJobs([job('trainer', 'running')], cleared)
    expect(again.jobs).toHaveLength(1)
    expect(again.memory.dismissed).toEqual([])
  })

  it('says what a stopped install is', () => {
    expect(jobLine(job('x', 'cancelling'))).toBe('Stopping…')
    expect(jobLine(job('x', 'cancelled'))).toBe('Stopped')
    expect(jobLine(job('x', 'running', 'Step 3'))).toBe('Step 3')
    expect(jobLine(job('x', 'error'))).toBe('The install did not finish.')
  })
})

// 314-PINS: every download row says how long it still takes.
describe('jobSecondsLeft', () => {
  it('is what is left over the speed, rounded up', () => {
    expect(jobSecondsLeft({ progress: 10_000_000, total: 55_000_000, speed: 5_000_000 })).toBe(9)
    expect(jobSecondsLeft({ progress: 54_999_999, total: 55_000_000, speed: 5_000_000 })).toBe(1)
  })

  it('says nothing without a total, without a speed, or when done', () => {
    expect(jobSecondsLeft({ progress: 5, total: 0, speed: 100 })).toBeNull()
    expect(jobSecondsLeft({ progress: 5, total: 100, speed: 0 })).toBeNull()
    expect(jobSecondsLeft({ progress: 100, total: 100, speed: 10 })).toBeNull()
  })
})

describe('the time left of an install row (David, 25.11.2026)', () => {
  it('is the rest at the current speed', async () => {
    const { jobSecondsLeft } = await import('../install-jobs')
    expect(jobSecondsLeft({ progress: 100, total: 1100, speed: 50 })).toBe(20)
  })
  it('is not said without a total, a speed or anything left', async () => {
    const { jobSecondsLeft } = await import('../install-jobs')
    expect(jobSecondsLeft({ progress: 0, total: 0, speed: 50 })).toBeNull()
    expect(jobSecondsLeft({ progress: 10, total: 100, speed: 0 })).toBeNull()
    expect(jobSecondsLeft({ progress: 100, total: 100, speed: 9 })).toBeNull()
  })
})

describe('jobTransfer', () => {
  const job = { status: 'running' as const, progress: 1_200_000_000, total: 2_753_100_000, speed: 2_900_000 }

  it('gives the percent and the line every download writes', async () => {
    const { jobTransfer } = await import('../install-jobs')
    const t = jobTransfer(job)!
    expect(Math.round(t.percent)).toBe(44)
    expect(t.line).toMatch(/^1\.1 GB \/ 2\.6 GB · 2\.8 MB\/s · ~\d+ min left$/)
  })

  it('is silent while the job has announced no bytes, and when it is over', async () => {
    const { jobTransfer } = await import('../install-jobs')
    expect(jobTransfer({ ...job, total: 0, progress: 0 })).toBeNull()
    expect(jobTransfer({ ...job, status: 'complete' })).toBeNull()
    expect(jobTransfer({ ...job, status: 'cancelling' })).toBeNull()
  })

  it('never runs past the end', async () => {
    const { jobTransfer } = await import('../install-jobs')
    expect(jobTransfer({ ...job, progress: 9e12 })!.percent).toBe(100)
  })
})

