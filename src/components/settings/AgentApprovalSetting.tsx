import { useEffect, useState, useSyncExternalStore } from 'react'
import { Segmented, SettingRow } from './SettingRow'
import { readApprovalGuard, subscribeApprovalGuard, type ApprovalGuardMode, type ApprovalGuardStatus } from '../../lib/agent-core/agent-approval'
import { changeApprovalGuardMode, policyRefusal, subscribePolicyRefusal } from '../../lib/agent-core/agent-approval-sync'

/** The row title. */
export const APPROVAL_GUARD_LABEL = 'Approval check for agent commands'

const HINT = 't-micro text-gray-500 pt-1'

const OPTIONS: { value: ApprovalGuardMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'on', label: 'On' },
  { value: 'system', label: 'System dialog' },
]

const HINTS: Record<ApprovalGuardMode, string> = {
  off: 'Off: the app window alone decides whether you are asked before the agent runs a terminal command or code.',
  on: 'On: a terminal command or code from the agent runs only with an approval from LU’s core for exactly that command. The Terminal level and the Always allow rules are kept there too, and loosening them asks in a system dialog.',
  system: 'System dialog: as On, and every question about a command is answered in a dialog of the system instead of the chat. Only the global Terminal level and folder rules count here; levels and rules of single chats count again under On.',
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

  if (!status) return error ? <div className={`${HINT} text-red-600 dark:text-red-400`}>{error}</div> : null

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
      <SettingRow label={APPROVAL_GUARD_LABEL} hint={HINTS[status.mode]} testId="approval-guard-row">
        <Segmented label={APPROVAL_GUARD_LABEL} value={status.mode} options={OPTIONS} onPick={change} disabled={busy} />
      </SettingRow>
      {error && <div className={`${HINT} text-red-600 dark:text-red-400`}>{error}</div>}
      {refused && refused !== error && <div className={HINT} data-testid="approval-policy-refused">{refused}</div>}
    </>
  )
}
