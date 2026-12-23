/**
 * @vitest-environment jsdom
 *
 * B3 (3.1.9): LU loaded the chosen LU Engine chat model at every start. On
 * purple that held 8.3 GB of RAM with no chat open while David was playing.
 * The load stays the default; "Load the chat model at start" off leaves the
 * chat model out of the start, and the embeddings server still comes up.
 *
 * Harness as in lu-engine-resume-routing.test.ts: each case is a fresh app.
 *
 * Run: npx vitest run src/hooks/__tests__/load-chat-model-at-start-b3.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const bundledEngineStatus = vi.fn(async () => ({ running: false, healthy: false, port: 8127 }))
const bundledEmbedStatus = vi.fn(async () => ({ running: false, healthy: false, port: 8128 }))
const startBundledEmbed = vi.fn(async () => ({ ok: true }))
const activateBuiltinModel = vi.fn(async () => true)
let managedBuiltin = false

const CHAT = { name: 'Qwen2.5-0.5B-Instruct-Q8_0', path: '/m/Qwen2.5-0.5B-Instruct-Q8_0.gguf', size: 1, loaded: false }
const EMBED = { name: 'nomic-embed-text-v1.5.Q4_K_M', path: '/m/nomic-embed-text-v1.5.Q4_K_M.gguf', size: 1, loaded: false }

vi.mock('../../api/backend', () => ({
  isTauri: () => true,
  isMacOS: () => true,
  isWindows: () => false,
  isLinux: () => false,
  backendCall: vi.fn(async () => null),
}))
vi.mock('../../api/comfyui', () => ({
  getInstalledImageModels: vi.fn(async () => []),
  getInstalledVideoModels: vi.fn(async () => []),
  checkComfyConnection: vi.fn(async () => false),
  readModelDiskSizes: vi.fn(async () => new Map()),
}))
vi.mock('../../api/ollama', () => ({
  listModels: vi.fn(async () => []),
  pullModel: vi.fn(),
  pullModelTauri: vi.fn(),
  deleteModel: vi.fn(),
}))
vi.mock('../../api/providers', async () => {
  const actual = await vi.importActual<typeof import('../../api/providers')>('../../api/providers')
  return { ...actual, getEnabledProviders: () => [] }
})
const listBundledModels = vi.fn(async () => [CHAT, EMBED])
vi.mock('../../api/engine', async () => {
  const actual = await vi.importActual<typeof import('../../api/engine')>('../../api/engine')
  return {
    ...actual,
    listBundledModels: (...a: unknown[]) => listBundledModels(...(a as [])),
    isManagedBuiltinActive: () => managedBuiltin,
    bundledEngineStatus,
    bundledEmbedStatus,
    startBundledEmbed,
    activateBuiltinModel,
  }
})

async function bootWith(loadAtStart: boolean | undefined) {
  vi.resetModules()
  const { useSettingsStore } = await import('../../stores/settingsStore')
  const { DEFAULT_SETTINGS } = await import('../../lib/constants')
  const settings = { ...DEFAULT_SETTINGS } as typeof DEFAULT_SETTINGS & { loadChatModelAtStart?: boolean }
  if (loadAtStart === undefined) delete settings.loadChatModelAtStart
  else settings.loadChatModelAtStart = loadAtStart
  useSettingsStore.setState({ settings })
  const { useModels } = await import('../useModels')
  const { result } = renderHook(() => useModels())
  await act(async () => { await result.current.fetchModels() })
  await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
}

beforeEach(() => {
  managedBuiltin = true
  listBundledModels.mockReset()
  listBundledModels.mockResolvedValue([CHAT, EMBED])
  bundledEngineStatus.mockClear()
  startBundledEmbed.mockClear()
  activateBuiltinModel.mockClear()
})

describe('B3: load the chat model at start', () => {
  it('is on by default, and LU loads the model as before', async () => {
    const { DEFAULT_SETTINGS } = await import('../../lib/constants')
    expect(DEFAULT_SETTINGS.loadChatModelAtStart).toBe(true)
    await bootWith(true)
    expect(bundledEngineStatus).toHaveBeenCalled()
  })

  it('a profile from before the switch loads as it did', async () => {
    await bootWith(undefined)
    expect(bundledEngineStatus).toHaveBeenCalled()
  })

  it('off: no chat model at start, the embeddings server still comes up', async () => {
    await bootWith(false)
    expect(bundledEngineStatus, 'the chat engine was asked about at start').not.toHaveBeenCalled()
    expect(activateBuiltinModel).not.toHaveBeenCalled()
    expect(startBundledEmbed).toHaveBeenCalledWith(EMBED.path)
  })
})
