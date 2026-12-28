import { createContext, useContext } from 'react'

/** The place of the right panel in the app's frame (PaneRow.tsx): undefined
 *  where there is no frame around the chat (a test of one view), null until
 *  the frame has drawn it. */
export const PanelSlotContext = createContext<HTMLElement | null | undefined>(undefined)

export const usePanelSlot = () => useContext(PanelSlotContext)
