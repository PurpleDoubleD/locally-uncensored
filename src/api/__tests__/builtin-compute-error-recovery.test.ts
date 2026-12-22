/**
 * Compute error (22.12.2026): llama.cpp's "Compute error." means `llama_process` returned
 * below -1 (a failed allocation or a failed backend compute), not an over-long
 * prompt. On Metal the state is sticky after one failed command buffer
 * (llama.cpp issue #32759): `/health` stays 200 and every later request gets
 * the 500 until the process is replaced.
 *
 * `recoverBuiltinEngineFromComputeError` is the one place that replaces it:
 * stop the wedged process (a plain start would answer "already_running"), then
 * start the same model again through the normal self-heal path, carrying the
 * context the engine ran with across the stop. One recovery at a time.
 *
 * Run: npx vitest run src/api/__tests__/builtin-compute-error-recovery.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

let managed = true
let enabled = true
vi.mock('../../stores/providerStore', () => ({
  useProviderStore: {
    getState: () => ({ providers: { openai: { enabled, managed } } }),
  },
}))

const TUNING = { ctx: 8192, flashAttn: 'auto', cacheTypeK: 'f16', cacheTypeV: 'f16', threads: -1, gpuLayers: -1, mlock: false, noMmap: false }
vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: {
    getState: () => ({ settings: { builtinEngine: TUNING } }),
  },
}))

const backendCall = vi.fn()
vi.mock('../backend', () => ({
  backendCall: (...args: unknown[]) => backendCall(...args),
}))

import { recoverBuiltinEngineFromComputeError, __resetComputeRecoveryForTests } from '../builtin-ensure'
import { isBuiltinComputeError } from '../../lib/engine-compute-error'

const MODELS = { models: [{ name: 'qwen2.5-0.5b', path: '/models/qwen2.5-0.5b.gguf', ctx_train: 32768 }] }
const callsTo = (cmd: string) => backendCall.mock.calls.filter((c) => c[0] === cmd)

function mockEngine(opts: { startFails?: boolean } = {}) {
  let running = true
  backendCall.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'bundled_engine_status') {
      return running
        ? { running: true, healthy: true, ctx: 32768, ctxRequested: 32768, model_path: MODELS.models[0].path }
        : { running: false, healthy: false }
    }
    if (cmd === 'stop_bundled_engine') { running = false; return { status: 'stopped' } }
    if (cmd === 'list_bundled_models') return MODELS
    if (cmd === 'start_bundled_engine') {
      if (opts.startFails) throw new Error('llama-server exited: CUDA out of memory')
      running = true
      return { status: 'started', port: 8127, ...(args ?? {}) }
    }
    throw new Error(`unexpected command ${cmd}`)
  })
}

describe('isBuiltinComputeError', () => {
  it('reads llama.cpp\'s JSON error body', () => {
    const body = '{"error":{"code":500,"message":"Compute error.","type":"server_error"}}'
    expect(isBuiltinComputeError(body)).toBe(true)
    expect(isBuiltinComputeError('Error: Compute error.')).toBe(true)
    expect(isBuiltinComputeError('compute error.')).toBe(true)
  })

  it('does not mistake the other decode errors for it', () => {
    expect(isBuiltinComputeError('Context size has been exceeded.')).toBe(false)
    expect(isBuiltinComputeError('Invalid input batch.')).toBe(false)
    expect(isBuiltinComputeError('The LU Engine is not answering on 127.0.0.1:8127')).toBe(false)
    expect(isBuiltinComputeError('')).toBe(false)
  })
})

describe('recoverBuiltinEngineFromComputeError', () => {
  beforeEach(() => {
    backendCall.mockReset()
    __resetComputeRecoveryForTests()
    managed = true
    enabled = true
  })

  it('stops the wedged engine, then starts the same model and context again', async () => {
    mockEngine()
    await expect(recoverBuiltinEngineFromComputeError('openai::qwen2.5-0.5b')).resolves.toBe(true)

    expect(callsTo('stop_bundled_engine')).toHaveLength(1)
    expect(callsTo('start_bundled_engine')).toHaveLength(1)
    // The stop has to come before the start: with the same model and argv the
    // Rust side would answer "already_running" while /health is green.
    const names = backendCall.mock.calls.map((c) => c[0])
    expect(names.indexOf('stop_bundled_engine')).toBeLessThan(names.indexOf('start_bundled_engine'))

    const start = callsTo('start_bundled_engine')[0][1] as { modelPath: string; tuning: { ctx: number } }
    expect(start.modelPath).toBe('/models/qwen2.5-0.5b.gguf')
    // 32K is what the engine ran with before the failed decode. The stop
    // erased it from the status; the retry must not fall back to 8K.
    expect(start.tuning.ctx).toBe(32768)
  })

  it('two sends hitting the same wedged engine share ONE restart', async () => {
    mockEngine()
    await Promise.all([
      recoverBuiltinEngineFromComputeError('qwen2.5-0.5b'),
      recoverBuiltinEngineFromComputeError('qwen2.5-0.5b'),
    ])
    expect(callsTo('stop_bundled_engine')).toHaveLength(1)
    expect(callsTo('start_bundled_engine')).toHaveLength(1)
  })

  it('does nothing for anybody else\'s server', async () => {
    managed = false
    mockEngine()
    await expect(recoverBuiltinEngineFromComputeError('qwen2.5-0.5b')).resolves.toBe(false)
    expect(backendCall).not.toHaveBeenCalled()
  })

  it('a switched-off LU Engine is not started behind the user\'s back', async () => {
    enabled = false
    mockEngine()
    await expect(recoverBuiltinEngineFromComputeError('qwen2.5-0.5b')).rejects.toThrow(/switched off/i)
    expect(backendCall).not.toHaveBeenCalled()
  })

  it('a restart that fails rejects with its own reason, not a second retry loop', async () => {
    mockEngine({ startFails: true })
    await expect(recoverBuiltinEngineFromComputeError('qwen2.5-0.5b')).rejects.toThrow(/CUDA out of memory/)
    expect(callsTo('start_bundled_engine')).toHaveLength(1)
  })

  it('after the recovery settles a later failure recovers again (no stuck latch)', async () => {
    mockEngine()
    await recoverBuiltinEngineFromComputeError('qwen2.5-0.5b')
    await recoverBuiltinEngineFromComputeError('qwen2.5-0.5b')
    expect(callsTo('stop_bundled_engine')).toHaveLength(2)
    expect(callsTo('start_bundled_engine')).toHaveLength(2)
  })
})
