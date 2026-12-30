// @vitest-environment jsdom
// GitHub #453: Motion with Wan 2.2 Animate runs the graph with the fitted
// character picture. Driven through the real generate path.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import type { ComfyApiGraph } from '../../types/comfy-graph'

const seen = vi.hoisted(() => ({ submitted: null as ComfyApiGraph | null }))

// jsdom never loads a video, so the length of the clip stays unread.
vi.mock('../../components/create/experimental/useStudioPrice', async (orig) => ({
  ...(await orig<typeof import('../../components/create/experimental/useStudioPrice')>()),
  mediaSeconds: async () => undefined,
}))

vi.mock('../../api/mlx-image', () => ({
  isMlxImageHost: () => false,
  isMlxImageModel: () => false,
  mlxStatus: vi.fn(async () => ({ installed: false })),
  listMlxImageModels: vi.fn(async () => []),
  buildMlxImageModels: vi.fn(() => []),
  mergeImageModels: vi.fn((a: unknown[]) => a),
  mlxModelIdFor: vi.fn(() => ''),
  generateMlxImageDataUrl: vi.fn(),
}))
vi.mock('../../api/comfyui', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  checkComfyConnection: vi.fn(async () => true),
  uploadMediaFile: vi.fn(async (_blob: Blob, name: string) => name),
  submitWorkflow: vi.fn(async (wf: ComfyApiGraph) => { seen.submitted = wf; throw new Error('stop here') }),
}))
vi.mock('../../api/comfyui-ws', () => ({
  CLIENT_ID: 'lu-test',
  comfyWS: { connect: vi.fn(async () => { throw new Error('no socket') }), mark: () => 0, onPreview: () => () => {} },
}))
vi.mock('../../api/vram-handoff', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  evictChatBackendsForRender: vi.fn(async () => null),
  restoreChatBackendsAfterRender: vi.fn(),
}))
vi.mock('../../api/dynamic-workflow', async (orig) => {
  const actual = (await orig()) as typeof import('../../api/dynamic-workflow')
  return {
    ...actual,
    buildLocalOpWorkflow: vi.fn(async () => ({ '1': { class_type: 'LUsOwnMotionGraph', inputs: {} } })),
  }
})

const fit = vi.hoisted(() => vi.fn())
vi.mock('../../api/motion-fit', () => ({ fitMotionPicture: fit }))

import { useCreate } from '../useCreate'
import { useCreateStore } from '../../stores/createStore'
import { useWorkflowStore } from '../../stores/workflowStore'

const VACE = 'wan2.1_vace_1.3B_fp16.safetensors'
const MOTION = 'Wan2.2-Animate-14B-Q4_K_M.gguf'
const picture = { filename: 'me.png', url: 'blob:me', width: 832, height: 480 }
const clip = { blob: new Blob(['x']), name: 'flip.mp4', url: 'blob:flip' }

beforeEach(() => {
  seen.submitted = null
  fit.mockReset()
  fit.mockResolvedValue({ graph: { '1': { class_type: 'FittedGraph', inputs: {} } }, line: 'Your character was made smaller to match the person in the video.' })
  useWorkflowStore.setState({ installedWorkflows: [], modelTypeAssignments: {}, modelNameAssignments: {}, tags: [], workflowTags: {}, modelTags: {} } as never)
  useCreateStore.setState({
    backend: 'local', isGenerating: false, error: null, gallery: [], promptHistory: [], fixupPrompt: null, motionFit: true,
    improvePrompt: false, cloudOp: null, utilityOp: null, removebg: false, source: null, mask: null, references: [],
    selectedLoras: [], hiresFixEnabled: false, transparentBackground: false, seed: 42, batchSources: [],
    motionModelList: [{ name: MOTION, type: 'wananimate' }, { name: VACE, type: 'wanvace' }],
  } as never)
  useCreateStore.getState().setIntent('motion')
  useCreateStore.setState({ localOpModel: MOTION, source: picture, videoInput: clip } as never)
})

const run = async () => { const { result } = renderHook(() => useCreate()); await result.current.generate(); return result }

describe('Motion fits the character first', () => {
  it('the fitted graph goes out', async () => {
    await run()
    expect(fit).toHaveBeenCalledTimes(1)
    expect(fit.mock.calls[0][0]['1'].class_type).toBe('LUsOwnMotionGraph')
    expect(fit.mock.calls[0][2]).toMatchObject({ clientId: 'lu-test', signal: expect.any(AbortSignal) })
    expect(seen.submitted?.['1'].class_type).toBe('FittedGraph')
  })

  it('switched off, or with VACE, the graph goes out as built', async () => {
    useCreateStore.getState().setMotionFit(false)
    await run()
    useCreateStore.setState({ motionFit: true, localOpModel: VACE, isGenerating: false } as never)
    await run()
    expect(fit).not.toHaveBeenCalled()
    expect(seen.submitted?.['1'].class_type).toBe('LUsOwnMotionGraph')
  })

  it('Cancel while measuring sends no run', async () => {
    const hook: { current: { cancel: () => Promise<void> } | null } = { current: null }
    fit.mockImplementation(async (graph: ComfyApiGraph) => { await hook.current!.cancel(); return { graph, line: null } })
    const { result } = renderHook(() => useCreate())
    hook.current = result.current as never
    await result.current.generate()
    expect(fit).toHaveBeenCalled()
    expect(seen.submitted).toBeNull()
    expect(useCreateStore.getState().isGenerating).toBe(false)
  })
})
