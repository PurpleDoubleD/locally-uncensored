// @vitest-environment jsdom
/**
 * GH #257, what was left: the reporter had Agent off and still saw a date in
 * the story, and could not find it in the System prompt view. A chat message
 * that uses a tool runs through the agent loop, which tells the model the date
 * and time; on the desktop that line rides in a note behind the newest
 * message (lib/turn-context.ts), not in the system prompt, so the view never
 * showed it. Now the view shows that note too, and the switch says it covers
 * chats that use a tool.
 *
 * Run: npx vitest run src/components/chat/__tests__/the-clock-note-is-visible-257.test.tsx
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ContextBreakdownPanel } from '../ContextBreakdownPanel'
import { useChatStore } from '../../../stores/chatStore'
import { publishStepBreakdown, useContextBreakdownStore } from '../../../stores/contextBreakdownStore'

const NOTE = 'Date and time at the start of this run: Thursday, 17 December 2026, 10:15 (UTC).'
let convId = ''
beforeEach(() => {
  useContextBreakdownStore.setState({ byConv: {}, systemByConv: {} })
  convId = useChatStore.getState().createConversation('qwen', '')
  useChatStore.getState().setActiveConversation(convId)
})
afterEach(() => cleanup())

describe('the note behind the newest message is in the System prompt view', () => {
  it('a step that sent the clock note shows it under the system prompt', () => {
    publishStepBreakdown(convId, [
      { role: 'system', content: 'You are a storyteller.' },
      { role: 'user', content: 'Go on with the story.' },
      { role: 'user', content: NOTE },
    ], 0, NOTE)
    render(<ContextBreakdownPanel window={8192} modelWindow={8192} agent={false} />)
    fireEvent.click(screen.getByTestId('context-system-toggle'))
    expect(screen.getByTestId('context-system-text').textContent).toContain('Sent with your newest message')
    expect(screen.getByTestId('context-turn-note').textContent).toBe(NOTE)
  })

  it('a note that did not go out is not shown', () => {
    publishStepBreakdown(convId, [{ role: 'system', content: 'You are a storyteller.' }, { role: 'user', content: 'Go on.' }], 0, NOTE)
    expect(useContextBreakdownStore.getState().systemByConv[convId]?.note).toBeUndefined()
  })

  it('every path that sends the note hands it over', () => {
    const root = resolve(__dirname, '../../../..')
    const read = (f: string) => readFileSync(resolve(root, f), 'utf8')
    expect(read('src/hooks/useAgentChat.ts')).toMatch(/publishStepBreakdown\(convId, sendMessages, estimateTokens\(JSON\.stringify\(tools\)\), turnContext\)/)
    expect(read('src/hooks/useCodex.ts')).toMatch(/publishStepBreakdown\(convId, sendMessages, stepToolsEstimate, sentTurnNote\)/)
    expect(read('src/hooks/useChat.ts')).toMatch(/noteSentSystemPrompt\(convId, messages, \[turnContext, recallNote\]\.filter\(Boolean\)\.join\('\\n\\n'\)\)/)
  })

  it('the switch says it covers a chat that uses a tool, not only the agent', () => {
    const page = readFileSync(resolve(__dirname, '../../settings/SettingsPage.tsx'), 'utf8')
    expect(page).toContain('The model is told the date and time in Agent mode, and in a chat when a message uses web search or another tool.')
  })
})
