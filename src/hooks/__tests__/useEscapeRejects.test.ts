/**
 * @vitest-environment jsdom
 *
 * Escape says no to the question on screen; no key says yes. The real keys on
 * the real buttons are in e2e/approval-keys.spec.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, renderHook } from '@testing-library/react'
import { isSecondClick, useEscapeRejects } from '../useEscapeRejects'

afterEach(() => { cleanup(); document.body.innerHTML = '' })

function mount(id: string | null) {
  const reject = vi.fn()
  const hook = renderHook(({ id }: { id: string | null }) => useEscapeRejects(id, reject), { initialProps: { id } })
  return { reject, ...hook }
}
const put = (html: string) => { document.body.innerHTML = html; return document.body.querySelector('[data-t]')! }

describe('useEscapeRejects', () => {
  it('Escape rejects the named question, also from a focused button', () => {
    const { reject } = mount('a')
    fireEvent.keyDown(put('<button data-t>Approve</button>'), { key: 'Escape' })
    expect(reject.mock.calls).toEqual([['a']])
  })

  it('Escape rejects from the empty message box, where the focus rests after a send', () => {
    const { reject } = mount('a')
    fireEvent.keyDown(put('<textarea data-t></textarea>'), { key: 'Escape' })
    expect(reject.mock.calls).toEqual([['a']])
  })

  it.each(['Enter', ' ', 'y', 'Tab'])('the key "%s" answers nothing and is left to the browser', (key) => {
    const { reject } = mount('a')
    const notPrevented = fireEvent.keyDown(put('<button data-t>Reject</button>'), { key })
    expect(reject).not.toHaveBeenCalled()
    expect(notPrevented).toBe(true)
  })

  it.each([
    '<textarea data-t>half a message</textarea>', '<div role="dialog"><textarea data-t></textarea></div>', '<input data-t>', '<select data-t></select>',
    '<div contenteditable="true"><b data-t>x</b></div>', '<div role="dialog"><button data-t>x</button></div>',
  ])('Escape stays with a field or a dialog: %s', (html) => {
    const { reject } = mount('a')
    fireEvent.keyDown(put(html), { key: 'Escape' })
    expect(reject).not.toHaveBeenCalled()
  })

  it('a held Escape, or one somebody else took, does not reach the next question', () => {
    const { reject, rerender } = mount('a')
    fireEvent.keyDown(document.body, { key: 'Escape' })
    rerender({ id: 'b' })
    fireEvent.keyDown(document.body, { key: 'Escape', repeat: true })
    const taken = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    taken.preventDefault()
    document.body.dispatchEvent(taken)
    expect(reject.mock.calls).toEqual([['a']])
  })

  it('without a question Escape is nobody\'s', () => {
    const { reject } = mount(null)
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(true)
    expect(reject).not.toHaveBeenCalled()
  })

  it('the second click of a double click is not a yes; a key press and a single click are', () => {
    expect([0, 1, 2, 3].map((detail) => isSecondClick({ detail }))).toEqual([false, false, true, true])
  })
})
