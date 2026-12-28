import { useMemo, useState } from 'react'
import { create } from 'zustand'
import { Check, ChevronRight, X, FileText, Undo2 } from 'lucide-react'
import { useStagedChangesStore, type StagedChange } from '../../stores/stagedChangesStore'
import { applyStagedChange, rejectStagedChange, rejectAllStagedChanges } from '../../lib/staged-apply'
import { displayPath } from '../../lib/diff'
import { MORE_LINES, buildHunks, hunksUpTo, moreLabel, type Hunk, type HunkLine } from '../../lib/hunks'
import { log } from '../../lib/logger'
import { HINWEIS_TEXT, HINWEIS_ZEILE } from '../../lib/hinweis'
import { DIFF_TONE, DIFF_LINE_NO, DIFF_ADDED_COUNT, DIFF_REMOVED_COUNT } from './diff-tones'
import { baseName, dirName, type PanelFolder } from '../panel/folder'
import { NAME, NOTE, PanelIconButton, ROW_TEXT, TITLE } from '../panel/parts'
import { t, useT } from '../../i18n'

interface Props {
  /** Active conversation id — the panel scopes itself to this chat. */
  chatId: string | null
}

/**
 * The review of the coding agent's staged `file_write` / `file_edit` calls
 * (Ask mode): one line in the transcript, the diffs in the right panel.
 *
 * Review like an editor does it: every hunk of a file can be accepted or
 * rejected on its own, a file as a whole, or everything at once. Applying a
 * file writes the original with only the accepted hunks in (lib/hunks), and
 * the model hears at its next tool result what was left out
 * (hooks/codex/staged-writes.ts).
 *
 * `Apply` goes through the shared trusted write path (lib/staged-apply), the
 * same call Codex auto-apply uses, so the diff the user approved is what
 * lands on disk.
 */
// Module-scoped stable empty-array reference. Zustand selectors run on
// every store update; returning a fresh `[]` literal (or any new object)
// trips Object.is and re-renders forever. Reusing one frozen empty array
// keeps the selector output identity-stable when this chat has no
// staged changes yet.
const EMPTY_CHANGES: readonly StagedChange[] = Object.freeze([])

/** Lines drawn per file before "Show more". A 2000 line rewrite would
 *  otherwise stall the transcript. */
const MAX_LINES_PER_FILE = 160

// The hunk buttons show on hover where there is hover and room; on touch and
// narrow screens there is no hover, so they stay visible.
const HOVER_ONLY =
  '[@media(hover:hover)_and_(min-width:640px)]:opacity-0 ' +
  '[@media(hover:hover)_and_(min-width:640px)]:group-hover/hunk:opacity-100 ' +
  '[@media(hover:hover)_and_(min-width:640px)]:group-focus-within/hunk:opacity-100'

/** Why a change could not be applied, by change. Shared, because Apply all is
 *  also in the transcript's line and the reason stands at the file. */
const useApplyErrors = create<{ byId: Record<string, string> }>(() => ({ byId: {} }))

/** What the review can do, for the line in the transcript and the list in the
 *  panel alike. */
