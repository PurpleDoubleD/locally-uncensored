// @vitest-environment jsdom
/**
 * The frame of the right panel: which tabs there are, what a folded panel
 * says, and when it moves by itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('../../../api/backend', async (orig) => ({
  ...(await orig<typeof import('../../../api/backend')>()),
  isTauri: () => false,
  backendCall: async () => ({ entries: [], truncated: false }),
}))

import { SidePanel, panelTabs } from '../SidePanel'
import { useSidePanelStore } from '../../../stores/sidePanelStore'
import { useUIStore } from '../../../stores/uiStore'
import { useChatStore } from '../../../stores/chatStore'
import { useCodexStore } from '../../../stores/codexStore'
import { useAgentTaskStore } from '../../../stores/agentTaskStore'
import { useStagedChangesStore } from '../../../stores/stagedChangesStore'

const ID = 'c1'
const stage = () => useStagedChangesStore.getState().stage(ID, { path: 'a.ts', oldContent: 'a\n', newContent: 'b\n', diff: '' })
const plan = () => useCodexStore.getState().setPlanApproval(ID, { planText: 'Do it', previousMode: 'ask' } as never)
const agent = (id: string, conv = ID) => useAgentTaskStore.getState().start({ id, convId: conv, goal: 'look', context: '', background: true, startedAt: Date.now(), controller: new AbortController() })
const selected = () => screen.getByRole('tab', { selected: true }).getAttribute('data-testid')

beforeEach(() => {
  useUIStore.setState({ viewportWidth: 1400 })
  useChatStore.setState({ activeConversationId: ID, conversations: [] })
  useCodexStore.setState({ workingDirectory: '', planApprovalByConversation: {} })
  useAgentTaskStore.setState({ byConv: {} })
  useStagedChangesStore.setState({ byChat: {}, notes: {} })
  useSidePanelStore.setState({ open: { code: true, chat: false }, tab: { code: 'files', chat: 'results' }, narrowOpen: false, preview: {} })
})
afterEach(cleanup)

describe('the tabs', () => {
  it('a plain chat has no empty places for files, commands or a plan', () => {
    expect(panelTabs('chat', false, false)).toEqual(['preview', 'results', 'documents'])
    expect(panelTabs('chat', false, true)).toContain('tasks')
    expect(panelTabs('chat', true, false)).toContain('files')
    expect(panelTabs('code', true, false)).not.toContain('documents')
  })

  it('a kept tab this chat does not have falls back without losing the choice', () => {
    useSidePanelStore.setState({ open: { code: true, chat: true }, tab: { code: 'files', chat: 'terminal' } })
    render(<SidePanel surface="chat" />)
    expect(selected()).toBe('panel-tab-results')
    expect(useSidePanelStore.getState().tab.chat).toBe('terminal')
  })

  it('the arrow keys go round', () => {
    render(<SidePanel surface="code" />)
    fireEvent.keyDown(screen.getByRole('tab', { selected: true }), { key: 'ArrowLeft' })
    expect(selected()).toBe('panel-tab-results')
    fireEvent.keyDown(screen.getByRole('tab', { selected: true }), { key: 'ArrowRight' })
    expect(selected()).toBe('panel-tab-files')
  })
})

describe('folded', () => {
  it('a plain chat without anything to show has no rail at all', () => {
    const { container } = render(<SidePanel surface="chat" />)
    expect(container.innerHTML).toBe('')
  })

  it('says that a plan and changes wait', () => {
    stage(); plan()
    useSidePanelStore.setState({ open: { code: false, chat: false } })
    render(<SidePanel surface="code" />)
    expect(screen.getByTestId('panel-mark-tasks').getAttribute('data-tone')).toBe('ask')
    expect(screen.getByTestId('panel-rail-tasks').title).toContain('A plan is waiting for your approval')
    expect(screen.getByTestId('panel-mark-changes').textContent).toBe('1')
    fireEvent.click(screen.getByTestId('panel-rail-changes'))
    expect(selected()).toBe('panel-tab-changes')
  })
})

describe('moving by itself', () => {
  it('opens for a plan that waits, because its only button is in here', () => {
    useSidePanelStore.setState({ open: { code: false, chat: false } })
    render(<SidePanel surface="code" onApprovePlan={() => {}} />)
    act(() => plan())
    expect(selected()).toBe('panel-tab-tasks')
    expect(screen.getByTestId('plan-approval-panel')).toBeTruthy()
  })

  it('brings waiting changes to the front, but does not open for them', () => {
    render(<SidePanel surface="code" />)
    act(() => { stage() })
    expect(selected()).toBe('panel-tab-changes')
    cleanup()
    act(() => { useStagedChangesStore.setState({ byChat: {} }); useSidePanelStore.setState({ open: { code: false, chat: false } }) })
    render(<SidePanel surface="code" />)
    act(() => { stage() })
    expect(screen.queryByTestId('side-panel')).toBeNull()
  })

  it('never leaves a terminal the user is in', () => {
    useSidePanelStore.setState({ tab: { code: 'terminal', chat: 'results' } })
    render(<SidePanel surface="code" />)
    act(() => { stage(); plan() })
    expect(selected()).toBe('panel-tab-terminal')
  })

  it('opens for the first agent, and stays closed when the user closes it', () => {
    useSidePanelStore.setState({ open: { code: false, chat: false } })
    render(<SidePanel surface="code" />)
    act(() => { agent('a1') })
    expect(selected()).toBe('panel-tab-tasks')
    fireEvent.click(screen.getByTestId('panel-collapse'))
    act(() => { agent('a2') })
    expect(screen.queryByTestId('side-panel')).toBeNull()
    expect(screen.getByTestId('panel-mark-tasks').textContent).toBe('2')
  })

  it('opening a chat that already waits only marks the tab', () => {
    useChatStore.setState({ activeConversationId: 'other' })
    render(<SidePanel surface="code" />)
    act(() => { stage() })
    act(() => { useChatStore.setState({ activeConversationId: ID }) })
    expect(selected()).toBe('panel-tab-files')
    expect(screen.getByTestId('panel-mark-changes').textContent).toBe('1')
  })

  it('never covers the conversation in a narrow window', () => {
    useUIStore.setState({ viewportWidth: 420 })
    render(<SidePanel surface="code" />)
    act(() => { plan(); agent('a1') })
    expect(screen.queryByTestId('side-panel')).toBeNull()
    expect(screen.getByTestId('panel-mark-tasks')).toBeTruthy()
  })
})
