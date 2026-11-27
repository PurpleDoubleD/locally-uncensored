// @vitest-environment jsdom
/**
 * A59 (Discord, 21.11. and 24.11.2026): "Paste" in the right-click menu of
 * the prompt did nothing while Ctrl+V worked, and the menu had no Delete.
 * The web view refuses `navigator.clipboard.readText()` in the app; the menu
 * now reads the clipboard through the backend (commands/clipboard.rs).
 *
 * Run: npx vitest run src/components/ui/__tests__/paste-and-delete-a59.test.tsx
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render, screen, fireEvent, act } from '@testing-library/react'

const env = vi.hoisted(() => ({ clipboard: 'from the clipboard' as string | null, calls: [] as string[] }))
vi.mock('../../../api/backend', async (o) => ({
  ...(await o<typeof import('../../../api/backend')>()),
  isTauri: () => true,
  backendCall: vi.fn(async (cmd: string) => {
    env.calls.push(cmd)
    if (cmd === 'spell_suggestions') return { misspelled: false, suggestions: [] }
    if (cmd === 'read_clipboard_text') return env.clipboard
    throw new Error(`unexpected ${cmd}`)
  }),
}))

import { TextContextMenu } from '../TextContextMenu'

/** jsdom has no editing commands: stand in for the web view's. */
function editingCommands(ta: HTMLTextAreaElement) {
  const exec = vi.fn((cmd: string, _ui?: boolean, text?: string) => {
    const [a, b] = [ta.selectionStart, ta.selectionEnd]
    if (cmd === 'insertText') ta.value = ta.value.slice(0, a) + (text ?? '') + ta.value.slice(b)
    if (cmd === 'delete') ta.value = ta.value.slice(0, a) + ta.value.slice(b)
    return true
  })
  Object.assign(document, { execCommand: exec })
  return exec
}

async function openMenu(ta: HTMLTextAreaElement, from: number, to: number) {
  ta.focus()
  ta.setSelectionRange(from, to)
  act(() => { ta.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })) })
  await screen.findByRole('menu')
}

beforeEach(() => {
  env.clipboard = 'from the clipboard'
  env.calls = []
  vi.stubEnv('DEV', false)
  // As the app's web view answers: the page may not read the clipboard.
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}), readText: vi.fn(async () => { throw new DOMException('Read permission denied.', 'NotAllowedError') }) } })
})
afterEach(() => { cleanup(); vi.unstubAllEnvs() })

describe('A59: paste and delete in the prompt field', () => {
  it('Paste puts the clipboard text at the caret although the web view refuses the read', async () => {
    render(<><textarea data-testid="prompt" defaultValue="a  at dusk" /><TextContextMenu /></>)
    const ta = screen.getByTestId('prompt') as HTMLTextAreaElement
    const exec = editingCommands(ta)
    await openMenu(ta, 2, 2)
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Paste' })) })
    expect(env.calls).toContain('read_clipboard_text')
    expect(exec).toHaveBeenCalledWith('insertText', false, 'from the clipboard')
    expect(ta.value).toBe('a from the clipboard at dusk')
  })

  it('an empty clipboard leaves the field as it was', async () => {
    env.clipboard = null
    render(<><textarea data-testid="prompt" defaultValue="keep me" /><TextContextMenu /></>)
    const ta = screen.getByTestId('prompt') as HTMLTextAreaElement
    const exec = editingCommands(ta)
    await openMenu(ta, 4, 4)
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Paste' })) })
    expect(exec).not.toHaveBeenCalledWith('insertText', expect.anything(), expect.anything())
    expect(ta.value).toBe('keep me')
  })

  it('Delete removes the selected words and nothing else', async () => {
    render(<><textarea data-testid="prompt" defaultValue="a lighthouse at dusk" /><TextContextMenu /></>)
    const ta = screen.getByTestId('prompt') as HTMLTextAreaElement
    editingCommands(ta)
    await openMenu(ta, 2, 13)
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' })) })
    expect(ta.value).toBe('a at dusk')
  })

  it('NEGATIVE CONTROL: no selection or a read-only field offers no Delete', async () => {
    render(<><textarea data-testid="empty-sel" defaultValue="abc" /><textarea data-testid="ro" readOnly defaultValue="abc" /><TextContextMenu /></>)
    await openMenu(screen.getByTestId('empty-sel') as HTMLTextAreaElement, 1, 1)
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull()
    cleanup()
    render(<><textarea data-testid="ro" readOnly defaultValue="abc" /><TextContextMenu /></>)
    await openMenu(screen.getByTestId('ro') as HTMLTextAreaElement, 0, 2)
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull()
  })
})
