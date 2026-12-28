/**
 * The right panel (4.0.0): one column beside the conversation, one tab per
 * view. Until 3.1.10 there were three columns, the Explorer in Code, the
 * background agents and Document Chat, each with its own width and handle.
 *
 * Rules:
 * - The user opens it, closes it, drags it and picks the tab, and that is kept.
 * - A click in the conversation opens the view it names (sidePanelStore).
 * - On its own the panel only moves for a question to the user (changes that
 *   wait, a plan that waits) and for the first background agent, never away
 *   from a terminal and never in a narrow window. Everything else is a mark at
 *   the tab.
 * - Folded it is a slim rail with the tabs and their marks. In a plain chat
 *   the rail is only there when there is something behind it.
 * - Below NARROW_VIEWPORT_WIDTH it lies over the conversation.
 */
import { lazy, Suspense, useEffect, useRef, useState, type ComponentType } from 'react'
import { FileDiff, FolderOpen, Layers, ListTodo, Loader2, MonitorPlay, PanelRightClose, PanelRightOpen, ScrollText, TerminalSquare } from 'lucide-react'
import { useChatStore } from '../../stores/chatStore'
import { useCodexStore } from '../../stores/codexStore'
import { useAgentTaskStore } from '../../stores/agentTaskStore'
import { useRAGStore } from '../../stores/ragStore'
import { useStagedChangesStore } from '../../stores/stagedChangesStore'
import { isNarrowViewport, useUIStore } from '../../stores/uiStore'
import { clampPanelWidth, usePanelOpen, useSidePanelStore, type PanelSurface, type PanelTab } from '../../stores/sidePanelStore'
import { useDismissOnEscape } from '../../hooks/useDismissOnEscape'
import { massstab } from '../../hooks/usePopoverPlatz'
import { shortcutKeys } from '../../hooks/useKeyboardShortcuts'
import { RAGPanel } from '../chat/RAGPanel'
import { ErrorBoundary } from '../ui/ErrorBoundary'
import { ICON_SM } from '../ui/icon-size'
import { ChangesView } from './ChangesView'
import { FilesView } from './FilesView'
import { PreviewView } from './PreviewView'
import { ResultsView } from './ResultsView'
import { TasksView } from './TasksView'
import { useChatResults } from './results'
import { useTerminalStore } from './terminal-session'

// The terminal brings a third of a megabyte along, for the few who open it.
// A phone has no shell of the user and never shows this panel, so its bundle
// leaves the view and xterm out.
const TerminalView = import.meta.env.VITE_LU_BUILD_TARGET === 'mobile'
  ? () => null
  : lazy(() => import('./TerminalView').then((m) => ({ default: m.TerminalView })))

const TABS: Record<PanelTab, { label: string; icon: ComponentType<{ size?: number | string; className?: string }> }> = {
  files: { label: 'Files', icon: FolderOpen },
  changes: { label: 'Changes', icon: FileDiff },
  tasks: { label: 'Tasks', icon: ListTodo },
  terminal: { label: 'Terminal', icon: TerminalSquare },
  preview: { label: 'Preview', icon: MonitorPlay },
  results: { label: 'Results', icon: Layers },
  documents: { label: 'Documents', icon: ScrollText },
}

/** Which tabs there are. A plain chat has no folder, no commands and no
 *  plan, so it does not show empty places for them. */
export function panelTabs(surface: PanelSurface, agent: boolean, agentsAnywhere: boolean): PanelTab[] {
  if (surface === 'code') return ['files', 'changes', 'tasks', 'terminal', 'preview', 'results']
  if (agent) return ['files', 'changes', 'tasks', 'terminal', 'preview', 'results', 'documents']
  return [...(agentsAnywhere ? (['tasks'] as const) : []), 'preview', 'results', 'documents']
}

interface Mark { tone: 'ask' | 'busy' | 'failed'; count?: number; title: string }

