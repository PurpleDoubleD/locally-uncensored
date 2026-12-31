/**
 * Changes: what the agent did to files in this chat.
 *
 * On top the changes that wait for a yes (Ask mode in Code). Below every file
 * the agent wrote since the chat began, compared with what it held before the
 * first write (lib/agent-core/checkpoints.ts, the same copies Rewind uses).
 * Those copies cover the file tools and live as long as the app runs; the view
 * says both instead of looking complete.
 */
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, FileDiff, FileText } from 'lucide-react'
import { useChatStore } from '../../stores/chatStore'
import { useStagedChangesStore } from '../../stores/stagedChangesStore'
import { useSidePanelStore, type PanelSurface } from '../../stores/sidePanelStore'
import { StagedChangesPanel, DiffRow, hunkLabel } from '../chat/StagedChangesPanel'
import { DIFF_ADDED_COUNT, DIFF_HUNK_HEAD, DIFF_REMOVED_COUNT } from '../chat/diff-tones'
import type { Hunk } from '../../lib/hunks'
import { ICON_SM } from '../ui/icon-size'
import { PanelEmpty, PanelHeading, PanelIconButton, baseName, parentLabel } from './parts'
import { useSessionChanges, type SessionChange } from './session-changes'

/** Lines drawn per file before "Show all". */
const LINES_PER_FILE = 200

export function ChangesView({ surface }: { surface: PanelSurface }) {
  const conversationId = useChatStore((s) => s.activeConversationId)
  const waiting = useStagedChangesStore((s) => (conversationId ? s.byChat[conversationId]?.length ?? 0 : 0))
  const { changes, loading } = useSessionChanges(conversationId)
  const focus = useSidePanelStore((s) => (conversationId ? s.changeFocus[conversationId] : undefined))

  if (waiting === 0 && changes.length === 0) {
    if (loading) return <p className="t-micro px-3 py-2 text-gray-500 dark:text-gray-400">Reading...</p>
    return (
      <PanelEmpty icon={FileDiff} title="No changes in this chat" testid="changes-empty">
        Files the agent writes or edits are compared here with what they were. After a restart of LU the list starts new.
      </PanelEmpty>
    )
  }
  const added = changes.reduce((n, c) => n + c.added, 0)
  const removed = changes.reduce((n, c) => n + c.removed, 0)
  return (
    <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin" data-testid="changes-view">
      <StagedChangesPanel chatId={conversationId} />
      {changes.length > 0 && (
        <>
          <PanelHeading right={<span className="pr-1.5"><Counts added={added} removed={removed} /></span>}>
            {changes.length} {changes.length === 1 ? 'file' : 'files'} changed in this chat
          </PanelHeading>
          {changes.map((c, i) => (
            <FileChange
              key={c.key}
              change={c}
              // One file is the answer itself; several start as a list.
              startOpen={changes.length === 1 || (i === 0 && changes.length < 4)}
              focusSeq={focus && samePath(focus.path, c.path) ? focus.seq : 0}
              onOpen={() => {
                if (conversationId) useSidePanelStore.getState().showFile(surface, conversationId, c.path, c.hunks[0]?.changedNew.from)
              }}
            />
          ))}
          <p className="t-micro px-3 py-2 text-gray-500 dark:text-gray-400">Changes made by commands are not in this list.</p>
        </>
      )}
    </div>
  )
}

/** A tool call names a path the way the model wrote it, the list the way the
 *  backend answered. */
export function samePath(a: string, b: string): boolean {
  const x = a.replace(/\\/g, '/').replace(/^\.\//, '')
  const y = b.replace(/\\/g, '/').replace(/^\.\//, '')
  return x === y || y.endsWith(`/${x}`) || x.endsWith(`/${y}`)
}

function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="t-mono shrink-0">
      {added > 0 && <span className={DIFF_ADDED_COUNT}>+{added}</span>}
      {removed > 0 && <span className={`${DIFF_REMOVED_COUNT} pl-1.5`}>-{removed}</span>}
    </span>
  )
}

/** The parts drawn before "Show more", at least one. */
function firstParts(hunks: Hunk[]): Hunk[] {
  let lines = 0
  const end = hunks.findIndex((h) => (lines += h.lines.length) >= LINES_PER_FILE)
  return end < 0 ? hunks : hunks.slice(0, end + 1)
}

const STATE_WORD: Partial<Record<SessionChange['state'], string>> = { new: 'new', deleted: 'deleted' }

function FileChange({ change, startOpen, focusSeq, onOpen }: { change: SessionChange; startOpen: boolean; focusSeq: number; onOpen: () => void }) {
  // A click in the conversation opens it, a later click here folds it again.
  const [fold, setFold] = useState({ open: startOpen, seq: 0 })
  const open = focusSeq > fold.seq || fold.open
  const [all, setAll] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focusSeq) box.current?.scrollIntoView({ block: 'start' })
  }, [focusSeq])

  const shown = all ? change.hunks : firstParts(change.hunks)
  const more = change.hunks.length - shown.length
  const Fold = open ? ChevronDown : ChevronRight
  return (
    <div ref={box} className="border-t border-gray-200 dark:border-white/[0.06]" data-testid="session-change" data-state={change.state}>
      <div className="flex items-center gap-1 pr-1.5">
        <button type="button" onClick={() => setFold({ open: !open, seq: focusSeq })} aria-expanded={open} title={change.path} className="t-micro flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pl-2.5 text-left">
          <Fold size={ICON_SM} className="shrink-0 text-gray-500" />
          <span className="shrink-0 text-gray-800 dark:text-gray-200">{baseName(change.path)}</span>
          <span className="min-w-0 flex-1 truncate text-gray-400 dark:text-gray-500">{parentLabel(change.path)}</span>
          {STATE_WORD[change.state] && <span className="shrink-0 text-gray-500 dark:text-gray-400">{STATE_WORD[change.state]}</span>}
          <Counts added={change.added} removed={change.removed} />
        </button>
        {change.state !== 'deleted' && <PanelIconButton icon={FileText} label="Open the file" onClick={onOpen} />}
      </div>
      {open && change.why && <p className="t-micro px-3 pb-2 text-gray-500 dark:text-gray-400">{change.why}</p>}
      {open && !change.why && (
        <div className="overflow-x-auto scrollbar-thin">
          <div className="t-mono min-w-max leading-5 [font-variant-ligatures:none]">
            {change.hunks.length === 0 && <p className="t-micro px-3 pb-2 text-gray-500 dark:text-gray-400">No visible change (line endings only).</p>}
            {shown.map((h) => (
              <div key={h.index}>
                {(change.hunks.length > 1 || change.state === 'changed') && <div className={`t-micro px-3 py-0.5 ${DIFF_HUNK_HEAD}`}>{hunkLabel(h)}</div>}
                {h.lines.map((l, i) => <DiffRow key={i} line={l} />)}
              </div>
            ))}
          </div>
          {more > 0 && (
            <button type="button" onClick={() => setAll(true)} className="t-micro px-3 py-1.5 text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100">
              Show {more} more {more === 1 ? 'part' : 'parts'}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
