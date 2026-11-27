/**
 * W72 (GH #270): a phone wakes the LU Engine.
 *
 * LU unloads the chat model for a render (vram-handoff) or on the way into
 * Cloud, and loads it again with the next message on the desktop. A paired
 * phone that asked in between got "Your computer is not reachable" although
 * the computer was right there. Rust now answers the phone "loading"
 * (`engine_loading`, commands/remote.rs) and sends `remote-engine-wake` here,
 * where the model is loaded the way a desktop message loads it.
 *
 * Not loaded: while a render holds the memory (the phone asks again and gets
 * the model once the render is done), in Cloud mode, and when the engine is
 * switched off in Settings or is not LU's own.
 */
import { log } from './logger'

export const ENGINE_WAKE_EVENT = 'remote-engine-wake'

export interface WakeFacts {
  /** The chat slot is LU's own engine. */
  managed: boolean
  /** The user switched the engine off in Settings. */
  switchedOff: boolean
  cloudMode: boolean
  /** A render holds the memory right now. */
  rendering: boolean
  model: string
}

/** Pure: may the phone's ask load the model now. */
export function shouldWake(f: WakeFacts): boolean {
  return f.managed && !f.switchedOff && !f.cloudMode && !f.rendering && f.model.trim() !== ''
}

/** What the window knows right now. */
async function facts(model: string): Promise<WakeFacts> {
  const [{ isManagedBuiltinSlot, builtinSlotSwitchedOff }, { handoffRunning }, { useCreateStore }, { useSettingsStore }] = await Promise.all([
    import('../api/builtin-ensure'), import('../api/vram-handoff'), import('../stores/createStore'), import('../stores/settingsStore'),
  ])
  return {
    managed: isManagedBuiltinSlot(),
    switchedOff: builtinSlotSwitchedOff(),
    cloudMode: useSettingsStore.getState().settings.appMode === 'cloud',
    rendering: handoffRunning() || useCreateStore.getState().isGenerating,
    model,
  }
}

/** Load the model for a phone, or say why not. Never throws. */
export async function wakeForPhone(model: unknown): Promise<'loading' | 'skipped' | 'failed'> {
  const name = typeof model === 'string' ? model.trim() : ''
  try {
    const f = await facts(name)
    if (!shouldWake(f)) {
      log.info('remote.engine_wake.skipped', { rendering: f.rendering, cloud: f.cloudMode, off: f.switchedOff, managed: f.managed })
      return 'skipped'
    }
    const { ensureBuiltinEngineAlive } = await import('../api/builtin-ensure')
    await ensureBuiltinEngineAlive(name)
    return 'loading'
  } catch (e) {
    log.warn('remote.engine_wake.failed', { err: e })
    return 'failed'
  }
}

let started: Promise<() => void> | null = null

/** Listen for the phone's ask for the life of the window. Once. */
export function startRemoteEngineWake(): Promise<() => void> {
  started ??= (async () => {
    const { isTauri } = await import('../api/backend')
    if (!isTauri()) return () => {}
    const { listen } = await import('@tauri-apps/api/event')
    return listen<{ model?: unknown }>(ENGINE_WAKE_EVENT, (e) => void wakeForPhone(e.payload?.model))
  })()
  return started
}
