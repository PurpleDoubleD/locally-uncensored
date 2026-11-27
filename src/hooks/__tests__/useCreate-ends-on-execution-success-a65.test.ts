// @vitest-environment jsdom
/**
 * A65 rest (Discord help-18, 23.11.2026): the video already stood in the
 * gallery while the app still showed the render running.
 *
 * Found on the way: the Create socket waited for "execution_complete", an
 * event ComfyUI does not send. ComfyUI says a prompt is done with
 * "execution_success" (ComfyUI 0.44 execution.py), so a finished run was
 * only noticed by the history poll every 10 s, and not at all while that
 * poll did not get through. The 3D lane (local-3d-comfy) already read both.
 *
 * Run: npx vitest run src/hooks/__tests__/useCreate-ends-on-execution-success-a65.test.ts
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
  mode: 'gpu-held' as 'gpu-held' | 'hung',
  probes: [] as (string | undefined)[],
  runningUntil: 0,
  calls: 0,
}))
/** The connection check. 'gpu-held': ComfyUI works on a large run, so
 *  /system_stats waits on the graphics card past every limit, while the
 *  queue answers at once. 'hung': nothing answers within the limit. */
function probe(limitMs?: number, what?: string): Promise<boolean> {
  seen.calls++
  seen.probes.push(what)
  if (seen.calls === 1) return Promise.resolve(true)
  if (seen.mode === 'gpu-held' && what === 'queue') return Promise.resolve(true)
  return new Promise<boolean>((resolve) => setTimeout(() => resolve(false), limitMs ?? 300_000))
}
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
  checkComfyConnection: vi.fn((limitMs?: number, what?: string) => probe(limitMs, what)),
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
  evictChatBackendsForRender: vi.fn(async () => null),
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

const QWEN = 'qwen_image_2.1_fp8_e4m3fn.safetensors'
const listed = (...names: string[]) => names.map((name) => ({ name, type: classifyModel(name) }))

function arrange() {
  useCreateStore.setState({
    backend: 'local', isGenerating: false, error: null, gallery: [], promptHistory: [], fixupPrompt: null,
    improvePrompt: false, cloudOp: null, utilityOp: null, removebg: false, source: null, mask: null, references: [],
    hiresFixEnabled: false, transparentBackground: false, seed: 7, batchSources: [], videoShots: [],
    imageModel: QWEN, imageModelType: classifyModel(QWEN), imageModelList: listed(QWEN),
    videoModelList: [], lipsyncModelList: [], motionModelList: [], localOpModel: '',
    selectedLoras: [], loraStrengths: {}, selectedCharacter: null,
  } as never)
  useCreateStore.getState().setIntent('image')
  useCreateStore.getState().setBatchSize(1)
  useCreateStore.getState().setPrompt('a lighthouse at dusk')
}

beforeEach(() => {
  vi.useFakeTimers()
  seen.builds.length = 0
  seen.submits = 0
  seen.calls = 0
  seen.probes.length = 0
  seen.runningUntil = Date.now() + 90_000
  seen.onBuild = null
  videoRuns.clear()
})
afterEach(() => { vi.useRealTimers() })

describe('A65: a finished ComfyUI run ends at once', () => {
  it('ComfyUI sends execution_success: the picture is in and the run over before the next history poll (red before the fix)', async () => {
    seen.mode = 'gpu-held'
    seen.runningUntil = Date.now() + 3_000
    arrange()
    const { result } = renderHook(() => useCreate())
    let ended = false
    void result.current.generate().then(() => { ended = true })
    await vi.advanceTimersByTimeAsync(3_000)
    // The submit gave the run the id p1.
    ws.listener?.({ type: 'execution_success', data: { prompt_id: 'p1' } })
    // The heartbeat polls the history every 10 s; this is before its first tick.
    await vi.advanceTimersByTimeAsync(2_000)
    expect(useCreateStore.getState().gallery).toHaveLength(1)
    expect(ended).toBe(true)
  })

  it('COUNTER-CHECK: the event of another prompt ends nothing', async () => {
    seen.mode = 'gpu-held'
    seen.runningUntil = Date.now() + 60_000
    arrange()
    const { result } = renderHook(() => useCreate())
    let ended = false
    void result.current.generate().then(() => { ended = true })
    await vi.advanceTimersByTimeAsync(3_000)
    ws.listener?.({ type: 'execution_success', data: { prompt_id: 'someone-else' } })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(useCreateStore.getState().gallery).toHaveLength(0)
    expect(ended).toBe(false)
  })
})
