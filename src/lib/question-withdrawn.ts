import { useChatStore } from '../stores/chatStore'

/**
 * Was the question of a turn taken out of the chat before its request was
 * built (A193)?
 *
 * A send saves the question first, then waits: for memory, documents, an
 * automatic summary. The request is built from the chat as it stands after
 * that, so a question deleted in the meantime was missing from it. In a new
 * chat nothing but the system prompt went out, and the Qwen3.5 template
 * refuses that ("No user query found in messages"). Whoever deletes the
 * question wants no answer to it, so the turn ends without a request.
 */
export function questionWithdrawn(conversationId: string, questionId: string): boolean {
  const conv = useChatStore.getState().conversations.find((c) => c.id === conversationId)
  return !conv?.messages.some((m) => m.id === questionId)
}
