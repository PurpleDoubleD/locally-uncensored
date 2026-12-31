/**
 * A stopped run gives its place back even when a step of it never returns.
 *
 * Stop aborts requests, but not a call into the desktop backend that hangs: a
 * folder on a network drive that is gone, a system question nobody answers.
 * The run then held the one local lane for good, and every later local message
 * waited behind it until LU was restarted.
 */
export const ABANDON_AFTER_MS = 15_000

/** How long a step of the setup that has a safe default is waited for. */
export const SETUP_STEP_MS = 5_000

/** `work`, or `fallback` once `ms` are over or it fails. For steps a run can start without. */
export async function orAfter<T>(work: Promise<T>, fallback: T, ms = SETUP_STEP_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms) })
  try {
    return await Promise.race([work.catch(() => fallback), late])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** `work`, or 'stopped' the moment `signal` aborts. */
export async function orStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<{ value: T } | 'stopped'> {
  if (signal.aborted) return 'stopped'
  let onAbort = () => {}
  const stopped = new Promise<'stopped'>((resolve) => { onAbort = () => resolve('stopped') })
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([work.then((value) => ({ value })), stopped])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** Settles with `work`, or `graceMs` after `signal` aborted, whichever is first. */
export async function untilAbandoned(work: Promise<void>, signal: AbortSignal, graceMs = ABANDON_AFTER_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort = () => {}
  const abandoned = new Promise<void>((resolve) => {
    onAbort = () => { timer = setTimeout(resolve, graceMs) }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    await Promise.race([work, abandoned])
  } finally {
    if (timer) clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
    // Whoever left it behind does not hear its late error any more.
    work.catch(() => {})
  }
}

/** A cold embedding model may take its time; one that never answers may not hold a run. */
export const EMBED_LIMIT_MS = 20_000
const EMBED_REST_MS = 60_000
let embedRestsUntil = 0

/**
 * An embedding a run can do without (choosing tools, picking memories): both
 * fall back to words. Asked without a limit, an embedding server that hung
 * once stopped every later run in every chat, because they all wait on the
 * same start. After one miss it is left alone for a minute; what was asked
 * goes on in the background and is there for the next run.
 */
export async function optionalEmbedding<T>(work: () => Promise<T>, limitMs = EMBED_LIMIT_MS): Promise<T> {
  if (Date.now() < embedRestsUntil) throw new Error('The embedding model did not answer a moment ago')
  let timer: ReturnType<typeof setTimeout> | undefined
  const running = work()
  running.catch(() => {})
  try {
    return await Promise.race([running, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        embedRestsUntil = Date.now() + EMBED_REST_MS
        reject(new Error('The embedding model did not answer in time'))
      }, limitMs)
    })])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Test-only: forget the last miss. */
export function __resetOptionalEmbeddingForTests(): void { embedRestsUntil = 0 }
