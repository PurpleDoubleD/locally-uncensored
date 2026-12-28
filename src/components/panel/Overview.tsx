/**
 * The overview: everything the panel knows about this chat on one page, the
 * most urgent first. What waits for the user, what runs, what changed, what
 * was made, and the folder under it. A part without anything in it is not
 * there, so there are no empty places to look into.
 */
import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { FileText, FolderX, RefreshCw, Search, X } from 'lucide-react'
import { useRAGStore } from '../../stores/ragStore'
import { useSidePanelStore, type PanelSurface } from '../../stores/sidePanelStore'
import { PlanApprovalBar } from '../chat/PlanApprovalBar'
import { StagedChangesPanel } from '../chat/StagedChangesPanel'
import { ICON_SM } from '../ui/icon-size'
import { ChangesSection } from './ChangesView'
import { FileHits, FileRows } from './FileTree'
import { useFileSearch, useFileTree, useFolderPick } from './file-tree'
import { baseName, type PanelFolder } from './folder'
import { LINE, NAME, NOTE, PanelEmpty, PanelIconButton, PanelRow, PanelSectionBox, ROW_TEXT, TITLE, walkRows } from './parts'
import { ResultsSection } from './ResultsView'
import type { ChatResult } from './results'
import type { SessionChange } from './session-changes'
import { PlanSection, TasksSection } from './Tasks'
import { useT } from '../../i18n'
import { inWords } from '../../lib/in-words'

/** With a mouse the rarer buttons come with the pointer or the keyboard. */
const ON_HOVER = '[@media(hover:hover)]:opacity-0 group-hover/head:opacity-100 group-focus-within/head:opacity-100'

interface Props {
  surface: PanelSurface
  conversationId: string | null
  /** The chat works in a folder: Code, or a chat that runs as an agent. */
  withFolder: boolean
  folder: PanelFolder
  changes: readonly SessionChange[]
  results: readonly ChatResult[]
  onApprovePlan?: (instruction: string) => void
  className: string
}

