// @vitest-environment jsdom
/**
 * A168 (GH #381), Zentrale 21.12.2026: a chosen context that does not fit in
 * graphics memory next to the model is shortened by the engine's plan
 * (vram_plan.rs `fitted_ctx`), never pushed to the processor in silence. The
 * counter shows what runs, and the context menu says why.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../api/builtin-ensure', async (orig) => ({
  ...(await orig<typeof import('../../api/builtin-ensure')>()),
  isManagedBuiltinSlot: () => true,
}))
vi.mock('../../api/engine', async (orig) => ({
  ...(await orig<typeof import('../../api/engine')>()),
  bundledEngineStatus: vi.fn(async () => ({ running: true, ctx: 16384, ctxRequested: 65536 })),
  bundledCtxTrain: () => 131072,
  swapBundledModel: vi.fn(async () => ({})),
}))

import { resolveModelContext } from '../useActiveContextWindow'
import { bundledEngineStatus, swapBundledModel } from '../../api/engine'
import { reloadEngineWithContext } from '../../lib/engine-context'
import { useSettingsStore } from '../../stores/settingsStore'

const model = 'openai::qwen3-8b-q4_k_m'
const knobs = { override: 65536, builtinCtx: 65536 }
const choose = (ctxChosen: boolean) => {
  const s = useSettingsStore.getState().settings
  useSettingsStore.setState({ settings: { ...s, builtinEngine: { ...s.builtinEngine, ctx: 65536, ctxChosen } } })
}

describe('the LU Engine says a chosen window it had to shorten', () => {
  beforeEach(() => choose(true))

  it('64K chosen, 16K fits: the counter reads 16K and names the 64K', async () => {
    const r = await resolveModelContext(model, 'chat', knobs)
    expect(r.provider).toBe('builtin')
    expect(r.contextWindow).toBe(16384)
    expect(r.fittedFrom).toBe(65536)
  })

  it('an engine that runs what was asked says nothing', async () => {
    vi.mocked(bundledEngineStatus).mockResolvedValueOnce({ running: true, ctx: 65536, ctxRequested: 65536 } as never)
    const r = await resolveModelContext(model, 'chat', knobs)
    expect(r.contextWindow).toBe(65536)
    expect(r.fittedFrom).toBeUndefined()
  })

  it('auto is not a choice: a context nobody chose that the plan lowered says nothing', async () => {
    choose(false)
    const r = await resolveModelContext(model, 'chat', knobs)
    expect(r.contextWindow).toBe(16384)
    expect(r.fittedFrom).toBeUndefined()
  })
})

describe('the Settings field does not reload an engine that already answered the same ask', () => {
  beforeEach(() => { choose(true); vi.mocked(swapBundledModel).mockClear() })

  it('64K asked, 16K runs because only that fits: no second reload', async () => {
    vi.mocked(bundledEngineStatus).mockResolvedValueOnce({ running: true, ctx: 16384, ctxRequested: 65536, model_path: '/m/q.gguf' } as never)
    expect(await reloadEngineWithContext()).toBe('unchanged')
    expect(swapBundledModel).not.toHaveBeenCalled()
  })

  it('a new size is a reload', async () => {
    vi.mocked(bundledEngineStatus).mockResolvedValueOnce({ running: true, ctx: 16384, ctxRequested: 32768, model_path: '/m/q.gguf' } as never)
    expect(await reloadEngineWithContext()).toBe('reloaded')
    expect(swapBundledModel).toHaveBeenCalledTimes(1)
  })
})