/** What a tab says without being open: a question, work, a failure. */
function useMarks(conversationId: string | null): Partial<Record<PanelTab, Mark>> {
  const waiting = useStagedChangesStore((s) => (conversationId ? s.byChat[conversationId]?.length ?? 0 : 0))
  const planWaiting = useCodexStore((s) => !!conversationId && !!s.planApprovalByConversation[conversationId])
  const byConv = useAgentTaskStore((s) => s.byConv)
  const shell = useTerminalStore((s) => (conversationId ? s.sessions[conversationId]?.status === 'running' : false))
  const all = Object.entries(byConv).flatMap(([id, list]) => list.map((t) => ({ id, status: t.status })))
  const here = all.filter((t) => t.id === conversationId)
  const running = here.filter((t) => t.status === 'running').length
  const failed = here.filter((t) => t.status === 'failed').length
  const elsewhere = all.filter((t) => t.id !== conversationId && t.status === 'running').length
  return {
    ...(waiting ? { changes: { tone: 'ask', count: waiting, title: `${waiting} ${waiting === 1 ? 'change' : 'changes'} waiting for you` } } : {}),
    ...(planWaiting
      ? { tasks: { tone: 'ask', title: 'A plan is waiting for your approval' } }
      : running
        ? { tasks: { tone: 'busy', count: running, title: `${running} background ${running === 1 ? 'agent' : 'agents'} running` } }
        : elsewhere
          ? { tasks: { tone: 'busy', count: elsewhere, title: `${elsewhere} running in other chats, costs credits` } }
          : failed
            ? { tasks: { tone: 'failed', count: failed, title: `${failed} failed` } }
            : {}),
    ...(shell ? { terminal: { tone: 'busy', title: 'Your terminal is open' } } : {}),
  } as Partial<Record<PanelTab, Mark>>
}

const MARK_TONE: Record<Mark['tone'], string> = {
  ask: 'text-lu-accent-ink dark:text-lu-accent',
  busy: 'text-gray-500 dark:text-gray-300',
  failed: 'text-red-600 dark:text-red-400',
}

function MarkText({ tab, mark }: { tab: PanelTab; mark: Mark }) {
  return (
    <span className={`t-mono leading-none ${MARK_TONE[mark.tone]}`} data-testid={`panel-mark-${tab}`} data-tone={mark.tone}>
      {mark.count ?? <span className="block h-1.5 w-1.5 rounded-full bg-current" />}
    </span>
  )
}

interface Props {
  surface: PanelSurface
  /** The chat runs as an agent, with a folder and tools. */
  agent?: boolean
  /** Runs an approved plan. Only the Code view can. */
  onApprovePlan?: (instruction: string) => void
}

