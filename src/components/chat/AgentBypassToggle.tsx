import { ShieldCheck, Zap } from 'lucide-react'
import { usePermissionStore } from '../../stores/permissionStore'

/**
 * Ask / Bypass for Agent mode as one switch in the chat header (3.1.7). David
 * 11.12.2026: Bypass worked, but finding it meant nine rows in the settings.
 * Ask: tools ask as their level in the settings says. Bypass: nothing asks,
 * blocked stays blocked. Applies at the next tool call, in the run that is
 * going on too (permissionStore.agentBypass, read per call in useAgentChat).
 * Same pill as SmallModelModeToggle beside it; colours as in the Code tab's
 * mode picker (blue Ask, teal Bypass).
 */
export function AgentBypassToggle() {
  const bypass = usePermissionStore((s) => s.agentBypass)
  const setAgentBypass = usePermissionStore((s) => s.setAgentBypass)
  const Icon = bypass ? Zap : ShieldCheck
  return (
    <button
      type="button"
      role="switch"
      aria-checked={bypass}
      aria-label="Agent approvals: Ask or Bypass"
      data-testid="agent-bypass-toggle"
      onClick={() => setAgentBypass(!bypass)}
      title={
        bypass
          ? 'Bypass: the agent never asks, not even before a web page or a form in the LU browser. Blocked tools stay blocked, key and password folders stay closed, and a turn from your phone still asks here. Click for Ask. Applies at the next tool call.'
          : 'Ask: the agent asks before tools that are set to Ask First. Click for Bypass. Applies at the next tool call.'
      }
      className={
        'flex items-center gap-1 px-1.5 py-0.5 rounded border transition-colors text-[0.55rem] whitespace-nowrap shrink-0 ' +
        (bypass
          ? 'border-teal-500/40 bg-teal-500/[0.08] text-teal-600 dark:text-teal-300'
          : 'border-blue-500/40 bg-blue-500/[0.08] text-blue-600 dark:text-blue-300')
      }
    >
      <Icon size={9} className="shrink-0" />
      <span>{bypass ? 'Bypass' : 'Ask'}</span>
    </button>
  )
}
