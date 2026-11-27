// @vitest-environment jsdom
/**
 * A29 (Discord general, 21.11.2026, five reports from two users): Qwen-Image
 * 2.1 at a high resolution or with a reference sat on "ComfyUI is busy and
 * does not answer yet", while the card was never full.
 *
 * Cause: the check during a run asked ComfyUI's /system_stats. That handler
 * reads the CUDA allocator (torch.cuda.memory_stats, mem_get_info, ComfyUI
 * 0.44 comfy/model_management.py get_free_memory) on the server's one event
 * loop. While a large run holds the allocator, the answer waits, the check
 * runs out after 15 s, and the line said busy although ComfyUI was working.
 * Every 10 s that check also held the loop that sends the progress.
 *
 * Now the check during a run asks /prompt (the queue count, plain Python,
 * no graphics card). A ComfyUI that does not answer that either is still
 * said on the line, and one that is gone still ends the run.
 *
 * Run: npx vitest run src/hooks/__tests__/useCreate-busy-probe-skips-the-gpu-a29.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook } from '@testing-library/react'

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
    on: () => () => {},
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

/** Runs Create on fake time, at most `ms`; true when it ended. */
async function createFor(ms: number): Promise<boolean> {
  const { result } = renderHook(() => useCreate())
  let ended = false
  void result.current.generate().then(() => { ended = true })
  for (let t = 0; t < ms && !ended; t += 1000) await vi.advanceTimersByTimeAsync(1000)
  return ended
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

/** Every progress line the run showed. */
function watchLines(): string[] {
  const lines: string[] = []
  useCreateStore.subscribe((s) => { if (s.progressText && lines[lines.length - 1] !== s.progressText) lines.push(s.progressText) })
  return lines
}

describe('A29: a large run is not called busy while ComfyUI works', () => {
  it('the graphics card holds /system_stats: no busy line, and the run ends with its picture (red before the fix)', async () => {
    seen.mode = 'gpu-held'
    arrange()
    const lines = watchLines()
    expect(await createFor(150_000)).toBe(true)
    expect(lines.filter((l) => /busy|has not answered/.test(l))).toEqual([])
    expect(useCreateStore.getState().gallery).toHaveLength(1)
    expect(useCreateStore.getState().error).toBeNull()
  })

  it('the check during the run asks the queue, not the graphics card', async () => {
    seen.mode = 'gpu-held'
    arrange()
    await createFor(150_000)
    // The first call is the check before the run (ensureComfyForRender).
    expect(seen.probes.slice(1).length).toBeGreaterThan(0)
    expect(seen.probes.slice(1).every((p) => p === 'queue')).toBe(true)
  })

  it('COUNTER-CHECK: a ComfyUI that answers nothing is still said on the line', async () => {
    seen.mode = 'hung'
    arrange()
    const lines = watchLines()
    await createFor(60_000)
    expect(lines.some((l) => l.startsWith('ComfyUI is busy and does not answer yet'))).toBe(true)
  })
})
