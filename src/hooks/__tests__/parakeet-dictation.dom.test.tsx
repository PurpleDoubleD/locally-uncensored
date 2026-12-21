// @vitest-environment jsdom
/**
 * GitHub #233: Parakeet TDT as a second dictation engine next to
 * faster-whisper. The desktop runs it (commands/parakeet.rs); the frontend
 * only picks it, sends the take there, and gates the microphone on its
 * install.
 *
 * Run: npx vitest run src/hooks/__tests__/parakeet-dictation.dom.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { standOn } from '../../test-support/devices'

const backend = vi.hoisted(() => ({ backendCall: vi.fn(), tauri: { on: true } }))
vi.mock('../../api/backend', async (orig) => ({ ...((await orig()) as object), backendCall: backend.backendCall, isTauri: () => backend.tauri.on }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('../../lib/logger', () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock('../../stores/cloudAuthStore', async (orig) => ({ ...((await orig()) as object), deriveCloudAvailable: () => false }))

import { useVoice, transcribeTake, stopSpeechPlayback } from '../useVoice'
import { useVoiceStore } from '../../stores/voiceStore'
import { DictationSettings } from '../../components/settings/SpeechSettings'
import { percentOf, progressText } from '../../components/settings/ParakeetSetting'
import { formatBytes } from '../../lib/formatters'
import { useInstallJobsStore } from '../../stores/installJobsStore'

const wav = () => new Blob([new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4])], { type: 'audio/wav' })

const status = (over: Record<string, unknown> = {}) => ({
  supported: true, reason: null, installed: false, running: false, download_bytes: 721_214_791,
  model: 'Parakeet TDT 0.6B v3', license: 'CC-BY-4.0', attribution: 'Parakeet TDT 0.6B v3 by NVIDIA, licensed under CC BY 4.0.',
  runtime: 'NeMo-Speech.cpp 0.3.0', runtime_license: 'Apache-2.0',
  job: { running: false, done_bytes: 0, total_bytes: 0, error: null },
  ...over,
})

beforeEach(() => {
  standOn('mac')
  backend.tauri.on = true
  backend.backendCall.mockReset()
  useVoiceStore.getState().resetVoiceDefaults()
  useVoiceStore.setState({ sttAvailable: false, parakeetReady: false, sttError: null, transcript: '' })
  useInstallJobsStore.setState({ jobs: [], memory: { seen: [], dismissed: [] }, stopping: [], stopError: null })
})
afterEach(() => {
  cleanup()
  stopSpeechPlayback()
})

describe('dictation through Parakeet', () => {
  it('sends the take to parakeet_transcribe and not to faster-whisper', async () => {
    backend.backendCall.mockResolvedValue({ transcript: 'Bitte schreib mir eine kurze Mail an Thomas.' })
    useVoiceStore.getState().updateVoiceSettings({ sttMode: 'parakeet' })
    expect(await transcribeTake(wav(), false)).toBe('Bitte schreib mir eine kurze Mail an Thomas.')
    expect(backend.backendCall).toHaveBeenCalledTimes(1)
    const [cmd, args] = backend.backendCall.mock.calls[0]
    expect(cmd).toBe('parakeet_transcribe')
    expect(typeof (args as { audioBase64: string }).audioBase64).toBe('string')
  })

  it('a refusal from the desktop reaches the user as a sentence', async () => {
    backend.backendCall.mockRejectedValue('Parakeet is not installed. Get it in Settings, Voice.')
    useVoiceStore.getState().updateVoiceSettings({ sttMode: 'parakeet' })
    expect(await transcribeTake(wav(), false)).toBe('')
    expect(useVoiceStore.getState().sttError).toContain('Parakeet is not installed')
  })

  it('the microphone is ready with Parakeet installed, without faster-whisper', () => {
    useVoiceStore.getState().updateVoiceSettings({ sttMode: 'parakeet' })
    const { result } = renderHook(() => useVoice())
    expect(result.current.sttSupported).toBe(false)
    act(() => { useVoiceStore.setState({ parakeetReady: true }) })
    expect(result.current.sttSupported).toBe(true)
  })

  it('an installed Parakeet does not open the microphone while another engine is chosen', () => {
    useVoiceStore.setState({ parakeetReady: true })
    const { result } = renderHook(() => useVoice())
    expect(result.current.sttSupported).toBe(false)
  })
})

describe('the Parakeet line in Settings, Voice', () => {
  const answer = (s: ReturnType<typeof status>, tray: unknown[] = []) => backend.backendCall.mockImplementation(async (cmd: string) => {
    if (cmd === 'parakeet_status') return s
    if (cmd === 'install_jobs') return tray
    if (cmd === 'whisper_status') return { available: true, backend: 'faster-whisper' }
    if (cmd === 'tts_status') return { available: false }
    if (cmd === 'installed_piper_voices') return []
    return null
  })

  it('is a choice of the dictation switch on the desktop, with the download size', async () => {
    answer(status())
    render(createElement(DictationSettings))
    await act(async () => { fireEvent.change(screen.getByTestId('stt-engine'), { target: { value: 'parakeet' } }) })
    expect(useVoiceStore.getState().sttMode).toBe('parakeet')
    expect(await screen.findByText('Parakeet TDT 0.6B v3')).toBeTruthy()
    const get = await screen.findByRole('button', { name: /Download 687\.8 MB/ })
    await act(async () => { fireEvent.click(get) })
    expect(backend.backendCall).toHaveBeenCalledWith('parakeet_install')
  })

  it('says ready when it is installed and opens the microphone', async () => {
    answer(status({ installed: true }))
    useVoiceStore.getState().updateVoiceSettings({ sttMode: 'parakeet' })
    render(createElement(DictationSettings))
    expect(await screen.findByText('Parakeet TDT 0.6B v3')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Download \d/ })).toBeNull()
    expect(useVoiceStore.getState().parakeetReady).toBe(true)
  })

  it('leaving Parakeet stops its server', async () => {
    answer(status({ installed: true }))
    useVoiceStore.getState().updateVoiceSettings({ sttMode: 'parakeet' })
    render(createElement(DictationSettings))
    await act(async () => { fireEvent.change(screen.getByTestId('stt-engine'), { target: { value: 'whisper' } }) })
    expect(backend.backendCall).toHaveBeenCalledWith('parakeet_stop')
    expect(useVoiceStore.getState().sttMode).toBe('whisper')
  })

  it('is not offered outside the desktop app', async () => {
    backend.tauri.on = false
    answer(status())
    render(createElement(DictationSettings))
    expect(screen.queryByRole('option', { name: 'Parakeet' })).toBeNull()
  })

  it('shows the progress in plain numbers', () => {
    expect(percentOf(0, 0)).toBe(0)
    expect(percentOf(360_000_000, 721_214_791)).toBe(49)
    expect(percentOf(800, 721)).toBe(100)
  })

  it('a running download shows a bar, MB of MB, speed and time left', async () => {
    answer(
      status({ job: { running: true, done_bytes: 312_000_000, total_bytes: 721_214_791, bytes_per_second: 8_400_000, error: null } }),
      [{ id: 'parakeet', label: 'Parakeet dictation', status: 'running', phase: '', progress: 312_000_000, total: 721_214_791, speed: 8_400_000, canCancel: true, note: '' }],
    )
    useVoiceStore.getState().updateVoiceSettings({ sttMode: 'parakeet' })
    await useInstallJobsStore.getState().refresh()
    const { container } = render(createElement(DictationSettings))
    expect(await screen.findByText('297.5 MB of 687.8 MB, 8.0 MB/s, ~49s left')).toBeTruthy()
    expect(container.querySelector('[data-parakeet-progress]')).not.toBeNull()
    // The percent stands once, next to the stop button. The bar used to add
    // its own under it, so the row read "43 %" twice (Mac run 26.11.).
    const percents = (container.textContent ?? '').match(/43\s?%/g) ?? []
    expect(percents).toHaveLength(1)
  })

  it('speed and time left wait for the first measurement', () => {
    expect(progressText(0, 721_214_791, 0)).toBe('0 B of 687.8 MB')
    expect(progressText(100_000_000, 721_214_791, 450_000)).toBe('95.4 MB of 687.8 MB, 439.5 KB/s, ~23 min left')
  })

  it('names the size in the units of the Downloads tray', () => {
    // Mac run 26.11.: the tray said 687.8 MB, the line 721 MB, for one download.
    expect(progressText(721_214_791, 721_214_791, 0)).toBe(`${formatBytes(721_214_791)} of ${formatBytes(721_214_791)}`)
  })

  it('says where the files come from and that they are checked before the download', async () => {
    answer(status({ model_source: 'https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3', model_revision: '541d1f99c6b0c3cd0b11a95167540bb8edefd82b' }))
    useVoiceStore.getState().updateVoiceSettings({ sttMode: 'parakeet' })
    render(createElement(DictationSettings))
    expect(await screen.findByText(/Model from huggingface\.co\/nvidia\/parakeet-tdt-0\.6b-v3 at revision 541d1f9, runtime NeMo-Speech\.cpp 0\.3\.0 from NVIDIA's GitHub release\. Both are pinned and checked by SHA-256/)).toBeTruthy()
  })
})

/**
 * Linux run 27.11. (Ubuntu 24.04, deb build): the tray went 22 %, then 100 %,
 * while the line under the dictation switch stayed at "1 %, 10 MB of 724 MB"
 * after the download had ended. 10 MB is the Linux runtime (9,605,101 bytes):
 * while it unpacks and the model download connects, the byte count stands
 * still for a few seconds, and the line only asked again when the count had
 * moved. The same happens after the last byte, while the first start runs.
 */
