// @vitest-environment jsdom
/**
 * GH #375, the comment on Extend: 720p came out at 480p. The new part is
 * joined to the clip and takes its size, and the plan sets its frames, so a
 * line says so and Frames is gone. Width and Height stay: they set what the
 * new part is rendered at, and a portrait clip needs them turned.
 *
 * Run: npx vitest run src/components/create/experimental/__tests__/local-extend-says-its-size-375.test.tsx
 */
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('../CreateContext', () => ({
  useCreateExp: () => ({ samplerList: ['euler'], schedulerList: ['simple'], loraList: [], vaeList: [], refreshModelLists: vi.fn() }),
}))
const host = vi.hoisted(() => ({ mac: false }))
vi.mock('../../../../api/mlx-image', () => ({ isMlxImageHost: () => host.mac }))

const { ParamGroups } = await import('../ParamGroups')
const { LaneControls } = await import('../Composer')
const { useCreateStore } = await import('../../../../stores/createStore')

const WAN = { name: 'Wan2.2-I2V-A14B-HighNoise-Q4_K_S.gguf', type: 'wan' }
const SVD = { name: 'svd_xt.safetensors', type: 'svd' }
const LAST_FRAME = { filename: 'last.png', url: 'blob:last', width: 480, height: 832 }

function setup(o: { model?: typeof WAN; intent?: 'extend' | 'video'; clip?: boolean; source?: boolean; backend?: 'local' | 'cloud' } = {}) {
  const model = o.model ?? WAN
  useCreateStore.setState({ backend: o.backend ?? 'local', videoModelList: [model], videoModel: model.name } as never)
  useCreateStore.getState().setIntent(o.intent ?? 'extend')
  useCreateStore.setState({
    width: 1280, height: 720, frames: 49, fps: 16,
    source: o.source === false ? null : LAST_FRAME,
    extendClip: o.clip === false ? null : new Blob(['clip']),
  } as never)
  render(createElement('div', null, createElement(LaneControls), createElement(ParamGroups)))
}

beforeEach(() => { host.mac = false; vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }) })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Extend Video on this computer', () => {
  it('names the size of the clip, not the one set, and shows no Frames', () => {
    setup()
    expect(screen.getByTestId('extend-size-line').textContent).toBe("The result keeps your clip's size, 480×832 px. Length is in Advanced settings.")
    expect(screen.getByTestId('extend-size').textContent).toBe("The result keeps your clip's size, 480×832 px. Width and Height set what the new part is made at.")
    expect(screen.queryByText('Frames')).toBeNull()
    for (const live of ['Width', 'Height', 'FPS', 'Add']) expect(screen.getByText(live)).toBeTruthy()
  })

  it('says it before a clip is picked too', () => {
    setup({ clip: false, source: false })
    expect(screen.getByTestId('extend-size-line').textContent).toBe('The result keeps the size of your clip. Length is in Advanced settings.')
  })

  it.each([
    ['a family that makes a separate clip', { model: SVD }],
    ['a picture without its clip', { clip: false }],
    ['the Video tab', { intent: 'video' as const }],
  ])('COUNTER-CHECK: %s keeps Frames, and no line', (_name, o) => {
    setup(o)
    expect(screen.queryByTestId('extend-size')).toBeNull()
    expect(screen.queryByTestId('extend-size-line')).toBeNull()
    expect(screen.getAllByText('Frames').length).toBe(2)
  })

  it('COUNTER-CHECK: the cloud and the Mac get no such line', () => {
    setup({ backend: 'cloud' })
    expect(screen.queryByTestId('extend-size')).toBeNull()
    cleanup()
    host.mac = true
    setup()
    expect(screen.queryByTestId('extend-size')).toBeNull()
  })
})
