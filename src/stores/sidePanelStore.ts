import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { safeJSONStorage } from '../lib/storage-quota'
import { readViewportWidth, useUIStore } from './uiStore'

/**
 * The right panel (4.0.0): a pane of its own beside the conversation. It
 * replaces three columns that each had their own width, their own collapsed
 * state and their own handle (Explorer, background agents, Document Chat).
 *
 * It has no tabs. It opens on an overview of the chat (what waits for the
 * user, what runs, what changed, what was made, the folder), and one thing
 * from it at a time opens as a sheet. The terminal is a drawer under both, so
 * it is there next to a file, a page or the overview.
 *
 * Kept over a restart: both widths, the height of the drawer, the folded
 * sections, and per surface whether the panel is open. What a sheet points AT
 * (a file, a page, a picture) belongs to one conversation and to this session.
 */

/** Where the panel stands. Code opens with it, a chat starts without. */
export type PanelSurface = 'code' | 'chat'

/** The overview, or the sheet that is open. */
export type PanelView = 'overview' | 'file' | 'changes' | 'preview' | 'results' | 'documents'

/** The parts of the overview that can be folded. */
export type PanelSection = 'plan' | 'tasks' | 'changes' | 'results' | 'documents' | 'files'

const SECTIONS: readonly PanelSection[] = ['plan', 'tasks', 'changes', 'results', 'documents', 'files']

export const PANEL_DEFAULT_WIDTH = 340
export const PANEL_MIN_WIDTH = 280
/** What the conversation keeps beside the panel. */
const CONVERSATION_MIN_WIDTH = 380
/** Window width below which both do not fit beside each other: the 380 and the
 *  280, the folded chat list and the gaps, under the app's scale of 1.15. The
 *  panel lies over the conversation there and starts folded. */
export const PANEL_COVERS_BELOW = 870
export const panelCovers = (viewportWidth: number) => Number.isFinite(viewportWidth) && viewportWidth < PANEL_COVERS_BELOW
/** From this width the overview stays beside the open sheet. */
export const PANEL_BESIDE_WIDTH = 720

export const TERMINAL_DEFAULT_HEIGHT = 240
const TERMINAL_MIN_HEIGHT = 120

/** `room` is what the conversation and the panel share. The panel takes at
 *  most two thirds of it, and never so much that the conversation beside it
 *  stops being readable. */
export function clampPanelWidth(width: number, room: number): number {
  const all = Number.isFinite(room) && room > 0 ? room : 0
  const max = Math.max(PANEL_MIN_WIDTH, Math.min(Math.floor((all * 2) / 3), all - CONVERSATION_MIN_WIDTH))
  if (!Number.isFinite(width)) return Math.min(PANEL_DEFAULT_WIDTH, max)
  return Math.round(Math.min(Math.max(width, PANEL_MIN_WIDTH), max))
}

/** A list is narrow, a file, a comparison and a page need room to read. Until
 *  the user drags an open sheet it takes a little under half. */
export function sheetWidthFor(chosen: number | null, overview: number, room: number): number {
  const wanted = chosen ?? Math.min(760, Math.max(480, Math.round(room * 0.46)))
  return clampPanelWidth(Math.max(wanted, overview), room)
}

/** The drawer leaves at least a third of the panel to what is above it. */
export function clampTerminalHeight(height: number, panelHeight: number): number {
  const max = Math.max(TERMINAL_MIN_HEIGHT, Math.floor((panelHeight * 2) / 3))
  if (!Number.isFinite(height)) return Math.min(TERMINAL_DEFAULT_HEIGHT, max)
  return Math.round(Math.min(Math.max(height, TERMINAL_MIN_HEIGHT), max))
}

/** What the Preview sheet shows. */
export type PreviewTarget =
  /** A page the model wrote. */
  | { kind: 'page'; title: string; code: string; language?: string }
  /** A server on this computer. */
  | { kind: 'server'; url: string }

/** What a click asked for. `seq` grows with every click, so the same line is
 *  shown again after the user scrolled away from it. */
export interface FileFocus { path: string; line?: number; seq: number }

interface PerSurface<T> { code: T; chat: T }

/** The key of a conversation; an empty one while none is open. */
type Conv = string | null

interface SidePanelState {
  width: number
  /** Null until the user drags an open sheet. */
  sheetWidth: number | null
  terminalHeight: number
  folded: PanelSection[]
  open: PerSurface<boolean>
  /** The panel that belongs to the screen now: whether it has a folder, and
   *  whether there is anything to show. The conversation only offers to open
   *  something in it while it is there. */
  mounted: { surface: PanelSurface; files: boolean; filled: boolean } | null
  /** In a narrow window the panel lies over the conversation. That is a state
   *  of the window and never written down. */
  narrowOpen: boolean
  terminalUp: boolean
  view: Record<string, PanelView | undefined>
  file: Record<string, FileFocus | undefined>
  changeFocus: Record<string, FileFocus | undefined>
  /** The result that is open in the Results sheet. */
  resultFocus: Record<string, string | undefined>
  preview: Record<string, PreviewTarget | undefined>

