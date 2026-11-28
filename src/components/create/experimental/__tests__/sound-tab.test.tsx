// @vitest-environment jsdom
/**
 * The Sound tab (3.1.4): Speech everywhere, Add Sound beside it on a Mac,
 * where the part says what is missing before it offers a clip.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const host = vi.hoisted(() => ({ mac: true, foley: false }))
vi.mock('../../../../api/mlx-image', async (orig) => ({ ...((await orig()) as Record<string, unknown>), isMlxImageHost: () => host.mac }))
vi.mock('../../../../api/mlx-video', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  getVideoStatus: vi.fn(async () => ({ foleyInstalled: host.foley })),
  installVideoModel: vi.fn(async () => ({ ok: true, status: 'installing' })),
  mlxVideoModelIdFor: vi.fn(() => 'ltx-2.3-q4'),
}))

import { SoundTabControls } from '../SoundTabControls'
import { useCreateStore } from '../../../../stores/createStore'
import { installVideoModel } from '../../../../api/mlx-video'

const LTX = (talking: 'ready' | 'missing') => ({ name: 'MLX LTX-2.3 q4', type: 'ltx', source: 'checkpoint', mlxVideo: { motion: true, talking, talkingGB: 18.4 } })

async function shown() {
  render(<SoundTabControls />)
  await act(async () => { await Promise.resolve() })
}

beforeEach(() => {
  host.mac = true
  host.foley = false
  useCreateStore.setState({ soundWay: 'speech', soundClip: null, soundAddReady: false, videoModelList: [], gallery: [], isGenerating: false } as never)
})
afterEach(cleanup)

describe('the Sound tab', () => {
  it('speech says whose voice and which languages; off a Mac there is no Add Sound', async () => {
    host.mac = false
    useCreateStore.setState({ soundWay: 'video' } as never)
    await shown()
    expect(screen.queryByRole('radiogroup', { name: 'What to make' })).toBeNull()
    expect(screen.getByText(/in the voice you chose in Voice/)).toBeTruthy()
  })

  it('on a Mac Add Sound says what is missing, step by step', async () => {
    useCreateStore.setState({ soundWay: 'video' } as never)
    await shown()
    expect(screen.getByRole('radiogroup', { name: 'What to make' })).toBeTruthy()
    expect(screen.getByText(/runs on LTX-2.3 Distilled/)).toBeTruthy()
    cleanup()

    useCreateStore.setState({ videoModelList: [LTX('missing')] } as never)
    await shown()
    expect(screen.getByText(/full transformer of MLX LTX-2.3 q4 \(18.4 GB\)/)).toBeTruthy()
    act(() => { screen.getByRole('button', { name: /Get it/ }).click() })
    expect(installVideoModel).toHaveBeenCalledWith('ltx-2.3-q4', 'talking')
    cleanup()

    useCreateStore.setState({ videoModelList: [LTX('ready')] } as never)
    await shown()
    expect(screen.getByText(/Hugging Face token in Settings, AI Backends/)).toBeTruthy()
    act(() => { screen.getByRole('button', { name: /Get Add Sound/ }).click() })
    expect(installVideoModel).toHaveBeenCalledWith('ltx-2.3-foley', undefined)
    expect(useCreateStore.getState().soundAddReady).toBe(false)
  })

  it('with everything on disk it asks for the clip and is ready', async () => {
    host.foley = true
    useCreateStore.setState({ soundWay: 'video', videoModelList: [LTX('ready')] } as never)
    await shown()
    expect(screen.getByLabelText('Clip that gets sound')).toBeTruthy()
    expect(screen.getByText(/The picture stays as it is/)).toBeTruthy()
    expect(useCreateStore.getState().soundAddReady).toBe(true)
  })
})

describe('the prompt field of the Sound tab', () => {
  it('carries no lane hint of another tab', () => {
    // Test app 27.11.: Add Sound showed Cutout's "remove the background".
    const composer = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'Composer.tsx'), 'utf8')
    expect(composer).toMatch(/const showNoPromptHint = intent !== 'sound' && shouldShowLaneHint\(/)
  })
})
