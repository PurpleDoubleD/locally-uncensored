/**
 * The right panel (4.0.0): a pane of its own beside the conversation, like the
 * chat list on the other side. Until 3.1.10 there were three columns inside
 * the conversation, the Explorer in Code, the background agents and Document
 * Chat, each with its own width and handle.
 *
 * Rules:
 * - It opens on the overview (Overview.tsx). A file, the comparisons, a page,
 *   the results and the documents open from there as one sheet at a time, and
 *   the sheet takes the room reading needs. In a wide panel both stand side by
 *   side. The terminal is a drawer under both.
 * - The user opens it, closes it and drags it, and that is kept. Whether it is
 *   open belongs to the chat: a new one starts without it. A click in the
 *   conversation opens the sheet it names (sidePanelStore).
 * - On its own it only opens for a plan that waits (its only button is in
 *   here) and for the first background agent, and it never takes away what the
 *   user has open: what waits is then a line over the sheet.
 * - Folded it takes no room. The switch in the header says what waits or runs
 *   (PanelToggle.tsx). In a plain chat the overview and its switch are only
 *   there while they have something to show.
 * - In a window too small for both it lies over the conversation
 *   (PANEL_COVERS_BELOW), and starts folded there. It never lies over a
 *   question of the conversation: that folds it, and holds the switch.
 * - Keys typed in here stay in here (onKeyDown): a command that waits for a
 *   yes in the conversation is not answered by them.
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'framer-motion'
import { useChatStore } from '../../stores/chatStore'
import { useCodexStore } from '../../stores/codexStore'
import { useAgentTaskStore } from '../../stores/agentTaskStore'
import { useRAGStore } from '../../stores/ragStore'
import { useUIStore } from '../../stores/uiStore'
import { PANEL_BESIDE_WIDTH, clampPanelWidth, panelCovers, sheetWidthFor, usePanelOpen, usePanelView, useSidePanelStore, type PanelSurface, type PanelView } from '../../stores/sidePanelStore'
import { useDismissOnEscape } from '../../hooks/useDismissOnEscape'
import { massstab } from '../../hooks/usePopoverPlatz'
import { FilePreview } from '../chat/FilePreview'
import { RAGPanel } from '../chat/RAGPanel'
import { ErrorBoundary } from '../ui/ErrorBoundary'
import { MOTION_S } from '../ui/motion'
import { ChangeCounts, ChangesView } from './ChangesView'
import { folderMayHaveChanged } from './folder-watch'
import { absoluteIn, baseName, dirName, sameFile, usePanelFolder, type PanelFolder } from './folder'
import { marksInWords, usePanelMarks } from './marks'
import { Overview } from './Overview'
import { LINE, SheetFrame, TITLE } from './parts'
import { PreviewView } from './PreviewView'
import { useQuestionInChat } from './questions'
import { ResultsView } from './ResultsView'
import { useChatResults } from './results'
import { useSessionChanges, type SessionChange } from './session-changes'
import { usePanelSlot } from './slot'
import { TerminalDrawer } from './TerminalDrawer'
import { useT } from '../../i18n'

/** The room between two panes of the app frame (gap-2 in AppShell). */
const GAP = 8
/** Over the conversation. The colour of the app frame goes under the fine line
 *  around it, or the lines of the panes below would shine through. */
const COVERING = 'absolute inset-y-0 right-0 z-30 shadow-[0_0_0_1px_var(--color-gray-200)] dark:shadow-[0_0_0_1px_var(--color-lu-canvas)]'
/** What a sheet needs at least when it lies over the conversation. */
const COVER_MIN_WIDTH = 480
const SHEET = '[data-testid="panel-sheet"]'

interface Props {
  surface: PanelSurface
  /** The chat runs as an agent, with a folder and tools. */
  agent?: boolean
  /** The chat waits for a yes or a no to a tool call. */
  asked?: boolean
  /** Runs an approved plan. Only the Code view can. */
  onApprovePlan?: (instruction: string) => void
}

