/**
 * What a 400 or 422 allows (A193).
 *
 * Some servers refuse a whole request for one field they do not know
 * (`reasoning_effort`, `stream_options`, `think`), and LU then asks again
 * without that field. That is a different request, and the only reason to ask
 * again. A refusal that is about the conversation comes back the same however
 * often it is sent: "No user query found in messages" went out six times in
 * three seconds.
 *
 * The rule itself, `mayDropAField`, stands in mobile-client/agent-core.js:
 * the page a phone's browser gets is plain JavaScript and cannot import from
 * here, while the desktop and the phone app can import from there.
 */
export { mayDropAField } from '../../mobile-client/agent-core.js'

/** Marks an error whose request was already tried without its optional
 *  fields, or that no field can fix: nobody above asks again for that. */
export function markAsked<E extends object>(err: E): E {
  return Object.assign(err, { fieldsTried: true })
}

export function fieldsTried(err: unknown): boolean {
  return (err as { fieldsTried?: unknown } | null | undefined)?.fieldsTried === true
}
