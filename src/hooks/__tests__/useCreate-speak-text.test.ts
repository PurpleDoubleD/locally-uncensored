// @vitest-environment jsdom
/**
 * Speak text (W67): Create turns words into a voice track with Pocket TTS on
 * this computer. The track lands in the gallery and becomes the voice of the
 * Talking Character tab; Stop ends it without an error; a miss says where to
 * fix it. The voice engine and the staging are mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const seen = vi.hoisted(() => ({ texts: [] as string[], staged: 0, outcome: 'ok' as 'ok' | 'miss' | 'abort', meanwhile: null as null | (() => void) }))
vi.mock('../../api/pocket-speech', () => ({
  speakToWav: vi.fn(async (text: string, opts: { onPiece?: (d: number, t: number) => void }) => {
    seen.texts.push(text)
    opts.onPiece?.(1, 2)
    if (seen.outcome === 'miss') throw Object.assign(new Error('not-installed'), { miss: { kind: 'not-installed' } })
    if (seen.outcome === 'abort') throw new DOMException('stopped', 'AbortError')
    opts.onPiece?.(2, 2)
    seen.meanwhile?.()
    return { wav: new ArrayBuffer(48), seconds: 3.2, language: 'english', voice: 'alba' }
  }),
}))
vi.mock('../../api/mlx-video', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  stageVoice: vi.fn(async () => { seen.staged++; return '/v/voices/abc.wav' }),
}))
vi.mock('../../api/comfyui', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  checkComfyConnection: vi.fn(async () => false),
}))

import { useCreate } from '../useCreate'
import { useCreateStore } from '../../stores/createStore'

const state = () => useCreateStore.getState()

beforeEach(() => {
  seen.texts.length = 0
  seen.staged = 0
  seen.outcome = 'ok'
  seen.meanwhile = null
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:speech')
  useCreateStore.setState({ backend: 'local', isGenerating: false, error: null, gallery: [], audioInput: null, voiceFromJob: { jobId: 'j', label: 'old' } } as never)
})

describe('Speak text', () => {
  it('keeps the track in the gallery and makes it the voice', async () => {
    const { result } = renderHook(() => useCreate())
    await act(async () => { await result.current.speakText('  Hello there, how are you?  ') })

    expect(seen.texts).toEqual(['Hello there, how are you?'])
    expect(seen.staged).toBe(1)
    expect(state().error).toBeNull()
    expect(state().gallery[0]).toMatchObject({ type: 'audio', localPath: '/v/voices/abc.wav', dataUrl: 'blob:speech', prompt: 'Hello there, how are you?', model: 'Pocket TTS · alba' })
    expect(state().audioInput?.name).toBe('Hello there, how are you?.wav')
    expect(state().voiceFromJob).toBeNull()
    expect(state().isGenerating).toBe(false)
  })

  it('a voice picked for Talk while it speaks stays; the track is in the gallery', async () => {
    seen.meanwhile = () => state().setVoiceFromJob({ jobId: 'mine', label: 'my pick' })
    const { result } = renderHook(() => useCreate())
    await act(async () => { await result.current.speakText('Hello') })
    expect(state().voiceFromJob).toEqual({ jobId: 'mine', label: 'my pick' })
    expect(state().audioInput).toBeNull()
    expect(state().gallery).toHaveLength(1)
  })

  it('says where to install the voice when it is missing', async () => {
    seen.outcome = 'miss'
    const { result } = renderHook(() => useCreate())
    await act(async () => { await result.current.speakText('Hello') })
    expect(state().error).toBe('The voice of Voice is not installed. Install it in Settings > Voice, then speak the text again.')
    expect(state().gallery).toHaveLength(0)
    expect(state().isGenerating).toBe(false)
  })

  it('a Stop is no error and keeps nothing', async () => {
    seen.outcome = 'abort'
    const { result } = renderHook(() => useCreate())
    await act(async () => { await result.current.speakText('Hello') })
    expect(state().error).toBeNull()
    expect(state().gallery).toHaveLength(0)
    expect(seen.staged).toBe(0)
  })

  it('empty words start nothing', async () => {
    const { result } = renderHook(() => useCreate())
    await act(async () => { await result.current.speakText('   ') })
    expect(seen.texts).toEqual([])
    expect(state().error).toBe('Write what the voice should say first.')
  })
})
