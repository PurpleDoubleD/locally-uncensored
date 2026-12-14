/**
 * The stopped steps of this app session, by tool call id (3.1.8,
 * lib/agent-block.ts). The step card reads its block here.
 *
 * Written only by LU's gate code (lib/agent-block-live.ts), never from the
 * text of a result. Not persisted: after a restart the card keeps the result
 * text, and the buttons are gone, as with every other card of a past run.
 */
import { create } from 'zustand'
import type { AgentBlock } from '../lib/agent-block'

/** What the card may offer for a block. */
export interface BlockOffer {
  /** The folder "Allow this folder for this chat" adds, as Rust named it. */
  folder?: string
  /** Why that folder cannot be allowed. Then only the second button stays. */
  folderRefused?: string
  /** "Work on whole computer": the sandbox switch is on and can be turned off. */
  computer: boolean
}

export interface BlockEntry {
  block: AgentBlock
  convId: string | null
  /** null: message only (closed place, a turn from the phone or a watcher, no desktop). */
  offer: BlockOffer | null
  /** What the user allowed from this card, once they did. */
  granted?: { folder: string } | { computer: true }
}

interface BlockState {
  entries: Record<string, BlockEntry>
  note: (toolCallId: string, entry: BlockEntry) => void
  grant: (toolCallId: string, granted: NonNullable<BlockEntry['granted']>) => void
}

export const useAgentBlockStore = create<BlockState>((set) => ({
  entries: {},
  note: (toolCallId, entry) => set((s) => ({ entries: { ...s.entries, [toolCallId]: entry } })),
  grant: (toolCallId, granted) =>
    set((s) => {
      const e = s.entries[toolCallId]
      return e ? { entries: { ...s.entries, [toolCallId]: { ...e, granted } } } : s
    }),
}))

/** Does this step carry a block the card shows? */
export function hasAgentBlock(toolCallId: string | undefined): boolean {
  return !!toolCallId && !!useAgentBlockStore.getState().entries[toolCallId]
}
