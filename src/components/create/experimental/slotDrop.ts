// A drop place inside the stage (a reference tile row, the end image). The
// stage around it takes dropped files too, for "the same edit for several
// images", so a drop on a place must end there: without that, one file became
// a reference and an entry of the list, and Create ran more than once
// (A183, Discord 26.12.2026).
import type { DragEvent } from 'react'

/** Over a place. One that takes nothing right now (all slots used) asks for the
 *  "not here" cursor; the Mac's WebKit still drops a file, so dropOnSlot counts
 *  on its own. It claims the event either way: left alone, the browser would
 *  open the file in place of the app. */
export function dragOverSlot(e: DragEvent, takes: boolean): void {
  e.preventDefault()
  e.stopPropagation()
  if (!takes) e.dataTransfer.dropEffect = 'none'
}

/** On a place: the drop is the place's own, whether it takes the file or not. */
export function dropOnSlot(e: DragEvent): void {
  e.preventDefault()
  e.stopPropagation()
}
