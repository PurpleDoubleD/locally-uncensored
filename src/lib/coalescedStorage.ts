/**
 * Coalescing PersistStorage for zustand's `persist` (2.6.3).
 *
 * WHY: zustand writes on EVERY set() with no debounce — `api.setState` is
 * wrapped as `savedSetState(...); return setItem()` (zustand/esm/middleware.mjs).
 * `createJSONStorage` then runs `JSON.stringify` over the WHOLE persisted state
 * inside that call. The chat store flushes once per animation frame while a
 * reply streams (useChat.ts), so a 30 s answer serialised the entire chat
 * history ~1800 times.
 *
 * With images in the history that history is multi-megabyte (ImageAttachment
 * carries base64 inline), and an IndexedDB put of that size takes far longer
 * than the 16 ms until the next frame. Every flush therefore minted another
 * multi-MB string AND another pending transaction, none of which could be
 * collected while the write was outstanding. Measured on a normal profile
 * (30 chats, 3 screenshots): 8.1 GB of string churn and 5.1 GB held live in
 * ~1100 queued writes across one answer. That is the renderer's Out of Memory.
 *
 * FIX: keep only the LATEST state reference and serialise it once per window,
 * not once per set(). Because the store updates immutably, holding the
 * reference is free and serialising late yields the newest snapshot — exactly
 * the value the last write would have produced. At most one write is ever in
 * flight; anything that arrives during it collapses into a single follow-up.
 *
 * Durability: a trailing write lands `waitMs` after the last change, and
 * `maxWaitMs` caps how long a continuously-changing store can go unwritten, so
 * a long stream still checkpoints. `flush()` forces the pending write out; the
 * call site fires it when a turn finishes and on pagehide/visibilitychange.
 *
 * The flush is best effort on the way out, and cannot be anything else: an
 * IndexedDB write is asynchronous and the window does not wait for it during
 * unload. That is why `waitMs` is short and why the call site flushes when a
 * turn ENDS rather than relying on the unload path.
 *
 * What that flush is worth, precisely — the old wording here said a finished
 * answer is "already on disk by the time anyone can close the app", and that
 * was not measured. It is now (stores/durability.ts carries the numbers, taken
 * in a real Chromium against real IndexedDB):
 *
 *   - `flush()` resolves when the put has LANDED, so awaiting it is a real
 *     guarantee, and the three chat hooks now await it before they report a
 *     turn finished. Once the app says the turn is over, the turn is readable
 *     out of the store. On an idle Mac that costs under 2 ms; with the CPU
 *     throttled 20x on a 6.5 MB profile it cost 323-545 ms, and that is the
 *     Stop button waiting, not the text — the answer is painted long before.
 *   - It is NOT true that the answer is on disk as soon as it is on screen.
 *     The paint comes first and always will. A reload fired inside that window
 *     still loses the tail of the turn: six of six throttled runs, and four
 *     runs in twelve unthrottled on a busy machine — the same four in twelve
 *     with and without the awaited turn end, because the write starts at the
 *     same instant either way.
 *   - A stream killed mid-sentence still loses its last `waitMs` of tokens,
 *     which the pre-existing per-set() write could lose too (it was equally
 *     asynchronous, just with a narrower window).
 */
import type { PersistStorage, StateStorage, StorageValue } from 'zustand/middleware'
import { log } from './logger'

export interface CoalescedOptions<S> {
  /**
   * Runs right before a write and may return a lighter value to store (the
   * chat store moves image bytes out of the history here). It must not cost
   * the write: if it throws, the value is written as it came in.
   */
  prepare?: (value: StorageValue<S>) => Promise<StorageValue<S>>
  /** Called after a prepared value landed, with what came in and what went out. */
  prepared?: (before: StorageValue<S>, after: StorageValue<S>) => void
  /**
   * False until the store has hydrated. zustand writes on every set(), also
   * the ones that happen while hydration is still reading, and what it would
   * write then is the DEFAULT state: no chats. Such writes are dropped, not
   * deferred. Hydration replaces that state wholesale anyway, and a store
   * whose read failed never becomes ready, so it is never written over.
   */
  ready?: () => boolean
  /**
   * Writes the value itself instead of one `base.setItem` of the whole state,
   * and answers how many characters it wrote. The chat store writes only what
   * changed here (lib/chat-journal.ts).
   */
  write?: (name: string, value: StorageValue<S>) => Promise<number>
  /** Called with what hydration read, before zustand sees it. */
  loaded?: (value: StorageValue<S>) => void
  /** Quiet period after the last change before writing. */
  waitMs?: number
  /** Hard cap on how long a continuously-changing store stays unwritten. */
  maxWaitMs?: number
}

export interface CoalescedStorage<S> extends PersistStorage<S> {
  /** Write any pending state immediately. Resolves once it has landed. */
  flush: () => Promise<void>
  /** Write the newest state once more, also when nothing is pending. */
  rewrite: () => Promise<void>
  /** The newest state that was offered or read. Null before either. */
  latest: () => StorageValue<S> | null
}