export function SidePanel({ surface, agent = false, onApprovePlan }: Props) {
  const conversationId = useChatStore((s) => s.activeConversationId)
  const open = usePanelOpen(surface)
  const stored = useSidePanelStore((s) => s.tab[surface])
  const setTab = useSidePanelStore((s) => s.setTab)
  const setOpen = useSidePanelStore((s) => s.setOpen)
  const viewportWidth = useUIStore((s) => s.viewportWidth)
  const narrow = isNarrowViewport(viewportWidth)
  const agentsAnywhere = useAgentTaskStore((s) => Object.values(s.byConv).some((l) => l.length > 0))
  const tabs = panelTabs(surface, agent, agentsAnywhere)
  const tab = tabs.includes(stored) ? stored : tabs.includes('results') ? 'results' : tabs[0]
  const marks = useMarks(conversationId)
  useAutoOpen(surface, conversationId, narrow)

  const files = tabs.includes('files')
  useEffect(() => {
    useSidePanelStore.setState({ mounted: { surface, files } })
    return () => { useSidePanelStore.setState({ mounted: null }) }
  }, [surface, files])

  // What the conversation and the panel share, measured: the app is drawn
  // scaled, the chat list beside them has a width of its own, and a pointer
  // moves in screen pixels.
  const frame = useRef<HTMLElement>(null)
  const [{ scale, measured }, setSpace] = useState({ scale: 1, measured: 0 })
  useEffect(() => {
    const el = frame.current
    const row = el?.closest<HTMLElement>('[data-panel-row]')
    if (!el || !row) return
    const read = () => setSpace((s) => {
      const next = { scale: massstab(el).zoom || 1, measured: row.offsetWidth }
      return next.scale === s.scale && next.measured === s.measured ? s : next
    })
    read()
    if (typeof ResizeObserver === 'undefined') return
    const watch = new ResizeObserver(read)
    watch.observe(row)
    return () => watch.disconnect()
  }, [open, narrow])
  const room = measured || viewportWidth
  const width = clampPanelWidth(useSidePanelStore((s) => s.width), room)

  // Narrow is a state of the window: wide again and narrow again starts folded.
  useEffect(() => { if (!narrow) useSidePanelStore.setState({ narrowOpen: false }) }, [narrow])
  useDismissOnEscape(open && narrow, () => setOpen(surface, false))

  const results = useChatResults(!open && surface === 'chat' && !agent ? conversationId : null).length
  const docs = useRAGStore((s) => (conversationId ? s.documents[conversationId]?.length ?? 0 : 0))
  const page = useSidePanelStore((s) => !!conversationId && !!s.preview[conversationId])

  if (!open) {
    const plain = surface === 'chat' && !agent
    const has: Partial<Record<PanelTab, boolean>> = { tasks: !!marks.tasks, preview: page, results: results > 0, documents: docs > 0 }
    const shown = plain ? tabs.filter((t) => has[t]) : tabs
    if (shown.length === 0) return null
    return (
      <nav ref={frame} aria-label="Panel" data-testid="panel-rail" className="flex w-9 shrink-0 flex-col items-center gap-0.5 border-l border-gray-200 bg-gray-50/50 py-1 dark:border-white/[0.04] dark:bg-white/[0.01]">
        <RailButton label="Show the panel" title={`Show the panel (${shortcutKeys('toggle-panel')})`} icon={PanelRightOpen} testid="panel-expand" onClick={() => setOpen(surface, true)} />
        {shown.map((t) => (
          <RailButton key={t} label={TABS[t].label} title={marks[t] ? `${TABS[t].label}: ${marks[t]!.title}` : TABS[t].label} icon={TABS[t].icon} testid={`panel-rail-${t}`} onClick={() => useSidePanelStore.getState().show(surface, t)}>
            {marks[t] && <MarkText tab={t} mark={marks[t]!} />}
          </RailButton>
        ))}
      </nav>
    )
  }

  const panel = (
    <aside
      ref={frame}
      aria-label="Panel"
      data-testid="side-panel"
      className={`flex min-h-0 flex-col border-l border-gray-200 bg-gray-50 dark:border-white/[0.06] dark:bg-lu-panel ${narrow ? 'lu-elevated absolute inset-y-0 right-0 z-20 rounded-none' : 'relative h-full shrink-0'}`}
      style={{ width: narrow ? Math.min(room, 420) : width }}
    >
      {!narrow && <Handle width={width} room={room} scale={scale} />}
      <TabRow tabs={tabs} tab={tab} marks={marks} onPick={(t) => setTab(surface, t)} onClose={() => setOpen(surface, false)} />
      <div role="tabpanel" aria-label={TABS[tab].label} className="flex min-h-0 flex-1 flex-col">
        <ErrorBoundary key={`${tab}:${conversationId}`} fallbackClassName="flex flex-1 flex-col items-center justify-center gap-3 p-6">
          {tab === 'files' && <FilesView surface={surface} width={width} />}
          {tab === 'changes' && <ChangesView surface={surface} />}
          {tab === 'tasks' && <TasksView onApprovePlan={onApprovePlan} />}
          {tab === 'terminal' && (
            <Suspense fallback={<Loader2 size={ICON_SM} className="m-3 animate-spin text-gray-500" />}><TerminalView surface={surface} /></Suspense>
          )}
          {tab === 'preview' && <PreviewView />}
          {tab === 'results' && <ResultsView surface={surface} />}
          {tab === 'documents' && <RAGPanel conversationId={conversationId} />}
        </ErrorBoundary>
      </div>
    </aside>
  )
  // A frame without a width of its own carries the overlay, like the chat
  // column in Sidebar.tsx, so no ancestor has to become its reference.
  return narrow ? <div data-testid="panel-overlay" className="relative h-full w-0 shrink-0">{panel}</div> : panel
}

function RailButton({ label, title, icon: Icon, testid, onClick, children }: {
  label: string
  title: string
  icon: ComponentType<{ size?: number | string }>
  testid: string
  onClick: () => void
  children?: React.ReactNode
}) {
  return (
    <button type="button" onClick={onClick} title={title} aria-label={title || label} data-testid={testid} className="flex w-7 flex-col items-center gap-1 rounded py-1.5 text-gray-500 transition-colors hover:bg-gray-200/60 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-white/[0.06] dark:hover:text-gray-100">
      <Icon size={ICON_SM} />
      {children}
    </button>
  )
}

