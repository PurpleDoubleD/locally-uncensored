import { useStagedChangesStore } from '../../stores/stagedChangesStore'
import { useCodexStore } from '../../stores/codexStore'
import { useAgentTaskStore } from '../../stores/agentTaskStore'
import { useTerminalStore } from './terminal-session'
import { t } from '../../i18n'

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
  const all = Object.entries(byConv).flatMap(([id, list]) => list.map((task) => ({ here: id === conversationId, status: task.status })))
  return {
    waiting: changes + (plan ? 1 : 0),
    plan,
    running: all.filter((a) => a.here && a.status === 'running').length,
    elsewhere: all.filter((a) => !a.here && a.status === 'running').length,
    failed: all.filter((a) => a.here && a.status === 'failed').length,
    shell,
  }
}

/** The same in words, the most urgent first. Empty while nothing is going on. */
export function marksInWords(m: PanelMarks): string {
  const changes = m.waiting - (m.plan ? 1 : 0)
  return [
    m.plan ? t('panel.planWaits') : '',
    changes ? t(changes === 1 ? 'panel.changeWaits' : 'panel.changesWait', { n: changes }) : '',
    m.running ? t(m.running === 1 ? 'panel.agentRuns' : 'panel.agentsRun', { n: m.running }) : '',
    m.elsewhere ? t('panel.runningElsewhere', { n: m.elsewhere }) : '',
    m.failed ? t('panel.failedCount', { n: m.failed }) : '',
    m.shell ? t('panel.shellIsOpen') : '',
  ].filter(Boolean).join(', ')
}