export function SidePanel({ surface, agent = false, asked: approval = false, onApprovePlan }: Props) {
  const tr = useT()
  const conversationId = useChatStore((s) => s.activeConversationId)
  const wanted = usePanelOpen(conversationId)
  const view = usePanelView(conversationId)
  const narrow = panelCovers(useUIStore((s) => s.viewportWidth))
  const withFolder = surface === 'code' || agent
  const folder = usePanelFolder(surface)
  const marks = usePanelMarks(conversationId)
  const results = useChatResults(conversationId)
  const documents = useRAGStore((s) => (conversationId ? s.documents[conversationId]?.length ?? 0 : 0))
  const page = useSidePanelStore((s) => !!s.preview[conversationId ?? ''])
  const { back, setOpen } = useSidePanelStore.getState()
  useAutoOpen(conversationId, narrow)
  useKeepOnFirstMessage()

  // The header's switch and the links of the conversation ask for this.
  const filled = withFolder || results.length > 0 || documents > 0 || page || marks.running + marks.elsewhere + marks.failed > 0
  const asked = useQuestionInChat(conversationId) || approval
  useLayoutEffect(() => {
    useSidePanelStore.setState({ mounted: { surface, files: withFolder, filled, asked } })
    return () => { useSidePanelStore.setState({ mounted: null }) }
  }, [surface, withFolder, filled, asked])
  // The overview of a plain chat without anything on it is a pane of nothing.
  // And in a narrow window the panel makes way for a question of the chat.
  const inTheWay = (!filled && view === 'overview') || (narrow && asked)
  useLayoutEffect(() => { if (wanted && inTheWay) setOpen(conversationId, false) }, [wanted, inTheWay, conversationId, setOpen])

  const open = wanted && !inTheWay
  const { changes, loading } = useSessionChanges(open ? conversationId : null)

  // Back from another program: it may have written into the folder.
  useEffect(() => {
    if (!open) return
    window.addEventListener('focus', folderMayHaveChanged)
    return () => window.removeEventListener('focus', folderMayHaveChanged)
  }, [open])

  const slot = usePanelSlot()
  const { room, row, scale } = useRoom(slot, open)
  const [dragging, setDragging] = useState(false)
  const listWidth = clampPanelWidth(useSidePanelStore((s) => s.width), room)
  const sheetWidth = sheetWidthFor(useSidePanelStore((s) => s.sheetWidth), listWidth, room)
  const sheet = view !== 'overview'
  // Over the conversation; in a very small window over the chat list too.
  const covers = !narrow ? 'nothing' : room >= COVER_MIN_WIDTH ? 'conversation' : 'everything'
  const width = covers === 'everything' ? row : covers === 'conversation' ? room : sheet ? sheetWidth : listWidth
  const beside = sheet && !narrow && width >= PANEL_BESIDE_WIDTH

  // Narrow is a state of the window: wide again and narrow again starts folded.
  useEffect(() => { if (!narrow) useSidePanelStore.setState({ narrowOpen: null }) }, [narrow])
  // Where only one of both has room, the chat list comes and the panel goes.
  const chatList = useUIStore((s) => s.sidebarOpen)
  useEffect(() => { if (chatList && covers === 'everything') useSidePanelStore.setState({ narrowOpen: null }) }, [chatList, covers])

  const box = useRef<HTMLElement>(null)
  useKeysWithPanel(box, slot, open, covers)
  useFocusOfSheet(box, sheet)
  useKeysStayInside(box, slot, open)
  const stepBack = () => { if (sheet) back(conversationId); else if (narrow) setOpen(conversationId, false) }
  useDismissOnEscape(open && narrow, stepBack)
  // A command that waits for a yes in the conversation listens to the whole
  // window. Enter on a row in here must not say it, nor Escape say no.
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Enter' && e.key !== 'Escape') return
    e.stopPropagation()
    // Escape in the shell belongs to the shell, and in a field it leaves that.
    if (e.key === 'Enter' || !(e.target instanceof HTMLElement) || e.target.matches('textarea')) return
    if (e.target.matches('input') && sheet) box.current?.querySelector<HTMLElement>(SHEET)?.focus()
    else stepBack()
  }

  // WebKit gives a clicked button no focus. With it the keys follow a sheet
  // and find back to its row there too.
  const onClickCapture = (e: MouseEvent<HTMLElement>) => {
    if (e.target instanceof Element) e.target.closest<HTMLElement>('[data-panel-row]')?.focus({ preventScroll: true })
  }

  // What waits stands on the overview. While a sheet covers that, one line
  // under the head of the sheet says it. The comparisons show the changes that
  // wait themselves, so over them it is only about a plan.
  const asks = view === 'changes' ? Number(marks.plan) : marks.waiting
  const waitingLine = asks > 0 && (
    <WaitingLine text={marksInWords({ waiting: asks, plan: marks.plan, running: 0, elsewhere: 0, failed: 0, shell: false })} onShow={() => (marks.plan ? back(conversationId) : useSidePanelStore.getState().show(conversationId, 'changes'))} />
  )

  const panel = (
    <aside
      ref={box}
      tabIndex={-1}
      aria-label={tr('panel.name')}
      data-testid="side-panel"
      data-view={view}
      onClickCapture={onClickCapture}
      className={`lu-pane flex h-full flex-col overflow-hidden rounded-xl outline-none ring-1 ring-black/[0.04] dark:ring-white/[0.05] ${narrow ? COVERING : ''}`}
      style={{ width }}
    >
      <div className="flex min-h-0 flex-1">
        <Overview
          surface={surface}
          conversationId={conversationId}
          withFolder={withFolder}
          folder={folder}
          changes={changes}
          results={results}
          onApprovePlan={onApprovePlan}
          // Behind a sheet it stays as it was: the open folders, the place in the list.
          className={beside ? `flex w-60 shrink-0 border-r ${LINE}` : sheet ? 'hidden' : 'flex flex-1'}
        />
        {sheet && (
          <SheetFrame.Provider value={beside ? { onClose: () => back(conversationId) } : { onBack: () => back(conversationId), line: waitingLine }}>
            <section tabIndex={-1} data-testid="panel-sheet" className="flex min-h-0 min-w-0 flex-1 flex-col outline-none">
              <ErrorBoundary key={`${view}:${conversationId}`} fallbackClassName="flex flex-1 flex-col items-center justify-center gap-3 p-6">
                <Sheet view={view} conversationId={conversationId} folder={folder} changes={changes} loading={loading} results={results} />
              </ErrorBoundary>
            </section>
          </SheetFrame.Provider>
        )}
      </div>
      <TerminalDrawer surface={surface} conversationId={conversationId} terminal={withFolder} previewOpen={view === 'preview'} scale={scale} />
    </aside>
  )

  const frame = (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          key="panel"
          // A frame without a width of its own carries the overlay, like the
          // chat list in Sidebar.tsx, so no ancestor has to become its
          // reference. It takes back the gap before it, so nothing moves.
          className={`relative h-full shrink-0 ${narrow ? '-ml-2' : ''}`}
          initial={{ width: 0, opacity: 0 }}
          animate={{ width: narrow ? 0 : width, opacity: 1 }}
          exit={{ width: 0, opacity: 0 }}
          transition={{ duration: dragging ? 0 : MOTION_S.base }}
          onKeyDown={onKeyDown}
          data-testid={narrow ? 'panel-overlay' : 'panel-frame'}
        >
          {!narrow && <Handle width={width} room={room} scale={scale} sheet={sheet} onDrag={setDragging} />}
          {panel}
        </motion.div>
      )}
    </AnimatePresence>
  )
  return slot === undefined ? frame : slot && createPortal(frame, slot)
}

