/**
 * W72 (GH #270): the window loads the LU Engine when a phone found it
 * unloaded, the way a desktop message does, and never against the user's
 * own choice or while a render holds the memory.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = { managed: true, off: false, handoff: false, generating: false, mode: 'local' as 'local' | 'cloud' }
const ensure = vi.fn(async (_model: string) => {})
vi.mock('../../api/builtin-ensure', () => ({
  isManagedBuiltinSlot: () => state.managed,
  builtinSlotSwitchedOff: () => state.off,
  ensureBuiltinEngineAlive: (m: string) => ensure(m),
}))
vi.mock('../../api/vram-handoff', () => ({ handoffRunning: () => state.handoff }))
vi.mock('../../stores/createStore', () => ({ useCreateStore: { getState: () => ({ isGenerating: state.generating }) } }))
vi.mock('../../stores/settingsStore', () => ({ useSettingsStore: { getState: () => ({ settings: { appMode: state.mode } }) } }))

import { shouldWake, wakeForPhone } from '../remote-engine-wake'

beforeEach(() => {
  Object.assign(state, { managed: true, off: false, handoff: false, generating: false, mode: 'local' })
  ensure.mockReset()
  ensure.mockImplementation(async () => {})
})

describe('a phone wakes the LU Engine', () => {
  it('loads the dispatched model as a desktop message would', async () => {
    expect(await wakeForPhone(' qwen3-8b ')).toBe('loading')
    expect(ensure).toHaveBeenCalledWith('qwen3-8b')
  })

  it('not during a render, in Cloud mode, when switched off, not LU’s engine, or without a model', async () => {
    for (const change of [{ handoff: true }, { generating: true }, { mode: 'cloud' as const }, { off: true }, { managed: false }]) {
      Object.assign(state, { managed: true, off: false, handoff: false, generating: false, mode: 'local' }, change)
      expect(await wakeForPhone('qwen3-8b'), JSON.stringify(change)).toBe('skipped')
    }
    state.handoff = false
    expect(await wakeForPhone('')).toBe('skipped')
    expect(await wakeForPhone(42)).toBe('skipped')
    expect(ensure).not.toHaveBeenCalled()
  })

  it('a load that fails is logged and never thrown at the event', async () => {
    ensure.mockImplementation(async () => { throw new Error('llama-server did not start') })
    expect(await wakeForPhone('qwen3-8b')).toBe('failed')
  })

  it('the rule itself', () => {
    const base = { managed: true, switchedOff: false, cloudMode: false, rendering: false, model: 'm' }
    expect(shouldWake(base)).toBe(true)
    expect(shouldWake({ ...base, model: '  ' })).toBe(false)
  })
})
