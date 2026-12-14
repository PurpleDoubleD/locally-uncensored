import { useEffect, useState } from 'react'
import { InlineToggle } from './InlineToggle'
import { readShellSandbox, setShellSandbox, type ShellSandboxStatus } from '../../lib/agent-core/shell-sandbox'
import { noteSandboxStatus } from '../../lib/agent-reach-live'

/** The row title. The Rust note on a blocked command names it (agent_sandbox.rs, BLOCK_NOTE). */
export const SANDBOX_LABEL = 'Agent works only in its folder (sandbox)'
export const SANDBOX_NETWORK_LABEL = 'Block the internet for agent commands'

/**
 * 3.1.8: on Windows LU's saved keys are sealed while the sandbox is on
 * (commands/secret.rs, vault_seal). An older LU cannot open them, so after a
 * downgrade with the sandbox on the user had to sign in to LU Cloud again
 * (verified on a real downgrade on Windows). Only there, so only said there.
 */
export const DOWNGRADE_NOTE = 'Turn this off before going back to an older LU version, or you will have to sign in to LU Cloud again.'

/**
 * What the sandbox does on Windows and what it cannot do there
 * (src-tauri/src/agent_sandbox_win.rs). Said plainly, so nobody counts on a
 * wall that is not there.
 */
export const WINDOWS_HINT =
  `Off: the agent works on the whole computer, your approval settings decide when it asks. On: it stays in its folders, and its commands and code run at low integrity in a Windows job: they write only there, not in your other folders or the registry, and your key and token folders stay closed. LU's own saved keys and sign-in are sealed while it is on. ${DOWNGRADE_NOTE} Browser profiles and the passwords other programs keep in the Windows Credential Manager stay readable, USB sticks and network drives are not covered, and the internet cannot be blocked on Windows. Stop ends everything a command started. A command the sandbox blocks says so in its output.`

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
      .then((s) => { noteSandboxStatus(s); if (live) setStatus(s) })
      .catch((e: unknown) => { if (live) setError(String(e)) })
    return () => { live = false }
  }, [])

  if (!status) return error ? <div className={`${HINT} text-red-500`}>{error}</div> : null

  const change = (mode: ShellSandboxStatus['mode'], blockNetwork: boolean) => {
    if (busy) return
    setBusy(true)
    setError(null)
    setShellSandbox(mode, blockNetwork)
      .then((s) => { noteSandboxStatus(s); setStatus(s) })
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false))
  }

  const on = status.mode === 'workspace'
  // 3.1.7 (lib/agent-reach.ts): the one switch between the whole computer and
  // the agent's folder. Without a system sandbox here (Linux without bwrap)
  // it still keeps the agent in its folder; LU checks the paths then.
  if (status.support === 'none') {
    return (
      <>
        <InlineToggle
          label={SANDBOX_LABEL}
          enabled={on}
          onChange={() => change(on ? 'off' : 'workspace', status.blockNetwork)}
        />
        <div className={HINT}>
          Off: the agent works on the whole computer, your approval settings decide when it asks. On: it stays in its folders, as before 3.1.7. {status.note}
        </div>
        {error && <div className={`${HINT} text-red-500`}>{error}</div>}
      </>
    )
  }

  const windows = status.support === 'windows'
  const engine = status.support === 'seatbelt' ? 'Seatbelt, the sandbox of macOS' : 'bubblewrap'
  return (
    <>
      <InlineToggle
        label={SANDBOX_LABEL}
        enabled={on}
        onChange={() => change(on ? 'off' : 'workspace', status.blockNetwork)}
      />
      {windows ? (
        <div className={HINT}>{WINDOWS_HINT}</div>
      ) : (
        <div className={HINT}>
          Off: the agent works on the whole computer, your approval settings decide when it asks. On: it stays in its folders, and its commands and code run in {engine}: they write only there, and your key, token and browser folders stay closed. A command the sandbox blocks says so in its output.
        </div>
      )}
      {on && !windows && (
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