function TabRow({ tabs, tab, marks, onPick, onClose }: {
  tabs: PanelTab[]
  tab: PanelTab
  marks: Partial<Record<PanelTab, Mark>>
  onPick: (tab: PanelTab) => void
  onClose: () => void
}) {
  const row = useRef<HTMLDivElement>(null)
  const step = (e: React.KeyboardEvent) => {
    const at = tabs.indexOf(tab)
    const to = e.key === 'ArrowRight' ? (at + 1) % tabs.length : e.key === 'ArrowLeft' ? (at + tabs.length - 1) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1
    if (to < 0) return
    e.preventDefault()
    onPick(tabs[to])
    row.current?.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus()
  }
  return (
    <div className="flex h-9 shrink-0 items-center gap-1 border-b border-gray-200 pl-1.5 pr-1.5 dark:border-white/[0.06]">
      <div ref={row} role="tablist" aria-label="Panel" onKeyDown={step} className="flex min-w-0 flex-1 items-center">
        {tabs.map((t) => {
          const Icon = TABS[t].icon
          const on = t === tab
          const mark = marks[t]
          return (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={on}
              aria-label={TABS[t].label}
              tabIndex={on ? 0 : -1}
              title={mark ? `${TABS[t].label}: ${mark.title}` : TABS[t].label}
              onClick={() => onPick(t)}
              data-testid={`panel-tab-${t}`}
              className={`flex h-7 items-center gap-1.5 rounded px-1.5 transition-colors ${on ? 'min-w-0 text-gray-900 dark:text-gray-100' : 'shrink-0 text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100'}`}
            >
              <Icon size={ICON_SM} className="shrink-0" />
              {on && <span className="t-micro truncate font-medium">{TABS[t].label}</span>}
              {mark && <MarkText tab={t} mark={mark} />}
            </button>
          )
        })}
      </div>
      <button type="button" onClick={onClose} title={`Hide the panel (${shortcutKeys('toggle-panel')})`} aria-label="Hide the panel" data-testid="panel-collapse" className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-gray-500 transition-colors hover:bg-gray-200/60 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-white/[0.06] dark:hover:text-gray-100">
        <PanelRightClose size={ICON_SM} />
      </button>
    </div>
  )
}

/** The edge to the conversation: drag it, or move it with the arrow keys. */
function Handle({ width, room, scale }: { width: number; room: number; scale: number }) {
  const setWidth = useSidePanelStore((s) => s.setWidth)
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Panel width"
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize"
      data-testid="panel-resize-handle"
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        e.preventDefault()
        setWidth(width + (e.key === 'ArrowLeft' ? 24 : -24), room)
      }}
      onPointerDown={(e) => {
        e.preventDefault()
        const from = e.clientX
        // Captured, so a frame inside the panel cannot swallow the drag.
        const el = e.currentTarget
        el.setPointerCapture(e.pointerId)
        const move = (ev: PointerEvent) => setWidth(width + (from - ev.clientX) / scale, room)
        const end = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end) }
        el.addEventListener('pointermove', move)
        el.addEventListener('pointerup', end)
        el.addEventListener('pointercancel', end)
      }}
      className="absolute inset-y-0 -left-0.5 z-10 w-1 cursor-col-resize transition-colors hover:bg-lu-accent/50 focus-visible:bg-lu-accent/50 active:bg-lu-accent/70"
    />
  )
}

/**
 * The three moments the panel moves by itself. Each is a step from nothing to
 * something inside one conversation: opening a chat that already waits only
 * marks the tab, and a panel the user closed is not opened again by the second
 * of five agents.
 */
function useAutoOpen(surface: PanelSurface, conversationId: string | null, narrow: boolean): void {
  const waiting = useStagedChangesStore((s) => (conversationId ? (s.byChat[conversationId]?.length ?? 0) > 0 : false))
  const plan = useCodexStore((s) => !!conversationId && !!s.planApprovalByConversation[conversationId])
  const agents = useAgentTaskStore((s) => (conversationId ? (s.byConv[conversationId] ?? []).some((t) => t.status === 'running') : false))
  const seen = useRef({ conversationId, waiting, plan, agents })
  useEffect(() => {
    const was = seen.current
    seen.current = { conversationId, waiting, plan, agents }
    if (was.conversationId !== conversationId || narrow) return
    const s = useSidePanelStore.getState()
    const inTerminal = s.open[surface] && s.tab[surface] === 'terminal'
    if (inTerminal) return
    // The only button that runs a plan is in the panel, so it opens for it.
    if (plan && !was.plan) s.show(surface, 'tasks')
    // Waiting changes have their own line in the transcript.
    else if (waiting && !was.waiting && s.open[surface]) s.setTab(surface, 'changes')
    else if (agents && !was.agents && !s.open[surface]) s.show(surface, 'tasks')
  }, [surface, conversationId, narrow, waiting, plan, agents])
}
