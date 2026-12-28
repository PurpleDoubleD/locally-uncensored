/**
 * Terminal: a real shell in the folder of this chat, for the user. What the
 * agent runs keeps its own place (the steps in the chat, and Tasks).
 */
import { useEffect, useRef } from 'react'
import { Loader2, RotateCcw, Square, TerminalSquare } from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { useChatStore } from '../../stores/chatStore'
import { useCodexStore } from '../../stores/codexStore'
import { useSettingsStore } from '../../stores/settingsStore'
import type { PanelSurface } from '../../stores/sidePanelStore'
import { useMentionRoot } from '../../hooks/useMentionRoot'
import { ICON_SM } from '../ui/icon-size'
import { PanelBar, PanelEmpty, PanelIconButton } from './parts'
import { closeTerminal, listenTerminal, resizeTerminal, startTerminal, terminalOutputOf, useTerminalStore, writeTerminal } from './terminal-session'

/** The colours a shell names, readable on the panel's ground in both modes. */
const DARK = {
  black: '#5c6370', red: '#f1707b', green: '#8cc570', yellow: '#dcb862', blue: '#6cb2f0', magenta: '#c98be0', cyan: '#5fc0cc',
  brightBlack: '#8b919c', brightRed: '#ff8f99', brightGreen: '#a5da8a', brightYellow: '#f0cf80', brightBlue: '#8cc8ff', brightMagenta: '#dda6f0', brightCyan: '#80d8e2',
}
const LIGHT = {
  red: '#b42318', green: '#1a7f37', yellow: '#8a5a00', blue: '#0b61b8', magenta: '#8431a8', cyan: '#0f6f7c', white: '#4b5563',
  brightBlack: '#6b7280', brightRed: '#c93a2e', brightGreen: '#1f8a40', brightYellow: '#936300', brightBlue: '#1a6fc4', brightMagenta: '#9440b8', brightCyan: '#137a88',
}

/** Ground, text and cursor are the panel's own: read off the page. */
function themeOn(el: HTMLElement) {
  const background = getComputedStyle(el.closest('aside') ?? el).backgroundColor
  const { color } = getComputedStyle(el)
  const light = document.documentElement.classList.contains('light')
  const accent = getComputedStyle(document.documentElement).getPropertyValue(light ? '--color-lu-accent-ink' : '--color-lu-accent').trim()
  const own = { background, foreground: color, cursorAccent: background, brightWhite: color, ...(accent ? { cursor: accent, selectionBackground: `${accent}40` } : {}) }
  return light ? { ...LIGHT, ...own, black: color } : { ...DARK, ...own, white: color }
}

export function TerminalView({ surface }: { surface: PanelSurface }) {
  const conversationId = useChatStore((s) => s.activeConversationId)
  const session = useTerminalStore((s) => (conversationId ? s.sessions[conversationId] : undefined))
  const picked = useCodexStore((s) => s.workingDirectory)
  const runRoot = useMentionRoot(surface === 'code' ? 'code' : 'agent')
  const where = surface === 'code' && picked ? { workingDirectory: picked } : runRoot ?? {}

  if (!conversationId) {
    return <PanelEmpty icon={TerminalSquare} title="No chat open" testid="terminal-empty">Open a chat, its terminal starts in the folder that chat works in.</PanelEmpty>
  }
  const start = () => void startTerminal(conversationId, where, { cols: 80, rows: 24 })
  if (!session || session.status === 'failed') {
    return (
      <PanelEmpty
        icon={TerminalSquare}
        title={session ? 'The terminal did not start' : 'Your own terminal'}
        testid="terminal-empty"
        action={<button type="button" onClick={start} className="lu-control lu-control--outline" data-testid="terminal-start">{session ? 'Try again' : 'Start'}</button>}
      >
        {session ? session.error : 'A shell in the folder of this chat. The agent does not see or use it.'}
      </PanelEmpty>
    )
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="terminal-view">
      <PanelBar>
        <span className="t-micro min-w-0 flex-1 truncate pl-1 text-left text-gray-800 dark:text-gray-300" dir="rtl" title={session.cwd}><bdi>{session.cwd || 'Starting...'}</bdi></span>
        {session.status === 'starting' && <Loader2 size={ICON_SM} className="mr-1.5 animate-spin text-gray-500" />}
        {session.status === 'running' && <PanelIconButton icon={Square} label="End this terminal" onClick={() => closeTerminal(conversationId)} />}
        {session.status === 'ended' && (
          <>
            <span className="t-micro shrink-0 text-gray-500 dark:text-gray-400">ended</span>
            <PanelIconButton icon={RotateCcw} label="Start a new terminal" onClick={start} />
          </>
        )}
      </PanelBar>
      <Screen key={`${conversationId}:${session.id ?? session.status}`} conversationId={conversationId} live={session.status === 'running'} />
    </div>
  )
}

function Screen({ conversationId, live }: { conversationId: string; live: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  const light = useSettingsStore((s) => s.settings.theme === 'light')
  const term = useRef<Terminal | null>(null)

  useEffect(() => {
    const el = box.current
    if (!el) return
    const t = new Terminal({
      fontFamily: "ui-monospace, 'JetBrains Mono', 'SF Mono', Menlo, Consolas, monospace",
      fontSize: 12,
      lineHeight: 1.25,
      cursorBlink: live,
      disableStdin: !live,
      scrollback: 5000,
      theme: themeOn(el),
    })
    const fit = new FitAddon()
    t.loadAddon(fit)
    t.open(el)
    term.current = t
    const resize = () => {
      if (!el.offsetWidth || !el.offsetHeight) return
      fit.fit()
      if (live) resizeTerminal(conversationId, { cols: t.cols, rows: t.rows })
    }
    resize()
    t.write(terminalOutputOf(conversationId))
    const stop = listenTerminal(conversationId, (text) => t.write(text))
    const typed = t.onData((data) => writeTerminal(conversationId, data))
    const watch = new ResizeObserver(resize)
    watch.observe(el)
    if (live) t.focus()
    return () => {
      stop()
      typed.dispose()
      watch.disconnect()
      t.dispose()
      term.current = null
    }
  }, [conversationId, live])

  // The page takes a changed theme in its own effect, so one frame later.
  useEffect(() => {
    const id = requestAnimationFrame(() => { if (term.current && box.current) term.current.options.theme = themeOn(box.current) })
    return () => cancelAnimationFrame(id)
  }, [light])

  return <div ref={box} className="min-h-0 flex-1 overflow-hidden py-1.5 pl-3 pr-1 text-gray-800 dark:text-gray-200" data-testid="terminal-screen" />
}
