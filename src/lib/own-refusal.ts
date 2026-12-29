import { SAFETY_BLOCK_MESSAGE } from './render/safety'

/** What stands in for it, so the model still knows that a request was refused. */
export const REFUSAL_NOTE = '[This request was refused by the content filter.]'

/**
 * A text without the filter's own refusal sentence.
 *
 * LU Cloud and Create answer a refused request with one fixed sentence, and it
 * names what is never made. It stays in the chat as an answer or a tool
 * result. The requests the app writes itself (a summary call, the summary that
 * rides along, a memory note) go out in the user role, which is what the
 * filter reads, so the sentence supplied half of its rule there, and one
 * harmless match of the other half anywhere in the text refused the request.
 *
 * Only that sentence, whole and word for word. Every other word stays, the
 * filter and its rule are untouched, and callers do not use this on what the
 * person wrote. Call it before a text is cut: half a sentence is not matched.
 */
export function withoutOwnRefusal(text: string): string {
  return text.includes(SAFETY_BLOCK_MESSAGE) ? text.replaceAll(SAFETY_BLOCK_MESSAGE, REFUSAL_NOTE) : text
}
