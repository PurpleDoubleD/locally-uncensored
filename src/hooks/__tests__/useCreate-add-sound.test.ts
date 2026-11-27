// @vitest-environment jsdom
/**
 * Add Sound (W67) on a Mac: the Sound tab's clip gets sound through LTX-2.3
 * and the Foley LoRA. A gallery clip goes by its path, a picked file is
 * staged first; the chat model is freed and comes back; Stop is no error.
 * The engine and the staging are mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const seen = vi.hoisted(() => ({ order: [] as string[], requests: [] as Record<string, unknown>[], outcome: 'ok' as 'ok' | 'fail' | 'cancel' }))
vi.mock('../../api/mlx-image', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  isMlxImageHost: () => true,
  mlxStatus: vi.fn(async () => ({ installed: false })),
  listMlxImageModels: vi.fn(async () => []),
  buildMlxImageModels: vi.fn(() => []),
}))
vi.mock('../../api/mlx-video', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  stageMotionVideo: vi.fn(async (blob: Blob) => { seen.order.push(`stage ${blob.size}`); return '/v/motion/abc.mp4' }),
  mlxVideoModelIdFor: vi.fn((name: string) => (name === 'MLX LTX-2.3 q4' ? 'ltx-2.3-q4' : null)),
}))
vi.mock('../../api/mlx-add-sound', async (orig) => {
  const real = (await orig()) as Record<string, unknown>
  return {
    ...real,
    runAddSound: vi.fn(async (request: Record<string, unknown>) => {
      seen.order.push('sound')
      seen.requests.push(request)
      if (seen.outcome === 'fail') throw new Error('out of memory')
      if (seen.outcome === 'cancel') throw new (real.AddSoundCancelled as new () => Error)()
      return { url: 'blob:clip', output: '/v/out.mp4', seed: 9, elapsedSec: 300 }
    }),
  }
})
vi.mock('../../api/vram-handoff', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  evictChatBackendsForRender: vi.fn(async () => { seen.order.push('evict'); return { ollamaModel: 'chat', lms: null, bundled: null } }),
  restoreChatBackendsAfterRender: vi.fn(async () => { seen.order.push('restore') }),
}))
vi.mock('../../api/comfyui', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  checkComfyConnection: vi.fn(async () => false),
}))

import { useCreate } from '../useCreate'
import { useCreateStore } from '../../stores/createStore'

const state = () => useCreateStore.getState()
const LTX = { name: 'MLX LTX-2.3 q4', type: 'ltx', source: 'checkpoint', mlxVideo: { motion: true, talking: 'ready' } }

beforeEach(() => {
  seen.order.length = 0
  seen.requests.length = 0
  seen.outcome = 'ok'
  useCreateStore.setState({
    backend: 'local', isGenerating: false, error: null, gallery: [], promptHistory: [], improvePrompt: false,
    videoModelList: [LTX], soundWay: 'video', soundAddReady: true, seed: 5,
    soundClip: { name: 'beach.mp4', path: '/v/beach.mp4' },
  } as never)
  state().setIntent('sound')
  state().setPrompt('waves on the shore')
})

describe('Add Sound', () => {
  it('a gallery clip goes by its path and the result lands in the gallery', async () => {
    const { result } = renderHook(() => useCreate())
    await act(async () => { await result.current.generate() })
    expect(seen.order).toEqual(['evict', 'sound', 'restore'])
    expect(seen.requests[0]).toEqual({ id: 'ltx-2.3-q4', video: '/v/beach.mp4', prompt: 'waves on the shore', seed: 5 })
    expect(state().error).toBeNull()
    expect(state().gallery[0]).toMatchObject({ type: 'video', localPath: '/v/out.mp4', dataUrl: 'blob:clip', intent: 'sound', seed: 9 })
  })

  it('a picked file is staged first', async () => {
    useCreateStore.setState({ soundClip: { name: 'mine.mp4', blob: new Blob([new Uint8Array(7)]) } } as never)
    const { result } = renderHook(() => useCreate())
    await act(async () => { await result.current.generate() })
    expect(seen.order).toEqual(['evict', 'stage 7', 'sound', 'restore'])
    expect(seen.requests[0].video).toBe('/v/motion/abc.mp4')
  })

  it('an empty field is fine: the picture decides', async () => {
    state().setPrompt('')
    const { result } = renderHook(() => useCreate())
    await act(async () => { await result.current.generate() })
    expect(seen.requests[0].prompt).toBe('')
  })

  it('says what failed, keeps nothing, gives the chat model back; Stop is no error', async () => {
    seen.outcome = 'fail'
    const { result } = renderHook(() => useCreate())
    await act(async () => { await result.current.generate() })
    expect(state().error).toBe('Add Sound failed: out of memory')
    expect(seen.order).toEqual(['evict', 'sound', 'restore'])
    seen.outcome = 'cancel'
    useCreateStore.setState({ error: null } as never)
    await act(async () => { await result.current.generate() })
    expect(state().error).toBeNull()
    expect(state().gallery).toHaveLength(0)
  })

  it('without a clip, or before the tab is ready, nothing starts', async () => {
    useCreateStore.setState({ soundClip: null } as never)
    const { result } = renderHook(() => useCreate())
    await act(async () => { await result.current.generate() })
    expect(state().error).toBe('Pick the clip that gets sound first.')
    useCreateStore.setState({ soundClip: { name: 'b', path: '/b.mp4' }, soundAddReady: false, error: null } as never)
    await act(async () => { await result.current.generate() })
    expect(state().error).toContain('not ready on this Mac yet')
    expect(seen.order).toEqual([])
  })
})
