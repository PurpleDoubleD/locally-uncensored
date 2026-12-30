/**
 * GH #270: the window starts the chat engine when a phone found it asleep, the
 * way a desktop message does, never against the user's own choice, and says
 * what happened so the phone can show it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const state = {
  reload: false, ollamaBase: 'http://localhost:11434',
  managed: true, off: false, handoff: false, generating: false, mode: 'local' as 'local' | 'cloud',
  active: null as string | null, installed: ['qwen3-8b', 'gemma-4b'], ollamaOn: true, ollamaUpAfter: 1, ollamaStart: { status: 'started' } as { status: string; error?: string },
}
const ensure = vi.fn(async (_model: string) => {})
const diagnose = vi.fn(async () => ({ ok: true, reason: '', repaired: true }))
const calls: Array<[string, unknown]> = []
let fire: ((e: { payload: unknown }) => Promise<void>) | null = null
vi.mock('../../api/builtin-ensure', () => ({
  builtinReloadNeeded: async (m: string) => (state.reload ? m : null),
  isManagedBuiltinSlot: () => state.managed, builtinSlotSwitchedOff: () => state.off,
  ensureBuiltinEngineAlive: (m: string) => ensure(m), diagnoseBuiltinEngine: () => diagnose(),
}))
vi.mock('../../api/vram-handoff', () => ({ handoffRunning: () => state.handoff }))
vi.mock('../../stores/createStore', () => ({ useCreateStore: { getState: () => ({ isGenerating: state.generating }) } }))
vi.mock('../../stores/modelStore', () => ({ useModelStore: { getState: () => ({ activeModel: state.active, models: [{ name: 'llama3:8b' }] }) } }))
vi.mock('../../stores/settingsStore', () => ({ useSettingsStore: { getState: () => ({ settings: { appMode: state.mode } }) } }))
vi.mock('../../stores/providerStore', () => ({
  useProviderStore: { getState: () => ({ providers: { openai: { baseUrl: 'http://127.0.0.1:8129/v1' }, ollama: { enabled: state.ollamaOn, baseUrl: state.ollamaBase } } }) },
}))
vi.mock('../../api/ollama', () => ({ checkConnection: async () => state.ollamaUpAfter-- <= 0 }))
vi.mock('../custom-model-dirs', () => ({ customModelDirs: () => [] }))
vi.mock('@tauri-apps/api/event', () => ({ listen: async (_n: string, fn: typeof fire) => ((fire = fn), () => {}) }))
vi.mock('../../api/backend', () => ({
  isTauri: () => true,
  backendCall: async (cmd: string, args: unknown) => {
    calls.push([cmd, args])
    if (cmd === 'list_bundled_models') return { models: state.installed.map((name) => ({ name })) }
    if (cmd === 'start_ollama') return state.ollamaStart
    return undefined
  },
}))

import { awakeForTurn, startRemoteEngineWake, wakeForPhone, WAKE_REASONS } from '../remote-engine-wake'

const fresh = { reload: false, ollamaBase: 'http://localhost:11434', managed: true, off: false, handoff: false, generating: false, mode: 'local' as const, active: null, installed: ['qwen3-8b', 'gemma-4b'], ollamaOn: true, ollamaUpAfter: 1, ollamaStart: { status: 'started' } }
beforeEach(() => {
  Object.assign(state, fresh)
  calls.length = 0
  ensure.mockReset().mockImplementation(async () => {})
  diagnose.mockClear()
})
const engine = (...models: unknown[]) => wakeForPhone({ backend: 'engine', models })

describe('a phone wakes the LU Engine', () => {
  it('loads the model as a desktop message would and says where the engine is', async () => {
    expect(await engine('openai::qwen3-8b')).toEqual({ phase: 'ready', base: 'http://127.0.0.1:8129/v1' })
    expect(ensure).toHaveBeenCalledWith('qwen3-8b')
  })

  it('takes the last model that is still installed: the phone’s, Remote’s, the one picked here', async () => {
    await engine('/models/gone.gguf', 'gemma-4b')
    expect(ensure).toHaveBeenLastCalledWith('gemma-4b')
    state.active = 'openai::qwen3-8b'
    await engine('gone')
    expect(ensure).toHaveBeenLastCalledWith('qwen3-8b')
    state.active = 'llama3:8b'
    await engine(42)
    expect(diagnose).toHaveBeenCalledTimes(1)
  })

  it('waits for a render and starts nothing next to it', async () => {
    for (const busy of [{ handoff: true }, { generating: true }]) {
      Object.assign(state, fresh, busy)
      expect(await engine('qwen3-8b')).toEqual({ phase: 'rendering' })
    }
    expect(ensure).not.toHaveBeenCalled()
  })

  it('never against a choice made here, and says which', async () => {
    for (const [change, reason] of [[{ mode: 'cloud' }, WAKE_REASONS.cloud], [{ off: true }, WAKE_REASONS.engineOff], [{ managed: false }, WAKE_REASONS.engineForeign]] as const) {
      Object.assign(state, fresh, change)
      expect(await engine('qwen3-8b')).toEqual({ phase: 'failed', reason })
    }
    expect(ensure).not.toHaveBeenCalled()
  })

  it('a failed start carries its own words', async () => {
    ensure.mockImplementation(async () => { throw new Error('llama-server: out of memory') })
    expect(await engine('qwen3-8b')).toEqual({ phase: 'failed', reason: 'llama-server: out of memory' })
  })
})

describe('a phone wakes Ollama', () => {
  it('starts it and waits for its port', async () => {
    vi.useFakeTimers()
    const p = wakeForPhone({ backend: 'ollama', models: ['llama3:8b'] })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await p).toEqual({ phase: 'ready' })
    vi.useRealTimers()
    expect(calls.map(([c]) => c)).toEqual(['start_ollama'])
  })

  it('not installed or switched off: says so', async () => {
    state.ollamaStart = { status: 'error', error: 'program not found' }
    expect(await wakeForPhone({ backend: 'ollama' })).toEqual({ phase: 'failed', reason: 'Ollama could not be started: program not found' })
    state.ollamaOn = false
    expect(await wakeForPhone({ backend: 'ollama' })).toEqual({ phase: 'failed', reason: WAKE_REASONS.ollamaOff })
  })
})

describe('a turn of a shared chat', () => {
  beforeEach(() => vi.stubGlobal('window', new EventTarget()))
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

  it('starts a sleeping Ollama and has the model list read again', async () => {
    vi.useFakeTimers()
    const loading = vi.fn()
    const refreshed = vi.fn()
    window.addEventListener('lu-models-refresh', refreshed)
    const p = awakeForTurn('llama3:8b', loading)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await p).toBeNull()
    expect(calls.map(([c]) => c)).toEqual(['start_ollama'])
    expect(loading).toHaveBeenCalledTimes(1)
    expect(refreshed).toHaveBeenCalledTimes(1)
  })

  it('says why Ollama did not start', async () => {
    state.ollamaStart = { status: 'error', error: 'program not found' }
    expect(await awakeForTurn('llama3:8b', () => {})).toBe('Ollama could not be started: program not found')
  })

  it('starts nothing for Cloud, another computer or a running Ollama; the LU Engine loads in the send itself', async () => {
    const loading = vi.fn()
    for (const change of [{ mode: 'cloud' }, { ollamaBase: 'http://192.168.1.50:11434' }, { ollamaUpAfter: 0 }]) {
      Object.assign(state, fresh, change)
      expect(await awakeForTurn('llama3:8b', loading)).toBeNull()
    }
    expect(loading).not.toHaveBeenCalled()
    Object.assign(state, fresh, { reload: true })
    expect(await awakeForTurn('openai::qwen3-8b', loading)).toBeNull()
    expect(loading).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([])
  })
})

describe('the window reports to Rust', () => {
  it('loading first, then the end, and one start for many asks', async () => {
    await startRemoteEngineWake()
    let open = () => {}
    ensure.mockImplementation(() => new Promise<void>((r) => { open = r }))
    const ask = { payload: { backend: 'engine', models: ['qwen3-8b'] } }
    const first = fire!(ask)
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledTimes(1))
    await fire!(ask)
    open()
    await first
    expect(ensure).toHaveBeenCalledTimes(1)
    expect(calls.filter(([c]) => c === 'remote_engine_wake_report').map(([, a]) => a)).toEqual([
      { phase: 'loading' }, { phase: 'ready', base: 'http://127.0.0.1:8129/v1' },
    ])
  })
})
