/**
 * 3.1.4: the first Read aloud on a computer without the voice of Voice starts
 * the Voice setup in sight (size, progress, Cancel) and reads when it is done.
 * Cancelled, the answer is read by the next voice and the download is not
 * started again by itself in this run.
 *
 * Run: npx vitest run src/stores/__tests__/read-aloud-setup.test.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const loop = vi.hoisted(() => ({
  installVoiceLoop: vi.fn(async () => ({ status: 'started' })),
  installVoiceLoopLanguage: vi.fn(async () => ({ status: 'started' })),
  cancelVoiceLoopInstall: vi.fn(async () => {}),
  getVoiceLoopInstallStatus: vi.fn(),
}))
vi.mock('../../api/voice-loop', async (orig) => ({ ...((await orig()) as object), ...loop }))

import { offerDeclined, startReadAloudSetup, useReadAloudSetupStore } from '../readAloudSetupStore'

const status = (s: string, done: number, total: number, error: string | null = null) =>
  ({ status: s, phase: 'models', message: 'Downloading the voice models.', currentFile: null, bytesDone: done, bytesTotal: total, bytesPerSecond: 0, logs: [], detail: [], error })

beforeEach(() => {
  for (const fn of Object.values(loop)) fn.mockClear()
  useReadAloudSetupStore.setState({ offer: null, message: '', bytesDone: 0, bytesTotal: 0, error: null, errorText: null, declined: [] })
})

describe('the download the first read-aloud starts', () => {
  it('shows its progress at the answer and reads when it is done', async () => {
    const seen: Array<[number, number]> = []
    loop.getVoiceLoopInstallStatus
      .mockResolvedValueOnce(status('running', 100, 700))
      .mockResolvedValueOnce(status('running', 400, 700))
      .mockResolvedValueOnce(status('complete', 700, 700))
    const speak = vi.fn()
    const sleep = async () => {
      const s = useReadAloudSetupStore.getState()
      seen.push([s.bytesDone, s.bytesTotal])
      expect(s.offer?.text).toBe('The answer.')
    }
    await startReadAloudSetup({ kind: 'engine', bytes: 700 }, 'The answer.', speak, sleep)
    expect(loop.installVoiceLoop).toHaveBeenCalledTimes(1)
    expect(seen).toEqual([[100, 700], [400, 700]])
    expect(speak).toHaveBeenCalledWith('The answer.')
    expect(useReadAloudSetupStore.getState().offer).toBeNull()
    expect(offerDeclined({ kind: 'engine', bytes: 0 })).toBe(false)
  })

  it('a language installs only that language', async () => {
    loop.getVoiceLoopInstallStatus.mockResolvedValueOnce(status('complete', 1, 1))
    await startReadAloudSetup({ kind: 'language', language: 'german', bytes: 5 }, 'Hallo.', vi.fn(), async () => {})
    expect(loop.installVoiceLoopLanguage).toHaveBeenCalledWith('german')
    expect(loop.installVoiceLoop).not.toHaveBeenCalled()
  })

  it('cancelled: the answer is read by the next voice and it is not started again by itself', async () => {
    loop.getVoiceLoopInstallStatus.mockResolvedValueOnce(status('cancelled', 50, 700))
    const speak = vi.fn()
    await startReadAloudSetup({ kind: 'engine', bytes: 700 }, 'The answer.', speak, async () => {})
    expect(speak).toHaveBeenCalledWith('The answer.')
    expect(offerDeclined({ kind: 'engine', bytes: 0 })).toBe(true)
    expect(useReadAloudSetupStore.getState().error).toBeNull()
  })

  it('failed: the error stays at its answer', async () => {
    loop.getVoiceLoopInstallStatus.mockResolvedValueOnce(status('error', 0, 700, 'Not enough free space.'))
    await startReadAloudSetup({ kind: 'engine', bytes: 700 }, 'The answer.', vi.fn(), async () => {})
    expect(useReadAloudSetupStore.getState()).toMatchObject({ error: 'Not enough free space.', errorText: 'The answer.', offer: null })
  })

  it('a second click while it runs starts nothing', async () => {
    let finish: () => void = () => {}
    loop.getVoiceLoopInstallStatus.mockImplementation(() => new Promise((resolve) => { finish = () => resolve(status('complete', 1, 1)) }))
    const first = startReadAloudSetup({ kind: 'engine', bytes: 1 }, 'A.', vi.fn(), async () => {})
    await new Promise((r) => setTimeout(r, 0))
    await startReadAloudSetup({ kind: 'engine', bytes: 1 }, 'B.', vi.fn(), async () => {})
    expect(loop.installVoiceLoop).toHaveBeenCalledTimes(1)
    finish()
    await first
  })
})
