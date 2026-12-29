// @vitest-environment jsdom
// GitHub #463: the Talk tab says before the start that Wan 2.2 S2V can run out
// of graphics memory at this size and voice length.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, screen, waitFor } from '@testing-library/react'

const env = vi.hoisted(() => ({ mac: false, card: 24 as number | null, seconds: 7 as number | undefined }))
vi.mock('../CreateContext', () => ({ useCreateExp: () => ({}) }))
vi.mock('../../../../api/mlx-image', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  isMlxImageHost: () => env.mac,
}))
vi.mock('../../../../hooks/useGraphicsMemory', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  useGraphicsCardGb: () => env.card,
}))
vi.mock('../useStudioPrice', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  mediaSeconds: async () => env.seconds,
}))

import { SpecialControls } from '../SpecialIntentControls'
import { useCreateStore } from '../../../../stores/createStore'

const S2V = { name: 'Wan2.2-S2V-14B-Q4_K_M.gguf', type: 'wans2v', source: 'diffusion_model' }
const voice = { blob: new Blob(['x'], { type: 'audio/wav' }), name: 'voice.wav', url: 'blob:voice' }

function open(over: Record<string, unknown> = {}) {
  const state = { backend: 'local', source: null, audioInput: voice, voiceFromJob: null, lipsyncModelList: [S2V], localOpModel: S2V.name, ...over }
  useCreateStore.setState(state as never)
  useCreateStore.getState().setIntent('lipsync')
  useCreateStore.setState({ width: 832, height: 480, fps: 16, ...state } as never)
  render(<SpecialControls intent="lipsync" />)
}
const note = () => screen.queryByTestId('lipsync-memory-note')

beforeEach(() => { env.mac = false; env.card = 24; env.seconds = 7 })
afterEach(() => cleanup())

describe('the memory note in Talk', () => {
  it('stands at the default size, before and after the voice is in', () => {
    open({ audioInput: null })
    expect(note()?.textContent).toMatch(/your 24 GB card/)
    cleanup()
    open()
    expect(note()).toBeTruthy()
  })

  it('goes at a small size with a short voice, and stays with a long one', async () => {
    env.seconds = 2
    open({ width: 544, height: 320 })
    await waitFor(() => expect(note()).toBeNull())
    cleanup()
    env.seconds = 7
    open({ width: 544, height: 320 })
    await waitFor(() => expect(note()).toBeTruthy())
  })

  it('not in the cloud, not without a model, not without a known card', () => {
    open({ backend: 'cloud' })
    expect(note()).toBeNull()
    cleanup()
    open({ lipsyncModelList: [], localOpModel: '' })
    expect(note()).toBeNull()
    cleanup()
    env.card = null
    open()
    expect(note()).toBeNull()
  })
})
