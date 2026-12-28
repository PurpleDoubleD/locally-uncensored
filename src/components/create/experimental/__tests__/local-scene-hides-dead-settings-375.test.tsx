// @vitest-environment jsdom
/**
 * GH #375: Scene to Video on this computer always comes out at 480p, up to
 * 16 fps and 5 seconds, but Advanced settings showed Width, Height, Frames,
 * FPS, a Length in sections and a LoRA stack, and the run read none of them.
 * They give way to one line that says what comes out.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/local-scene-hides-dead-settings-375.test.tsx
 */
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('../CreateContext', () => ({
  useCreateExp: () => ({
    samplerList: ['euler'], schedulerList: ['simple'], loraList: ['wan_look.safetensors'], vaeList: [], refreshModelLists: vi.fn(),
  }),
}))
vi.mock('../../../../api/mlx-image', () => ({ isMlxImageHost: () => false }))

const { ParamGroups } = await import('../ParamGroups')
const { useCreateStore } = await import('../../../../stores/createStore')

const VACE = 'Wan2.1-VACE-14B-Q5_K_M.gguf'
const DEAD = ['Width', 'Height', '720p', 'Frames', 'FPS', 'Length', 'Made as', /LoRA stack/]

function setup(intent: 'scene' | 'video', clip: { seconds: number; width: number; height: number } | null = null) {
  useCreateStore.setState({
    backend: 'local', expertOpen: true,
    motionModelList: [{ name: VACE, type: 'wanvace' }], localOpModel: VACE,
    videoModelList: [{ name: 'wan2.1_t2v_14B.safetensors', type: 'wan' }], videoModel: 'wan2.1_t2v_14B.safetensors',
  } as never)
  useCreateStore.getState().setIntent(intent)
  useCreateStore.setState({
    width: 1280, height: 720, fps: 22, longVideoSeconds: 15,
    videoInput: clip ? { url: 'blob:room', name: 'room.mp4', blob: new Blob() } : null,
    scene: { ...useCreateStore.getState().scene, clip: clip ? { videoUrl: 'blob:room', ...clip } : null },
  } as never)
  render(createElement(ParamGroups))
}

beforeEach(() => { vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }) })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Advanced settings of a local scene', () => {
  it('shows no control the run does not read, and keeps the ones it does', () => {
    setup('scene')
    for (const label of DEAD) expect(screen.queryByText(label)).toBeNull()
    for (const label of ['Steps', 'Guidance', 'Sampler', 'Scheduler', /Seed/]) expect(screen.getByText(label)).toBeTruthy()
  })

  it('says what comes out, for the clip that is in', () => {
    setup('scene', { seconds: 15.1, width: 1080, height: 1920 })
    expect(screen.getByTestId('scene-local-run').textContent)
      .toBe('On your PC this scene comes out at 480×832 px, up to 16 fps and 5.1 s long.')
  })

  it('COUNTER-CHECK: the Video tab keeps all of them', () => {
    setup('video')
    for (const label of DEAD) expect(screen.getByText(label)).toBeTruthy()
    expect(screen.queryByTestId('scene-local-run')).toBeNull()
  })
})
