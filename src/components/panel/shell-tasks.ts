/**
 * The commands a chat left running, asked for while something in the panel
 * shows them. One clock for all of them: the overview, the drawer's line and
 * the Preview sheet want the same answer.
 */
import { useEffect } from 'react'
import { create } from 'zustand'
import { bgStatus, shellTasksOf, type BgTaskStatus } from '../../api/agents/bg-tasks'
import { serversIn } from '../../lib/local-server-url'
import { terminalOutputOf, useTerminalStore } from './terminal-session'

const POLL_MS = 1500
const NONE: BgTaskStatus[] = []

const useShellTaskStore = create<{ id: string | null; tasks: BgTaskStatus[]; servers: string[] }>(() => ({ id: null, tasks: NONE, servers: [] }))

let watchers = 0
let watched: string | null = null
let timer: ReturnType<typeof setTimeout> | undefined

async function read(): Promise<void> {
  clearTimeout(timer)
  const id = watched
  const all = await Promise.all(shellTasksOf(id).map((t) => bgStatus(t).catch(() => null)))
  if (id !== watched || watchers === 0) return
  const tasks = all.filter((t): t is BgTaskStatus => !!t?.id).reverse()
  // What runs in a shell ends with it, its text stays.
  const shell = id && useTerminalStore.getState().sessions[id]?.status === 'running' ? terminalOutputOf(id) : ''
  const servers = [...new Set([...tasks.filter((t) => t.running).flatMap((t) => serversIn(t.output_tail || '')), ...serversIn(shell)])].slice(-4)
  const old = useShellTaskStore.getState()
  const same = old.id === id && old.tasks.length === 0 && tasks.length === 0 && old.servers.join() === servers.join()
  if (!same) useShellTaskStore.setState({ id, tasks, servers })
  clearTimeout(timer)
  timer = setTimeout(() => void read(), POLL_MS)
}

function useWatch(conversationId: string | null): boolean {
  useEffect(() => {
    watchers++
    watched = conversationId
    void read()
    return () => { if (--watchers === 0) clearTimeout(timer) }
  }, [conversationId])
  return useShellTaskStore((s) => s.id === conversationId)
}

export function useShellTasks(conversationId: string | null): BgTaskStatus[] {
  const mine = useWatch(conversationId)
  const tasks = useShellTaskStore((s) => s.tasks)
  return mine ? tasks : NONE
}

/** The servers this chat has running, from its commands and its terminal. */
export function useServers(conversationId: string | null): string[] {
  const mine = useWatch(conversationId)
  const servers = useShellTaskStore((s) => s.servers)
  return mine ? servers : []
}

/** An address the way a person says it. */
export function shortAddress(url: string): string {
  return url.replace(/^http:\/\//, '').replace(/\/$/, '')
}
