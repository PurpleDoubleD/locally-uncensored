/**
 * The line at the foot of the panel: the terminal that rises out of it, and
 * the way to the Preview sheet. The terminal is a real shell in the folder of
 * this chat, for the user; what the agent runs keeps its own place (the steps
 * in the chat, and Tasks). It is a drawer and not a sheet, so it stands next
 * to a file, a page or the overview.
 */
import { lazy, Suspense, useCallback, useEffect, useRef, type ComponentType } from 'react'
import { AppWindow, ChevronDown, Loader2, RotateCcw, SquareTerminal } from 'lucide-react'
import { useCodexStore } from '../../stores/codexStore'
import { useSidePanelStore, type PanelSurface } from '../../stores/sidePanelStore'
import { useMentionRoot } from '../../hooks/useMentionRoot'
import { ICON_SM } from '../ui/icon-size'
import { LINE, NOTE, PanelEmpty, PanelIconButton, StopIcon, TITLE } from './parts'
import { shortAddress, useServers } from './shell-tasks'
import { closeTerminal, startTerminal, useTerminalStore } from './terminal-session'
import { useT } from '../../i18n'
import { inWords } from '../../lib/in-words'

// The terminal brings a third of a megabyte along, for the few who open it. A
// phone has no shell of the user, so its bundle leaves the view and xterm out.
const loadScreen: () => Promise<{ default: ComponentType<{ conversationId: string; live: boolean; wantsKeys: () => boolean }> }> =
  import.meta.env.VITE_LU_BUILD_TARGET === 'mobile'
    ? async () => ({ default: () => null })
    : () => import('./TerminalScreen').then((m) => ({ default: m.TerminalScreen }))
const TerminalScreen = lazy(loadScreen)

const TOOL = 't-control flex h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5 transition-colors hover:bg-gray-100 dark:hover:bg-white/[0.05]'

