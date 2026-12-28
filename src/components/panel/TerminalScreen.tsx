import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { isMacOS } from '../../api/backend'
import { shortcutCommandFor } from '../../hooks/useKeyboardShortcuts'
import { useSettingsStore } from '../../stores/settingsStore'
import { listenTerminal, resizeTerminal, takeTerminalOutput, writeTerminal } from './terminal-session'
import { countLikeTheShell } from './terminal-width'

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
  const background = getComputedStyle(el.closest('.lu-pane') ?? el).backgroundColor
  const { color } = getComputedStyle(el)
  const light = document.documentElement.classList.contains('light')
  const accent = getComputedStyle(document.documentElement).getPropertyValue(light ? '--color-lu-accent-ink' : '--color-lu-accent').trim()
  // The bar of every list of the app (.scrollbar-thin).
  const bar = (part: number) => `rgba(${light ? '0, 0, 0' : '255, 255, 255'}, ${part})`
  const own = {
    background, foreground: color, cursorAccent: background, brightWhite: color,
    scrollbarSliderBackground: bar(light ? 0.15 : 0.1), scrollbarSliderHoverBackground: bar(0.25), scrollbarSliderActiveBackground: bar(0.3),
    ...(accent ? { cursor: accent, selectionBackground: `${accent}40` } : {}),
  }
  return light ? { ...LIGHT, ...own, black: color } : { ...DARK, ...own, white: color }
}

/** The shell of a chat, drawn. Everything around it is in TerminalDrawer.tsx.
 *  `wantsKeys`: the user just asked for this shell. */
export function TerminalScreen({ conversationId, live, wantsKeys }: { conversationId: string; live: boolean; wantsKeys: () => boolean }) {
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
      allowProposedApi: true,
      theme: themeOn(el),
    })
    countLikeTheShell(t)
    const fit = new FitAddon()
    t.loadAddon(fit)
    // The panel's own shortcut also folds it from inside the shell
    // (hooks/useKeyboardShortcuts.ts).
    t.attachCustomKeyEventHandler((e) => shortcutCommandFor(e, true, isMacOS()) !== 'toggle-panel')
    t.open(el)
    term.current = t
    const resize = () => {
      if (!el.offsetWidth || !el.offsetHeight) return
      fit.fit()
      resizeTerminal(conversationId, { cols: t.cols, rows: t.rows })
    }
    resize()
    // Programs ask the terminal what it is, inside their output, and xterm
    // answers as if it were typed. What was on a screen before has its answer:
    // drawn again it stays silent, or the answer ends up in the prompt.
    const { seen, fresh } = takeTerminalOutput(conversationId, live)
    let again = true
    t.write(seen, () => { again = false })
    t.write(fresh)
    const stop = listenTerminal(conversationId, (text) => t.write(text), live)
    const typed = t.onData((data) => { if (!again) writeTerminal(conversationId, data) })
    const watch = new ResizeObserver(resize)
    watch.observe(el)
    if (live && wantsKeys()) t.focus()
    return () => {
      stop()
      typed.dispose()
      watch.disconnect()
      t.dispose()
      term.current = null
    }
  }, [conversationId, live, wantsKeys])

  // The page takes a changed theme in its own effect, so one frame later.
  useEffect(() => {
    const id = requestAnimationFrame(() => { if (term.current && box.current) term.current.options.theme = themeOn(box.current) })
    return () => cancelAnimationFrame(id)
  }, [light])

  return <div ref={box} className="min-h-0 flex-1 overflow-hidden pb-1.5 pl-3.5 pr-0.5 text-gray-800 dark:text-gray-200 [&_.slider]:!left-auto [&_.slider]:right-0 [&_.slider]:!w-1.5 [&_.slider]:rounded-full" data-testid="terminal-screen" />
}