function Sheet({ view, conversationId, folder, changes, loading, results }: {
  view: PanelView
  conversationId: string | null
  folder: PanelFolder
  changes: SessionChange[]
  loading: boolean
  results: ReturnType<typeof useChatResults>
}) {
  if (view === 'file') return <FileSheet conversationId={conversationId} folder={folder} changes={changes} />
  if (view === 'changes') return <ChangesView changes={changes} loading={loading} folder={folder} />
  if (view === 'preview') return <PreviewView />
  if (view === 'results') return <ResultsView results={results} folder={folder} />
  if (view === 'documents') return <RAGPanel conversationId={conversationId} />
  return null
}

/** One file of the folder. What the agent changed in it is one click away. */
function FileSheet({ conversationId, folder, changes }: { conversationId: string | null; folder: PanelFolder; changes: SessionChange[] }) {
  const tr = useT()
  const focus = useSidePanelStore((s) => s.file[conversationId ?? ''])
  const version = useCodexStore((s) => s.fileTreeVersion)
  if (!focus) return null
  const path = absoluteIn(folder.path, focus.path)
  const change = changes.find((c) => sameFile(folder, c.path, path))
  return (
    // Keyed on the path: another file is another component, so the per-file
    // script opt-in cannot survive the switch.
    <FilePreview
      key={path}
      node={{ name: baseName(path), path, isDirectory: false }}
      root={folder.root}
      chatId={folder.sandboxChat}
      dir={dirName(path, folder)}
      line={focus.line}
      lineSeq={focus.seq}
      version={version}
      actions={change && conversationId ? (
        <button type="button" onClick={() => useSidePanelStore.getState().showChange(conversationId, path)} title={tr('panel.showChanges')} data-testid="file-changes" className="t-mono flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 transition-colors hover:bg-gray-200/70 dark:hover:bg-white/[0.08]">
          <ChangeCounts added={change.added} removed={change.removed} />
        </button>
      ) : undefined}
    />
  )
}

