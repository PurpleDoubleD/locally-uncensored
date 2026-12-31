/**
 * What a 400 or 422 allows (A193).
 *
 * Some servers refuse a whole request for one field they do not know
 * (`reasoning_effort`, `stream_options`, `think`), and LU then asks again
 * without that field. That is a different request, and the only reason to ask
 * again. A refusal that is about the conversation comes back the same however
 * often it is sent: "No user query found in messages" went out six times in
 * three seconds.
 */

/** The answer names one of the fields the ladder can leave out, or the values
 *  such a field may have. */
const NAMES_A_FIELD = /reasoning|effort|think|stream_options|include_usage|chat_template_kwargs|(unknown|unrecogni[sz]ed|unexpected|extra|unsupported)\W+(\w+\W+)?(field|param|argument|input|key|name)|input should be|not one of/i

/** A chat template refused the order of the messages. Asked first: an engine
 *  quotes the template around it, and that can name a field. */
const TEMPLATE_ORDER = /no user query|roles? must alternate|conversation roles|system message must|last message must/i

/** The answer is about the messages or their length. */
const ABOUT_THE_MESSAGES = /messages\W+(must|cannot|is|are|array|required|too)|too many messages|context (length|window|size)|maximum context|input length|prompt is too long/i

/** May the same conversation be asked again with fewer fields? `ownCloud`: LU
 *  Cloud passes the reason on, so there it has to name a field. Another
 *  server may refuse a field without a word, so there only a refusal of the
 *  conversation is final. */
export function mayDropAField(answer: string, ownCloud = false): boolean {
  if (TEMPLATE_ORDER.test(answer)) return false
  if (NAMES_A_FIELD.test(answer)) return true
  return !ownCloud && !ABOUT_THE_MESSAGES.test(answer)
}

/** Marks an error whose request was already tried without its optional
 *  fields, or that no field can fix: nobody above asks again for that. */
export function markAsked<E extends object>(err: E): E {
  return Object.assign(err, { fieldsTried: true })
}

export function fieldsTried(err: unknown): boolean {
  return (err as { fieldsTried?: unknown } | null | undefined)?.fieldsTried === true
}
