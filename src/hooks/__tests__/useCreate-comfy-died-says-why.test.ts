// @vitest-environment jsdom
/**
 * GH #368: ComfyUI died in the middle of a run (6 GB card, an edit with a
 * dropped picture), and the run ended on "ComfyUI stopped responding during
 * generation" with nothing started again. Now the run asks the backend how
 * ComfyUI ended (comfyui_after_crash, which also starts it again) and says
 * that in words. The rest of the batch is not started on its own.
 *
 * Same stand-ins as useCreate-a-missed-completion-does-not-hold-the-batches.
 *
 * Run: npx vitest run src/hooks/__tests__/useCreate-comfy-died-says-why.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook } from '@testing-library/react'

const seen = vi.hoisted(() => ({
  builds: [] as Record<string, unknown>[],
  lanes: [] as Record<string, unknown>[],
  submits: 0,
  freed: 0,
  onBuild: null as null | (() => void),
  historyGone: false,
  mode: 'hangs' as 'hangs' | 'healthy' | 'gone',
  calls: 0,
}))
/** The connection check. 'hangs': the first check answers, every later one
 *  without a limit of its own never comes back (the proxy's five minutes);
 *  one asked with a limit answers within it. 'gone': refused at once after
 *  the first. */
function probe(limitMs?: number): Promise<boolean> {
  seen.calls++
  if (seen.calls === 1 || seen.mode === 'healthy') return Promise.resolve(true)
  if (seen.mode === 'gone') return Promise.resolve(false)
  return limitMs ? Promise.resolve(true) : new Promise<boolean>(() => {})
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
  checkComfyConnection: vi.fn((limitMs?: number) => probe(limitMs)),
  listedLoras: vi.fn(async () => ['char_mira_zimage.safetensors', 'film_grain.safetensors']),
  uploadMediaFile: vi.fn(async (_b: Blob, name: string) => `up_${name}`),
  freeMemory: vi.fn(async () => { seen.freed++ }),
  submitWorkflow: vi.fn(async () => `p${++seen.submits}`),
  getHistory: vi.fn(async (id: string) => seen.historyGone ? null : ({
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
const afterCrash = vi.hoisted(() => ({ asked: 0, answer: null as unknown, onAsk: null as null | (() => void) }))
vi.mock('../../api/backend', async (orig) => {
  const real = (await orig()) as Record<string, unknown> & { backendCall: (...a: unknown[]) => Promise<unknown> }
  return {
    ...real,
    backendCall: vi.fn(async (cmd: string, ...rest: unknown[]) => {
      if (cmd === 'comfyui_after_crash') {
        afterCrash.asked++
        afterCrash.onAsk?.()
        return afterCrash.answer
      }
      return real.backendCall(cmd, ...rest)
    }),
  }
})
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

const QWEN = 'qwen_image_2512_fp8_e4m3fn.safetensors'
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
  useCreateStore.getState().setBatchSize(3)
  useCreateStore.getState().setBatchPacket(2)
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
  seen.historyGone = false
  seen.onBuild = null
  afterCrash.onAsk = null
  seen.mode = 'healthy'
  videoRuns.clear()
})
afterEach(() => { vi.useRealTimers() })

describe('GH #368: a ComfyUI that died during the run is named, not just "stopped responding"', () => {
  it('out of graphics memory: the run ends with what happened and that LU starts it again', async () => {
    seen.mode = 'gone'
    seen.historyGone = true
    afterCrash.asked = 0
    afterCrash.answer = { state: 'exited', exit: { kind: 'graphicsMemory', code: '1', line: 'torch.OutOfMemoryError: CUDA out of memory.' }, restarted: true, limited: false }
    arrange()
    expect(await createFor(120_000)).toBe(true)
    expect(afterCrash.asked).toBe(1)
    expect(seen.builds.map((b) => b.batchSize)).toEqual([2])
    const err = useCreateStore.getState().error ?? ''
    expect(err).toMatch(/^Generation failed: ComfyUI ran out of graphics memory and closed\. LU is starting it again\./)
    expect(err).toContain('GGUF or fp8')
  })

  it('safer memory settings: the same run goes out again by itself and its pictures arrive', async () => {
    seen.mode = 'gone'
    seen.historyGone = true
    afterCrash.asked = 0
    afterCrash.answer = { state: 'exited', exit: { kind: 'crash', code: '0xC0000409', careful: true }, restarted: true, limited: false }
    arrange()
    // The backend starts it with the new settings, and it survives.
    afterCrash.onAsk = () => { seen.mode = 'healthy'; seen.historyGone = false }
    expect(await createFor(300_000)).toBe(true)
    expect(afterCrash.asked).toBe(1)
    expect(seen.builds.map((b) => b.batchSize)).toEqual([2, 2, 1])
    expect(seen.builds[1].seed).toBe(seen.builds[0].seed)
    expect(useCreateStore.getState().error).toBeNull()
    expect(useCreateStore.getState().gallery.length).toBeGreaterThan(0)
  })

  it('a run that takes every ComfyUI down is sent three times and then ends', async () => {
    seen.historyGone = true
    afterCrash.asked = 0
    afterCrash.answer = { state: 'exited', exit: { kind: 'crash', code: '0xC0000005', careful: true }, restarted: true, limited: false }
    arrange()
    // Up again after every crash, gone in every run.
    seen.onBuild = () => { seen.mode = 'gone' }
    afterCrash.onAsk = () => { seen.mode = 'healthy' }
    expect(await createFor(600_000)).toBe(true)
    expect(afterCrash.asked).toBe(3)
    expect(useCreateStore.getState().error).toMatch(/ComfyUI crashed/)
  })

  it('NEGATIVE CONTROL: no end of our own ComfyUI keeps the old sentence', async () => {
    seen.mode = 'gone'
    seen.historyGone = true
    afterCrash.answer = { state: 'unknown' }
    arrange()
    expect(await createFor(120_000)).toBe(true)
    expect(useCreateStore.getState().error).toMatch(/ComfyUI stopped responding/)
  })
})
