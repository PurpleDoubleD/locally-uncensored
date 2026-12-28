// @vitest-environment jsdom
/**
 * The right panel as a whole: what stands on the overview, what a sheet over
 * it still says, what the switch in the header says while it is folded, and
 * the moments it moves by itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

const disk = vi.hoisted(() => ({ entries: [] as object[], read: (): unknown => ({ content: 'hello' }) }))
vi.mock('../../../api/backend', async (orig) => ({
  ...(await orig<typeof import('../../../api/backend')>()),
  isTauri: () => false,
  backendCall: async (cmd: string) => (cmd === 'fs_list' ? { entries: disk.entries, truncated: false } : cmd === 'fs_read' ? disk.read() : null),
}))

import { SidePanel } from '../SidePanel'
import { PanelToggle } from '../PanelToggle'
import { PaneRow } from '../PaneRow'
import { useTerminalStore } from '../terminal-session'
import { useSidePanelStore } from '../../../stores/sidePanelStore'
import { useUIStore } from '../../../stores/uiStore'
import { useChatStore } from '../../../stores/chatStore'
import { useCodexStore } from '../../../stores/codexStore'
import { useAgentTaskStore } from '../../../stores/agentTaskStore'
import { useStagedChangesStore } from '../../../stores/stagedChangesStore'
import { useCodexConfirmStore } from '../../../stores/codexConfirmStore'
import { useRAGStore } from '../../../stores/ragStore'
import { useTodoStore } from '../../../stores/todoStore'
import { useCheckpointStore } from '../../../lib/agent-core/checkpoints'
import type { ComponentProps } from 'react'

const ID = 'c1'
const stage = (path = 'a.ts') => useStagedChangesStore.getState().stage(ID, { path, oldContent: 'a\n', newContent: 'b\n', diff: '' })
const plan = () => useCodexStore.getState().setPlanApproval(ID, { planText: 'Do it', previousMode: 'ask' } as never)
const agent = (id: string, conv = ID) => useAgentTaskStore.getState().start({ id, convId: conv, goal: 'look', context: '', background: true, startedAt: Date.now(), controller: new AbortController() })
const view = () => screen.getByTestId('side-panel').getAttribute('data-view')
const mark = () => screen.queryByTestId('panel-mark')
/** The panel the way the app draws it: the chat owns it, the frame holds it,
 *  the switch is in the header. */
const show = (props: ComponentProps<typeof SidePanel>) => render(<><PanelToggle /><PaneRow><main><SidePanel {...props} /></main></PaneRow></>)
const folded = () => useSidePanelStore.setState({ openIn: [] })

// Not a part of jsdom.
Element.prototype.scrollIntoView = () => {}

beforeEach(() => {
  disk.read = () => ({ content: 'hello' })
  disk.entries = [{ name: 'src', path: '/w/src', isDir: true }, { name: 'README.md', path: '/w/README.md', isDir: false }]
  useUIStore.setState({ viewportWidth: 1400 })
  useChatStore.setState({ activeConversationId: ID, conversations: [] })
  useCodexStore.setState({ workingDirectory: '/w', planApprovalByConversation: {} })
  useAgentTaskStore.setState({ byConv: {} })
  useStagedChangesStore.setState({ byChat: {}, notes: {} })
  useTodoStore.setState({ byConversation: {} })
  useTerminalStore.setState({ sessions: {} })
  useSidePanelStore.setState({ openIn: [ID, 'other'], view: {}, file: {}, preview: {}, folded: ['plan'], narrowOpen: null, terminalUp: false })
})
afterEach(cleanup)

