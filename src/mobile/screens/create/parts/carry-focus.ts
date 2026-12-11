/**
 * The prompt of Create keeps the focus when its arrangement moves it (A134).
 *
 * The composer of Create stands in the fixed footer when the page is tall and
 * at the top of the column when it is low or wide (CreatePage, ComputerSurface).
 * A change of arrangement puts the field somewhere else in the tree, React
 * builds it anew, and the new field has no focus. Android takes the keyboard
 * away as soon as no text field has the focus, the window grows back, the
 * old arrangement returns: the keyboard opened and closed at once.
 *
 * ui/screen-shape.ts holds the arrangement while a field is being edited
 * (M1, 30.10.). That hold depends on three things being exactly the same at
 * the moment the keyboard resizes the window: the field already has the
 * focus, the width did not move by a pixel, the text unit did not move. A
 * customer on Android 16 (Samsung S23 FE, 11.12.) had the keyboard close in
 * every Create field again while the chat, whose field never moves, kept it.
 *
 * So the field itself does not depend on the hold any more. When a prompt that
 * has the focus is taken out, its place in the text is noted; the prompt that
 * is built in its stead within the same commit takes the focus back before the
 * page is drawn. The WebView never sees a moment without a focused text field
 * and the keyboard stays.
 */
import { useLayoutEffect, type RefObject } from 'react'

interface Carried {
  slot: string
  start: number
  end: number
  scrollTop: number
  at: number
}

/** A note older than this is not taken: the field went away for another reason (another tab, another page). */
export const CARRY_MS = 1000

let carried: Carried | null = null

/** Pure: may the field that is built now take the focus that `note` describes. */
export function takesCarried(note: Carried | null, slot: string, now: number): boolean {
  return note !== null && note.slot === slot && now - note.at >= 0 && now - note.at < CARRY_MS
}

/**
 * Keep the focus of the field `ref` across a move to another place in the tree.
 * `slot` names the field (one per surface), `present` is false while the field is not rendered.
 */
export function useCarriedFocus(ref: RefObject<HTMLTextAreaElement | HTMLInputElement | null>, slot: string, present = true): void {
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !present) return
    const note = carried
    if (note && note.slot === slot) carried = null
    if (takesCarried(note, slot, Date.now()) && note && document.activeElement !== el) {
      el.focus({ preventScroll: true })
      const length = el.value.length
      try {
        el.setSelectionRange(Math.min(note.start, length), Math.min(note.end, length))
      } catch {
        // A field type without a selection: the focus is what counts.
      }
      el.scrollTop = note.scrollTop
    }
    return () => {
      // Runs while the old field is still in the document, before the new one is built (same commit).
      if (document.activeElement !== el) return
      carried = { slot, start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length, scrollTop: el.scrollTop, at: Date.now() }
    }
  }, [ref, slot, present])
}

/** Only for tests. */
export function __resetCarriedFocusForTests(): void {
  carried = null
}
