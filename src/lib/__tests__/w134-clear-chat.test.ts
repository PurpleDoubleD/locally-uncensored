/**
 * W134 (GH #380): "Add ability to delete section of chat / clear context."
 * Deleting one message, branching, /compact and deleting the whole chat were
 * there; starting over in the same chat was not, and nobody found the rest.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { useChatStore } from '../../stores/chatStore'
import { useGenerationStore } from '../../stores/generationStore'
import { CHAT_CLEARED_NOTICE, clearChat, hasClearableMessages } from '../clear-chat'
import { parseAgentCommand } from '../agent-commands'
import { buildMessageMenu } from '../../components/ui/menu-actions'

function chatWith(n: number): string {
  const id = useChatStore.getState().createConversation('qwen2.5:0.5b', 'be brief')
  for (let i = 0; i < n; i++) {
    useChatStore.getState().addMessage(id, { id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: `turn ${i}`, timestamp: i })
  }
  return id
}

describe('clear the chat, keep the chat', () => {
  beforeEach(() => {
    useChatStore.setState({ conversations: [], activeConversationId: null })
    useGenerationStore.setState({ generating: {} })
  })

  it('empties the messages and leaves one app notice; model and prompt stay', () => {
    const id = chatWith(6)
    expect(clearChat(id)).toBe(true)
    const c = useChatStore.getState().conversations.find((x) => x.id === id)!
    expect(c.model).toBe('qwen2.5:0.5b')
    expect(c.systemPrompt).toBe('be brief')
    expect(c.messages).toHaveLength(1)
    expect(c.messages[0]).toMatchObject({ role: 'system', notice: 'info', content: CHAT_CLEARED_NOTICE })
    expect(hasClearableMessages(c.messages)).toBe(false)
  })

  it('refuses while the chat is answering', () => {
    const id = chatWith(2)
    useGenerationStore.setState({ generating: { [id]: true } })
    expect(clearChat(id)).toBe(false)
    expect(useChatStore.getState().conversations.find((x) => x.id === id)!.messages).toHaveLength(2)
  })

  it('/clear is a plain chat command and never reaches a model', () => {
    const cmd = parseAgentCommand('/clear', 'chat')
    expect(cmd?.command.name).toBe('clear')
    expect(cmd?.command.handledLocally).toBe(true)
  })

  it('"Delete from here" removes this message and everything below it', () => {
    const id = chatWith(6)
    useChatStore.getState().deleteMessagesAfter(id, 'm3')
    expect(useChatStore.getState().conversations.find((x) => x.id === id)!.messages.map((m) => m.id)).toEqual(['m0', 'm1', 'm2'])
  })

  it('the right-click menu offers it, armed by the first click', () => {
    const base = { copy: () => {}, edit: null, regenerate: null, branch: null, remove: () => {}, removeFromHere: () => {} }
    expect(buildMessageMenu(base, { copied: false, confirmDelete: false }).map((a) => a.label)).toContain('Delete from here')
    expect(buildMessageMenu(base, { copied: false, confirmDelete: false, confirmCut: true }).map((a) => a.label))
      .toContain('Click again to delete this and all below')
    expect(buildMessageMenu({ ...base, removeFromHere: null }, { copied: false, confirmDelete: false }).map((a) => a.id))
      .not.toContain('delete-from-here')
  })
})
