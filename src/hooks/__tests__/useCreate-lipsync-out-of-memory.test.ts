// @vitest-environment jsdom
/**
 * GitHub #463: Lip sync that ran out of graphics memory showed torch's raw
 * CUDA line. Through the real generate path of useCreate: the user reads what
 * the run was and what to lower, and other errors stay as they are.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'

const seen = vi.hoisted(() => ({ lane: [] as Array<{ op: string; frames: number }>, fail: '', type: '' }))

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
  submitWorkflow: vi.fn(async () => 'p1'),
  getHistory: vi.fn(async () => ({
    status: { status_str: 'error', completed: false, messages: [['execution_error', { exception_message: seen.fail, exception_type: seen.type, node_type: 'KSampler' }]] },
  })),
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
vi.mock('../../api/dynamic-workflow', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  buildLocalOpWorkflow: vi.fn(async (p: { op: string; frames: number }) => {
    seen.lane.push({ op: p.op, frames: p.frames })
    return { '1': { class_type: 'SaveImage', inputs: {} } }
  }),
  checkVideoOutputCapability: vi.fn(async () => ({ mp4Capable: true, webpOnly: false, missingNodes: [] })),
}))

import { useCreate } from '../useCreate'
import { useCreateStore } from '../../stores/createStore'
import { classifyModel } from '../../api/comfyui'
import { comfyErrorHint } from '../../api/vram-handoff'

const LIPSYNC = 'Wan2.2-S2V-14B-Q4_K_M.gguf'
const MOTION = 'wan2.2_animate_14B_fp8_scaled.safetensors'

const picture = { filename: 'source.png', url: 'blob:source', width: 1024, height: 1024 }
const media = (name: string) => ({ blob: new Blob(['x']), name, url: `blob:${name}` })
const listed = (name: string) => [{ name, type: classifyModel(name) }]

beforeEach(() => {
  seen.lane.length = 0
  // jsdom never loads media: a voice of seven seconds.
  vi.stubGlobal('Audio', class {
    duration = 7
    onloadedmetadata: (() => void) | null = null
    set src(_value: string) { queueMicrotask(() => this.onloadedmetadata?.()) }
  })
  if (!URL.createObjectURL) URL.createObjectURL = () => 'blob:probe'
  if (!URL.revokeObjectURL) URL.revokeObjectURL = () => undefined
  useCreateStore.setState({
    backend: 'local', isGenerating: false, error: null, gallery: [], promptHistory: [], fixupPrompt: null,
    improvePrompt: false, cloudOp: null, utilityOp: null, removebg: false, source: null, mask: null, references: [],
    selectedLoras: [], seed: 42, batchSources: [], musicLyrics: '',
    lipsyncModelList: listed(LIPSYNC), motionModelList: listed(MOTION),
  } as never)
  useCreateStore.getState().setIntent('image')
})

async function run() {
  const { result } = renderHook(() => useCreate())
  await result.current.generate()
}

const OOM = 'CUDA out of memory. Tried to allocate 1.20 GiB.'

describe('Lip sync out of graphics memory', () => {
  it('says size, voice length and what helps, not the CUDA line', async () => {
    seen.fail = OOM
    seen.type = 'torch.OutOfMemoryError'
    useCreateStore.getState().setIntent('lipsync')
    useCreateStore.setState({ localOpModel: LIPSYNC, source: picture, audioInput: media('voice.wav'), width: 832, height: 480, fps: 16 } as never)
    await run()
    expect(seen.lane).toEqual([{ op: 'lipsync', frames: 113 }])
    expect(useCreateStore.getState().error).toBe(
      'Generation failed: the graphics card ran out of memory. This run was 832 x 480 with 7 seconds of voice. '
      + 'Try a smaller size (320p), a shorter voice or a smaller model file (Q3_K_M).')
  })

  it('COUNTER-CHECK: another error of the lane stays word for word', async () => {
    seen.fail = 'Value not in list'
    seen.type = 'ValueError'
    useCreateStore.getState().setIntent('lipsync')
    useCreateStore.setState({ localOpModel: LIPSYNC, source: picture, audioInput: media('voice.wav') } as never)
    await run()
    expect(useCreateStore.getState().error).toBe('Generation failed: Value not in list (KSampler)')
  })

  it('COUNTER-CHECK: Motion keeps its own hint', async () => {
    seen.fail = OOM
    seen.type = 'torch.OutOfMemoryError'
    useCreateStore.getState().setIntent('motion')
    useCreateStore.setState({ localOpModel: MOTION, source: picture, videoInput: media('dance.mp4') } as never)
    await run()
    expect(useCreateStore.getState().error).toBe(`Generation failed: ${OOM} (KSampler)\n\n${comfyErrorHint('KSampler', seen.type, OOM)}`)
  })
})