export function Overview({ surface, conversationId, withFolder, folder, changes, results, onApprovePlan, className }: Props) {
  const tr = useT()
  const panel = useSidePanelStore.getState
  const tree = useFileTree(withFolder ? folder : NO_FOLDER)
  const folderPick = useFolderPick(folder)
  const openPath = useSidePanelStore((s) => (s.view[conversationId ?? ''] === 'file' ? s.file[conversationId ?? '']?.path : undefined))
  // Another folder is another search.
  const [search, setSearch] = useState<{ key: string; query: string } | null>(null)
  const query = search?.key === folder.key ? search.query : null
  const setQuery = (q: string | null) => setSearch(q === null ? null : { key: folder.key, query: q })
  const hits = useFileSearch(folder, query ?? '')

  const problem = withFolder ? folderPick.refused ?? (tree.error && inWords(tree.error, tr)) : null
  const searchable = withFolder && !!folder.root && !problem && tree.rows.length > 0
  const openFile = (path: string) => panel().showFile(conversationId, path)
  const openFirst = () => { if (hits?.[0]) openFile(hits[0].abs) }
  const { scroller, above, plan } = useStillUnderPointer(hits === undefined)
  const [scrolled, setScrolled] = useState(false)

  return (
    <div className={`min-h-0 min-w-0 flex-col ${className}`} data-testid="panel-overview" onKeyDown={walkRows}>
      {query !== null ? (
        <SearchHead query={query} folder={folder} onQuery={setQuery} onOpenFirst={openFirst} />
      ) : (
        <Head withFolder={withFolder} folder={folder} line={scrolled} onPick={() => void folderPick.pick()}>
          <span className={`flex transition-opacity ${ON_HOVER}`}>
            {folder.picked && (
              <PanelIconButton
                icon={FolderX}
                label={tr('panel.removeFolder')}
                title={folder.lockTitle || tr('panel.removeFolderTitle', { folder: folder.fallbackLabel })}
                onClick={folderPick.remove}
                disabled={!!folder.lockTitle}
                data-testid="explorer-remove-folder"
              />
            )}
            {searchable && <PanelIconButton icon={RefreshCw} label={tr('header.refresh')} onClick={tree.refresh} spin={tree.busy.includes(folder.root)} />}
          </span>
          {searchable && <PanelIconButton icon={Search} label={tr('panel.findFile')} onClick={() => setQuery('')} />}
        </Head>
      )}

      {/* Over the page and not on it, so its button never stands without the
          text: neither a scroll nor the pointer on the files moves it away. */}
      <div ref={plan} className="flex max-h-[max(60%,8.5rem)] shrink-0 flex-col">
        {onApprovePlan && <PlanApprovalBar onApprove={onApprovePlan} />}
      </div>

      <div ref={scroller} onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)} className="min-h-0 flex-1 overflow-y-auto scrollbar-thin [overflow-anchor:none]">
        {hits !== undefined ? <FileHits hits={hits} onOpen={openFile} /> : (
          <>
            <div ref={above} className="peer">
              <StagedChangesPanel chatId={conversationId} folder={folder} brief onShowAll={() => panel().show(conversationId, 'changes')} />
              <PlanSection conversationId={conversationId} />
              <TasksSection conversationId={conversationId} onServer={(url) => { if (conversationId) panel().showPreview(conversationId, { kind: 'server', url }) }} />
              <ChangesSection
                changes={changes}
                results={results}
                folder={folder}
                onOpen={(path) => (path && conversationId ? panel().showChange(conversationId, path) : panel().show(conversationId, 'changes'))}
              />
              <ResultsSection results={results} folder={folder} onAll={() => panel().show(conversationId, 'results')} />
              {surface === 'chat' && <DocumentsSection conversationId={conversationId} onOpen={() => panel().show(conversationId, 'documents')} />}
            </div>
            {withFolder && (
              // Alone on the page the files need no heading.
              <div className="peer-empty:[&_[data-section-head]]:hidden">
                {problem ? (
                  // R2-15: the reason comes before the empty state, or a
                  // refused folder looks like a click that did nothing.
                  <p data-testid="explorer-error" className="t-micro break-words px-3.5 py-2 leading-relaxed text-red-600 dark:text-red-400">{problem}</p>
                ) : folder.isCode && !folder.picked && !tree.rows.length ? (
                  <NoFolder fallback={folder.fallbackLabel} locked={!!folder.lockTitle} onPick={() => void folderPick.pick()} />
                ) : (tree.root || !folder.root) && !tree.rows.length ? (
                  <PanelEmpty title={tr(folder.path ? 'panel.folderEmpty' : 'panel.noFiles')} testid="files-empty">{tr('panel.writtenHere')}</PanelEmpty>
                ) : (
                  <PanelSectionBox section="files" title={tr('panel.files')}>
                    {tree.root ? <FileRows tree={tree} folder={folder} changes={changes} openPath={openPath} onOpen={openFile} /> : <p className={`t-micro px-3.5 py-1 ${NOTE}`}>{tr('panel.loading')}</p>}
                  </PanelSectionBox>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

/** The start without a folder: the one step to take, and what will stand here
 *  once the agent works. */
function NoFolder({ fallback, locked, onPick }: { fallback: string; locked: boolean; onPick: () => void }) {
  const tr = useT()
  return (
    <div data-testid="explorer-no-folder" className="px-3.5">
      <p className={`t-control ${NOTE}`}><span className={ROW_TEXT}>{tr('panel.worksIn', { folder: fallback })}</span></p>
      <button type="button" onClick={onPick} disabled={locked} className="lu-tonal mt-3">{tr('panel.selectFolder')}</button>
      <dl className="t-control mt-7 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
        {COMING.map(([name, what]) => (
          <Fragment key={name}>
            <dt className={`leading-normal ${NAME}`}>{tr(name)}</dt>
            <dd className={`${ROW_TEXT} ${NOTE}`}>{tr(what)}</dd>
          </Fragment>
        ))}
      </dl>
    </div>
  )
}

const COMING = [
  ['panel.changes', 'panel.comingChanges'],
  ['panel.tasks', 'panel.comingTasks'],
  ['panel.results', 'panel.comingResults'],
  ['panel.files', 'panel.comingFiles'],
] as const

/** What a plain chat hands to the tree: nothing to list. */
const NO_FOLDER: PanelFolder = { isCode: false, picked: '', path: '', root: '', key: '', fallbackLabel: '', lockTitle: null }

/**
 * The name of the folder, large, and where it lies behind it. In Code the name
 * is the button that changes it. While a run holds the folder that stands in
 * the place of the path, with the whole sentence on hover: a disabled button
 * has no hover of its own, so the row around it carries it. The line comes
 * once rows go under the head.
 */
function Head({ withFolder, folder, line, onPick, children }: { withFolder: boolean; folder: PanelFolder; line: boolean; onPick: () => void; children: ReactNode }) {
  const tr = useT()
  const name = !withFolder ? tr('panel.thisChat') : folder.path ? baseName(folder.path) : tr(folder.isCode ? 'panel.noFolder' : 'panel.sandbox')
  const where = !withFolder ? '' : folder.path ? folder.path.replace(/[\\/]+[^\\/]+[\\/]*$/, '') || folder.path : folder.fallbackLabel
  const held = folder.lockTitle
  const text = (
    <>
      <span className={`t-title min-w-0 truncate ${TITLE}`}>{name}</span>
      {held ? <span data-testid="explorer-workdir-lock" className={`t-micro min-w-0 flex-1 truncate ${NOTE}`}>{tr('panel.held')}</span> : (
        // The end of a path says where it is, so the start gives way.
        <span className={`t-micro min-w-0 flex-1 truncate text-left ${NOTE}`} dir="rtl"><bdi>{where}</bdi></span>
      )}
    </>
  )
  const box = 'flex min-w-0 flex-1 items-baseline gap-2 rounded-md px-1.5 py-1 text-left'
  return (
    <div title={held ?? undefined} className={`group/head flex h-11 shrink-0 items-center gap-0.5 border-b px-2 transition-colors ${line ? LINE : 'border-transparent'}`}>
      {folder.isCode ? (
        <button type="button" onClick={onPick} disabled={!!held} data-testid="explorer-pick-folder" title={held || folder.picked || tr('panel.pickFolder')} className={`${box} transition-colors hover:bg-gray-100 disabled:pointer-events-none dark:hover:bg-white/[0.05]`}>{text}</button>
      ) : (
        <span className={box} title={withFolder ? folder.path || folder.fallbackLabel : undefined}>{text}</span>
      )}
      {children}
    </div>
  )
}

/** The head as a search field: its line says that the keys go in here. */
function SearchHead({ query, folder, onQuery, onOpenFirst }: { query: string; folder: PanelFolder; onQuery: (q: string | null) => void; onOpenFirst: () => void }) {
  const tr = useT()
  return (
    <label className={`flex h-11 shrink-0 items-center gap-2 border-b pl-3.5 pr-2 transition-colors focus-within:border-gray-400 dark:focus-within:border-white/25 ${LINE}`}>
      <Search size={ICON_SM} className={`shrink-0 ${NOTE}`} />
      <input
        autoFocus
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') { e.stopPropagation(); onQuery(null) }
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); onOpenFirst() }
        }}
        placeholder={folder.path ? tr('panel.findFileIn', { folder: baseName(folder.path) }) : tr('panel.findFile')}
        aria-label={tr('panel.findFile')}
        spellCheck={false}
        data-panel-search=""
        className={`lu-fokus-am-kasten t-body min-w-0 flex-1 bg-transparent placeholder:text-gray-400 dark:placeholder:text-gray-500 ${NAME}`}
      />
      <PanelIconButton icon={X} label={tr('panel.closeSearch')} onClick={() => onQuery(null)} />
    </label>
  )
}

/** The documents a chat answers from: which ones, and the way to more. */
function DocumentsSection({ conversationId, onOpen }: { conversationId: string | null; onOpen: () => void }) {
  const tr = useT()
  const documents = useRAGStore((s) => (conversationId ? s.documents[conversationId] : undefined)) ?? []
  const on = useRAGStore((s) => (conversationId ? s.ragEnabled[conversationId] === true : false))
  return (
    <PanelSectionBox section="documents" title={tr('panel.documents')} meta={documents.length > 0 ? <span className="t-micro font-sans">{tr(on ? 'panel.docsOn' : 'panel.docsOff')}</span> : undefined} data-testid="overview-documents">
      {documents.map((d) => <PanelRow key={d.id} lead={<FileText size={ICON_SM} />} name={d.name} title={d.name} onClick={onOpen} />)}
      <PanelRow name={tr('panel.addDocuments')} quiet note={documents.length > 0 ? undefined : tr('panel.docsFor')} onClick={onOpen} testid="documents-add" />
    </PanelSectionBox>
  )
}

/**
 * While the pointer is over the files, the files stay under it: a run that
 * writes adds rows above them, and a plan that waits takes room over the page.
 * A click must not land on another file. Not every web view does that by
 * itself, so the scroller leaves it to this.
 */
function useStillUnderPointer(shown: boolean) {
  const scroller = useRef<HTMLDivElement>(null)
  const above = useRef<HTMLDivElement>(null)
  const plan = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = scroller.current
    const el = above.current
    if (!box || !el || typeof ResizeObserver === 'undefined') return
    const tall = () => el.offsetHeight + (plan.current?.offsetHeight ?? 0)
    let height = tall()
    const watch = new ResizeObserver(() => {
      // Behind an open sheet nothing has a height, and nothing moved.
      if (!box.offsetParent) return
      const now = tall()
      if (now !== height && el.nextElementSibling?.matches(':hover')) box.scrollTop += now - height
      height = now
    })
    watch.observe(el)
    if (plan.current) watch.observe(plan.current)
    return () => watch.disconnect()
  }, [shown])
  return { scroller, above, plan }
}