  setWidth: (width: number, room: number) => void
  setSheetWidth: (width: number, room: number) => void
  setTerminalHeight: (height: number, panelHeight: number) => void
  toggleSection: (section: PanelSection) => void
  setOpen: (surface: PanelSurface, open: boolean) => void
  toggle: (surface: PanelSurface) => void
  setTerminalUp: (up: boolean) => void
  /** Open the panel on this view: a click, or a question that waits. */
  show: (surface: PanelSurface, id: Conv, view: PanelView) => void
  /** Back to the overview. What was open is not forgotten. */
  back: (id: Conv) => void
  showFile: (surface: PanelSurface, id: Conv, path: string, line?: number) => void
  showChange: (surface: PanelSurface, id: string, path: string) => void
  showResult: (surface: PanelSurface, id: string, resultId: string) => void
  closeResult: (id: string) => void
  showPreview: (surface: PanelSurface, id: Conv, target: PreviewTarget) => void
  setPreview: (id: Conv, target: PreviewTarget | undefined) => void
  /** The first message of a new chat gives it its id. What the user had open
   *  before that belongs to it now. */
  adopt: (id: string) => void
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

export const useSidePanelStore = create<SidePanelState>()(
  persist(
    (set, get) => {
      const old = legacyPanelState(useUIStore.getState() as object)
      const narrow = () => panelCovers(useUIStore.getState().viewportWidth)
      return {
        width: clampPanelWidth(old.width ?? PANEL_DEFAULT_WIDTH, readViewportWidth()),
        sheetWidth: null,
        terminalHeight: TERMINAL_DEFAULT_HEIGHT,
        // The chat beside shows the plan in full, so here it starts as one line.
        folded: ['plan'],
        open: { code: old.codeOpen ?? true, chat: false },
        mounted: null,
        narrowOpen: false,
        terminalUp: false,
        view: {},
        file: {},
        changeFocus: {},
        resultFocus: {},
        preview: {},

        setWidth: (width, room) => set({ width: clampPanelWidth(width, room) }),
        setSheetWidth: (width, room) => set({ sheetWidth: clampPanelWidth(width, room) }),
        setTerminalHeight: (height, panelHeight) => set({ terminalHeight: clampTerminalHeight(height, panelHeight) }),
        toggleSection: (section) =>
          set((s) => ({ folded: s.folded.includes(section) ? s.folded.filter((x) => x !== section) : [...s.folded, section] })),
        setOpen: (surface, open) =>
          set((s) => (narrow() ? { narrowOpen: open } : { open: { ...s.open, [surface]: open } })),
        toggle: (surface) => {
          const s = get()
          s.setOpen(surface, !(narrow() ? s.narrowOpen : s.open[surface]))
        },
        setTerminalUp: (up) => set({ terminalUp: up }),
        show: (surface, id, view) => {
          set((s) => ({ view: { ...s.view, [id ?? '']: view } }))
          get().setOpen(surface, true)
        },
        back: (id) => set((s) => ({ view: { ...s.view, [id ?? '']: 'overview' } })),
        showFile: (surface, id, path, line) => {
          set((s) => ({ file: { ...s.file, [id ?? '']: { path, line, seq: nextSeq() } } }))
          get().show(surface, id, 'file')
        },
        showChange: (surface, id, path) => {
          set((s) => ({ changeFocus: { ...s.changeFocus, [id]: { path, seq: nextSeq() } } }))
          get().show(surface, id, 'changes')
        },
        showResult: (surface, id, resultId) => {
          set((s) => ({ resultFocus: { ...s.resultFocus, [id]: resultId } }))
          get().show(surface, id, 'results')
        },
        closeResult: (id) => set((s) => ({ resultFocus: { ...s.resultFocus, [id]: undefined } })),
        showPreview: (surface, id, target) => {
          get().setPreview(id, target)
          get().show(surface, id, 'preview')
        },
        setPreview: (id, target) => set((s) => ({ preview: { ...s.preview, [id ?? '']: target } })),
        adopt: (id) =>
          set((s) => ({
            view: { ...s.view, [id]: s.view[''], '': undefined },
            file: { ...s.file, [id]: s.file[''], '': undefined },
            preview: { ...s.preview, [id]: s.preview[''], '': undefined },
          })),
      }
    },
    {
      name: 'lu-side-panel',
      storage: safeJSONStorage(),
      version: 1,
      // The first version. `merge` below checks every field on its own.
      migrate: (persisted) => persisted as SidePanelState,
      partialize: (s) => ({ width: s.width, sheetWidth: s.sheetWidth, terminalHeight: s.terminalHeight, folded: s.folded, open: s.open }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<Pick<SidePanelState, 'width' | 'sheetWidth' | 'terminalHeight' | 'folded' | 'open'>>
        return {
          ...current,
          ...(typeof p.width === 'number' ? { width: p.width } : {}),
          ...(typeof p.sheetWidth === 'number' ? { sheetWidth: p.sheetWidth } : {}),
          ...(typeof p.terminalHeight === 'number' ? { terminalHeight: p.terminalHeight } : {}),
          folded: Array.isArray(p.folded) ? SECTIONS.filter((x) => p.folded!.includes(x)) : current.folded,
          open: { ...current.open, ...p.open },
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
  const narrow = useUIStore((s) => panelCovers(s.viewportWidth))
  return useSidePanelStore((s) => (narrow ? s.narrowOpen : s.open[surface]))
}

/** What the panel shows for this conversation. */
export function usePanelView(id: Conv): PanelView {
  return useSidePanelStore((s) => {
    const view = s.view[id ?? ''] ?? 'overview'
    return view === 'file' && !s.file[id ?? ''] ? 'overview' : view
  })
}