describe('the Parakeet line during a download', () => {
  const RUNTIME = 9_605_101
  const TOTAL = RUNTIME + 713_975_456

  afterEach(() => { vi.useRealTimers() })

  it('follows the tray across a stall and says installed at the end', async () => {
    vi.useFakeTimers()
    // One view on the desktop, read by both commands, as in commands/parakeet.rs
    // and commands/install_jobs.rs.
    const view = { running: true, done_bytes: RUNTIME, total_bytes: TOTAL, bytes_per_second: 12_400_000, error: null as string | null }
    let installed = false
    backend.backendCall.mockImplementation(async (cmd: string) => {
      if (cmd === 'parakeet_status') return status({ installed, download_bytes: TOTAL, job: { ...view } })
      if (cmd === 'install_jobs') {
        return view.running
          ? [{ id: 'parakeet', label: 'Parakeet dictation', status: 'running', phase: '', progress: view.done_bytes, total: view.total_bytes, speed: view.bytes_per_second, canCancel: true, note: '' }]
          : []
      }
      if (cmd === 'whisper_status') return { available: true, backend: 'faster-whisper' }
      if (cmd === 'tts_status') return { available: false }
      if (cmd === 'installed_piper_voices') return []
      return null
    })
    useVoiceStore.getState().updateVoiceSettings({ sttMode: 'parakeet' })
    // The header's Downloads tray polls from app start.
    const stopTray = useInstallJobsStore.getState().start()
    try {
      const { container } = render(createElement(DictationSettings))
      const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
      await tick(0)
      expect(container.textContent).toMatch(/1\s?%/)

      // The runtime unpacks: five seconds without a new byte.
      await tick(5000)
      view.done_bytes = 345_000_000
      await tick(3000)
      expect(container.textContent).toMatch(/47\s?%/)
      expect(container.textContent).toContain(`${formatBytes(345_000_000)} of ${formatBytes(TOTAL)}`)

      // The last byte, the first start, then the end.
      view.done_bytes = TOTAL
      await tick(3000)
      Object.assign(view, { running: false, bytes_per_second: 0 })
      installed = true
      await tick(3000)
      expect(container.querySelector('[data-parakeet-progress]')).toBeNull()
      expect(container.textContent).not.toMatch(/\d %/)
      expect(useVoiceStore.getState().parakeetReady).toBe(true)
    } finally {
      stopTray()
    }
  })
})

describe('the dictation default', () => {
  it('stays faster-whisper for a new install and after a reset', () => {
    // Parakeet covers 25 European languages, Whisper about 100, and Parakeet
    // needs a 720 MB download first. So it is a choice, not the default.
    useVoiceStore.getState().updateVoiceSettings({ sttMode: 'parakeet' })
    useVoiceStore.getState().resetVoiceDefaults()
    expect(useVoiceStore.getState().sttMode).toBe('whisper')
  })
})
