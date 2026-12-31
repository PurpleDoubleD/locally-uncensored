/**
 * A message a person sent always lands somewhere they can see.
 *
 * Discord, 30.12.2026: "everything is blocked" in the Code tab. The composer
 * empties the field the moment it hands a message over, and each send path had
 * ways to end without a word after that: a run of the same chat still getting
 * ready (one line in the log), or a step before the first message that threw.
 * The text was then neither in the chat nor in the field.
 *
 * Two answers instead: a message that comes during a run waits in the queue
 * the run reads (stores/steerStore), and one that nothing took on goes back
 * into the field.
 */
import { useChatStore } from '../stores/chatStore'
import { useSteerStore } from '../stores/steerStore'
import { useChatNoticeStore, CHAT_NOTICE_MS } from '../stores/chatNoticeStore'
import { useUIStore } from '../stores/uiStore'
import { log } from './logger'

/** What a send answers when it took nothing on. The composer puts it back. */
export const SEND_RETURNED = 'send-returned' as const
/** What the paired phone reads when the desktop did not take its message on. */
export const NOT_TAKEN = 'The desktop could not take this message. Send it again when the chat is idle and a model is chosen.'
export type SendResult = typeof SEND_RETURNED | void

/** No model to send to: the picker opens and says so, the text stays the user's. */
export function sendWithoutModel(own: boolean): SendResult {
  if (!own) return
  useUIStore.getState().askForModel()
  return SEND_RETURNED
}

/** A second message while a run of this chat is claimed. */
export function sendDuringRun(convId: string, text: string, carriesMore: boolean): SendResult {
  if (!carriesMore && text.trim()) {
    useSteerStore.getState().add(convId, text)
    return
  }
  useChatNoticeStore.getState().show(
    'send-returned', 'This chat is still working. Your message is back in the field, send it when the run is done.', 'ruhig', CHAT_NOTICE_MS,
  )
  return SEND_RETURNED
}

/** Did this text reach a chat since `since`? */
function landed(text: string, since: number): boolean {
  return useChatStore.getState().conversations.some((c) =>
    c.messages.some((m) => m.role !== 'assistant' && m.timestamp >= since && (m.content.includes(text) || m.displayContent === text)))
}

/**
 * Run a send so that a step that throws is said and loses nothing. `own` is
 * false for what the app sends by itself (/loop, a finished background agent):
 * there is no field to give that back to.
 */
export async function sendLands(text: string, own: boolean, send: () => Promise<unknown>): Promise<SendResult> {
  const since = Date.now()
  try {
    return (await send()) === SEND_RETURNED ? SEND_RETURNED : undefined
  } catch (err) {
    log.warn('send.threw', { message: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300) })
    if (!own) throw err
    return sendDidNotStart(text, since)
  }
}

/** Say it, and hand the text back unless it already stands in the chat. */
export function sendDidNotStart(text: string, since: number): SendResult {
  const inChat = landed(text, since)
  useChatNoticeStore.getState().show(
    'send-returned',
    inChat
      ? 'LU could not start this time. Send your message again; if it keeps happening, start a new chat.'
      : 'LU could not start this time. Your message is back in the field; if it keeps happening, start a new chat.',
    'fehler', CHAT_NOTICE_MS,
  )
  return inChat ? undefined : SEND_RETURNED
}
