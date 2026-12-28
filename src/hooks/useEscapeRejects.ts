import { useEffect, useRef } from 'react'

/** Where Escape belongs to what the user is doing, not to the question. An
 *  empty message box is not that: the focus rests there after every send. */
function busy(target: Element): boolean {
  if (target instanceof HTMLTextAreaElement && target.value === '') return !!target.closest('[role="dialog"]')
  return !!target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')
}

/**
 * Escape says no to the approval that is on screen, wherever the focus is
 * except in a field with something in it or a dialog.
 *
 * No key says yes here, and none may be added. Until 4.0.0 the chat and the
 * voice surface also took Enter, window-wide, as Approve: with the focus on
 * Reject, Enter ran the command (the listener answered yes and kept the key
 * from the button). A yes is the Approve button itself: a click, or Enter or
 * Space while it has the focus, which the browser does without us.
 *
 * `id` names the question. `reject` gets the id that was on screen, and a held
 * key counts once, so it never reaches the question behind it.
 */
export function useEscapeRejects(id: string | null, reject: (id: string) => void): void {
  const latest = useRef(reject)
  useEffect(() => { latest.current = reject })
  useEffect(() => {
    if (id === null) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.repeat || e.defaultPrevented) return
      const target = e.target
      if (target instanceof Element && busy(target)) return
      e.preventDefault()
      latest.current(id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [id])
}

/**
 * True for the second click of a double click. The next question can stand in
 * the same place by then: a double click on Approve approved it unseen. So a
 * yes ignores it. A no does not need to.
 */
export const isSecondClick = (e: { detail: number }): boolean => e.detail > 1
