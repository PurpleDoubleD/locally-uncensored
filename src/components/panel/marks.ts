import { useStagedChangesStore } from '../../stores/stagedChangesStore'
import { useCodexStore } from '../../stores/codexStore'
import { useAgentTaskStore } from '../../stores/agentTaskStore'
import { useTerminalStore } from './terminal-session'

/** What the panel has to say while it is folded. */
export interface PanelMarks {
  /** Questions to the user: changes that wait, a plan that waits. */
  waiting: number
  plan: boolean
  running: number
  elsewhere: number
  failed: number
  /** The user's own terminal is open in this chat. */
  shell: boolean
}

export function usePanelMarks(conversationId: string | null): PanelMarks {
  const changes = useStagedChangesStore((s) => (conversationId ? s.byChat[conversationId]?.length ?? 0 : 0))
  const plan = useCodexStore((s) => !!conversationId && !!s.planApprovalByConversation[conversationId])
  const byConv = useAgentTaskStore((s) => s.byConv)
  const shell = useTerminalStore((s) => !!conversationId && s.sessions[conversationId]?.status === 'running')
  const all = Object.entries(byConv).flatMap(([id, list]) => list.map((t) => ({ here: id === conversationId, status: t.status })))
  return {
    waiting: changes + (plan ? 1 : 0),
    plan,
    running: all.filter((t) => t.here && t.status === 'running').length,
    elsewhere: all.filter((t) => !t.here && t.status === 'running').length,
    failed: all.filter((t) => t.here && t.status === 'failed').length,
    shell,
  }
}

/** The same in words, the most urgent first. Empty while nothing is going on. */
export function marksInWords(m: PanelMarks): string {
  const changes = m.waiting - (m.plan ? 1 : 0)
  return [
    m.plan ? 'A plan is waiting for your approval' : '',
    changes ? `${changes} ${changes === 1 ? 'change' : 'changes'} waiting for you` : '',
    m.running ? `${m.running} background ${m.running === 1 ? 'agent' : 'agents'} running` : '',
    m.elsewhere ? `${m.elsewhere} running in other chats, costs credits` : '',
    m.failed ? `${m.failed} failed` : '',
    m.shell ? 'Your terminal is open' : '',
  ].filter(Boolean).join(', ')
}
