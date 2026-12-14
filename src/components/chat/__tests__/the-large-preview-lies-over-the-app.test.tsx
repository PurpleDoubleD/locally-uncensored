// @vitest-environment jsdom
/**
 * Mac test 3.1.7, finding 1: "Open large" was drawn inside the chat column, so
 * the sidebar cut it on the left, the composer lay over its bottom and the
 * Mobile and Tablet buttons were half hidden. The large view now sits on
 * document.body, over the whole app, and closes with X and Esc.
 *
 * Run: npx vitest run src/components/chat/__tests__/the-large-preview-lies-over-the-app.test.tsx
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

// The panel and its frame are not what is measured here, and stay as they are.
vi.mock('../HtmlPreviewPanel', () => ({
  HtmlPreviewPanel: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="panel"><button aria-label="Close preview" onClick={onClose}>x</button></div>
  ),
}))

import { HtmlPreviewModal } from '../HtmlPreviewModal'

afterEach(cleanup)

function inChatColumn(onClose = vi.fn()) {
  // A stand in for the message box that used to clip the overlay.
  const column = document.createElement('div')
  column.setAttribute('data-testid', 'chat-column')
  document.body.appendChild(column)
  render(<HtmlPreviewModal code="<h1>hi</h1>" language="html" onClose={onClose} />, { container: column })
  return { column, onClose }
}

describe('the large HTML preview', () => {
  it('is drawn on document.body, not inside the chat', () => {
    const { column } = inChatColumn()
    const dialog = screen.getByRole('dialog')
    expect(column.contains(dialog)).toBe(false)
    // The scrim is a direct child of body, the only place nothing can clip it.
    expect(dialog.parentElement?.parentElement).toBe(document.body)
    expect(dialog.parentElement?.className).toContain('fixed inset-0')
    column.remove()
  })

  it('takes the focus and closes with Esc', () => {
    const { column, onClose } = inChatColumn()
    expect(document.activeElement).toBe(screen.getByRole('dialog'))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    column.remove()
  })

  it('closes with X', () => {
    const { column, onClose } = inChatColumn()
    fireEvent.click(screen.getByLabelText('Close preview'))
    expect(onClose).toHaveBeenCalledTimes(1)
    column.remove()
  })
})
