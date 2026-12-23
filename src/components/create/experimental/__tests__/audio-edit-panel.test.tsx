/**
 * @vitest-environment jsdom
 *
 * GitHub #308: Edit Audio from the click on "Choose a recording" to the new
 * file. Rust and the chat model are fakes; what the panel shows on the way
 * (download bar with size, speed and time left, the bar of the transcript,
 * the list to check) and what it asks Rust to write are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'

const rust = vi.hoisted(() => ({
  calls: [] as Array<[string, Record<string, unknown> | undefined]>,
  ready: { speech: true, model: false, modelBytes: 147_882_941 },
  jobs: [] as Array<Record<string, unknown>>,
}))
vi.mock('../../../../api/backend', async (orig) => ({
  ...(await orig<typeof import('../../../../api/backend')>()),
  backendCall: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    rust.calls.push([cmd, args])
    switch (cmd) {
      case 'audio_edit_ready': return rust.ready
      case 'audio_edit_pick': return '/Users/me/Interview Koch.m4a'
      case 'audio_edit_transcribe': return 1
      case 'audio_edit_render': return 2
      case 'audio_edit_job': return rust.jobs.length > 1 ? rust.jobs.shift() : rust.jobs[0]
      default: return null
    }
  }),
}))
const llm = vi.hoisted(() => ({ answer: '1-2, 4-5' }))
vi.mock('../../../../api/providers', () => ({
  getProviderForModel: () => ({
    modelId: 'qwen3:8b',
    provider: { async *chatStream() { yield { content: llm.answer, done: true } } },
  }),
}))
vi.mock('../../../../api/agents/model-locality', () => ({ isLocalModelByName: (name: string) => name.startsWith('ollama::') }))

import { AudioEditPanel } from '../AudioEditPanel'
import { POLL_MS, useAudioEditStore } from '../../../../stores/audioEditStore'
import { useModelStore } from '../../../../stores/modelStore'
import { useUIStore } from '../../../../stores/uiStore'

const base = { kind: 'transcribe', bytesPerSecond: 0, segmentCount: 0, language: null, output: null, error: null, segments: [] }
const segments = [
  { start: 1.1, end: 5.1, text: 'Wie lange kochen Sie schon in diesem Restaurant?' },
  { start: 5.1, end: 10.1, text: 'Seit 20 Jahren.' },
  { start: 10.1, end: 16.1, text: 'Moment, ich muss kurz telefonieren.' },
  { start: 16.1, end: 19.1, text: 'Was ist Ihr Lieblingsgericht?' },
  { start: 19.1, end: 24.1, text: 'Das Risotto.' },
]

beforeEach(() => {
  rust.calls = []
  rust.ready = { speech: true, model: false, modelBytes: 147_882_941 }
  useAudioEditStore.getState().reset()
  useModelStore.setState({ activeModel: 'ollama::qwen3:8b' } as never)
})
afterEach(() => cleanup())

describe('Edit Audio', () => {
  it('from the recording to the new file, with every step shown', async () => {
    rust.jobs = [
      { ...base, id: 1, phase: 'download', done: 50_000_000, total: 147_882_941, bytesPerSecond: 10_000_000 },
      { ...base, id: 1, phase: 'transcribe', done: 12, total: 23.93, segments: segments.slice(0, 2) },
      { ...base, id: 1, phase: 'done', done: 23.93, total: 23.93, language: 'de', segments: segments.slice(2) },
    ]
    const view = render(createElement(AudioEditPanel))
    await waitFor(() => expect(view.getByText(/first run gets the speech model \(141\.0 MB\)/)).toBeTruthy())

    await act(async () => { fireEvent.click(view.getByText('Choose a recording')) })
    await waitFor(() => expect(view.getByText('Interview Koch.m4a')).toBeTruthy())
    fireEvent.change(view.getByLabelText('What should stay'), { target: { value: 'Hintergrundrauschen raus, nur meine Fragen und die Antworten des Kochs' } })

    await act(async () => { fireEvent.click(view.getByText('Find the parts')) })
    // The download: bar, size of size, speed, time left.
    await waitFor(() => expect(view.getByTestId('audio-edit-progress').textContent).toMatch(/47\.7 MB \/ 141\.0 MB · 9\.5 MB\/s · ~10s left/))

    await waitFor(() => expect(view.getByTestId('audio-edit-review')).toBeTruthy(), { timeout: POLL_MS * 8 })
    const boxes = view.getAllByRole('checkbox', { name: /Keep/ }) as HTMLInputElement[]
    expect(boxes.map((b) => b.checked)).toEqual([true, false, true])
    // The wish names the noise, so the switch for it starts on.
    expect((view.getByLabelText('Reduce background noise') as HTMLInputElement).checked).toBe(true)

    // The user takes the second answer out again.
    fireEvent.click(boxes[2])
    rust.jobs = [
      { ...base, id: 2, kind: 'render', phase: 'render', done: 5, total: 23.93 },
      { ...base, id: 2, kind: 'render', phase: 'done', done: 23.93, total: 23.93, output: '/Users/me/Interview Koch (edited).m4a' },
    ]
    await act(async () => { fireEvent.click(view.getByText('Save the new file')) })
    await waitFor(() => expect(view.getByTestId('audio-edit-done').textContent).toMatch(/Saved as Interview Koch \(edited\)\.m4a/), { timeout: POLL_MS * 6 })
    const renderCall = rust.calls.find(([cmd]) => cmd === 'audio_edit_render')
    expect(renderCall?.[1]).toEqual({ path: '/Users/me/Interview Koch.m4a', keep: [[0.85, 10.35]], denoise: true })
  })

  it('without a local chat model the run does not start', async () => {
    useModelStore.setState({ activeModel: 'anthropic::claude' } as never)
    useAudioEditStore.setState({ path: '/a.wav', instruction: 'only the answers' })
    const view = render(createElement(AudioEditPanel))
    await waitFor(() => expect(view.getByText(/runs on this computer/)).toBeTruthy())
    expect((view.getByText('Find the parts').closest('button') as HTMLButtonElement).disabled).toBe(true)
  })

  it('without speech recognition the Voice setup comes first', async () => {
    rust.ready = { speech: false, model: false, modelBytes: 1 }
    const view = render(createElement(AudioEditPanel))
    await waitFor(() => expect(view.getByTestId('audio-edit-setup')).toBeTruthy())
    fireEvent.click(view.getByText('Set up Voice'))
    expect(useUIStore.getState().currentView).toBe('voice')
  })
})
