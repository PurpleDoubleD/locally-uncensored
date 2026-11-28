/**
 * @vitest-environment jsdom
 *
 * 3.1.4: a voice that is not on this computer is downloaded only after a
 * yes, and its download is followed on a job of its own. Before the setup a
 * pick only records the choice: the setup downloads it with everything else.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { VoiceLoopRequirements } from '../../../api/voice-loop'

const loop = vi.hoisted(() => ({
  requirements: null as unknown as VoiceLoopRequirements,
  setVoice: vi.fn(async () => {}),
  downloadStatus: vi.fn(async () => ({
    status: 'running', phase: 'models', message: 'Downloading the voice anna.', currentFile: 'anna',
    bytesDone: 1_000_000, bytesTotal: 7_816_440, bytesPerSecond: 500_000, logs: [], detail: [], error: null,
  })),
  cancelDownload: vi.fn(async () => {}),
}))
vi.mock('../../../api/voice-loop', async (original) => ({
  ...(await original<typeof import('../../../api/voice-loop')>()),
  getVoiceLoopRequirements: vi.fn(async () => loop.requirements),
  getVoiceLoopInstallStatus: vi.fn(async () => ({ status: 'idle', phase: 'checking', message: '', currentFile: null, bytesDone: 0, bytesTotal: 0, bytesPerSecond: 0, logs: [], detail: [], error: null })),
  setVoiceLoopVoice: loop.setVoice,
  getVoiceDownloadStatus: loop.downloadStatus,
  cancelVoiceDownload: loop.cancelDownload,
}))

import { useVoiceSetup } from '../useVoiceSetup'

const VOICES = [
  { name: 'alba', license: 'CC-BY-4.0', attribution: null, bytes: 6_194_424, installed: true },
  { name: 'anna', license: 'CC-BY-4.0', attribution: null, bytes: 7_816_440, installed: false },
]

function requirements(installed: boolean): VoiceLoopRequirements {
  return {
    supported: true, unsupportedReason: null, installed, installDir: '/data/voice',
    python: null, packages: { installed, downloadBytesEstimate: 0, diskBytesEstimate: 0, versions: {} },
    models: [], modelsBytes: 0, voice: 'alba', voices: VOICES, languages: [],
    downloadBytes: 0, diskBytesNeeded: 0, diskBytesFree: null, enoughSpace: true,
  } as VoiceLoopRequirements
}

beforeEach(() => {
  loop.setVoice.mockClear()
  loop.cancelDownload.mockClear()
})
afterEach(() => cleanup())

describe('picking a voice', () => {
  it('asks before a voice that is not on this computer, and downloads it only after the yes', async () => {
    loop.requirements = requirements(true)
    const { result } = renderHook(() => useVoiceSetup())
    await waitFor(() => expect(result.current.mode).toBe('ready'))

    await act(async () => { await result.current.chooseVoice('anna') })
    expect(result.current.voiceAsk?.name).toBe('anna')
    expect(loop.setVoice).not.toHaveBeenCalled()

    await act(async () => { await result.current.confirmVoice() })
    expect(loop.setVoice).toHaveBeenCalledWith('anna')
    expect(result.current.voiceAsk).toBeNull()
  })

  it('a no downloads nothing', async () => {
    loop.requirements = requirements(true)
    const { result } = renderHook(() => useVoiceSetup())
    await waitFor(() => expect(result.current.mode).toBe('ready'))
    await act(async () => { await result.current.chooseVoice('anna') })
    act(() => result.current.declineVoice())
    expect(result.current.voiceAsk).toBeNull()
    expect(loop.setVoice).not.toHaveBeenCalled()
  })

  it('a voice that is there is switched at once', async () => {
    loop.requirements = requirements(true)
    const { result } = renderHook(() => useVoiceSetup())
    await waitFor(() => expect(result.current.mode).toBe('ready'))
    await act(async () => { await result.current.chooseVoice('alba') })
    expect(result.current.voiceAsk).toBeNull()
    expect(loop.setVoice).toHaveBeenCalledWith('alba')
  })

  it('before the setup a pick is only remembered: the setup asks with its own size', async () => {
    loop.requirements = requirements(false)
    const { result } = renderHook(() => useVoiceSetup())
    await waitFor(() => expect(result.current.mode).toBe('needed'))
    await act(async () => { await result.current.chooseVoice('anna') })
    expect(result.current.voiceAsk).toBeNull()
    expect(loop.setVoice).toHaveBeenCalledWith('anna')
  })

  it('follows the download while it runs and can stop it', async () => {
    loop.requirements = requirements(true)
    let finish: () => void = () => {}
    loop.setVoice.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
    const { result } = renderHook(() => useVoiceSetup())
    await waitFor(() => expect(result.current.mode).toBe('ready'))
    await act(async () => { await result.current.chooseVoice('anna') })
    act(() => { void result.current.confirmVoice() })
    await waitFor(() => expect(result.current.voiceDownload?.bytesDone).toBe(1_000_000))
    expect(result.current.choosingVoice).toBe('anna')

    await act(async () => { await result.current.cancelVoice() })
    expect(loop.cancelDownload).toHaveBeenCalledTimes(1)
    await act(async () => { finish() })
    await waitFor(() => expect(result.current.voiceDownload).toBeNull())
  })
})
