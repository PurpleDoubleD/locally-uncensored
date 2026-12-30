// @vitest-environment jsdom
// GitHub #453: Wan 2.2 Animate breaks when the character fills the picture and
// the person in the driving video is small. LU fits the picture to the video,
// and the Motion tab has the switch for it, for that model only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, screen, fireEvent } from '@testing-library/react'

const host = vi.hoisted(() => ({ mac: false }))
vi.mock('../CreateContext', () => ({ useCreateExp: () => ({}) }))
vi.mock('../../../../api/mlx-image', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  isMlxImageHost: () => host.mac,
}))

import { SpecialControls } from '../SpecialIntentControls'
import { useCreateStore } from '../../../../stores/createStore'

const ANIMATE = { name: 'Wan2.2-Animate-14B-Q4_K_M.gguf', type: 'wananimate', source: 'diffusion_model' }
const VACE = { name: 'wan2.1_vace_1.3B_fp16.safetensors', type: 'wanvace', source: 'diffusion_model' }
const clip = { blob: new Blob(['x'], { type: 'video/mp4' }), name: 'dance.mp4', url: 'blob:dance' }

function open(over: Record<string, unknown>) {
  useCreateStore.setState({ backend: 'local', source: null, videoInput: null, motionModelList: [ANIMATE, VACE], localOpModel: ANIMATE.name, motionFit: true, ...over } as never)
  useCreateStore.getState().setIntent('motion')
  useCreateStore.setState(over as never)
  render(<SpecialControls intent="motion" />)
}
const toggle = () => screen.queryByRole('switch', { name: /size of the character/ })
const note = () => screen.queryByTestId('motion-size-note')
const moves = () => screen.queryByText('Your character copies the moves of this video.')

beforeEach(() => { host.mac = false })
afterEach(() => cleanup())

describe('the size switch in Motion', () => {
  it('is on from the start for Wan 2.2 Animate, and says what is needed once it is off', () => {
    expect(useCreateStore.getInitialState().motionFit).toBe(true)
    open({ videoInput: clip })
    expect(toggle()?.getAttribute('aria-checked')).toBe('true')
    expect(note()).toBeNull()
    fireEvent.click(toggle()!)
    expect(useCreateStore.getState().motionFit).toBe(false)
    expect(note()?.textContent).toMatch(/as large as the person in the video/)
    expect(moves()).toBeTruthy()
  })

  it('the choice is kept', () => {
    open({})
    fireEvent.click(toggle()!)
    expect(JSON.parse(localStorage.getItem('create-store')!).state.motionFit).toBe(false)
  })

  it('not for VACE', () => {
    open({ localOpModel: VACE.name, videoInput: clip })
    expect(toggle()).toBeNull()
    expect(moves()).toBeTruthy()
  })

  it('not in the cloud', () => {
    open({ backend: 'cloud', videoInput: clip })
    expect(toggle()).toBeNull()
  })
})
