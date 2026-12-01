// The approval of an agent's command, on its own: builtin-tools.ts and
// bg-tasks.ts both need it, and bg-tasks.ts must not import the tools back.

import { isTauri as inTauri } from '../in-tauri'
import { getActiveConversationId, getActiveWorkspace } from '../agent-context'
import type { AgentRunContext } from '../agent-context'

/** Who sends a command, for LU's approval guard (lib/agent-core/agent-approval.ts). */
export interface CommandCaller {
  /** The agent tool that sends it. */
  tool: string
  run?: AgentRunContext
  /** The tool's own arguments object, as the executor got it. */
  args?: object
}

/**
 * The payload with the approval Rust issued for it (314). With the guard off
 * the payload goes out exactly as it came in: same object, no extra field.
 * Throws the sentence for the model when the command must not run.
 */
export async function withApproval(
  kind: 'shell' | 'code' | 'task',
  payload: Record<string, unknown>,
  who: CommandCaller,
): Promise<Record<string, unknown>> {
  // `inTauri`, not the backend's re-export: a test that mocks the backend
  // without it must still see the old call, untouched (314).
  if (!inTauri()) return payload
  const { obtainApproval } = await import('../../lib/agent-core/agent-approval')
  const { ruleScope } = await import('../../stores/commandRulesStore')
  const conversationId = getActiveConversationId(who.run)
  const approvalId = await obtainApproval(kind, payload, {
    tool: who.tool,
    run: who.run,
    args: who.args,
    conversationId,
    scope: ruleScope(getActiveWorkspace(who.run), conversationId),
  })
  return approvalId ? { ...payload, approvalId } : payload
}
