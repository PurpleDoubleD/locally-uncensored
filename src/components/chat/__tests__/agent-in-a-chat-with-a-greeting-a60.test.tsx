// @vitest-environment jsdom
/**
 * A60 (Discord, 22.11.2026): New chat, then AGENT: with a persona that opens
 * with a greeting a second, empty chat appeared. The greeting counted as a
 * conversation, so the switch made a new chat instead of turning on.
 *
 * Run: npx vitest run src/components/chat/__tests__/agent-in-a-chat-with-a-greeting-a60.test.tsx
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AgentModeToggle } from '../AgentModeToggle'
import { useAgentModeStore } from '../../../stores/agentModeStore'
import { useChatStore } from '../../../stores/chatStore'
import { useModelStore } from '../../../stores/modelStore'

function chatWith(messages: { role: 'user' | 'assistant'; content: string; greetings?: string[] }[]) {
  const id = useChatStore.getState().createConversation('qwen2.5:7b', '')
  useChatStore.setState((s) => ({
    conversations: s.conversations.map((c) => c.id === id
      ? { ...c, messages: messages.map((m, i) => ({ id: `m${i}`, timestamp: i, ...m, ...(m.greetings ? { greetingIndex: 0 } : {}) })) }
      : c),
  }))
  return id
}

beforeEach(() => {
  cleanup()
  useChatStore.setState({ conversations: [], activeConversationId: null })
  useAgentModeStore.setState({ workspaces: {}, agentModeActive: {}, newChatHintDismissed: true })
  useModelStore.setState({ activeModel: 'qwen2.5:7b' })
})

describe('A60: Agent in a new chat that opens with a greeting', () => {
  it('turns on in that chat and makes no second one', () => {
    const id = chatWith([{ role: 'assistant', content: 'Hello, traveller.', greetings: ['Hello, traveller.'] }])
    render(<AgentModeToggle />)
    fireEvent.click(screen.getByRole('button', { name: 'Agent' }))
    expect(useChatStore.getState().conversations).toHaveLength(1)
    expect(useChatStore.getState().activeConversationId).toBe(id)
    expect(useAgentModeStore.getState().agentModeActive[id]).toBe(true)
  })

  it('NEGATIVE CONTROL: a chat with a real turn still moves Agent to a new chat', () => {
    const id = chatWith([
      { role: 'assistant', content: 'Hello, traveller.', greetings: ['Hello, traveller.'] },
      { role: 'user', content: 'hi' },
    ])
    render(<AgentModeToggle />)
    fireEvent.click(screen.getByRole('button', { name: 'Agent' }))
    const { conversations, activeConversationId } = useChatStore.getState()
    expect(conversations).toHaveLength(2)
    expect(activeConversationId).not.toBe(id)
    expect(useAgentModeStore.getState().agentModeActive[activeConversationId!]).toBe(true)
  })
})