function WaitingLine({ text, onShow }: { text: string; onShow: () => void }) {
  const tr = useT()
  return (
    <button type="button" onClick={onShow} data-testid="panel-waiting-line" className={`t-control flex h-8 shrink-0 items-center gap-2 border-b bg-lu-accent/10 px-3.5 text-left transition-colors hover:bg-lu-accent/20 ${LINE}`}>
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-lu-accent-edge dark:bg-lu-accent" />
      <span className={`min-w-0 flex-1 truncate py-1 ${TITLE}`}>{text}</span>
      <span className="shrink-0 text-lu-accent-ink dark:text-lu-accent">{tr('panel.showIt')}</span>
    </button>
  )
}

/**
 * What the conversation and the panel share, measured: the app is drawn
 * scaled, the chat list beside them has a width of its own, and a pointer
 * moves in screen pixels. `row` is all of the frame, for the narrow window.
 */
function useRoom(slot: HTMLElement | null | undefined, open: boolean): { room: number; row: number; scale: number } {
  const [space, setSpace] = useState({ room: 0, row: 0, scale: 1 })
  useLayoutEffect(() => {
    const frame = slot?.parentElement
    const main = frame?.querySelector<HTMLElement>(':scope > main')
    if (!frame || !main) return
    const read = () => setSpace((s) => {
      const own = slot?.querySelector<HTMLElement>('[data-testid="panel-frame"]')
      const next = {
        room: main.offsetWidth + (own ? own.offsetWidth + GAP : 0),
        row: frame.clientWidth - 2 * GAP,
        scale: massstab(main).zoom || 1,
      }
      return next.room === s.room && next.row === s.row && next.scale === s.scale ? s : next
    })
    read()
    if (typeof ResizeObserver === 'undefined') return
    const watch = new ResizeObserver(read)
    watch.observe(frame)
    watch.observe(main)
    return () => watch.disconnect()
  }, [slot, open])
  const viewport = useUIStore((s) => s.viewportWidth)
  return space.room ? space : { room: viewport, row: viewport, scale: 1 }
}

/**
 * Where the keys go when the panel comes and goes. Over the conversation it
 * takes them, and what lies under it gets none, because it cannot be seen.
 * Folded it hands them to the message field, if they were in here.
 */
function useKeysWithPanel(box: React.RefObject<HTMLElement | null>, slot: HTMLElement | null | undefined, open: boolean, covers: 'nothing' | 'conversation' | 'everything'): void {
  useLayoutEffect(() => {
    if (!open || covers === 'nothing') return
    const under = [...(slot?.parentElement?.children ?? [])].filter((el): el is HTMLElement => el instanceof HTMLElement && el !== slot && (covers === 'everything' || el.matches('main')))
    for (const el of under) el.inert = true
    return () => { for (const el of under) el.inert = false }
  }, [slot, open, covers])
  const was = useRef(open)
  useLayoutEffect(() => {
    if (was.current === open) return
    was.current = open
    if (open && covers !== 'nothing') box.current?.focus({ preventScroll: true })
    else if (!open && box.current?.contains(document.activeElement)) document.querySelector<HTMLElement>('[data-lu-composer]')?.focus({ preventScroll: true })
  }, [box, open, covers])
}

/** The keyboard follows a sheet that was opened from the panel, and is back at
 *  the row it came from when the sheet closes. */
function useFocusOfSheet(box: React.RefObject<HTMLElement | null>, sheet: boolean): void {
  const from = useRef<HTMLElement | null>(null)
  const was = useRef(sheet)
  useLayoutEffect(() => {
    if (was.current === sheet) return
    was.current = sheet
    const at = document.activeElement
    if (sheet) {
      from.current = at instanceof HTMLElement && box.current?.contains(at) ? at : null
      if (from.current) box.current?.querySelector<HTMLElement>(SHEET)?.focus({ preventScroll: true })
    } else {
      from.current?.focus({ preventScroll: true })
      from.current = null
    }
  }, [box, sheet])
}

