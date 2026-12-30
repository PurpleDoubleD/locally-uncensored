/**
 * GH #270: a phone wakes the chat engine on this computer.
 *
 * LU unloads the chat model for a render (vram-handoff), after a while, or on
 * the way into Cloud, and loads it again with the next message on the desktop.
 * Ollama may not run at all. Rust answers a paired phone "loading"
 * (commands/remote_wake.rs) and sends `remote-engine-wake` here, where the
 * engine starts the way a desktop message starts it.
 *
 * What happens here goes back to Rust, and from there to the phone: loading,
 * waiting for a render (the phone asks again and the model comes after it),
 * ready, or the reason why it did not work. Nothing starts against a choice
 * the user made here: Cloud mode, or an engine switched off in Settings.
 */
import { log } from './logger'

export const ENGINE_WAKE_EVENT = 'remote-engine-wake'

export type WakeOutcome =
  | { phase: 'ready'; base?: string }
  | { phase: 'rendering' }
  | { phase: 'failed'; reason: string }

export const WAKE_REASONS = {
  cloud: 'LU on your computer is in Cloud mode. Switch it to Local there.',
  engineOff: 'The LU Engine is switched off on your computer. Switch it on there in Settings.',
  engineForeign: 'The chat engine on your computer is not run by LU. Start it there.',
  ollamaOff: 'Ollama is switched off in LU on your computer. Switch it on there in Settings.',
  ollamaSilent: 'Ollama was started on your computer and does not answer.',
} as const

/** How long Ollama may take to open its port. It loads the model later, with the message. */
const OLLAMA_ROUNDS = 30

const say = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** The model to load: the one the phone names, then the one Remote was started
 *  with, then the one picked here, and whatever else is installed. */
async function wakeEngine(asked: string[], loading: () => void): Promise<WakeOutcome> {
  const [ensure, { handoffRunning }, { useCreateStore }, { useModelStore }, { useProviderStore }, { builtinModelNameFromPath, bareBuiltinModelName }, { backendCall }, { customModelDirs }] = await Promise.all([
    import('../api/builtin-ensure'), import('../api/vram-handoff'), import('../stores/createStore'), import('../stores/modelStore'),
    import('../stores/providerStore'), import('./builtin-model-identity'), import('../api/backend'), import('./custom-model-dirs'),
  ])
  if (ensure.builtinSlotSwitchedOff()) return { phase: 'failed', reason: WAKE_REASONS.engineOff }
  if (!ensure.isManagedBuiltinSlot()) return { phase: 'failed', reason: WAKE_REASONS.engineForeign }
  if (handoffRunning() || useCreateStore.getState().isGenerating) return { phase: 'rendering' }
  loading()
  const active = useModelStore.getState().activeModel ?? ''
  const wanted = [...asked, ...(active.startsWith('openai::') ? [active] : [])]
    .map((m) => builtinModelNameFromPath(bareBuiltinModelName(m)))
    .filter(Boolean)
  const installed = (await backendCall<{ models?: Array<{ name: string }> }>('list_bundled_models', { extraDirs: customModelDirs() }))?.models?.map((m) => m.name) ?? []
  const pick = wanted.find((m) => installed.includes(m))
  if (pick) {
    await ensure.ensureBuiltinEngineAlive(pick)
  } else {
    // None of them is on this computer any more: any installed chat model, or the sentence that there is none.
    const started = await ensure.diagnoseBuiltinEngine({ repair: true })
    if (!started.ok) return { phase: 'failed', reason: started.reason }
  }
  return { phase: 'ready', base: useProviderStore.getState().providers.openai?.baseUrl }
}

