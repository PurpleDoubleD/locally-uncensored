/**
 * Changes: what the agent did to files in this chat, as rows of the overview
 * and as a sheet with every comparison.
 *
 * On top of the sheet the changes that wait for a yes (Ask mode in Code).
 * Below every file the agent wrote since the chat began, compared with what it
 * held before the first write (lib/agent-core/checkpoints.ts, the same copies
 * Rewind uses). Those copies cover the file tools and live as long as the app
 * runs; the sheet says both instead of looking complete.
 */
import { useEffect, useRef, useState } from 'react'
import { ChevronRight, FileText } from 'lucide-react'
import { useChatStore } from '../../stores/chatStore'
import { useStagedChangesStore } from '../../stores/stagedChangesStore'
import { useSidePanelStore } from '../../stores/sidePanelStore'
import { DIFF_BOX, DIFF_LINES, DiffRow, StagedChangesPanel, hunkLabel } from '../chat/StagedChangesPanel'
import { DIFF_ADDED_COUNT, DIFF_HUNK_HEAD, DIFF_REMOVED_COUNT } from '../chat/diff-tones'
import { MORE_LINES, hunksUpTo, moreLabel } from '../../lib/hunks'
import { ICON_SM } from '../ui/icon-size'
import { baseName, dirName, sameFile, samePath, type PanelFolder } from './folder'
import { LINE, NAME, NOTE, PanelEmpty, PanelIconButton, PanelRow, PanelSectionBox, ROW_TEXT, SheetHead } from './parts'
import type { ChatResult } from './results'
import type { SessionChange } from './session-changes'
import { useT, type MessageKey, type Translate } from '../../i18n'

/** Lines drawn per file before "Show more". */
const LINES_PER_FILE = 200
/** Rows in the overview before "all of them". */
const ROWS = 8

const STATE_WORD: Partial<Record<SessionChange['state'], MessageKey>> = { new: 'panel.new', deleted: 'panel.deleted' }

const stateWord = (tr: Translate, c: SessionChange) => { const key = STATE_WORD[c.state]; return key && tr(key) }

export function ChangeCounts({ added, removed }: { added: number; removed: number }) {
  return (
    <>
      {added > 0 && <span className={DIFF_ADDED_COUNT}>+{added}</span>}
      {removed > 0 && <span className={DIFF_REMOVED_COUNT}>-{removed}</span>}
    </>
  )
}

const totals = (changes: readonly SessionChange[]) => ({
  added: changes.reduce((n, c) => n + c.added, 0),
  removed: changes.reduce((n, c) => n + c.removed, 0),
})

/** The changed files as a part of the overview. A document the agent made
 *  stands under Results and not here again; the sheet has the comparison of
 *  every file. */
export function ChangesSection({ changes, results, folder, onOpen }: { changes: readonly SessionChange[]; results: readonly ChatResult[]; folder: PanelFolder; onOpen: (path?: string) => void }) {
  const tr = useT()
  const made = changes.filter((c) => c.state === 'new' && results.some((r) => r.kind === 'file' && sameFile(folder, r.path, c.path)))
  const rows = changes.filter((c) => !made.includes(c))
  if (rows.length === 0) return null
  return (
    <PanelSectionBox section="changes" title={tr('panel.changes')} meta={<ChangeCounts {...totals(rows)} />} data-testid="overview-changes">
      {rows.slice(0, ROWS).map((c) => (
        <PanelRow
          key={c.key}
          name={baseName(c.path)}
          note={[dirName(c.path, folder), stateWord(tr, c)].filter(Boolean).join(' · ')}
          meta={<ChangeCounts added={c.added} removed={c.removed} />}
          title={c.path}
          onClick={() => onOpen(c.path)}
          testid="overview-change"
        />
      ))}
      {rows.length > ROWS && <PanelRow name={tr('panel.allFiles', { n: changes.length })} quiet onClick={() => onOpen()} />}
    </PanelSectionBox>
  )
}

