import { describe, expect, it } from 'vitest'
import type { PendingCloudJob } from '../../../../lib/pending-cloud-jobs'
import { explainError } from '../parts/errors'
import { bookedTrainings, trainErrorView } from '../parts/booked-run'
import { CREATE_STRINGS as T } from '../../../strings/create'

// G47 (09.12.2026): the phone froze the app during a training, the poll failed
// on the way back, and the page said "The upload stopped. You were not
// charged." with "Try again" for a training that was booked and finished. The
// retry booked and charged a second one.

const TAP = Date.parse('2026-12-10T04:05:20Z')

const entry = (over: Partial<PendingCloudJob> = {}): PendingCloudJob => ({
  id: 'job-1',
  kind: 'image',
  op: 'lora-train',
  model: 'z-image-lora-trainer',
  prompt: 'Character training',
  startedAt: TAP + 65_000,
  deadlineAt: TAP + 65_000 + 45 * 60_000,
  landing: 'character',
  ...over,
})

describe('the New character page after a failed run', () => {
  it('a poll that failed after the booking is a running training, not a stopped upload', () => {
    for (const sentence of [
      'the cloud did not answer in time',
      'Could not reach the LU Cloud server. This can happen right after an app update while the server catches up, try again in a moment, or check for a newer version.',
      'Failed to fetch',
      'Load failed',
    ]) {
      const kind = explainError(sentence).kind
      expect(kind).toBe('network')
      expect(trainErrorView(kind, [entry()], TAP)).toBe('still-training')
    }
  })

  it('any other sentence while the training is booked says the same', () => {
    expect(trainErrorView(explainError('Still rendering. It will appear when it completes.').kind, [entry()], TAP)).toBe('still-training')
    expect(trainErrorView('failed', [entry()], TAP)).toBe('still-training')
  })

  it('with nothing booked, a network failure is still the stopped upload with Try again', () => {
    expect(trainErrorView('network', [], TAP)).toBe('upload-failed')
    expect(trainErrorView('failed', [], TAP)).toBe('other')
  })

  it('only a training booked by this tap counts', () => {
    // An older training still in the ledger, or a picture of the same minute, is not this run.
    const older = entry({ id: 'old', startedAt: TAP - 10 * 60_000 })
    const picture = entry({ id: 'pic', op: 'generate', landing: 'gallery' })
    expect(bookedTrainings([older, picture], TAP)).toEqual([])
    expect(trainErrorView('network', [older, picture], TAP)).toBe('upload-failed')
    // Before the first tap there is no run of this page.
    expect(trainErrorView('network', [entry()], 0)).toBe('upload-failed')
  })

  it('the sentence never says "not charged" or "Try again", and names the double charge', () => {
    const text = `${T.newChar.stillTrainingTitle} ${T.newChar.stillTrainingText}`
    expect(text).not.toMatch(/not charged|no credits were used|try again/i)
    expect(text).toMatch(/second time/)
    expect(T.newChar.toShelf).toBeTruthy()
  })
})

describe('the preset page after a failed step', () => {
  it('the sentence never says "not charged" or "Try again", and names the double charge', () => {
    const text = `${T.guided.stillRunningTitle} ${T.guided.stillRunningText}`
    expect(text).not.toMatch(/not charged|no credits were used|try again/i)
    expect(text).toMatch(/second time/)
  })
})