describe('its place', () => {
  it('stands after the conversation in the frame of the app, not inside it', () => {
    show({ surface: 'code' })
    const panel = screen.getByTestId('side-panel')
    expect(panel.closest('main')).toBeNull()
    expect(screen.getByRole('main').compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('the overview', () => {
  it('names the folder and lists it, and has no empty places', async () => {
    show({ surface: 'code' })
    expect(await screen.findByText('README.md')).toBeTruthy()
    for (const part of ['overview-tasks', 'overview-changes', 'overview-results', 'overview-documents', 'tasks-plan', 'plan-approval-panel']) expect(screen.queryByTestId(part)).toBeNull()
  })

  it('a plain chat has no folder and no shell, but a place for documents', () => {
    useRAGStore.setState({ documents: { [ID]: [{ id: 'd', name: 'a.pdf' }] } } as never)
    show({ surface: 'chat' })
    expect(screen.queryByTestId('files-tree')).toBeNull()
    expect(screen.queryByTestId('terminal-toggle')).toBeNull()
    expect(screen.getByTestId('overview-documents')).toBeTruthy()
    // An address on this computer can be shown beside any chat.
    fireEvent.click(screen.getByTestId('preview-open'))
    expect(screen.getByTestId('preview-start')).toBeTruthy()
    expect(screen.queryByTestId('panel-foot')).toBeNull()
    act(() => useRAGStore.setState({ documents: {} }))
  })

  it('what waits for the user stands before everything else', async () => {
    useTodoStore.setState({ byConversation: { [ID]: [{ content: 'Read it', status: 'in_progress' }] } } as never)
    stage(); plan(); agent('a1')
    show({ surface: 'code', onApprovePlan: () => {} })
    await screen.findByText('README.md')
    const order = ['plan-approval-panel', 'staged-changes-panel', 'tasks-plan', 'overview-tasks', 'files-tree'].map((id) => screen.getByTestId(id))
    for (let i = 1; i < order.length; i++) expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('what is over makes room: a few rows, a failure first, the rest one click away', () => {
    act(() => {
      for (let i = 1; i <= 7; i++) {
        useAgentTaskStore.getState().start({ id: `a${i}`, convId: ID, goal: `job ${i}`, context: '', background: true, startedAt: i, controller: new AbortController() })
        useAgentTaskStore.getState().finish(`a${i}`, (i === 1 ? { status: 'failed', error: 'no' } : { status: 'done', output: 'ok' }) as never)
      }
    })
    show({ surface: 'code' })
    const tasks = screen.getByTestId('overview-tasks')
    const jobs = () => within(tasks).getAllByText(/^job \d$/).map((e) => e.textContent)
    expect(jobs()).toHaveLength(4)
    expect(jobs()[0]).toBe('job 1')
    fireEvent.click(within(tasks).getByText('3 more finished'))
    expect(jobs()).toHaveLength(7)
  })

  it('a folded part says the one thing worth knowing, and stays folded', () => {
    useTodoStore.setState({ byConversation: { [ID]: [{ content: 'Read it', status: 'completed' }, { content: 'Fix it', status: 'in_progress' }] } } as never)
    show({ surface: 'code' })
    const part = screen.getByTestId('tasks-plan')
    expect(part.textContent).toContain('Fix it')
    expect(part.textContent).not.toContain('Read it')
    fireEvent.click(within(part).getByRole('button', { name: /Plan/ }))
    expect(part.textContent).toContain('Read it')
    expect(useSidePanelStore.getState().folded).toEqual([])
  })
})

describe('a sheet', () => {
  it('covers the overview without taking it apart, and leads back to it', async () => {
    show({ surface: 'code' })
    const row = await screen.findByRole('button', { name: 'README.md' })
    row.focus()
    fireEvent.click(row)
    expect(view()).toBe('file')
    expect(screen.getByTestId('file-preview').textContent).toContain('README.md')
    expect(screen.getByTestId('panel-overview').className).toContain('hidden')
    // The keys follow it, and go back to the row they came from.
    expect(document.activeElement).toBe(screen.getByTestId('panel-sheet'))
    fireEvent.keyDown(screen.getByTestId('panel-sheet'), { key: 'Escape' })
    expect(view()).toBe('overview')
    expect(document.activeElement).toBe(row)
  })

  it('belongs to its chat: another chat shows its own', async () => {
    show({ surface: 'code' })
    fireEvent.click(await screen.findByRole('button', { name: 'README.md' }))
    act(() => useChatStore.setState({ activeConversationId: 'other' }))
    expect(view()).toBe('overview')
    act(() => useChatStore.setState({ activeConversationId: ID }))
    expect(view()).toBe('file')
  })

  it('says what waits in one line, and the comparisons say it themselves', async () => {
    show({ surface: 'code' })
    fireEvent.click(await screen.findByRole('button', { name: 'README.md' }))
    act(() => { stage() })
    // Nothing the user has open is taken away.
    expect(view()).toBe('file')
    fireEvent.click(screen.getByTestId('panel-waiting-line'))
    expect(view()).toBe('changes')
    expect(screen.queryByTestId('panel-waiting-line')).toBeNull()
  })

  it('a plan that waits is on the overview, so its line leads there', async () => {
    show({ surface: 'code', onApprovePlan: () => {} })
    fireEvent.click(await screen.findByRole('button', { name: 'README.md' }))
    act(() => plan())
    expect(screen.getByTestId('panel-waiting-line').textContent).toContain('A plan is waiting for your approval')
    fireEvent.click(screen.getByTestId('panel-waiting-line'))
    expect(view()).toBe('overview')
  })

  it('a plan is said over the comparisons too, they only show the changes that wait', () => {
    show({ surface: 'code', onApprovePlan: () => {} })
    act(() => { useSidePanelStore.getState().show(ID, 'changes'); stage(); plan() })
    expect(view()).toBe('changes')
    expect(screen.getByTestId('panel-waiting-line').textContent).toBe('A plan is waiting for your approvalShow')
    fireEvent.click(screen.getByTestId('panel-waiting-line'))
    expect(view()).toBe('overview')
  })

  it('a click in the conversation opens the file it names, not every file of that name', async () => {
    const file = (path: string) => ({ target: { path, workingDirectory: '/w' }, before: { kind: 'text', content: 'old' } })
    useCheckpointStore.setState({ byConv: { [ID]: [{ messageId: 'm', at: 1, files: Object.fromEntries(['/w/public/index.html', '/w/index.html', '/w/a.ts', '/w/b.ts', '/w/c.ts'].map((p) => [p, file(p)])) }] } } as never)
    show({ surface: 'code' })
    act(() => useSidePanelStore.getState().showChange(ID, 'index.html'))
    const open = () => screen.getAllByTestId('session-change').filter((e) => e.querySelector('[aria-expanded="true"]')).map((e) => e.querySelector('button')!.title)
    await waitFor(() => expect(open()).toEqual(['/w/index.html']))
    // One of a folder the chat has left since is still found by its end.
    act(() => { useCodexStore.setState({ workingDirectory: '/elsewhere' }); useSidePanelStore.getState().showChange(ID, 'b.ts') })
    expect(open()).toContain('/w/b.ts')
    act(() => useCheckpointStore.setState({ byConv: {} }))
  })
})

describe('folded', () => {
  it('a plain chat without anything to show has no switch at all', () => {
    show({ surface: 'chat' })
    expect(screen.queryByTestId('panel-toggle')).toBeNull()
    act(() => useSidePanelStore.getState().setPreview(ID, { kind: 'page', title: 'Shop', code: '<p>' }))
    expect(screen.getByTestId('panel-toggle')).toBeTruthy()
  })

  it('the switch says what waits in words, and opens to it', () => {
    stage(); plan(); folded()
    show({ surface: 'code', onApprovePlan: () => {} })
    expect(screen.queryByTestId('side-panel')).toBeNull()
    expect(mark()!.textContent).toBe('2 waiting')
    expect(screen.getByTestId('panel-toggle').title).toContain('A plan is waiting for your approval, 1 change waiting for you')
    fireEvent.click(screen.getByTestId('panel-toggle'))
    expect(screen.getByTestId('plan-approval-panel')).toBeTruthy()
    expect(mark()).toBeNull()
  })

  it.each([
    ['busy', '1', () => { agent('a1') }],
    ['failed', '1', () => { agent('a1'); useAgentTaskStore.getState().finish('a1', { status: 'failed', error: 'no' } as never) }],
    ['shell', '', () => useTerminalStore.setState({ sessions: { [ID]: { conversationId: ID, id: 's', cwd: '/w', status: 'running' } } })],
  ])('%s', (tone, text, happen) => {
    folded()
    happen()
    show({ surface: 'code' })
    expect(mark()!.getAttribute('data-tone')).toBe(tone)
    expect(mark()!.textContent).toBe(text)
  })
})

describe('moving by itself', () => {
  it('opens for a plan that waits, because its only button is in here', () => {
    folded()
    show({ surface: 'code', onApprovePlan: () => {} })
    act(() => plan())
    expect(screen.getByTestId('plan-approval-panel')).toBeTruthy()
  })

  it('does not open for waiting changes: they have a line in the transcript', () => {
    folded()
    show({ surface: 'code' })
    act(() => { stage() })
    expect(screen.queryByTestId('side-panel')).toBeNull()
    expect(mark()!.textContent).toBe('1 waiting')
  })

  it('opens for the first agent, and stays closed when the user closes it', async () => {
    folded()
    show({ surface: 'code' })
    act(() => { agent('a1') })
    expect(screen.getByTestId('agent-panel')).toBeTruthy()
    fireEvent.click(screen.getByTestId('panel-toggle'))
    act(() => { agent('a2') })
    await waitFor(() => expect(screen.queryByTestId('side-panel')).toBeNull())
    expect(mark()!.textContent).toBe('2')
  })

  it('opening a chat that already waits only marks the switch', () => {
    folded()
    useChatStore.setState({ activeConversationId: 'other' })
    show({ surface: 'code', onApprovePlan: () => {} })
    act(() => { plan() })
    act(() => { useChatStore.setState({ activeConversationId: ID }) })
    expect(screen.queryByTestId('side-panel')).toBeNull()
    expect(mark()!.textContent).toBe('1 waiting')
  })

  it('never covers the conversation in a narrow window', () => {
    useUIStore.setState({ viewportWidth: 420 })
    show({ surface: 'code' })
    act(() => { plan(); agent('a1') })
    expect(screen.queryByTestId('side-panel')).toBeNull()
    expect(mark()).toBeTruthy()
  })
})

describe('the keys and a command that waits in the conversation', () => {
  /** What the agent chat does while it asks (ChatView.tsx): Enter anywhere is a yes. */
  const listen = () => {
    const yes = vi.fn()
    const on = (e: KeyboardEvent) => { if (e.key === 'Enter') yes() }
    window.addEventListener('keydown', on)
    return { yes, stop: () => window.removeEventListener('keydown', on) }
  }
  const enter = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Enter' })

  it('stay in the panel when what had them goes', async () => {
    const chat = listen()
    stage()
    show({ surface: 'code' })
    screen.getByTestId('apply-all').focus()
    act(() => useStagedChangesStore.setState({ byChat: {} }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('side-panel')))
    enter()
    expect(chat.yes).not.toHaveBeenCalled()
    chat.stop()
  })

  it('stay in the sheet that is open, and with a button that is switched off', async () => {
    show({ surface: 'code' })
    fireEvent.click(await screen.findByRole('button', { name: 'README.md' }))
    const back = screen.getByTestId('panel-back') as HTMLButtonElement
    back.focus()
    act(() => { back.disabled = true })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('panel-sheet')))
  })

  it('are not taken back from somebody who left the panel', async () => {
    stage()
    render(<><textarea aria-label="Message" /><PaneRow><main><SidePanel surface="code" /></main></PaneRow></>)
    screen.getByTestId('apply-all').focus()
    screen.getByLabelText('Message').focus()
    act(() => useStagedChangesStore.setState({ byChat: {} }))
    await act(async () => { await new Promise((done) => setTimeout(done, 5)) })
    expect(document.activeElement).toBe(screen.getByLabelText('Message'))
  })

  it('on the switch in the header they are about the panel', () => {
    const chat = listen()
    show({ surface: 'code' })
    screen.getByTestId('panel-toggle').focus()
    enter()
    expect(chat.yes).not.toHaveBeenCalled()
    chat.stop()
  })
})

describe('a file or a comparison that is not the usual', () => {
  const open = (path: string, line?: number) => act(async () => { useSidePanelStore.getState().showFile(ID, path, line) })

  it('says that a file is gone, and passes on every other reason of the backend', async () => {
    // Rust answers with a sentence, not with an Error.
    disk.read = () => { throw 'File not found: /w/gone.ts' }
    show({ surface: 'code' })
    await open('gone.ts')
    expect((await screen.findByText('There is no file at this path.'))).toBeTruthy()
    disk.read = () => { throw 'Permission denied' }
    await open('locked.ts')
    expect(await screen.findByText('Permission denied')).toBeTruthy()
  })

  it('says when the line that was asked for is behind the end of the preview', async () => {
    disk.read = () => ({ content: 'const a = 1\n'.repeat(30_000), encoding: 'utf8' })
    useSidePanelStore.setState({ view: { [ID]: 'file' }, file: { [ID]: { path: 'big.ts', line: 29_000, seq: 1 } } })
    show({ surface: 'code' })
    expect(await screen.findByText(/^Line 29.?000 is further down than this preview goes\.$/, undefined, { timeout: 20_000 })).toBeTruthy()
  }, 30_000)

  it('draws a new file of thousands of lines in steps', async () => {
    const now = Array.from({ length: 3000 }, (_, i) => `l${i}\n`).join('')
    disk.read = () => ({ content: now, encoding: 'utf8' })
    useCheckpointStore.setState({ byConv: { [ID]: [{ messageId: 'm', at: 1, files: { '/w/big.txt': { target: { path: '/w/big.txt', workingDirectory: '/w' }, before: { kind: 'missing' } } } }] } } as never)
    useSidePanelStore.setState({ view: { [ID]: 'changes' } })
    show({ surface: 'code' })
    const drawn = () => document.querySelectorAll('[data-kind]').length
    await waitFor(() => expect(drawn()).toBe(200))
    fireEvent.click(screen.getByText(/^Show 2.?000 more lines$/))
    expect(drawn()).toBe(2200)
    act(() => useCheckpointStore.setState({ byConv: {} }))
  })
})

describe('room for the conversation', () => {
  it('a new chat starts without the panel, also when it is open in the one before', () => {
    useChatStore.setState({ activeConversationId: 'new' })
    show({ surface: 'code' })
    expect(screen.queryByTestId('side-panel')).toBeNull()
    expect(screen.getByTestId('panel-toggle')).toBeTruthy()
    act(() => useChatStore.setState({ activeConversationId: ID }))
    expect(screen.getByTestId('side-panel')).toBeTruthy()
  })

  it('a plain chat with nothing on the overview has no pane of nothing, and way back from a sheet leads to the chat', () => {
    show({ surface: 'chat' })
    expect(screen.queryByTestId('side-panel')).toBeNull()
    act(() => useSidePanelStore.getState().show(ID, 'documents'))
    expect(view()).toBe('documents')
    fireEvent.click(screen.getByTestId('panel-back'))
    expect(useSidePanelStore.getState().openIn).not.toContain(ID)
  })

  it('in a narrow window it makes way for a question, and its switch waits for the answer', () => {
    useUIStore.setState({ viewportWidth: 700 })
    const frame = (asked: boolean) => <><PanelToggle /><PaneRow><main><SidePanel surface="chat" agent asked={asked} /></main></PaneRow></>
    const { rerender } = render(frame(false))
    fireEvent.click(screen.getByTestId('panel-toggle'))
    expect(useSidePanelStore.getState().narrowOpen).toBe(ID)
    rerender(frame(true))
    expect(useSidePanelStore.getState().narrowOpen).toBeNull()
    expect(screen.getByTestId('panel-toggle').getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(screen.getByTestId('panel-toggle'))
    expect(useSidePanelStore.getState().narrowOpen).toBeNull()
    rerender(frame(false))
    fireEvent.click(screen.getByTestId('panel-toggle'))
    expect(useSidePanelStore.getState().narrowOpen).toBe(ID)
  })

  it('the command card of Code is such a question, one of another chat is not', () => {
    useUIStore.setState({ viewportWidth: 700 })
    show({ surface: 'code' })
    const ask = (conversationId: string) => act(() => useCodexConfirmStore.setState({ pending: { toolName: 'shell_execute', command: 'x', cloudReason: false, conversationId } }))
    fireEvent.click(screen.getByTestId('panel-toggle'))
    ask('other')
    expect(useSidePanelStore.getState().narrowOpen).toBe(ID)
    ask(ID)
    expect(useSidePanelStore.getState().narrowOpen).toBeNull()
    act(() => useCodexConfirmStore.setState({ pending: null }))
  })
})

describe('a plan that waits', () => {
  it('stands over the page and not on it, so its button cannot be left alone by a scroll', async () => {
    plan()
    show({ surface: 'code', onApprovePlan: () => {} })
    const card = screen.getByTestId('plan-approval-panel')
    expect(card.closest('.overflow-y-auto')).toBeNull()
    expect((await screen.findByTestId('files-tree')).closest('.overflow-y-auto')).not.toBeNull()
  })

  it('folded away it has no button to run it', () => {
    plan()
    show({ surface: 'code', onApprovePlan: () => {} })
    expect(screen.getByRole('button', { name: /^Approve and run/ })).toBeTruthy()
    fireEvent.click(screen.getByTitle('Hide the full plan'))
    expect(screen.queryByText('Do it')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Approve and run/ })).toBeNull()
  })
})

describe('the preview', () => {
  it('can be cleared, and the server that runs is offered again', () => {
    useSidePanelStore.setState({ view: { [ID]: 'preview' }, preview: { [ID]: { kind: 'page', title: 'Shop', code: '<p>' } } })
    show({ surface: 'code' })
    fireEvent.click(screen.getByTestId('preview-clear'))
    expect(useSidePanelStore.getState().preview[ID]).toBeUndefined()
    expect(screen.getByTestId('preview-start')).toBeTruthy()
  })
})

describe('a document the agent made', () => {
  it('stands under Results and not under Changes as well, an edited file stays there', async () => {
    disk.read = () => ({ content: 'now', encoding: 'utf8' })
    const call = (path: string) => ({ id: path, toolName: 'file_write', args: { path }, status: 'completed', result: 'ok', timestamp: 1, completedAt: 2 })
    useChatStore.setState({ conversations: [{ id: ID, title: 't', model: 'm', systemPrompt: '', createdAt: 0, updatedAt: 0, messages: [{ id: 'm', role: 'assistant', content: '', timestamp: 1, agentBlocks: [{ id: 'b', type: 'tool_call', toolCall: call('report.md') }] }] }] } as never)
    const file = (path: string, kind: string) => ({ target: { path, workingDirectory: '/w' }, before: kind === 'text' ? { kind, content: 'old' } : { kind } })
    useCheckpointStore.setState({ byConv: { [ID]: [{ messageId: 'm', at: 1, files: { a: file('/w/report.md', 'missing'), b: file('/w/a.ts', 'text') } }] } } as never)
    show({ surface: 'code' })
    await waitFor(() => expect(screen.getAllByTestId('overview-change').map((e) => e.textContent)).toEqual([expect.stringContaining('a.ts')]))
    expect(screen.getByTestId('overview-results').textContent).toContain('report.md')
    act(() => useCheckpointStore.setState({ byConv: {} }))
  })
})

describe('the folder changes without the agent', () => {
  it('is read again when the user comes back to the window', async () => {
    show({ surface: 'code' })
    await screen.findByText('README.md')
    disk.entries = [...disk.entries, { name: 'mine.txt', path: '/w/mine.txt', isDir: false }]
    fireEvent(window, new Event('focus'))
    expect(await screen.findByText('mine.txt', undefined, { timeout: 4000 })).toBeTruthy()
  })
})
