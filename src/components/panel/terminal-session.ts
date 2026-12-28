/**
 * The shells of the drawer, outside React: a shell goes on while the drawer is
 * down or the user looks at another chat or another part of LU, and is there
 * again with its text when they come back.
 *
 * One shell per chat, in its folder. It is the user's own terminal, started by
 * their click and driven by their keys; the agent has no way in (it keeps its
 * own shell tool with its approvals, src-tauri/src/commands/pty.rs).
 */
import { create } from 'zustand'
import { backendCall, isTauri } from '../../api/backend'
import { useChatStore } from '../../stores/chatStore'
import { folderMayHaveChanged } from './folder-watch'
import { t } from '../../i18n'

export interface TerminalSession {
  conversationId: string
  /** The id Rust gave the shell. */
  id: string | null
  cwd: string
  status: 'starting' | 'running' | 'ended' | 'failed'
  error?: string
}

interface State { sessions: Record<string, TerminalSession | undefined> }
export const useTerminalStore = create<State>(() => ({ sessions: {} }))

/** What is kept of the output, for coming back and for finding servers. */
const KEEP_CHARS = 200_000
const output = new Map<string, string>()
/** The view that draws a shell now. `live`: it also answers what programs ask. */
const listeners = new Map<string, { draw: (text: string) => void; live: boolean }>()
/** How much of the end of the output no live view has drawn yet. */
const unseen = new Map<string, number>()

export function terminalOutputOf(conversationId: string | null): string {
  return (conversationId && output.get(conversationId)) || ''
}

/** The kept output for a view that starts to draw: what a live view has shown
 *  before, and what is new since. */
export function takeTerminalOutput(conversationId: string, live: boolean): { seen: string; fresh: string } {
  const all = terminalOutputOf(conversationId)
  const cut = all.length - Math.min(all.length, unseen.get(conversationId) ?? 0)
  if (live) unseen.delete(conversationId)
  return { seen: all.slice(0, cut), fresh: all.slice(cut) }
}

function patch(conversationId: string, next: Partial<TerminalSession>): void {
  useTerminalStore.setState((s) => {
    const old = s.sessions[conversationId]
    return old ? { sessions: { ...s.sessions, [conversationId]: { ...old, ...next } } } : s
  })
}

interface Size { cols: number; rows: number }

/** The size the view measured. A shell that starts at another width draws its
 *  first prompt for that one, and zsh leaves a stray % above it. */
const measured = new Map<string, Size>()

async function sizeOf(conversationId: string): Promise<Size> {
  for (let i = 0; i < 10 && !measured.has(conversationId); i++) await new Promise((done) => setTimeout(done, 20))
  return measured.get(conversationId) ?? { cols: 80, rows: 24 }
}

/** The shells of this page, for the page after a reload: it has no way back
 *  to them, so it ends them. A quit of LU ends them itself. */
const OPEN_KEY = 'lu-terminals-open'
function rememberOpen(): void {
  const ids = Object.values(useTerminalStore.getState().sessions).flatMap((s) => (s?.id ? [s.id] : []))
  try { sessionStorage.setItem(OPEN_KEY, JSON.stringify(ids)) } catch { /* no storage: they end with LU */ }
}
function endLeftOvers(): void {
  try {
    const ids = JSON.parse(sessionStorage.getItem(OPEN_KEY) ?? '[]') as string[]
    sessionStorage.removeItem(OPEN_KEY)
    for (const id of ids) void backendCall('pty_close', { id }).catch(() => {})
  } catch { /* nothing to end */ }
}
if (isTauri()) endLeftOvers()

type PtyEvent = { kind: 'data'; text: string } | { kind: 'exit'; code: number | null }

/** Start the shell of this chat, or a new one after it ended. */
export async function startTerminal(conversationId: string, where: { workingDirectory?: string; chatId?: string }): Promise<void> {
  const old = useTerminalStore.getState().sessions[conversationId]
  if (old && (old.status === 'running' || old.status === 'starting')) return
  output.set(conversationId, '')
  unseen.delete(conversationId)
  measured.delete(conversationId)
  useTerminalStore.setState((s) => ({ sessions: { ...s.sessions, [conversationId]: { conversationId, id: null, cwd: '', status: 'starting' } } }))
  try {
    if (!isTauri()) throw new Error(t('panel.terminalDesktop'))
    const { Channel } = await import('@tauri-apps/api/core')
    const onEvent = new Channel<PtyEvent>()
    onEvent.onmessage = (e) => {
      if (!useTerminalStore.getState().sessions[conversationId]) return
      if (e.kind === 'exit') { patch(conversationId, { status: 'ended', id: null }); rememberOpen(); return }
      output.set(conversationId, ((output.get(conversationId) ?? '') + e.text).slice(-KEEP_CHARS))
      folderMayHaveChanged()
      const view = listeners.get(conversationId)
      if (!view?.live) unseen.set(conversationId, (unseen.get(conversationId) ?? 0) + e.text.length)
      view?.draw(e.text)
    }
    const size = await sizeOf(conversationId)
    const r = await backendCall<{ id: string; cwd: string }>('pty_open', { ...where, ...size, onEvent })
    // The chat went while the shell started, or while the system asked.
    if (!useTerminalStore.getState().sessions[conversationId]) { void backendCall('pty_close', { id: r.id }).catch(() => {}); return }
    patch(conversationId, { id: r.id, cwd: r.cwd, status: 'running' })
    rememberOpen()
  } catch (e) {
    patch(conversationId, { status: 'failed', error: e instanceof Error ? e.message : String(e) })
  }
}

const idOf = (conversationId: string) => useTerminalStore.getState().sessions[conversationId]?.id

/** Keys that wait for the write before them. Two calls at once may overtake
 *  each other on the way to the shell, and then fast typing swaps letters. */
const waiting = new Map<string, string>()

export function writeTerminal(conversationId: string, data: string): void {
  const id = idOf(conversationId)
  if (!id) return
  const before = waiting.get(id)
  waiting.set(id, (before ?? '') + data)
  if (before === undefined) void sendKeys(id)
}

async function sendKeys(id: string): Promise<void> {
  for (let data = waiting.get(id); data; data = waiting.get(id)) {
    waiting.set(id, '')
    await backendCall('pty_write', { id, data }).catch(() => {})
  }
  waiting.delete(id)
}

export function resizeTerminal(conversationId: string, size: Size): void {
  measured.set(conversationId, size)
  const id = idOf(conversationId)
  if (id) void backendCall('pty_resize', { id, ...size }).catch(() => {})
}

export function closeTerminal(conversationId: string): void {
  const id = idOf(conversationId)
  if (id) void backendCall('pty_close', { id }).catch(() => {})
}

/** The one view that draws this shell now. Returns the end of it. */
export function listenTerminal(conversationId: string, draw: (text: string) => void, live: boolean): () => void {
  const view = { draw, live }
  listeners.set(conversationId, view)
  return () => { if (listeners.get(conversationId) === view) listeners.delete(conversationId) }
}

/** A chat that is deleted takes its shell along: nothing leads back to it. */
useChatStore.subscribe((now, old) => {
  if (now.conversations === old.conversations) return
  const { sessions } = useTerminalStore.getState()
  const gone = Object.keys(sessions).filter((id) => old.conversations.some((c) => c.id === id) && !now.conversations.some((c) => c.id === id))
  if (!gone.length) return
  const left = { ...sessions }
  for (const id of gone) {
    closeTerminal(id)
    output.delete(id)
    unseen.delete(id)
    measured.delete(id)
    delete left[id]
  }
  useTerminalStore.setState({ sessions: left })
  rememberOpen()
})
