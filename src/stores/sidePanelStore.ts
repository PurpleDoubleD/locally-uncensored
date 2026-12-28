import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { safeJSONStorage } from '../lib/storage-quota'
import { isNarrowViewport, readViewportWidth, useUIStore } from './uiStore'

/**
 * The right panel (4.0.0): one column beside the conversation with a view per
 * tab. It replaces three columns that each had their own width, their own
 * collapsed state and their own handle (Explorer, background agents, Document
 * Chat).
 *
 * Kept over a restart: the width, and per surface whether the panel is open
 * and on which tab. What a tab points AT (a file, a page, a picture) belongs
 * to one conversation and to this session, so it is not kept.
 */

/** Where the panel stands. Code opens with it, a chat starts without. */
export type PanelSurface = 'code' | 'chat'

export type PanelTab = 'files' | 'changes' | 'tasks' | 'terminal' | 'preview' | 'results' | 'documents'

export const PANEL_TABS: readonly PanelTab[] = ['files', 'changes', 'tasks', 'terminal', 'preview', 'results', 'documents']

export const PANEL_DEFAULT_WIDTH = 340
export const PANEL_MIN_WIDTH = 280
/** What the conversation keeps beside the panel. */
const CONVERSATION_MIN_WIDTH = 380

/** `room` is what the conversation and the panel share. The panel takes at
 *  most two thirds of it, and never so much that the conversation beside it
 *  stops being readable. */
export function clampPanelWidth(width: number, room: number): number {
  const all = Number.isFinite(room) && room > 0 ? room : 0
  const max = Math.max(PANEL_MIN_WIDTH, Math.min(Math.floor((all * 2) / 3), all - CONVERSATION_MIN_WIDTH))
  if (!Number.isFinite(width)) return Math.min(PANEL_DEFAULT_WIDTH, max)
  return Math.round(Math.min(Math.max(width, PANEL_MIN_WIDTH), max))
}

/** What the Preview tab shows. */
export type PreviewTarget =
  /** A page the model wrote. */
  | { kind: 'page'; title: string; code: string; language?: string }
  /** A server on this computer. */
  | { kind: 'server'; url: string }

/** What a click in the conversation asked for. `seq` grows with every click,
 *  so the same file opens again after the user went somewhere else. */
export interface FileFocus { path: string; line?: number; seq: number }

interface PerSurface<T> { code: T; chat: T }

interface SidePanelState {
  width: number
  open: PerSurface<boolean>
  tab: PerSurface<PanelTab>
  /** The panel that is on screen now, and whether it has a Files view. The
   *  conversation only offers to open something there while it is. */
  mounted: { surface: PanelSurface; files: boolean } | null
  /** In a narrow window the panel lies over the conversation. That is a state
   *  of the window and never written down. */
  narrowOpen: boolean
  fileFocus: Record<string, FileFocus | undefined>
  changeFocus: Record<string, FileFocus | undefined>
  /** The result that is open in the Results view. */
  resultFocus: Record<string, string | undefined>
  preview: Record<string, PreviewTarget | undefined>

  setWidth: (width: number, room: number) => void
  setOpen: (surface: PanelSurface, open: boolean) => void
  toggle: (surface: PanelSurface) => void
  setTab: (surface: PanelSurface, tab: PanelTab) => void
  /** Open the panel on this tab: a click in the conversation, a shortcut, or
   *  a question that waits for the user. */
  show: (surface: PanelSurface, tab: PanelTab) => void
  showFile: (surface: PanelSurface, conversationId: string, path: string, line?: number) => void
  showChange: (surface: PanelSurface, conversationId: string, path: string) => void
  showResult: (surface: PanelSurface, conversationId: string, id: string) => void
  closeResult: (conversationId: string) => void
  showPreview: (surface: PanelSurface, conversationId: string, target: PreviewTarget) => void
  clearPreview: (conversationId: string) => void
}

let seq = 0
const nextSeq = () => ++seq

/** The old Explorer kept its width and whether it was folded in the UI store
 *  (until 3.1.10). What a stored UI state still carries of it. */
