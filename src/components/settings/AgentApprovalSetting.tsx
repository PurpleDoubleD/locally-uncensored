import { useEffect, useState, useSyncExternalStore } from 'react'
import { ROW_LABEL } from './InlineToggle'
import { readApprovalGuard, subscribeApprovalGuard, type ApprovalGuardMode, type ApprovalGuardStatus } from '../../lib/agent-core/agent-approval'
import { changeApprovalGuardMode, policyRefusal, subscribePolicyRefusal } from '../../lib/agent-core/agent-approval-sync'

/** The row title. */
export const APPROVAL_GUARD_LABEL = 'Approval check for agent commands'

const HINT = 't-micro text-gray-500 dark:text-gray-500 leading-relaxed pt-0.5'

const OPTIONS: { value: ApprovalGuardMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'on', label: 'On' },
  { value: 'system', label: 'On, ask in a system dialog' },
]

const HINTS: Record<ApprovalGuardMode, string> = {
  off: 'Off: the app window alone decides whether you are asked before the agent runs a terminal command or code.',
  on: 'On: a terminal command or code from the agent runs only with an approval from LU’s core for exactly that command. The Terminal level and the Always allow rules are kept there too, and loosening them asks in a system dialog.',
  system: 'On, ask in a system dialog: as On, and every question about a command is answered in a dialog of the system instead of the chat. Only the global Terminal level and folder rules count here; levels and rules of single chats count again under On.',
}

/**
 * LU's approval guard (314). The value lives in Rust, not in the settings
 * store: the commands check it there, so a call from the page cannot switch
 * it off. Loosening it asks in a window of the system.
 */
export function AgentApprovalSetting() {
  const [status, setStatus] = useState<ApprovalGuardStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // A level or rule Rust did not take (the rows above this one change them).
  const refused = useSyncExternalStore(subscribePolicyRefusal, policyRefusal)

  useEffect(() => {
    let live = true
    const off = subscribeApprovalGuard((s) => { if (live && s) setStatus(s) })
    readApprovalGuard()
      .then((s) => { if (live) setStatus(s) })
      .catch((e: unknown) => { if (live) setError(String(e)) })
    return () => { live = false; off() }
  }, [])

  if (!status) return error ? <div className={`${HINT} text-red-500`}>{error}</div> : null

  const change = (mode: ApprovalGuardMode) => {
    if (busy || mode === status.mode) return
    setBusy(true)
    setError(null)
    changeApprovalGuardMode(mode)
      .then(setStatus)
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false))
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 py-0.5" data-testid="approval-guard-row">
        <span className={ROW_LABEL}>{APPROVAL_GUARD_LABEL}</span>
        <div className="flex flex-wrap gap-0.5" role="group" aria-label={APPROVAL_GUARD_LABEL}>
          {OPTIONS.map(({ value, label }) => {
            const active = status.mode === value
            return (
              <button
                key={value}
                onClick={() => change(value)}
                aria-pressed={active}
                disabled={busy}
                className={`px-2 py-0.5 rounded text-[0.55rem] font-medium transition-colors disabled:opacity-60 ${
                  active
                    ? value === 'off'
                      ? 'bg-gray-500/10 text-gray-700 dark:text-gray-300 border border-gray-500/30'
                      : 'bg-blue-500/15 text-blue-700 dark:text-blue-400 border border-blue-500/30'
                    : 'text-gray-500 hover:text-gray-700 dark:text-gray-500 dark:hover:text-gray-300 border border-transparent'
                }`}
              >
                {label}
              </button>
            )
          })}
        </div>
      </div>
      <div className={HINT}>{HINTS[status.mode]}</div>
      {error && <div className={`${HINT} text-red-500`}>{error}</div>}
      {refused && refused !== error && <div className={HINT} data-testid="approval-policy-refused">{refused}</div>}
    </>
  )
}
