import { useEffect, useState, type MouseEvent } from 'react'
import { Lock } from 'lucide-react'
import { useAgentBlockStore } from '../../stores/agentBlockStore'
import { blockLine } from '../../lib/agent-block'
import { sandboxOn, watchSandbox } from '../../lib/agent-reach-live'

const BTN =
  'flex items-center gap-1 px-2.5 py-1 rounded t-micro text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-white/15 hover:bg-gray-100 dark:hover:bg-white/[0.06] transition-colors disabled:opacity-50 disabled:cursor-not-allowed'

/**
 * A step the folder limit stopped (3.1.8, lib/agent-block.ts): what the agent
 * wanted, where, and why, in one line under the step. Two ways on, right
 * here: "Allow this folder for this chat" and "Work on whole computer". Both
 * ask in a window of the system before anything opens.
 *
 * No buttons for a closed place, for a turn from the paired phone or a
 * watcher, or when the card was made without a desktop to answer it
 * (`offer` is null then). The entry comes from LU's gate code only.
 */
export function AgentBlockNote({ toolCallId }: { toolCallId: string }) {
  const entry = useAgentBlockStore((s) => s.entries[toolCallId])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The switch may change elsewhere (Settings, the pill, another card): a
  // "Work on whole computer" that is already true is no button any more.
  const [sandbox, setSandbox] = useState<boolean | null>(null)
  const wantsSwitch = !!entry?.offer?.computer && !entry.granted
  useEffect(() => {
    if (!wantsSwitch) return
    let live = true
    void sandboxOn().then((on) => { if (live) setSandbox(on) }).catch(() => {})
    const stop = watchSandbox((on) => setSandbox(on))
    return () => { live = false; stop() }
  }, [wantsSwitch])

  if (!entry) return null
  const { block, offer, granted } = entry

  const run = async (e: MouseEvent, what: 'folder' | 'computer') => {
    e.stopPropagation()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const trusted = e.nativeEvent?.isTrusted === true
      // Loaded on the click: the step card itself stays light.
      const { grantComputer, grantFolder } = await import('../../lib/agent-block-live')
      if (what === 'folder') await grantFolder(toolCallId, trusted)
      else await grantComputer(toolCallId, trusted)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const showFolder = !!offer?.folder && !granted
  const showComputer = !!offer?.computer && !granted && sandbox !== false
  return (
    <div className="pl-5 pt-0.5 space-y-1" data-testid="agent-block" data-source={block.source}>
      <p className="flex items-start gap-1.5 t-micro text-gray-600 dark:text-gray-400 break-words">
        <Lock size={10} className="mt-[2px] shrink-0 text-gray-400 dark:text-gray-500" aria-hidden />
        <span data-testid="agent-block-line">{blockLine(block)}</span>
      </p>
      {granted && (
        <p className="t-micro text-gray-500 dark:text-gray-400" data-testid="agent-block-granted">
          {'folder' in granted
            ? `Allowed ${granted.folder} for this chat. The agent repeats the step.`
            : 'The agent works on the whole computer now and repeats the step.'}
        </p>
      )}
      {offer?.folderRefused && !granted && showComputer && (
        <p className="t-micro text-gray-500 dark:text-gray-500" data-testid="agent-block-folder-refused">
          This folder cannot be allowed: {offer.folderRefused}
        </p>
      )}
      {(showFolder || showComputer) && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {showFolder && (
            <button
              type="button"
              disabled={busy}
              onClick={(e) => void run(e, 'folder')}
              data-testid="agent-block-allow-folder"
              title={`Adds ${offer!.folder} to the folders of this chat. LU asks once in a window of the system.`}
              className={BTN}
            >
              Allow this folder for this chat
            </button>
          )}
          {showComputer && (
            <button
              type="button"
              disabled={busy}
              onClick={(e) => void run(e, 'computer')}
              data-testid="agent-block-whole-computer"
              title="Turns off the agent sandbox for every chat. LU asks in a window of the system first."
              className={BTN}
            >
              Work on whole computer
            </button>
          )}
        </div>
      )}
      {error && <p className="t-micro text-red-500">{error}</p>}
    </div>
  )
}