/**
 * GH #475: what an answer may write per second on average. A write larger than
 * this pushes the next one out by its size, up to MAX_PAUSE_MS, so an agent
 * answer that carries megabytes of tool results is not written every two
 * seconds. A flush (turn end, window closing) never waits for this.
 */
const WRITE_BUDGET_PER_SECOND = 256 * 1024
const MAX_PAUSE_MS = 10_000
/** How many writes one flush may add for what arrives while it writes. */
const FLUSH_ROUNDS = 3

export function coalescedJSONStorage<S>(
  base: StateStorage,
  { waitMs = 250, maxWaitMs = 2000, prepare, prepared, ready, write, loaded }: CoalescedOptions<S> = {}
): CoalescedStorage<S> {
  let pending: { name: string; value: StorageValue<S> } | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let firstQueuedAt = 0
  let inFlight: Promise<void> | null = null
  let flushRounds = 0
  let notBefore = 0
  let newest: { name: string; value: StorageValue<S> } | null = null

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  /**
   * Writes `pending`, one write at a time. What arrives mid-write waits for the
   * next WINDOW, not for the end of the write. It used to follow at once, and
   * with a large history that never ended: a write took about as long as the
   * gap between two tokens, so the whole history was written 1026 times in one
   * minute of answer (GH #475, measured in WebKit: 18.3 MB of chats, 18.8 GB
   * written). Only a flush follows up at once, a few times at most, because
   * another chat may be streaming without end.
   * Re-entrant calls join the run in progress.
   */
  function drain(): Promise<void> {
    if (inFlight) return inFlight
    clearTimer()
    inFlight = (async () => {
      while (pending) {
        const next = pending
        pending = null
        firstQueuedAt = 0
        let value = next.value
        if (prepare) {
          try {
            value = await prepare(next.value)
          } catch (err) {
            // Losing the lighter form is fine, losing the chat is not.
            log.error('[coalescedStorage] prepare failed, writing the state as it is', { key: next.name, err: String(err) })
            value = next.value
          }
        }
        try {
          if (write) {
            const size = await write(next.name, value)
            notBefore = Date.now() + Math.min(MAX_PAUSE_MS, (size / WRITE_BUDGET_PER_SECOND) * 1000)
          } else {
            // The single stringify this whole module exists to make rare.
            await base.setItem(next.name, JSON.stringify(value))
          }
          if (value !== next.value) prepared?.(next.value, value)
        } catch (err) {
          log.error('[coalescedStorage] persist write failed', { key: next.name, err: String(err) })
        }
        if (flushRounds-- <= 0) break
      }
    })().finally(() => {
      inFlight = null
      flushRounds = 0
      if (pending) schedule()
    })
    return inFlight
  }

  function schedule(): void {
    const now = Date.now()
    if (firstQueuedAt === 0) firstQueuedAt = now
    // The write in progress schedules what arrived meanwhile when it is done.
    if (inFlight) return
    // Never let the trailing timer push the write past maxWaitMs: a stream that
    // changes the store every frame would otherwise reset the timer forever and
    // never checkpoint.
    const delay = Math.max(0, notBefore - now, Math.min(waitMs, firstQueuedAt + maxWaitMs - now))
    clearTimer()
    timer = setTimeout(() => { void drain() }, delay)
  }

  function flush(): Promise<void> {
    if (!pending && !inFlight) return Promise.resolve()
    flushRounds = FLUSH_ROUNDS
    return drain()
  }

  return {
    getItem: (name) => {
      const raw = base.getItem(name)
      const parse = (v: string | null): StorageValue<S> | null => {
        if (v == null) return null
        try {
          const value = JSON.parse(v) as StorageValue<S>
          loaded?.(value)
          newest = { name, value }
          return value
        } catch {
          // Unparseable payload must not take the store down with it — start
          // clean rather than throwing out of hydration.
          log.error('[coalescedStorage] persisted state is not valid JSON, ignoring', { key: name })
          return null
        }
      }
      // idbStorage answers synchronously when IndexedDB is absent (node tests,
      // degraded webview). Staying synchronous there keeps hydration synchronous,
      // which is what those tests rely on.
      // Nothing is migrated here. Hydration waits on this read, and every
      // second it takes is a second in which the store holds no chats; any
      // lighter form is produced by the next ordinary write (see `prepare`).
      // zustand 5.1 types getItem as PromiseLike, so narrow on the synchronous
      // shapes instead of `instanceof Promise`.
      return raw === null || typeof raw === 'string' ? parse(raw) : Promise.resolve(raw).then(parse)
    },

    setItem: (name, value) => {
      if (ready && !ready()) return
      pending = newest = { name, value }
      schedule()
    },

    removeItem: (name) => {
      // A queued write must not resurrect what was just removed.
      pending = newest = null
      firstQueuedAt = 0
      clearTimer()
      return base.removeItem(name)
    },

    flush,

    rewrite: () => {
      if (!pending) pending = newest
      return flush()
    },

    latest: () => newest?.value ?? null,
  }
}
