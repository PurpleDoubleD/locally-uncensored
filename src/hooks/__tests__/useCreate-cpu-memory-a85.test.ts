// @vitest-environment jsdom
/**
 * A85 (GitHub #276, 28.11.2026): every local picture ended in torch's CPU
 * allocator line, "Generation failed: [enforce fail at alloc_cpu.cpp:117]
 * data. DefaultCPUAllocator: not enough memory ... (CheckpointLoaderSimple)".
 * Create now plans the run on the processor before it starts, hands the chat
 * model's memory over when the model does not fit, and says in words what
 * happened when it fails anyway.
 *
 * Run: npx vitest run src/hooks/__tests__/useCreate-cpu-memory-a85.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook } from '@testing-library/react'

const ws = vi.hoisted(() => ({ listener: null as null | ((e: unknown) => void) }))
const seen = vi.hoisted(() => ({
  builds: [] as Record<string, unknown>[],
  lanes: [] as Record<string, unknown>[],
  submits: 0,
  freed: 0,
  onBuild: null as null | (() => void),
  probes: [] as (string | undefined)[],
  runningUntil: 0,
  calls: 0,
  onCpu: true,
  fit: 'too-big' as 'fits' | 'tight' | 'too-big',
  evictOpts: [] as unknown[],
}))
function probe(): Promise<boolean> { seen.calls++; return Promise.resolve(true) }
// The reporter's machine is a Windows one.
vi.mock('../../api/backend', async (orig) => ({ ...((await orig()) as Record<string, unknown>), isWindows: () => true }))
vi.mock('../../api/comfy-cpu-plan', () => ({
  comfyCpuFacts: vi.fn(async () => ({ onCpu: seen.onCpu, reportedByComfy: seen.onCpu, ram: { totalBytes: 32 * 1024 ** 3, freeBytes: 20 * 1024 ** 3 } })),
  planCpuRun: vi.fn(async (model: { name: string } | undefined) => seen.onCpu && model ? ({
    model: model.name, needBytes: 55 * 1024 ** 3, ram: { totalBytes: 32 * 1024 ** 3, freeBytes: 20 * 1024 ** 3 },
    fit: seen.fit, smaller: 'sd_xl_base_1.0 (6.5 GB)', isWindows: true,
  }) : null),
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
  checkComfyConnection: vi.fn(() => probe()),
  listedLoras: vi.fn(async () => ['char_mira_zimage.safetensors', 'film_grain.safetensors']),
  uploadMediaFile: vi.fn(async (_b: Blob, name: string) => `up_${name}`),
  freeMemory: vi.fn(async () => { seen.freed++ }),
  submitWorkflow: vi.fn(async () => `p${++seen.submits}`),
  // Still running until `runningUntil`, then done.
  getHistory: vi.fn(async (id: string) => Date.now() < seen.runningUntil ? null : ({
    status: { status_str: 'success', completed: true },
    outputs: { '9': { images: [{ filename: isVideoRun(id) ? `clip_${id}.mp4` : `img_${id}.png`, subfolder: '', type: 'output' }] } },
  })),
}))
// A run's file is a clip when its build was a video one.
const videoRuns = vi.hoisted(() => new Set<string>())
function isVideoRun(id: string) { return videoRuns.has(id) }
vi.mock('../../api/comfyui-ws', () => ({
  CLIENT_ID: 'lu-test',
  comfyWS: {
    connect: vi.fn(async () => {}),
    mark: () => 0,
    onPreview: () => () => {},
    // W32 follow-up: the completion event never arrives (missed).
    on: (fn: (e: unknown) => void) => { ws.listener = fn; return () => { ws.listener = null } },
  },
}))
vi.mock('../../api/vram-handoff', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  evictChatBackendsForRender: vi.fn(async (_p: unknown, opts: unknown) => { seen.evictOpts.push(opts); return null }),
  restoreChatBackendsAfterRender: vi.fn(),
}))
vi.mock('../../api/dynamic-workflow', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  checkVideoOutputCapability: vi.fn(async () => ({ webpOnly: false, mp4Capable: true })),
  buildDynamicWorkflow: vi.fn(async (params: Record<string, unknown>) => {
    seen.builds.push(params)
    seen.onBuild?.()
    if (typeof params.frames === 'number') videoRuns.add(`p${seen.submits + 1}`)
    return { '1': { class_type: 'SaveImage', inputs: {} } }
  }),
  buildLocalOpWorkflow: vi.fn(async (params: Record<string, unknown>) => {
    seen.lanes.push(params)
    videoRuns.add(`p${seen.submits + 1}`)
    return { '1': { class_type: 'SaveImage', inputs: {} } }
  }),
}))
vi.mock('../../components/create/experimental/galleryUrl', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  fetchGalleryItemBlob: vi.fn(async () => new Blob(['png'], { type: 'image/png' })),
}))
vi.mock('../../components/create/experimental/loadImage', () => ({
  loadImageRef: vi.fn(async () => ({ filename: 'char-start.png', url: 'blob:start', width: 1024, height: 576 })),
}))

import { useCreate } from '../useCreate'
import { useCreateStore } from '../../stores/createStore'
import { classifyModel } from '../../api/comfyui'

const FLUX = 'flux1-dev.safetensors'
const listed = (...names: string[]) => names.map((name) => ({ name, type: classifyModel(name), source: 'checkpoint' }))
const REPORTED = '[enforce fail at alloc_cpu.cpp:117] data. DefaultCPUAllocator: not enough memory: you tried to allocate 3276800 bytes.'

function arrange() {
  useCreateStore.setState({
    backend: 'local', isGenerating: false, error: null, gallery: [], promptHistory: [], fixupPrompt: null,
    improvePrompt: false, cloudOp: null, utilityOp: null, removebg: false, source: null, mask: null, references: [],
    hiresFixEnabled: false, transparentBackground: false, seed: 7, batchSources: [], videoShots: [],
    imageModel: FLUX, imageModelType: classifyModel(FLUX), imageModelList: listed(FLUX),
    videoModelList: [], lipsyncModelList: [], motionModelList: [], localOpModel: '',
    selectedLoras: [], loraStrengths: {}, selectedCharacter: null,
  } as never)
  useCreateStore.getState().setIntent('image')
  useCreateStore.getState().setBatchSize(1)
  useCreateStore.getState().setPrompt('a lighthouse at dusk')
}

async function failWith(exception_message: string, node_type: string) {
  arrange()
  const { result } = renderHook(() => useCreate())
  const done = result.current.generate()
  await vi.advanceTimersByTimeAsync(3_000)
  ws.listener?.({ type: 'execution_error', data: { prompt_id: 'p1', exception_message, node_type, exception_type: 'RuntimeError' } })
  await vi.advanceTimersByTimeAsync(1_000)
  await done
  return useCreateStore.getState().error ?? ''
}

beforeEach(() => {
  vi.useFakeTimers()
  seen.builds.length = 0
  seen.submits = 0
  seen.calls = 0
  seen.evictOpts.length = 0
  seen.runningUntil = Date.now() + 600_000
  seen.onCpu = true
  seen.fit = 'too-big'
})
afterEach(() => { vi.useRealTimers() })

describe('A85: a CPU run that runs out of memory', () => {
  it('the reporter\'s line becomes words: processor, loading, need, a smaller model with size, a card, the page file (red before the fix)', async () => {
    const error = await failWith(REPORTED, 'CheckpointLoaderSimple')
    expect(error).toBe('Generation failed: ComfyUI runs this model on the processor, and the computer ran out of memory while it loaded the model. This model needs about 55 GB there, the computer has 32 GB. Pick sd_xl_base_1.0 (6.5 GB), or render on a graphics card. Letting Windows manage the page file also helps.')
    expect(error).not.toMatch(/alloc_cpu|DefaultCPUAllocator|enforce fail|bytes/)
  })
  it('a model that does not fit frees the chat model first, through the one hand-off', async () => {
    await failWith(REPORTED, 'CheckpointLoaderSimple')
    expect(seen.evictOpts).toEqual([{ cpuRamShort: true }])
  })
  it('COUNTER-CHECK: a model that fits keeps the chat model where it is', async () => {
    seen.fit = 'fits'
    await failWith('boom', 'KSampler')
    expect(seen.evictOpts).toEqual([{ cpuRamShort: false }])
  })
  it('COUNTER-CHECK: any other ComfyUI error is shown as before', async () => {
    const error = await failWith('mat1 and mat2 shapes cannot be multiplied (77x768 and 2048x320)', 'KSampler')
    expect(error).toBe('Generation failed: mat1 and mat2 shapes cannot be multiplied (77x768 and 2048x320) (KSampler)')
  })
  it('on a card, the same line says system memory and does not claim the processor', async () => {
    seen.onCpu = false
    const error = await failWith(REPORTED, 'CheckpointLoaderSimple')
    expect(error).toBe('Generation failed: The computer ran out of system memory while it loaded the model. Pick a smaller model. Letting Windows manage the page file also helps.')
  })
})