function useStagedReview(chatId: string | null) {
  const changes = useStagedChangesStore((s) =>
    chatId ? s.byChat[chatId] ?? EMPTY_CHANGES : EMPTY_CHANGES,
  ) as StagedChange[]
  const [applying, setApplying] = useState<Set<string>>(new Set())
  const errors = useApplyErrors((s) => s.byId)

  const totals = useMemo(() => {
    let added = 0
    let removed = 0
    for (const c of changes) {
      for (const h of buildHunks(c.oldContent ?? '', c.newContent).hunks) {
        added += h.added
        removed += h.removed
      }
    }
    return { added, removed }
  }, [changes])

  async function applyOne(change: StagedChange) {
    if (!chatId) return
    setApplying((prev) => new Set(prev).add(change.id))
    useApplyErrors.setState((s) => {
      if (!(change.id in s.byId)) return s
      const { [change.id]: _gone, ...rest } = s.byId
      return { byId: rest }
    })
    try {
      await applyStagedChange(chatId, change)
    } catch (e) {
      // Apply failures leave the entry in the queue so the user can retry, and
      // the reason has to reach the row, not just the log. A stale-file apply
      // is REFUSED, and the reason is the whole point.
      log.error('[StagedChangesPanel] apply failed', { err: e })
      const message = e instanceof Error ? e.message : String(e)
      useApplyErrors.setState((s) => ({ byId: { ...s.byId, [change.id]: message } }))
    } finally {
      setApplying((prev) => {
        const next = new Set(prev)
        next.delete(change.id)
        return next
      })
    }
  }

  async function applyAll() {
    if (!chatId) return
    for (const change of [...changes]) {
      // Sequential on purpose: two changes can touch the same file, and
      // `applyOne` reads-modifies-writes. In parallel the later write would be
      // based on a snapshot taken before the earlier one landed.
      await applyOne(change)
    }
  }

  function rejectOne(change: StagedChange) {
    if (!chatId) return
    rejectStagedChange(chatId, change)
  }

  function rejectAll() {
    if (!chatId) return
    rejectAllStagedChanges(chatId)
  }

  /** A hunk decided. Once every hunk of the file is, the file is done: all
   *  rejected drops it, anything accepted writes it with the rejects left out. */
  function decide(change: StagedChange, hunk: number, decision: 'accepted' | 'rejected' | null) {
    if (!chatId) return
    const store = useStagedChangesStore.getState()
    store.decideHunk(chatId, change.id, hunk, decision)
    if (!decision) return
    const latest = store.get(chatId, change.id)
    if (!latest) return
    const hunks = buildHunks(latest.oldContent ?? '', latest.newContent).hunks
    const d = latest.hunkDecisions ?? {}
    if (!hunks.every((h) => d[h.index])) return
    if (hunks.every((h) => d[h.index] === 'rejected')) rejectOne(latest)
    else void applyOne(latest)
  }

  return { changes, totals, applying, errors, applyOne, applyAll, rejectOne, rejectAll, decide }
}

function CountLine({ count, totals }: { count: number; totals: { added: number; removed: number } }) {
  const tr = useT()
  return (
    <>
      <span className={`t-control truncate py-1 ${TITLE}`}>
        {tr(count === 1 ? 'panel.changeWaiting' : 'panel.changesWaiting', { n: count })}
      </span>
      <span className="t-mono hidden shrink-0 sm:inline">
        {totals.added > 0 && <span className={DIFF_ADDED_COUNT}>+{totals.added}</span>}
        {totals.removed > 0 && <span className={`${DIFF_REMOVED_COUNT} pl-1`}>-{totals.removed}</span>}
      </span>
    </>
  )
}

function AllButtons({ count, onRejectAll, onApplyAll }: { count: number; onRejectAll: () => void; onApplyAll: () => void }) {
  const tr = useT()
  return (
    <>
      <button type="button" onClick={onRejectAll} title={tr('panel.rejectAll')} className="lu-control" data-testid="reject-all">
        {tr(count === 1 ? 'panel.reject' : 'panel.rejectAll')}
      </button>
      <button type="button" onClick={onApplyAll} title={tr('panel.applyAll')} className="lu-control lu-primary" data-testid="apply-all">
        {tr(count === 1 ? 'panel.apply' : 'panel.applyAll')}
      </button>
    </>
  )
}

/**
 * The line at the top of the Code transcript while changes wait: how many,
 * Review (opens them in the right panel), Reject all, Apply all. Until 4.0.0
 * the whole list opened here and took a third of the transcript.
 */
