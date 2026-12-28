/**
 * The shells of the Terminal view, outside React: a shell goes on while the
 * user looks at another tab, another chat or another part of LU, and is there
 * again with its text when they come back.
 *
 * One shell per folder and chat. It is the user's own terminal, started by
 * their click and driven by their keys; the agent has no way in (it keeps its
 * own shell tool with its approvals, src-tauri/src/commands/pty.rs).
 */
import { create } from 'zustand'
import { backendCall, isTauri } from '../../api/backend'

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
const listeners = new Map<string, (text: string) => void>()

export function terminalOutputOf(conversationId: string | null): string {
  return (conversationId && output.get(conversationId)) || ''
}

function patch(conversationId: string, next: Partial<TerminalSession>): void {
  useTerminalStore.setState((s) => {
    const old = s.sessions[conversationId]
    return old ? { sessions: { ...s.sessions, [conversationId]: { ...old, ...next } } } : s
  })
}

type PtyEvent = { kind: 'data'; text: string } | { kind: 'exit'; code: number | null }

/** Start the shell of this chat, or a new one after it ended. */
export async function startTerminal(conversationId: string, where: { workingDirectory?: string; chatId?: string }, size: { cols: number; rows: number }): Promise<void> {
  const old = useTerminalStore.getState().sessions[conversationId]
  if (old && (old.status === 'running' || old.status === 'starting')) return
  output.set(conversationId, '')
  useTerminalStore.setState((s) => ({ sessions: { ...s.sessions, [conversationId]: { conversationId, id: null, cwd: '', status: 'starting' } } }))
  try {
    if (!isTauri()) throw new Error('The terminal is a part of the desktop app.')
    const { Channel } = await import('@tauri-apps/api/core')
    const onEvent = new Channel<PtyEvent>()
    onEvent.onmessage = (e) => {
      if (e.kind === 'exit') { patch(conversationId, { status: 'ended', id: null }); return }
      output.set(conversationId, ((output.get(conversationId) ?? '') + e.text).slice(-KEEP_CHARS))
      listeners.get(conversationId)?.(e.text)
    }
    const r = await backendCall<{ id: string; cwd: string }>('pty_open', { ...where, cols: size.cols, rows: size.rows, onEvent })
    patch(conversationId, { id: r.id, cwd: r.cwd, status: 'running' })
  } catch (e) {
    patch(conversationId, { status: 'failed', error: e instanceof Error ? e.message : String(e) })
  }
}

const idOf = (conversationId: string) => useTerminalStore.getState().sessions[conversationId]?.id

export function writeTerminal(conversationId: string, data: string): void {
  const id = idOf(conversationId)
  if (id) void backendCall('pty_write', { id, data }).catch(() => {})
}

export function resizeTerminal(conversationId: string, size: { cols: number; rows: number }): void {
  const id = idOf(conversationId)
  if (id) void backendCall('pty_resize', { id, ...size }).catch(() => {})
}

export function closeTerminal(conversationId: string): void {
  const id = idOf(conversationId)
  if (id) void backendCall('pty_close', { id }).catch(() => {})
}

/** The one view that draws this shell now. Returns the end of it. */
export function listenTerminal(conversationId: string, fn: (text: string) => void): () => void {
  listeners.set(conversationId, fn)
  return () => { if (listeners.get(conversationId) === fn) listeners.delete(conversationId) }
}