export function legacyPanelState(old: { explorerWidth?: unknown; explorerCollapsed?: unknown }): { width?: number; codeOpen?: boolean } {
  return {
    // 280 was the default there and says nothing about a wish.
    ...(typeof old.explorerWidth === 'number' && old.explorerWidth !== 280 ? { width: old.explorerWidth } : {}),
    ...(typeof old.explorerCollapsed === 'boolean' ? { codeOpen: !old.explorerCollapsed } : {}),
  }
}

const isTab = (v: unknown): v is PanelTab => PANEL_TABS.includes(v as PanelTab)

export const useSidePanelStore = create<SidePanelState>()(
  persist(
    (set, get) => {
      const old = legacyPanelState(useUIStore.getState() as object)
      const narrow = () => isNarrowViewport(useUIStore.getState().viewportWidth)
      return {
        width: clampPanelWidth(old.width ?? PANEL_DEFAULT_WIDTH, readViewportWidth()),
        open: { code: old.codeOpen ?? true, chat: false },
        tab: { code: 'files', chat: 'results' },
        mounted: null,
        narrowOpen: false,
        fileFocus: {},
        changeFocus: {},
        resultFocus: {},
        preview: {},

        setWidth: (width, room) => set({ width: clampPanelWidth(width, room) }),
        setOpen: (surface, open) =>
          set((s) => (narrow() ? { narrowOpen: open } : { open: { ...s.open, [surface]: open } })),
        toggle: (surface) => {
          const s = get()
          s.setOpen(surface, !(narrow() ? s.narrowOpen : s.open[surface]))
        },
        setTab: (surface, tab) => set((s) => ({ tab: { ...s.tab, [surface]: tab } })),
        show: (surface, tab) => {
          get().setTab(surface, tab)
          get().setOpen(surface, true)
        },
        showFile: (surface, id, path, line) => {
          set((s) => ({ fileFocus: { ...s.fileFocus, [id]: { path, line, seq: nextSeq() } } }))
          get().show(surface, 'files')
        },
        showChange: (surface, id, path) => {
          set((s) => ({ changeFocus: { ...s.changeFocus, [id]: { path, seq: nextSeq() } } }))
          get().show(surface, 'changes')
        },
        showResult: (surface, id, resultId) => {
          set((s) => ({ resultFocus: { ...s.resultFocus, [id]: resultId } }))
          get().show(surface, 'results')
        },
        closeResult: (id) => set((s) => ({ resultFocus: { ...s.resultFocus, [id]: undefined } })),
        showPreview: (surface, id, target) => {
          set((s) => ({ preview: { ...s.preview, [id]: target } }))
          get().show(surface, 'preview')
        },
        clearPreview: (id) => set((s) => ({ preview: { ...s.preview, [id]: undefined } })),
      }
    },
    {
      name: 'lu-side-panel',
      storage: safeJSONStorage(),
      version: 1,
      // The first version. `merge` below checks every field on its own.
      migrate: (persisted) => persisted as SidePanelState,
      partialize: (s) => ({ width: s.width, open: s.open, tab: s.tab }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<Pick<SidePanelState, 'width' | 'open' | 'tab'>>
        return {
          ...current,
          ...(typeof p.width === 'number' ? { width: p.width } : {}),
          open: { ...current.open, ...p.open },
          tab: {
            code: isTab(p.tab?.code) ? p.tab.code : current.tab.code,
            chat: isTab(p.tab?.chat) ? p.tab.chat : current.tab.chat,
          },
        }
      },
    },
  ),
)

// What came from the old Explorer is written down now: the UI store drops the
// old fields with its next change, and the next start would not find them.
if (Object.keys(legacyPanelState(useUIStore.getState() as object)).length > 0) useSidePanelStore.setState({})

/** Whether the panel stands open on this surface right now. */
export function usePanelOpen(surface: PanelSurface): boolean {
  const narrow = useUIStore((s) => isNarrowViewport(s.viewportWidth))
  return useSidePanelStore((s) => (narrow ? s.narrowOpen : s.open[surface]))
}