export function ChangesView({ changes, loading, folder }: { changes: readonly SessionChange[]; loading: boolean; folder: PanelFolder }) {
  const conversationId = useChatStore((s) => s.activeConversationId)
  const tr = useT()
  const waiting = useStagedChangesStore((s) => (conversationId ? s.byChat[conversationId]?.length ?? 0 : 0))
  const focus = useSidePanelStore((s) => (conversationId ? s.changeFocus[conversationId] : undefined))
  const focused = focus && (changes.find((c) => sameFile(folder, focus.path, c.path)) ?? changes.find((c) => samePath(focus.path, c.path)))

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="changes-view">
      <SheetHead title={tr('panel.changes')} note={changes.length > 0 ? tr(changes.length === 1 ? 'panel.fileInChat' : 'panel.filesInChat', { n: changes.length }) : undefined}>
        <span className="t-mono flex shrink-0 gap-1.5 pr-1.5"><ChangeCounts {...totals(changes)} /></span>
      </SheetHead>
      {waiting === 0 && changes.length === 0 ? (
        loading ? <p className={`t-micro px-3.5 py-3 ${NOTE}`}>{tr('panel.readingNow')}</p> : (
          <PanelEmpty title={tr('panel.noChanges')} testid="changes-empty">
            {tr('panel.changesHow')}
          </PanelEmpty>
        )
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
          <StagedChangesPanel chatId={conversationId} folder={folder} />
          {changes.map((c, i) => (
            <FileChange
              key={c.key}
              change={c}
              folder={folder}
              // One file is the answer itself; several start as a list.
              startOpen={changes.length === 1 || (i === 0 && changes.length < 4)}
              focusSeq={c === focused ? focus!.seq : 0}
              onOpen={() => useSidePanelStore.getState().showFile(conversationId, c.path, c.hunks[0]?.changedNew.from)}
            />
          ))}
          {changes.length > 0 && <p className={`t-micro px-3.5 py-3 ${NOTE}`}>{tr('panel.changesNotCommands')}</p>}
        </div>
      )}
    </div>
  )
}

function FileChange({ change, folder, startOpen, focusSeq, onOpen }: { change: SessionChange; folder: PanelFolder; startOpen: boolean; focusSeq: number; onOpen: () => void }) {
  // A click in the conversation opens it, a later click here folds it again.
  const tr = useT()
  const [fold, setFold] = useState({ open: startOpen, seq: 0 })
  const open = focusSeq > fold.seq || fold.open
  const [limit, setLimit] = useState(LINES_PER_FILE)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focusSeq) box.current?.scrollIntoView({ block: 'start' })
  }, [focusSeq])

  const { shown, ...left } = hunksUpTo(change.hunks, limit)
  const more = moreLabel(left)
  return (
    <div ref={box} className={`border-b ${LINE}`} data-testid="session-change" data-state={change.state}>
      {/* Sticks, so a long comparison always says which file it is. */}
      <div className="lu-pane sticky top-0 z-10 flex h-9 items-center gap-1 pr-2">
        <button type="button" onClick={() => setFold({ open: !open, seq: focusSeq })} aria-expanded={open} title={change.path} className="t-control flex min-w-0 flex-1 items-center gap-2 self-stretch pl-3.5 text-left">
          <ChevronRight size={ICON_SM} className={`shrink-0 transition-transform ${NOTE} ${open ? 'rotate-90' : ''}`} />
          <span className={`${ROW_TEXT} min-w-0 truncate ${NAME}`}>{baseName(change.path)}</span>
          <span className={`t-micro min-w-0 flex-1 truncate leading-normal ${NOTE}`}>{[dirName(change.path, folder), stateWord(tr, change)].filter(Boolean).join(' · ')}</span>
          <span className="t-mono flex shrink-0 gap-1.5"><ChangeCounts added={change.added} removed={change.removed} /></span>
        </button>
        {change.state !== 'deleted' && <PanelIconButton icon={FileText} label={tr('panel.openFile')} onClick={onOpen} />}
      </div>
      {open && change.why && <p className={`t-micro px-3.5 pb-2.5 ${NOTE}`}>{tr(change.why)}</p>}
      {open && !change.why && (
        <div className={`${DIFF_BOX} pb-2`}>
          <div className={DIFF_LINES}>
            {change.hunks.length === 0 && <p className={`t-micro px-3.5 ${NOTE}`}>{tr('panel.lineEndings')}</p>}
            {shown.map((h) => (
              <div key={h.index}>
                {(change.hunks.length > 1 || change.state === 'changed') && <div className={`t-micro px-3.5 py-0.5 ${DIFF_HUNK_HEAD}`}>{hunkLabel(h)}</div>}
                {h.lines.map((l, i) => <DiffRow key={i} line={l} />)}
              </div>
            ))}
          </div>
          {more && (
            <button type="button" onClick={() => setLimit((n) => n + MORE_LINES)} className={`t-micro px-3.5 py-1.5 hover:text-gray-900 dark:hover:text-gray-50 ${NOTE}`}>
              {more}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
