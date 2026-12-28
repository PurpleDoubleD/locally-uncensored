import { useState, type ReactNode } from 'react'
import { PanelSlotContext } from './slot'

/** The row of panes in the app frame, and at its end the place of the right
 *  panel. That is a pane of its own like the chat list, drawn by the chat that
 *  owns it (SidePanel.tsx). */
export function PaneRow({ className, children }: { className?: string; children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  return (
    <PanelSlotContext.Provider value={slot}>
      <div className={className}>
        {children}
        <div ref={setSlot} className="contents" />
      </div>
    </PanelSlotContext.Provider>
  )
}