export function StagedChangesBar({ chatId, onReview }: Props & { onReview: () => void }) {
  const tr = useT()
  const { changes, totals, applyAll, rejectAll } = useStagedReview(chatId)
  if (!chatId || changes.length === 0) return null
  return (
    <div className="flex shrink-0 items-center gap-1.5 border-b border-gray-200 px-3 py-1 dark:border-white/[0.04]" data-testid="staged-changes-bar">
      <FileText size={12} className="hidden shrink-0 text-gray-500 dark:text-gray-400 sm:block" />
      <span className="flex min-w-0 flex-1 items-center gap-1.5"><CountLine count={changes.length} totals={totals} /></span>
      <button
        onClick={onReview}
        className="lu-control"
        data-testid="staged-changes-review"
      >
        {tr('panel.review')}
      </button>
      {/* What could not be applied stays in the queue: open it, the reason
          stands at the file. */}
      <AllButtons
        count={changes.length}
        onRejectAll={rejectAll}
        onApplyAll={() => void applyAll().then(() => { if (useStagedChangesStore.getState().byChat[chatId]?.length) onReview() })}
      />
    </div>
  )
}

/**
 * The changes that wait, file by file, in the right panel. `brief` is the form
 * of the overview: the first file with its first lines, the others as rows,
 * and `onShowAll` leads to the full comparison.
 */
export function StagedChangesPanel({ chatId, folder, brief, onShowAll }: Props & { folder?: PanelFolder; brief?: boolean; onShowAll?: () => void }) {
  const tr = useT()
  const { changes, applying, errors, applyOne, applyAll, rejectOne, rejectAll, decide } = useStagedReview(chatId)
  if (!chatId || changes.length === 0) return null
  return (
    <div data-testid="staged-changes-panel">
      {/* Sticks, so Apply all and Reject all never scroll away with the diffs
          (t14 on the box, 2026-09-06). */}
      <div
        className="sticky top-0 z-20 lu-pane flex h-[var(--control-h-lg)] items-center gap-1 pl-3.5 pr-2"
        data-testid="staged-changes-header"
      >
        <span className="mr-1 h-1.5 w-1.5 shrink-0 rounded-full bg-lu-accent-edge dark:bg-lu-accent" />
        <span className={`t-control min-w-0 flex-1 truncate py-1 ${TITLE}`}>
          {tr(changes.length === 1 ? 'panel.changeWaiting' : 'panel.changesWaiting', { n: changes.length })}
        </span>
        <AllButtons count={changes.length} onRejectAll={rejectAll} onApplyAll={() => void applyAll()} />
      </div>
      <div className="pb-2" data-testid="staged-changes-list">
        {changes.map((change, i) => (
          <StagedFile
            key={change.id}
            change={change}
            folder={folder}
            only={changes.length === 1}
            brief={brief}
            startOpen={!brief || i === 0}
            busy={applying.has(change.id)}
            error={errors[change.id]}
            onAccept={() => void applyOne(change)}
            onReject={() => rejectOne(change)}
            onDecide={(hunk, d) => decide(change, hunk, d)}
            onShowAll={onShowAll}
          />
        ))}
      </div>
    </div>
  )
}

/** Lines of a waiting file in the overview. */
const BRIEF_LINES = 14