async function wakeOllama(loading: () => void): Promise<WakeOutcome> {
  const [{ useProviderStore }, { backendCall }, { checkConnection }] = await Promise.all([
    import('../stores/providerStore'), import('../api/backend'), import('../api/ollama'),
  ])
  if (useProviderStore.getState().providers.ollama?.enabled === false) return { phase: 'failed', reason: WAKE_REASONS.ollamaOff }
  loading()
  const started = await backendCall<{ status?: string; error?: string }>('start_ollama')
  if (started?.status === 'error') return { phase: 'failed', reason: `Ollama could not be started: ${started.error ?? ''}` }
  for (let i = 0; i < OLLAMA_ROUNDS; i++) {
    if (await checkConnection(2000)) return { phase: 'ready' }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return { phase: 'failed', reason: WAKE_REASONS.ollamaSilent }
}

/** Longest wait for Ollama's models to appear in the picker's list. */
const LIST_ROUNDS = 20

/**
 * A turn of a shared chat runs in this window, and its own send path loads
 * the LU Engine. Nothing there starts Ollama, so that happens here. `loading`
 * is called when the turn has to wait. Returns why it cannot run, or null.
 */
export async function awakeForTurn(model: string, loading: () => void): Promise<string | null> {
  const { useSettingsStore } = await import('../stores/settingsStore')
  if (useSettingsStore.getState().settings.appMode === 'cloud') return null
  const provider = model.includes('::') ? model.split('::')[0] : 'ollama'
  if (provider === 'openai') {
    if (await (await import('../api/builtin-ensure')).builtinReloadNeeded(model)) loading()
    return null
  }
  if (provider !== 'ollama') return null
  const [{ useProviderStore }, { useModelStore }, { checkConnection }] = await Promise.all([
    import('../stores/providerStore'), import('../stores/modelStore'), import('../api/ollama'),
  ])
  const ollama = useProviderStore.getState().providers.ollama
  // LU starts Ollama on this computer only, at its usual address.
  if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):11434(\/|$)/i.test(ollama?.baseUrl ?? '')) return null
  if (await checkConnection(2000)) return null
  const woken = await wakeOllama(loading).catch((e): WakeOutcome => ({ phase: 'failed', reason: say(e) }))
  if (woken.phase === 'failed') return woken.reason
  // The picker's list was read while Ollama was down.
  window.dispatchEvent(new CustomEvent('lu-models-refresh'))
  for (let i = 0; i < LIST_ROUNDS && !useModelStore.getState().models.some((m) => m.name === model); i++) {
    await new Promise((r) => setTimeout(r, 500))
  }
  return null
}

/** Start the engine a phone asked for. Never throws. */
export async function wakeForPhone(ask: { backend?: unknown; models?: unknown }, loading: () => void = () => {}): Promise<WakeOutcome> {
  try {
    const { useSettingsStore } = await import('../stores/settingsStore')
    if (useSettingsStore.getState().settings.appMode === 'cloud') return { phase: 'failed', reason: WAKE_REASONS.cloud }
    if (ask.backend === 'ollama') return await wakeOllama(loading)
    const asked = Array.isArray(ask.models) ? ask.models.filter((m): m is string => typeof m === 'string') : []
    return await wakeEngine(asked, loading)
  } catch (e) {
    return { phase: 'failed', reason: say(e) }
  }
}

let started: Promise<() => void> | null = null
let running = false

/** Listen for the phone's ask for the life of the window. Once. */
export function startRemoteEngineWake(): Promise<() => void> {
  started ??= (async () => {
    const { isTauri, backendCall } = await import('../api/backend')
    if (!isTauri()) return () => {}
    const { listen } = await import('@tauri-apps/api/event')
    const report = (phase: string, more: { reason?: string; base?: string } = {}) =>
      void backendCall('remote_engine_wake_report', { phase, ...more }).catch((e) => log.warn('remote.engine_wake.report_failed', { err: e }))
    return listen<{ backend?: unknown; models?: unknown }>(ENGINE_WAKE_EVENT, async (e) => {
      // The phone asks every few seconds; one start at a time answers all of them.
      if (running) return
      running = true
      try {
        const { phase, ...more } = await wakeForPhone(e.payload ?? {}, () => report('loading'))
        log.info('remote.engine_wake', { phase, ...more })
        report(phase, more)
      } finally {
        running = false
      }
    })
  })()
  return started
}
