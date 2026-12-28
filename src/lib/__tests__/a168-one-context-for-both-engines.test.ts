/**
 * A168 (GH #381): "Context window" set to 64K in Settings never reached the
 * LU Engine, which went on with 8192 and left the older turns out from about
 * 7K tokens on. A size chosen for Ollama or the LU Engine is now chosen for
 * both, and a profile from before keeps what its person typed.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { useSettingsStore } from '../../stores/settingsStore'
import { DEFAULT_SETTINGS } from '../constants'
import { chosenEngineContext, engineContextFromOldProfile, withLocalContext } from '../local-context'
import type { Settings } from '../../types/settings'

const base = (): Settings => ({ ...DEFAULT_SETTINGS, builtinEngine: { ...DEFAULT_SETTINGS.builtinEngine } })

describe('one context window for Ollama and the LU Engine', () => {
  beforeEach(() => useSettingsStore.setState({ settings: base() }))

  it('64K typed into the field starts the LU Engine with 64K, chosen', () => {
    useSettingsStore.getState().updateSettings({ contextWindowOverride: 65536 })
    const s = useSettingsStore.getState().settings
    expect(s.contextWindowOverride).toBe(65536)
    expect(s.builtinEngine).toMatchObject({ ctx: 65536, ctxChosen: true })
  })

  it('0 in the field puts the engine back on automatic', () => {
    useSettingsStore.getState().updateSettings({ contextWindowOverride: 65536 })
    useSettingsStore.getState().updateSettings({ contextWindowOverride: 0 })
    expect(chosenEngineContext(useSettingsStore.getState().settings.builtinEngine)).toBe(0)
  })

  it('a size picked for the engine in the chat shows in the field and goes to Ollama', () => {
    const t = useSettingsStore.getState().settings.builtinEngine
    useSettingsStore.getState().updateSettings({ builtinEngine: { ...t, ctx: 16384, ctxChosen: true } })
    expect(useSettingsStore.getState().settings.contextWindowOverride).toBe(16384)
  })

  it('an engine write that chooses nothing (threads, an unchosen raise) leaves Ollama alone', () => {
    useSettingsStore.getState().updateSettings({ contextWindowOverride: 0 })
    const t = useSettingsStore.getState().settings.builtinEngine
    useSettingsStore.getState().updateSettings({ builtinEngine: { ...t, threads: 6 } })
    useSettingsStore.getState().updateSettings({ builtinEngine: { ...t, ctx: 32768, ctxChosen: false } })
    expect(useSettingsStore.getState().settings.contextWindowOverride).toBe(0)
  })

  it('a write that names both fields is applied as written', () => {
    const s = base()
    const partial = { contextWindowOverride: 8192, builtinEngine: { ...s.builtinEngine, ctx: 4096, ctxChosen: true } }
    expect(withLocalContext(s, partial)).toEqual(partial)
  })

  it('a profile from before 3.1.10 with 64K in the Ollama field starts the engine with 64K', () => {
    const s = base()
    s.contextWindowOverride = 65536
    expect(engineContextFromOldProfile(s)).toMatchObject({ ctx: 65536, ctxChosen: true })
  })

  it('an engine size the person chose in its own panel is kept', () => {
    const s = base()
    s.contextWindowOverride = 65536
    s.builtinEngine = { ...s.builtinEngine, ctx: 16384, ctxChosen: true }
    expect(engineContextFromOldProfile(s)).toBeUndefined()
    s.builtinEngine = { ...s.builtinEngine, ctx: 24576, ctxChosen: false }
    expect(engineContextFromOldProfile(s)).toBeUndefined()
  })

  it('a profile without an Ollama size changes nothing', () => {
    expect(engineContextFromOldProfile(base())).toBeUndefined()
  })
})

describe('the LU Engine never starts above the trained length', () => {
  it('64K for a model trained on 32K starts with 32K, still chosen', async () => {
    const { clampCtxToTrain } = await import('../builtin-ctx')
    const t = { ...DEFAULT_SETTINGS.builtinEngine, ctx: 65536, ctxChosen: true }
    expect(clampCtxToTrain(t, 32768)).toMatchObject({ ctx: 32768, ctxChosen: true })
    expect(clampCtxToTrain(t, 131072)).toBe(t)
    expect(clampCtxToTrain(t, null)).toBe(t)
  })
})
