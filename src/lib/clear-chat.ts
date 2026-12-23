/**
 * W134 (GH #380): "Chat should be able to delete." Deleting one message,
 * branching, /compact and deleting the whole chat were there, but nobody
 * found a way to start over in the same chat. This is that way, shared by
 * `/clear`, the context menu next to the counter and the chat's own menu in
 * the sidebar.
 *
 * The chat stays where it is, with its model, persona and settings; only the
 * messages go. One app notice says so, and like every notice it never
 * reaches a model.
 */
import { v4 as uuid } from 'uuid'
import { useChatStore } from '../stores/chatStore'
import { useGenerationStore } from '../stores/generationStore'

export const CHAT_CLEARED_NOTICE = 'Chat cleared. The next message starts with an empty context.'

/** True when the chat was emptied. False while it is answering or when it is gone. */
export function clearChat(conversationId: string): boolean {
  const gen = useGenerationStore.getState()
  if (gen.generating[conversationId]) return false
  const store = useChatStore.getState()
  if (!store.conversations.some((c) => c.id === conversationId)) return false
  store.clearMessages(conversationId)
  store.addMessage(conversationId, { id: uuid(), role: 'system', notice: 'info', content: CHAT_CLEARED_NOTICE, timestamp: Date.now() })
  return true
}

/** The chat has something to clear: a message that is not only an app notice. */
export function hasClearableMessages(messages: ReadonlyArray<{ role: string; notice?: unknown }>): boolean {
  return messages.some((m) => !(m.role === 'system' && m.notice))
}
