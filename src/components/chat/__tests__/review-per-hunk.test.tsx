/**
 * @vitest-environment jsdom
 *
 * The review panel (Code tab, Ask mode): every hunk has its own Accept and
 * Reject, a decided hunk folds and can be undone, the last decision resolves
 * the file. In the transcript only one line stands.
 *
 * Run: npx vitest run src/components/chat/__tests__/review-per-hunk.test.tsx
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement } from 'react'
import { render, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'

const lib = vi.hoisted(() => ({
  applyStagedChange: vi.fn(async () => true),
  rejectStagedChange: vi.fn(),
  rejectAllStagedChanges: vi.fn(),
}))
vi.mock('../../../lib/staged-apply', () => lib)

const { StagedChangesPanel, StagedChangesBar } = await import('../StagedChangesPanel')
const { useStagedChangesStore } = await import('../../../stores/stagedChangesStore')

const CHAT = 'chat-review'
const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
const edited = [...base]
edited[1] = 'TOP EDIT'
edited[25] = 'BOTTOM EDIT'

function stageTwoHunks(): string {
  return useStagedChangesStore.getState().stage(CHAT, {
    path: './src/a.ts',
    oldContent: base.join('\n') + '\n',
    newContent: edited.join('\n') + '\n',
    diff: '',
  })
}

beforeEach(() => {
  useStagedChangesStore.setState({ byChat: {}, notes: {} })
  Object.values(lib).forEach((f) => f.mockClear())
})
afterEach(cleanup)

describe('per hunk review', () => {
  it('shows each hunk with its own Accept and Reject', () => {
    stageTwoHunks()
    render(createElement(StagedChangesPanel, { chatId: CHAT }))
    const hunks = screen.getAllByTestId('staged-hunk')
    expect(hunks).toHaveLength(2)
    for (const h of hunks) {
      expect(within(h).getByTestId('hunk-accept')).toBeTruthy()
      expect(within(h).getByTestId('hunk-reject')).toBeTruthy()
    }
    expect(screen.getByText('src/a.ts')).toBeTruthy()
    expect(screen.getByText('1 change waiting')).toBeTruthy()
  })

  it('a rejected hunk folds, says so, and Undo opens it again', () => {
    const id = stageTwoHunks()
    render(createElement(StagedChangesPanel, { chatId: CHAT }))
    fireEvent.click(within(screen.getAllByTestId('staged-hunk')[0]).getByTestId('hunk-reject'))
    const first = screen.getAllByTestId('staged-hunk')[0]
    expect(first.getAttribute('data-decision')).toBe('rejected')
    expect(within(first).getByText('Rejected')).toBeTruthy()
    expect(first.querySelector('[data-kind]')).toBeNull()
    expect(screen.getByTestId('staged-change-rejected-count').textContent).toBe('1 of 2 rejected')
    expect(useStagedChangesStore.getState().get(CHAT, id)?.hunkDecisions).toEqual({ 0: 'rejected' })
    // Not every hunk is decided yet: nothing is written.
    expect(lib.applyStagedChange).not.toHaveBeenCalled()

    fireEvent.click(within(first).getByTestId('hunk-undo'))
    expect(screen.getAllByTestId('staged-hunk')[0].getAttribute('data-decision')).toBe('open')
  })

  it('the last decision applies the file with the rejected hunk left out', async () => {
    const id = stageTwoHunks()
    render(createElement(StagedChangesPanel, { chatId: CHAT }))
    fireEvent.click(within(screen.getAllByTestId('staged-hunk')[0]).getByTestId('hunk-reject'))
    fireEvent.click(within(screen.getAllByTestId('staged-hunk')[1]).getByTestId('hunk-accept'))
    await waitFor(() => expect(lib.applyStagedChange).toHaveBeenCalledOnce())
    const [, change] = lib.applyStagedChange.mock.calls[0] as unknown as [string, { id: string; hunkDecisions: unknown }]
    expect(change.id).toBe(id)
    expect(change.hunkDecisions).toEqual({ 0: 'rejected', 1: 'accepted' })
  })

  it('rejecting every hunk rejects the file', () => {
    stageTwoHunks()
    render(createElement(StagedChangesPanel, { chatId: CHAT }))
    fireEvent.click(within(screen.getAllByTestId('staged-hunk')[0]).getByTestId('hunk-reject'))
    fireEvent.click(within(screen.getAllByTestId('staged-hunk')[1]).getByTestId('hunk-reject'))
    expect(lib.rejectStagedChange).toHaveBeenCalledOnce()
    expect(lib.applyStagedChange).not.toHaveBeenCalled()
  })

  it('file and all buttons still work', async () => {
    stageTwoHunks()
    useStagedChangesStore.getState().stage(CHAT, { path: 'b.ts', oldContent: '', newContent: 'x\n', diff: '' })
    render(createElement(StagedChangesPanel, { chatId: CHAT }))
    fireEvent.click(screen.getAllByTestId('staged-change-reject')[0])
    expect(lib.rejectStagedChange).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByTestId('reject-all'))
    expect(lib.rejectAllStagedChanges).toHaveBeenCalledWith(CHAT)
    fireEvent.click(screen.getByTestId('apply-all'))
    await waitFor(() => expect(lib.applyStagedChange).toHaveBeenCalled())
  })
})

describe('one file waits', () => {
  it('its two buttons are the ones on top, not a second pair', async () => {
    stageTwoHunks()
    render(createElement(StagedChangesPanel, { chatId: CHAT }))
    expect(screen.getByTestId('reject-all').textContent).toBe('Reject')
    expect(screen.getByTestId('apply-all').textContent).toBe('Apply')
    expect(screen.queryByTestId('staged-change-accept')).toBeNull()
    // A part of it rejected: now the rest can be applied at the file too.
    fireEvent.click(screen.getAllByTestId('hunk-reject')[0])
    expect(screen.getByTestId('staged-change-accept').title).toBe('Apply the rest')
  })

  it('the overview shows its first lines and leads to all of it', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n')
    useStagedChangesStore.getState().stage(CHAT, { path: 'long.md', oldContent: '', newContent: lines, diff: '' })
    const onShowAll = vi.fn()
    render(createElement(StagedChangesPanel, { chatId: CHAT, brief: true, onShowAll }))
    expect(screen.queryByText('line 40')).toBeNull()
    fireEvent.click(screen.getByText('Show the whole change'))
    expect(onShowAll).toHaveBeenCalledOnce()
  })
})

describe('the line in the transcript', () => {
  it('counts, opens the panel, and decides everything at once', () => {
    stageTwoHunks()
    useStagedChangesStore.getState().stage(CHAT, { path: 'b.ts', oldContent: '', newContent: 'x\n', diff: '' })
    const onReview = vi.fn()
    render(createElement(StagedChangesBar, { chatId: CHAT, onReview }))
    const bar = screen.getByTestId('staged-changes-bar')
    expect(within(bar).getByText('2 changes waiting')).toBeTruthy()
    // The diffs are in the panel, not over the transcript.
    expect(screen.queryByTestId('staged-changes-list')).toBeNull()
    fireEvent.click(within(bar).getByTestId('staged-changes-review'))
    expect(onReview).toHaveBeenCalledOnce()
    fireEvent.click(within(bar).getByTestId('reject-all'))
    expect(lib.rejectAllStagedChanges).toHaveBeenCalledWith(CHAT)
  })

  it('a change that could not be applied opens the panel, where the reason stands', async () => {
    stageTwoHunks()
    lib.applyStagedChange.mockRejectedValueOnce(new Error('disk is full'))
    const onReview = vi.fn()
    render(createElement('div', null, createElement(StagedChangesBar, { chatId: CHAT, onReview }), createElement(StagedChangesPanel, { chatId: CHAT })))
    fireEvent.click(within(screen.getByTestId('staged-changes-bar')).getByTestId('apply-all'))
    await waitFor(() => expect(onReview).toHaveBeenCalled())
    expect(screen.getByTestId('staged-change').textContent).toContain('disk is full')
  })

  it('is not there when nothing waits', () => {
    render(createElement(StagedChangesBar, { chatId: CHAT, onReview: () => {} }))
    expect(screen.queryByTestId('staged-changes-bar')).toBeNull()
  })
})

describe('a very long change', () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('')
  const drawn = () => document.querySelectorAll('[data-kind]').length

  it('a new file of thousands of lines, one single hunk, keeps to the limit and grows by a click', () => {
    useStagedChangesStore.getState().stage(CHAT, { path: 'big.txt', oldContent: '', newContent: lines(3000), diff: '' })
    render(createElement(StagedChangesPanel, { chatId: CHAT }))
    expect(drawn()).toBe(160)
    fireEvent.click(screen.getByText(/^Show 2.?000 more lines$/))
    expect(drawn()).toBe(2160)
    fireEvent.click(screen.getByText('Show 840 more lines'))
    expect(drawn()).toBe(3000)
    expect(screen.queryByText(/^Show .* more/)).toBeNull()
  })
})
