// @vitest-environment jsdom
/**
 * One picture twice in the gallery (Discord #bug-reports, 28.12.2026): one
 * file on disk, two entries, now and then. Two readers of ComfyUI's history
 * could both file the same finished run:
 *
 *   with the socket     the look every 10 s was still waiting for its answer
 *                       when the "done" event arrived and filed the run too;
 *   without the socket  the look every second did not wait for the one before,
 *                       so a slow answer let two of them file the run.
 *
 * Forced here. The entries are counted where the hook hands them over, so the
 * store's own check cannot hide a second one.
 *
 * Run: npx vitest run src/hooks/__tests__/useCreate-one-picture-one-entry.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

type Listener = (e: { type: string; data: Record<string, unknown> }) => void
const comfy = vi.hoisted(() => ({
  submits: 0, asked: 0, socket: true, files: 1, doneAt: 0,
  /** How long an answer of /history takes, ms. */
  answerMs: 0,
  listeners: new Set<(e: { type: string; data: Record<string, unknown> }) => void>(),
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
  isPromptQueued: vi.fn(async () => true),
  promptQueueState: vi.fn(async () => 'queued'),
  listedLoras: vi.fn(async () => []),
  freeMemory: vi.fn(async () => {}),
  abandonPrompt: vi.fn(async () => {}),
  submitWorkflow: vi.fn(async () => `p${++comfy.submits}`),
  getHistory: vi.fn(async (id: string) => {
    comfy.asked++
    await new Promise((r) => setTimeout(r, comfy.answerMs))
    if (Date.now() < comfy.doneAt) return null
    return {
      status: { status_str: 'success', completed: true },
      outputs: { '9': { images: Array.from({ length: comfy.files }, (_, i) => ({ filename: `img_${id}_${i}.png`, subfolder: '', type: 'output' })) } },
    }
  }),
}))
vi.mock('../../api/comfyui-ws', () => ({
  CLIENT_ID: 'lu-test',
  comfyWS: {
    connect: vi.fn(async () => { if (!comfy.socket) throw new Error('no socket') }),
    mark: () => 0,
    onPreview: () => () => {},
    on: (l: Listener) => { comfy.listeners.add(l); return () => { comfy.listeners.delete(l) } },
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
  buildDynamicWorkflow: vi.fn(async () => ({ '1': { class_type: 'SaveImage', inputs: {} } })),
}))

import { useCreate } from '../useCreate'
import { useCreateStore } from '../../stores/createStore'
import { classifyModel } from '../../api/comfyui'

const QWEN = 'qwen_image_2512_fp8_e4m3fn.safetensors'
const listed = (...names: string[]) => names.map((name) => ({ name, type: classifyModel(name) }))

function arrange(batch: number) {
  useCreateStore.setState({
    backend: 'local', isGenerating: false, error: null, gallery: [], promptHistory: [], fixupPrompt: null,
    improvePrompt: false, cloudOp: null, utilityOp: null, removebg: false, source: null, mask: null, references: [],
    hiresFixEnabled: false, transparentBackground: false, seed: 7, batchSources: [], videoShots: [],
    imageModel: QWEN, imageModelType: classifyModel(QWEN), imageModelList: listed(QWEN),
    videoModelList: [], lipsyncModelList: [], motionModelList: [], localOpModel: '',
    selectedLoras: [], loraStrengths: {}, selectedCharacter: null,
  } as never)
  useCreateStore.getState().setIntent('image')
  useCreateStore.getState().setBatchSize(batch)
  useCreateStore.getState().setBatchPacket(batch)
  useCreateStore.getState().setPrompt('a lighthouse at dusk')
}

const say = (type: string) => { for (const l of [...comfy.listeners]) l({ type, data: { prompt_id: `p${comfy.submits}` } }) }
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
let filed: string[] = []

function start(batch = 1) {
  arrange(batch)
  const add = useCreateStore.getState().addToGallery
  filed = []
  useCreateStore.setState({ addToGallery: (g) => { filed.push(g.filename); add(g) } })
  const { result } = renderHook(() => useCreate())
  const run = { ended: false, cancel: () => result.current.cancel() }
  void result.current.generate().then(() => { run.ended = true })
  return run
}
const real = useCreateStore.getState().addToGallery

beforeEach(() => {
  vi.useFakeTimers()
  Object.assign(comfy, { submits: 0, asked: 0, socket: true, files: 1, doneAt: 0, answerMs: 0 })
  comfy.listeners.clear()
})
afterEach(() => { useCreateStore.setState({ addToGallery: real }); vi.useRealTimers() })

describe('one finished picture is filed once', () => {
  for (const files of [1, 8]) {
    it(`the done event comes while the look every 10 s is under way (${files} in the batch)`, async () => {
      comfy.answerMs = 800
      comfy.files = files
      const run = start(files)
      await pass(1)
      while (comfy.asked === 0) await pass(100)
      // The look is waiting for its answer, now ComfyUI says it is done.
      await pass(300)
      say('execution_success')
      await pass(5000)
      expect(run.ended).toBe(true)
      expect(comfy.asked).toBe(2)
      expect(filed).toHaveLength(files)
      expect(new Set(filed).size).toBe(files)
      expect(useCreateStore.getState().gallery).toHaveLength(files)
      expect(useCreateStore.getState().progress).toBe(0)
    })
  }

  it('without the socket, answers slower than the look every second', async () => {
    comfy.socket = false
    comfy.answerMs = 2500
    const run = start()
    await pass(12_000)
    expect(run.ended).toBe(true)
    expect(filed).toEqual(['img_p1_0.png'])
  })

  it('without the socket, a normal run still ends and is filed', async () => {
    comfy.socket = false
    comfy.answerMs = 50
    comfy.doneAt = Date.now() + 5000
    const run = start()
    await pass(8000)
    expect(run.ended).toBe(true)
    expect(filed).toEqual(['img_p1_0.png'])
  })

  it('Cancel while the look is under way: nothing is filed afterwards', async () => {
    comfy.answerMs = 3000
    const run = start()
    await pass(1)
    while (comfy.asked === 0) await pass(100)
    void run.cancel()
    await pass(6000)
    expect(run.ended).toBe(true)
    expect(filed).toEqual([])
    expect(useCreateStore.getState().isGenerating).toBe(false)
  })

  it('a missed done event is still found by the look every 10 s, once', async () => {
    comfy.answerMs = 800
    const run = start()
    await pass(15_000)
    expect(run.ended).toBe(true)
    expect(filed).toEqual(['img_p1_0.png'])
  })
})
