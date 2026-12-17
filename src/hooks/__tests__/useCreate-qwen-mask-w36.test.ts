// @vitest-environment jsdom
/**
 * W36: a masked Qwen-Image 2.1 edit on ComfyUI through the real generate
 * path of useCreate up to the builder. The builder scales source and mask to
 * the canvas it is handed, so "Like the picture" hands it the source's shape
 * at the fields' pixels; an empty prompt asks the model, which follows an
 * instruction, to remove what was painted. The graph itself is
 * api/__tests__/qwen-image-21-mask-w36.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'

type Built = { prompt: string; inputImage?: string; denoise?: number; editStrength?: number; editShape?: string; width?: number; height?: number; maskImage?: string }
const seen = vi.hoisted(() => ({
  order: [] as string[],
  built: [] as Built[],
  enhancer: [] as { file: string; mode: string }[],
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
  submitWorkflow: vi.fn(async () => { seen.order.push('submit-picture'); throw new Error('stop here') }),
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
  buildDynamicWorkflow: vi.fn(async (params: Built) => {
    seen.order.push('build-picture')
    seen.built.push({ prompt: params.prompt, inputImage: params.inputImage, editShape: params.editShape, width: params.width, height: params.height, maskImage: params.maskImage })
    return { '1': { class_type: 'SaveImage', inputs: {} } }
  }),
}))
vi.mock('../../api/qwen-enhancer', () => ({
  buildQwenEnhancerWorkflow: vi.fn(async (req: { file: string; mode: string }) => {
    seen.order.push('build-enhancer')
    seen.enhancer.push({ file: req.file, mode: req.mode })
    return { '4': { class_type: 'TextGenerate', inputs: {} } }
  }),
  runQwenEnhancer: vi.fn(async () => ({ status: 'improved', prompt: 'A long rewritten prompt from the enhancer.' })),
}))

import { useCreate } from '../useCreate'
import { REMOVE_PROMPT_MAC } from '../../lib/local-edit-mask'
import { useCreateStore } from '../../stores/createStore'
import { classifyModel } from '../../api/comfyui'
import { QWEN21_OFFICIAL_MODEL } from '../../api/__tests__/qwen21-weights'

const image = (filename: string) => ({ filename, url: `blob:${filename}`, width: 800, height: 1200 })

function setup(model: string) {
  seen.order.length = 0
  seen.built.length = 0
  useCreateStore.setState({
    backend: 'local', isGenerating: false, error: null, gallery: [], promptHistory: [],
    improvePrompt: false, cloudOp: null, utilityOp: null, removebg: false, source: null, mask: null, references: [],
    selectedLoras: [], hiresFixEnabled: false, transparentBackground: false, seed: 42,
    imageModel: model, imageModelList: [{ name: model, type: classifyModel(model) }],
    denoise: 0.7, editStrength: 1, width: 1600, height: 1600, qwenEditShape: 'source',
  } as never)
  const s = useCreateStore.getState()
  s.setIntent('edit')
  s.setPrompt('make the jacket red')
  useCreateStore.setState({ source: image('jacket.png') } as never)
}

async function run() {
  const { result } = renderHook(() => useCreate())
  await result.current.generate()
}


const MASK = { filename: 'mask.png', url: 'blob:mask.png', width: 800, height: 1200 }


describe('W36: a masked Qwen-Image 2.1 edit reaches the builder', () => {
  beforeEach(() => {
    setup(QWEN21_OFFICIAL_MODEL)
    useCreateStore.setState({ mask: MASK, width: 1024, height: 1024 } as never)
  })

  it('with its mask, on a canvas in the shape of the picture', async () => {
    await run()
    expect(seen.built).toHaveLength(1)
    expect(seen.built[0]).toMatchObject({ maskImage: 'mask.png', editShape: 'canvas', width: 832, height: 1248, prompt: 'make the jacket red' })
  })

  it('an empty prompt removes what was painted, said as an instruction', async () => {
    useCreateStore.getState().setPrompt('')
    await run()
    expect(seen.built[0]).toMatchObject({ maskImage: 'mask.png', prompt: REMOVE_PROMPT_MAC })
  })

  it('"Custom size" keeps the fields', async () => {
    useCreateStore.getState().setQwenEditShape('canvas')
    await run()
    expect(seen.built[0]).toMatchObject({ maskImage: 'mask.png', editShape: 'canvas', width: 1024, height: 1024 })
  })

  it('COUNTER-CHECK: without a mask "Like the picture" is as before', async () => {
    useCreateStore.setState({ mask: null } as never)
    await run()
    expect(seen.built[0]).toMatchObject({ maskImage: undefined, editShape: undefined, width: 1024, height: 1024 })
  })
})