function StagedFile({ change, folder, only, brief, startOpen, busy, error, onAccept, onReject, onDecide, onShowAll }: {
  change: StagedChange
  folder?: PanelFolder
  /** Nothing else waits, so the two buttons above are this file's own. */
  only: boolean
  brief?: boolean
  startOpen: boolean
  busy: boolean
  error?: string
  onAccept: () => void
  onReject: () => void
  onDecide: (hunk: number, decision: 'accepted' | 'rejected' | null) => void
  onShowAll?: () => void
}) {
  const tr = useT()
  const hunks = useMemo(() => buildHunks(change.oldContent ?? '', change.newContent).hunks, [change.oldContent, change.newContent])
  const [limit, setLimit] = useState(brief ? BRIEF_LINES : MAX_LINES_PER_FILE)
  const [open, setOpen] = useState(startOpen)
  const decisions = change.hunkDecisions ?? {}
  const added = hunks.reduce((a, h) => a + h.added, 0)
  const removed = hunks.reduce((a, h) => a + h.removed, 0)
  const rejected = hunks.filter((h) => decisions[h.index] === 'rejected').length

  // Hunks up to the line cap; the rest behind "Show more".
  const { shown: visible, ...left } = hunksUpTo(hunks, limit)
  const more = brief && left.lines > 0 ? tr('panel.wholeChange') : moreLabel(left)
  const path = displayPath(change.path)

  return (
    <div className={open ? 'pb-2' : ''} data-testid="staged-change">
      <div className="flex min-h-[var(--control-h-sm)] items-center gap-1 pr-2">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} title={change.path} data-panel-row="" className="t-control flex min-w-0 flex-1 items-center gap-2 self-stretch pl-3.5 text-left">
          <ChevronRight size={12} className={`shrink-0 transition-transform ${NOTE} ${open ? 'rotate-90' : ''}`} />
          {/* With a folder the name stands first; alone the whole path does. */}
          <span className={`${ROW_TEXT} min-w-0 truncate ${NAME}`}>{folder ? baseName(path) : path}</span>
          {folder && <span className={`t-micro min-w-0 flex-1 truncate leading-normal ${NOTE}`}>{dirName(change.path, folder)}</span>}
          <span className="t-mono ml-auto flex shrink-0 gap-1.5">
            {added > 0 && <span className={DIFF_ADDED_COUNT}>+{added}</span>}
            {removed > 0 && <span className={DIFF_REMOVED_COUNT}>-{removed}</span>}
          </span>
        </button>
        {rejected > 0 && (
          <span className={`t-micro shrink-0 ${NOTE}`} data-testid="staged-change-rejected-count">
            {tr('panel.partsRejected', { n: rejected, total: hunks.length })}
          </span>
        )}
        {(!only || rejected > 0) && (
          <>
            <PanelIconButton icon={X} tone="no" label={tr('panel.rejectWhat', { what: path })} title={tr('panel.rejectFile')} onClick={onReject} disabled={busy} data-testid="staged-change-reject" />
            <PanelIconButton icon={Check} tone="yes" label={tr('panel.acceptWhat', { what: path })} title={tr(rejected > 0 ? 'panel.applyRest' : 'panel.acceptFile')} onClick={onAccept} disabled={busy} data-testid="staged-change-accept" />
          </>
        )}
      </div>
      {error && (
        // One line of red, no red block: the reason must be readable, not loud.
        <div role="alert" className={`px-3.5 pb-1 ${HINWEIS_ZEILE} ${HINWEIS_TEXT.fehler}`} data-testid="staged-change-error">
          {error}
        </div>
      )}
      {open && (
        <>
          {hunks.length === 0 && <div className={`px-3.5 pb-1 t-micro ${NOTE}`}>{tr('panel.lineEndings')}</div>}
          {visible.map((h) => (
            <HunkBlock
              key={h.index}
              hunk={h}
              label={hunkLabel(h)}
              single={hunks.length === 1}
              // Its two buttons are the ones above, and the numbers say the lines.
              bare={only && hunks.length === 1}
              decision={decisions[h.index]}
              busy={busy}
              onDecide={(d) => onDecide(h.index, d)}
            />
          ))}
          {more && (
            <button
              type="button"
              onClick={() => (brief && onShowAll ? onShowAll() : setLimit((n) => n + MORE_LINES))}
              className={`t-micro px-3.5 py-1.5 text-left hover:text-gray-900 dark:hover:text-gray-50 ${NOTE}`}
            >
              {more}
            </button>
          )}
        </>
      )}
    </div>
  )
}

export function hunkLabel(h: Hunk): string {
  const [start, n] = h.newCount > 0 ? [h.newStart, h.newCount] : [h.oldStart, h.oldCount]
  return n <= 1 ? t('panel.line', { n: start }) : t('panel.lines', { from: start, to: start + n - 1 })
}

