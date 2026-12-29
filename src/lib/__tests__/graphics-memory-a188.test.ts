/**
 * A188 (Discord, 27.12.2026, RTX 5060 with 8 GB): an answer stopped with
 * "decode() failed: vk::Device::allocateMemory: ErrorOutOfDeviceMemory" and
 * the chat showed that line as it came.
 *
 * Run: npx vitest run src/lib/__tests__/graphics-memory-a188.test.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ managed: true, mac: false, swap: vi.fn(async () => undefined), status: null as Record<string, unknown> | null }))
vi.mock('../../stores/providerStore', () => ({
  useProviderStore: { getState: () => ({ providers: { openai: { enabled: true, managed: h.managed, baseUrl: 'http://127.0.0.1:8127/v1' } } }) },
}))
vi.mock('../device-kind', async (o) => ({ ...(await o<typeof import('../device-kind')>()), isMacOS: () => h.mac, isMobile: () => false }))
vi.mock('../../api/engine', () => ({ bundledEngineStatus: async () => h.status, swapBundledModel: h.swap }))

import { GRAPHICS_MEMORY_SENTENCE, explainGraphicsMemory, isGraphicsMemoryError } from '../graphics-memory'
import { explainSendRefusal } from '../template-refusal'
import { classifyRunError, viewAnswer } from '../message-error'
import { ProviderError } from '../../api/providers/types'
import { moreRoomFor, restartWithMoreRoom } from '../../api/more-room'
import { isFitAction, tuningAfter } from '../engine-fit'
import { useSettingsStore } from '../../stores/settingsStore'

const REPORTED = 'decode() failed: vk::Device::allocateMemory: ErrorOutOfDeviceMemory'
const failed = (text: string) => new ProviderError(text, 'openai', 'network', 500)
const MODEL = 'openai::qwen3.5-9b-abliterated'

beforeEach(() => {
  h.managed = true
  h.mac = false
  h.swap.mockClear()
  h.status = { running: true, model_path: '/models/qwen3.5-9b-abliterated.gguf', ctx: 16384, ctxRequested: 16384 }
})

describe('the message is recognised', () => {
  it.each([
    REPORTED,
    'ggml_vulkan: Device memory allocation of size 1073741824 failed. VK_ERROR_OUT_OF_DEVICE_MEMORY',
    'CUDA error: out of memory',
    'CUDA out of memory. Tried to allocate 2.00 GiB',
    'ROCm error: out of memory',
    'alloc_tensor_range: failed to allocate Vulkan0 buffer of size 734003200',
  ])('%s', (text) => {
    expect(isGraphicsMemoryError(failed(text))).toBe(true)
  })

  it.each([
    'out of memory',
    'vk::Device::allocateMemory: ErrorOutOfHostMemory',
    'decode() failed: vk::Queue::submit: ErrorDeviceLost',
    'request (33005 tokens) exceeds the available context size (32768 tokens)',
    'Compute error.',
  ])('NEGATIVE CONTROL: %s', (text) => {
    expect(isGraphicsMemoryError(failed(text))).toBe(false)
  })

  it('a start that failed keeps the words of the app', () => {
    expect(isGraphicsMemoryError(`The LU Engine did not start.\n\n${REPORTED}`)).toBe(false)
  })
})

describe('what the person reads', () => {
  it('a sentence, with the raw line under it for support', () => {
    const said = explainSendRefusal(failed(REPORTED))
    expect(said).toBe(`${GRAPHICS_MEMORY_SENTENCE}\n\nDetails:\n${REPORTED}`)
    expect(explainGraphicsMemory(failed('Compute error.'))).toBeNull()
  })

  it('the field says it too, and the part of the answer that came stays the answer', () => {
    expect(classifyRunError(failed(REPORTED), { cloud: false })).toEqual({ kind: 'engine', detail: GRAPHICS_MEMORY_SENTENCE })
    const view = viewAnswer({ content: `Half an ans\n\n${GRAPHICS_MEMORY_SENTENCE}`, error: { kind: 'engine', detail: GRAPHICS_MEMORY_SENTENCE, at: 11, moreRoom: 'retry' } })
    expect(view.body).toBe('Half an ans')
  })
})

describe('the button', () => {
  it('is offered for the LU Engine on a card, and only for this failure', () => {
    expect(moreRoomFor(failed(REPORTED), MODEL, 'retry')).toEqual({ moreRoom: 'retry' })
    expect(moreRoomFor(failed('Compute error.'), MODEL, 'retry')).toEqual({})
    expect(moreRoomFor(failed(REPORTED), 'qwen3.5:9b', 'retry')).toEqual({})
    h.managed = false
    expect(moreRoomFor(failed(REPORTED), MODEL, 'retry')).toEqual({})
    h.managed = true
    h.mac = true
    expect(moreRoomFor(failed(REPORTED), MODEL, 'retry')).toEqual({})
  })

  it('starts the same model again with more room, keeps its context and changes no setting', async () => {
    const before = JSON.stringify(useSettingsStore.getState().settings)
    await restartWithMoreRoom(MODEL)
    expect(h.swap).toHaveBeenCalledTimes(1)
    const [path, tuning, opts] = h.swap.mock.calls[0] as unknown as [string, { ctx: number }, unknown]
    expect(path).toBe('/models/qwen3.5-9b-abliterated.gguf')
    expect(tuning.ctx).toBe(16384)
    expect(opts).toEqual({ moreRoom: true })
    expect(JSON.stringify(useSettingsStore.getState().settings)).toBe(before)
  })

  it('leaves an unloaded engine and another model alone', async () => {
    h.status = { running: false, model_path: null }
    await restartWithMoreRoom(MODEL)
    h.status = { running: true, model_path: '/models/gemma-4-12b.gguf' }
    await restartWithMoreRoom(MODEL)
    expect(h.swap).not.toHaveBeenCalled()
  })
})

describe('GPU layers back to Auto from the fit sentence', () => {
  it('is a button Rust may send, and sets only that', () => {
    const action = { label: 'GPU layers Auto', autoLayers: true }
    expect(isFitAction(action)).toBe(true)
    expect(isFitAction({ label: 'x', autoLayers: false })).toBe(false)
    const tuning = { ...useSettingsStore.getState().settings.builtinEngine, gpuLayers: 33 }
    expect(tuningAfter(tuning, action as never)).toEqual({ ...tuning, gpuLayers: -1 })
  })
})
