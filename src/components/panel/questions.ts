import { useCodexConfirmStore } from '../../stores/codexConfirmStore'
import { useWebUrlConfirmStore } from '../../stores/webUrlConfirmStore'
import { useSettingsConfirmStore } from '../../stores/settingsConfirmStore'
import { useWorkflowCardStore } from '../../stores/workflowInstallConfirmStore'
import { useWorkspaceAskStore } from '../../lib/agent-workspace-ask'

/** The conversation shows a card and the run stands still until the user
 *  answers it. The approval of an agent chat is state of its view and comes
 *  from there (SidePanel, `asked`). */
export function useQuestionInChat(conversationId: string | null): boolean {
  const mine = (r: { conversationId?: string | null } | null | undefined) => !!r && (!r.conversationId || r.conversationId === conversationId)
  const command = useCodexConfirmStore((s) => mine(s.pending))
  const page = useWebUrlConfirmStore((s) => s.queue.some((w) => mine(w.req)))
  const setting = useSettingsConfirmStore((s) => s.queue.some((w) => mine(w.req)))
  const workflow = useWorkflowCardStore((s) => s.queue.some((w) => mine(w.req)))
  const folder = useWorkspaceAskStore((s) => !!conversationId && !!s.asks[conversationId])
  return command || page || setting || workflow || folder
}