/**
 * The keys stay in the panel when what had them goes: a shell that ended, a
 * change that was applied, the search that was closed. The web view would hand
 * them to the page, and there the next Enter of the same hand can say yes to a
 * command that waits in the conversation.
 */
function useKeysStayInside(box: React.RefObject<HTMLElement | null>, slot: HTMLElement | null | undefined, open: boolean): void {
  useEffect(() => {
    const el = box.current
    if (!open || !el) return
    let last: HTMLElement | null = null
    const gone = (e: HTMLElement) => !e.isConnected || e.matches(':disabled')
    const came = (e: FocusEvent) => { last = e.target instanceof HTMLElement ? e.target : null }
    // Away with a click or with Tab is a wish. Some web views also say it for
    // an element that is taken out, so that is looked at once it is out.
    const left = (e: FocusEvent) => setTimeout(() => { if (last === e.target && last && !gone(last)) last = null })
    const watch = new MutationObserver(() => {
      if (!last || !gone(last)) return
      const at = document.activeElement
      if (!at || at === document.body || at === last) (el.querySelector<HTMLElement>(SHEET) ?? el).focus({ preventScroll: true })
      else last = null
    })
    el.addEventListener('focusin', came)
    el.addEventListener('focusout', left)
    watch.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] })
    return () => {
      el.removeEventListener('focusin', came)
      el.removeEventListener('focusout', left)
      watch.disconnect()
    }
  }, [box, slot, open])
}

/** The gap to the conversation: drag it, or move it with the arrow keys. */
function Handle({ width, room, scale, sheet, onDrag }: { width: number; room: number; scale: number; sheet: boolean; onDrag: (on: boolean) => void }) {
  const tr = useT()
  const set = (next: number) => {
    const s = useSidePanelStore.getState()
    if (sheet) s.setSheetWidth(next, room)
    else s.setWidth(next, room)
  }
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={tr('panel.width')}
      aria-valuenow={width}
      tabIndex={0}
      title={tr('sidebar.dragToResize')}
      data-testid="panel-resize-handle"
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        e.preventDefault()
        set(width + (e.key === 'ArrowLeft' ? 24 : -24))
      }}
      onPointerDown={(e) => {
        e.preventDefault()
        onDrag(true)
        const from = e.clientX
        // Captured, so a frame inside the panel cannot swallow the drag.
        const el = e.currentTarget
        el.setPointerCapture(e.pointerId)
        const move = (ev: PointerEvent) => set(width + (from - ev.clientX) / scale)
        const end = () => { onDrag(false); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end) }
        el.addEventListener('pointermove', move)
        el.addEventListener('pointerup', end)
        el.addEventListener('pointercancel', end)
      }}
      className="group/handle absolute inset-y-0 -left-2 z-20 flex w-2 cursor-col-resize items-center justify-center rounded-full"
    >
      <span className="h-10 w-0.5 rounded-full bg-gray-400 opacity-0 transition-opacity group-hover/handle:opacity-100 group-focus-visible/handle:opacity-100 group-active/handle:opacity-100 dark:bg-gray-500" />
    </div>
  )
}

/** A chat gets its id with its first message. A file or a page that was open
 *  before that stays open. */
function useKeepOnFirstMessage(): void {
  useEffect(() => useChatStore.subscribe((now, old) => {
    const id = now.activeConversationId
    if (id && !old.activeConversationId && !old.conversations.some((c) => c.id === id)) useSidePanelStore.getState().adopt(id)
  }), [])
}

/**
 * The two moments the panel opens by itself. Each is a step from nothing to
 * something inside one conversation: opening a chat that already waits only
 * marks the switch, and a panel the user closed is not opened again by the
 * second of five agents.
 */
function useAutoOpen(conversationId: string | null, narrow: boolean): void {
  const plan = useCodexStore((s) => !!conversationId && !!s.planApprovalByConversation[conversationId])
  const agents = useAgentTaskStore((s) => (conversationId ? (s.byConv[conversationId] ?? []).some((t) => t.status === 'running') : false))
  const seen = useRef({ conversationId, plan, agents })
  useEffect(() => {
    const was = seen.current
    seen.current = { conversationId, plan, agents }
    if (was.conversationId !== conversationId || narrow) return
    const s = useSidePanelStore.getState()
    if (!s.openIn.includes(conversationId ?? '') && ((plan && !was.plan) || (agents && !was.agents))) s.show(conversationId, 'overview')
  }, [conversationId, narrow, plan, agents])
}