export function TerminalDrawer({ surface, conversationId, terminal, previewOpen, scale }: {
  surface: PanelSurface
  conversationId: string | null
  /** A plain chat has no folder, so it has no shell either. */
  terminal: boolean
  /** The Preview sheet is open, so its button has nothing left to do. */
  previewOpen: boolean
  /** The app is drawn scaled, a pointer moves in screen pixels. */
  scale: number
}) {
  const tr = useT()
  const up = useSidePanelStore((s) => s.terminalUp) && terminal
  const height = useSidePanelStore((s) => s.terminalHeight)
  const setUp = useSidePanelStore((s) => s.setTerminalUp)
  const session = useTerminalStore((s) => (conversationId ? s.sessions[conversationId] : undefined))
  const target = useSidePanelStore((s) => s.preview[conversationId ?? ''])
  const server = useServers(conversationId).at(-1)
  const picked = useCodexStore((s) => s.workingDirectory)
  const runRoot = useMentionRoot(surface === 'code' ? 'code' : 'agent')

  // The keys go to a shell the user asked for with a click in here, and to no
  // other: the panel also opens by itself, and a chat is also only looked at,
  // while the user writes a message. That message would run as a command.
  const asked = useRef<string | null>(null)
  useEffect(() => () => { asked.current = null }, [conversationId])
  const wantsKeys = useCallback(() => {
    const at = document.activeElement
    return asked.current === conversationId && (!at || at === document.body || !!at.closest('aside'))
  }, [conversationId])

  const start = () => {
    if (!conversationId) return
    asked.current = conversationId
    const where = surface === 'code' && picked ? { workingDirectory: picked } : runRoot ?? {}
    void startTerminal(conversationId, where)
  }
  // The click is the wish for a shell. A chat that is only looked at while the
  // drawer is up gets none by itself.
  const toggle = () => {
    setUp(!up)
    asked.current = up ? null : conversationId
    if (!up && !session) start()
  }
  const preview = () => {
    const panel = useSidePanelStore.getState()
    if (!target && server && conversationId) panel.showPreview(conversationId, { kind: 'server', url: server })
    else panel.show(conversationId, 'preview')
  }

  if (!terminal && previewOpen) return null
  const running = session?.status === 'running'
  const shown = target ? (target.kind === 'page' ? target.title : shortAddress(target.url)) : server ? shortAddress(server) : ''
  return (
    <div className={`relative flex max-h-[min(66%,calc(100%-12rem))] shrink-0 flex-col border-t ${LINE}`} style={up ? { height } : undefined} data-testid="panel-foot">
      {up && <DrawerHandle height={height} scale={scale} />}
      <div className="flex h-10 shrink-0 items-center gap-1 px-2">
        {terminal && (
          <button
            type="button"
            onClick={toggle}
            // Its code is there by the time of the click, and the shell starts
            // at the size of the view (terminal-session.ts).
            onPointerEnter={() => void loadScreen()}
            onFocus={() => void loadScreen()}
            aria-expanded={up}
            title={up ? tr('panel.lowerTerminal') : session?.cwd || tr('panel.terminalTitle')}
            data-testid="terminal-toggle"
            className={`${TOOL} shrink-0 ${up ? TITLE : NOTE}`}
          >
            <SquareTerminal size={ICON_SM} className="shrink-0" />
            {tr('panel.terminal')}
            {up && <ChevronDown size={ICON_SM} className={`shrink-0 ${NOTE}`} />}
            {running && !up && <span className="h-1.5 w-1.5 rounded-full bg-emerald-600 dark:bg-emerald-400" title={tr('panel.shellRuns')} />}
          </button>
        )}
        {up && session?.status === 'starting' && <Loader2 size={ICON_SM} className={`mx-1.5 shrink-0 animate-spin ${NOTE}`} />}
        {up && running && conversationId && <PanelIconButton icon={StopIcon} label={tr('panel.endTerminal')} onClick={() => closeTerminal(conversationId)} />}
        {up && session?.status === 'ended' && (
          <>
            <span className={`t-micro shrink-0 ${NOTE}`} data-testid="terminal-ended">{tr('panel.ended')}</span>
            <PanelIconButton icon={RotateCcw} label={tr('panel.newTerminal')} onClick={start} />
          </>
        )}
        {terminal && <span className="flex-1" />}
        {!previewOpen && (
          <button type="button" onClick={preview} title={shown ? tr('panel.showAddress', { what: shown }) : tr('panel.previewTitle')} data-testid="preview-open" className={`${TOOL} ${NOTE}`}>
            <AppWindow size={ICON_SM} className="shrink-0" />
            <span className="truncate py-1">{shown || tr('panel.preview')}</span>
          </button>
        )}
      </div>
      {up && (
        <div className="flex min-h-0 flex-1 flex-col" data-testid="terminal-view">
          {!conversationId ? (
            <PanelEmpty title={tr('panel.noChat')} testid="terminal-empty">{tr('panel.noChatTerminal')}</PanelEmpty>
          ) : !session || session.status === 'failed' ? (
            <PanelEmpty
              title={tr(session ? 'panel.terminalFailed' : 'panel.noShell')}
              testid="terminal-empty"
              action={<button type="button" onClick={start} className="lu-control lu-control--outline" data-testid="terminal-start">{tr(session ? 'panel.tryAgain' : 'panel.start')}</button>}
            >
              {session ? inWords(session.error ?? '', tr) : tr('panel.terminalStartsIn')}
            </PanelEmpty>
          ) : (
            <Suspense fallback={null}>
              <TerminalScreen key={`${conversationId}:${session.id ?? session.status}`} conversationId={conversationId} live={running} wantsKeys={wantsKeys} />
            </Suspense>
          )}
        </div>
      )}
    </div>
  )
}

/** The upper edge of the raised drawer: drag it, or use the arrow keys. */
function DrawerHandle({ height, scale }: { height: number; scale: number }) {
  const tr = useT()
  const setHeight = useSidePanelStore((s) => s.setTerminalHeight)
  const room = (el: HTMLElement) => el.closest('aside')?.offsetHeight ?? 0
  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={tr('panel.terminalHeight')}
      aria-valuenow={height}
      tabIndex={0}
      title={tr('sidebar.dragToResize')}
      data-testid="terminal-resize-handle"
      onKeyDown={(e) => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
        e.preventDefault()
        setHeight(height + (e.key === 'ArrowUp' ? 24 : -24), room(e.currentTarget))
      }}
      onPointerDown={(e) => {
        e.preventDefault()
        const from = e.clientY
        const el = e.currentTarget
        el.setPointerCapture(e.pointerId)
        const move = (ev: PointerEvent) => setHeight(height + (from - ev.clientY) / scale, room(el))
        const end = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end) }
        el.addEventListener('pointermove', move)
        el.addEventListener('pointerup', end)
        el.addEventListener('pointercancel', end)
      }}
      className="absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize transition-colors hover:bg-lu-accent/40 focus-visible:bg-lu-accent/40 active:bg-lu-accent/60"
    />
  )
}
