/**
 * The moment ComfyUI ends, for everybody who shows or waits for it (GH #368).
 *
 * The Create tab asked whether ComfyUI runs when it opened and kept that
 * answer. After a crash it went on as if ComfyUI was there, until somebody
 * started it by hand. Rust now watches the process (commands/comfy_alive.rs)
 * and says so at once, then again with the outcome of the restart.
 *
 * A run cannot rely on the port alone either: a ComfyUI that is back before
 * the next look answers again and knows nothing of the run, which then waited
 * out its whole time limit.
 */
import type { ComfyAfterCrash } from './comfy-crash'

/** Rust's event, sent twice for one end (commands/comfy_alive.rs). */
export const COMFY_ENDED_EVENT = 'lu-comfyui-ended'

/** `restarting`: the restart is under way, its outcome follows. */
export type ComfyEnded = ComfyAfterCrash & { restarting?: boolean }
type Listener = (end: ComfyEnded) => void

const listeners = new Set<Listener>()
let listening = false

function listenOnce(): void {
  if (listening || typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
  listening = true
  void import('@tauri-apps/api/event')
    .then(({ listen }) => listen<ComfyEnded>(COMFY_ENDED_EVENT, ({ payload }) => {
      if (payload?.state !== 'exited') return
      for (const cb of [...listeners]) cb(payload)
    }))
    .catch(() => { listening = false /* the status polls still see it */ })
}

/** Both messages of an end. Returns the way to stop listening. */
export function onComfyEnded(cb: Listener): () => void {
  listenOnce()
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

/** For a run in progress: called once, when the outcome is known. */
export function onComfyEndedInRun(cb: Listener): () => void {
  const off = onComfyEnded((end) => {
    if (end.restarting) return
    off()
    cb(end)
  })
  return off
}