function HunkBlock({ hunk, label, single, bare, decision, busy, onDecide }: {
  hunk: Hunk
  label: string
  single: boolean
  bare?: boolean
  decision?: 'accepted' | 'rejected'
  busy: boolean
  onDecide: (decision: 'accepted' | 'rejected' | null) => void
}) {
  const tr = useT()
  return (
    <div className="group/hunk" data-testid="staged-hunk" data-decision={decision ?? 'open'}>
      {!bare && <div className="flex min-h-[var(--control-h-sm)] items-center gap-1 pl-3.5 pr-2">
        <span className={`t-micro min-w-0 flex-1 truncate ${NOTE}`}>{label}</span>
        {decision ? (
          <>
            <span className={`t-micro font-medium ${decision === 'rejected' ? 'text-red-700 dark:text-red-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
              {tr(decision === 'rejected' ? 'panel.rejected' : 'panel.accepted')}
            </span>
            <button
              onClick={() => onDecide(null)}
              disabled={busy}
              className={`flex items-center gap-1 rounded-md px-1.5 py-0.5 t-micro hover:bg-gray-200/70 disabled:opacity-50 dark:hover:bg-white/10 ${NAME}`}
              data-testid="hunk-undo"
            >
              <Undo2 size={12} /> {tr('panel.undo')}
            </button>
          </>
        ) : (
          <span className={`flex items-center gap-1 transition-opacity ${HOVER_ONLY}`}>
            <button
              onClick={() => onDecide('rejected')}
              disabled={busy}
              aria-label={single ? tr('panel.rejectChange') : tr('panel.rejectWhat', { what: label.toLowerCase() })}
              className="px-1.5 py-0.5 rounded-md t-micro font-medium text-red-700 hover:bg-red-100 dark:text-red-300 dark:hover:bg-red-500/15 disabled:opacity-50"
              data-testid="hunk-reject"
            >
              {tr('panel.reject')}
            </button>
            <button
              onClick={() => onDecide('accepted')}
              disabled={busy}
              aria-label={single ? tr('panel.acceptChange') : tr('panel.acceptWhat', { what: label.toLowerCase() })}
              className="px-1.5 py-0.5 rounded-md t-micro font-medium text-emerald-800 hover:bg-emerald-100 dark:text-emerald-300 dark:hover:bg-emerald-500/15 disabled:opacity-50"
              data-testid="hunk-accept"
            >
              {tr('panel.accept')}
            </button>
          </span>
        )}
      </div>}
      {/* A decided hunk folds to its line, so the list gets shorter as the
          review goes on. Undo opens it again. */}
      {!decision && (
        <div className={DIFF_BOX}>
          <div className={DIFF_LINES}>{hunk.lines.map((l, i) => <DiffRow key={i} line={l} />)}</div>
        </div>
      )}
    </div>
  )
}

/**
 * The box of a comparison and its lines. In a narrow column a long line wraps,
 * so no end of it is out of sight; with room the lines keep their columns and
 * the box scrolls. No ligatures: "=>" has to read as the two characters it is.
 */
export const DIFF_BOX = '@container overflow-x-auto scrollbar-thin'
export const DIFF_LINES = 't-mono min-w-max leading-5 [font-variant-ligatures:none] @max-[27rem]:min-w-0'

export function DiffRow({ line }: { line: HunkLine }) {
  const tr = useT()
  const tone = DIFF_TONE[line.kind]
  const no = line.kind === 'remove' ? line.oldLine : line.newLine
  const sign = line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '
  return (
    <div className={`flex pr-3 ${tone.row}`} data-kind={line.kind}>
      <span className={`w-9 shrink-0 select-none pr-2 text-right ${DIFF_LINE_NO}`}>{no}</span>
      <span className={`w-3 shrink-0 select-none ${tone.sign}`}>{sign}</span>
      <span className="whitespace-pre @max-[27rem]:min-w-0 @max-[27rem]:whitespace-pre-wrap @max-[27rem]:break-words">
        {line.text || ' '}
        {line.noNewline && <span className={`pl-2 t-micro ${DIFF_LINE_NO}`}>{tr('panel.noNewline')}</span>}
      </span>
    </div>
  )
}
