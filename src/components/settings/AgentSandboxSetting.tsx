import { useEffect, useState } from 'react'
import { InlineToggle, ROW_LABEL } from './InlineToggle'
import { readShellSandbox, setShellSandbox, type ShellSandboxStatus } from '../../lib/agent-core/shell-sandbox'

/** The row title. The Rust note on a blocked command names it (agent_sandbox.rs, BLOCK_NOTE). */
export const SANDBOX_LABEL = 'Run agent commands in a sandbox'
export const SANDBOX_NETWORK_LABEL = 'Block the internet for agent commands'

const HINT = 't-micro text-gray-500 dark:text-gray-500 leading-relaxed pt-0.5'

/**
 * The agent sandbox (314). The value lives in Rust, not in the settings
 * store: the commands read it there, so a call from the page cannot switch it
 * off. Loosening it asks in a window of the system.
 */
export function AgentSandboxSetting() {
  const [status, setStatus] = useState<ShellSandboxStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    readShellSandbox()
      .then((s) => { if (live) setStatus(s) })
      .catch((e: unknown) => { if (live) setError(String(e)) })
    return () => { live = false }
  }, [])

  if (!status) return error ? <div className={`${HINT} text-red-500`}>{error}</div> : null

  const change = (mode: ShellSandboxStatus['mode'], blockNetwork: boolean) => {
    if (busy) return
    setBusy(true)
    setError(null)
    setShellSandbox(mode, blockNetwork)
      .then(setStatus)
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false))
  }

  if (status.support === 'none') {
    return (
      <>
        <div className="flex items-center justify-between py-0.5">
          <span className={ROW_LABEL}>{SANDBOX_LABEL}</span>
          <span className="t-micro text-gray-500">Not available</span>
        </div>
        <div className={HINT}>{status.note}</div>
      </>
    )
  }

  const on = status.mode === 'workspace'
  const engine = status.support === 'seatbelt' ? 'Seatbelt, the sandbox of macOS' : 'bubblewrap'
  return (
    <>
      <InlineToggle
        label={SANDBOX_LABEL}
        enabled={on}
        onChange={() => change(on ? 'off' : 'workspace', status.blockNetwork)}
      />
      <div className={HINT}>
        On: terminal commands and code from the agent run in {engine}. They may write only in the agent&apos;s folder, and your key, token and browser folders stay closed. A command the sandbox blocks says so in its output.
      </div>
      {on && (
        <>
          <InlineToggle
            label={SANDBOX_NETWORK_LABEL}
            enabled={status.blockNetwork}
            onChange={() => change('workspace', !status.blockNetwork)}
          />
          <div className={HINT}>
            On: package installs, git clone and downloads fail. Servers on this computer stay reachable.
          </div>
        </>
      )}
      {error && <div className={`${HINT} text-red-500`}>{error}</div>}
    </>
  )
}
