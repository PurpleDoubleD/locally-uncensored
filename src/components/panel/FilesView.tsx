/**
 * Files: the folder the agent works in, as a tree, and one file of it.
 *
 * In the Code tab this is the Explorer of 2.6.6 (C2, C3) with its rules kept:
 * folders open in place and never move the agent's root, node_modules, .git,
 * target and dist are left out and said so, the 500 entry limit is shown, and
 * every listing goes to `fs_list` directly with the picked root, never through
 * the model's tools (security review 2.5.7). New in 4.0.0: the same view for
 * an Agent chat, a filter over all files of the folder, a file at the full
 * height of the panel with line numbers, and a jump to a line.
 */
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, FileText, Folder, FolderOpen, FolderX, Loader2, RefreshCw, Search, X } from 'lucide-react'
import { useCodexStore } from '../../stores/codexStore'
import { useAnyAgentLoopActive } from '../../stores/agentLoopStore'
import { useGenerationStore } from '../../stores/generationStore'
import { useAgentModeStore } from '../../stores/agentModeStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useChatStore } from '../../stores/chatStore'
import { useSidePanelStore, type PanelSurface } from '../../stores/sidePanelStore'
import { CODEX_WORKDIR_LOCK_TITLE, codexBusyReason, codexFallbackLabel } from '../../lib/codex-workdir'
import { resolveWorkspacePath } from '../../api/agents/workspace-resolve'
import { rememberedFolderRefusal } from '../../api/agents/workspace-validate'
import { backendCall, isMacOS, isTauri } from '../../api/backend'
import { EMPTY_LISTING, EXPLORER_IGNORED, FS_LIST_CAP, flattenTree, loadChildren, parseListing, toggleExpanded, type ExplorerListing, type ExplorerNode, type FsList } from '../../lib/explorer-tree'
import { mentionIndexFor, rankMentions, type MentionEntry } from '../../lib/file-mentions'
import { useMentionRoot } from '../../hooks/useMentionRoot'
import { HINWEIS_TEXT } from '../../lib/hinweis'
import { workspacePickRefusedMessage } from '../../lib/workspace-rejected'
import { FilePreview } from '../chat/FilePreview'
import { ICON_SM } from '../ui/icon-size'
import { PanelBar, PanelEmpty, PanelIconButton, baseName } from './parts'

const fsList: FsList = (args) => backendCall('fs_list', args as unknown as Record<string, unknown>)

/** The root of a chat without a real folder: its own sandbox, which only the
 *  Rust side knows the place of. */
const SANDBOX_ROOT = '.'

/** From this width the tree stays beside the open file. */
const SPLIT_WIDTH = 600

export function FilesView({ surface, width }: { surface: PanelSurface; width: number }) {
  const conversationId = useChatStore((s) => s.activeConversationId)
  const isCode = surface === 'code'
  const picked = useCodexStore((s) => s.workingDirectory)
  const setWorkingDirectory = useCodexStore((s) => s.setWorkingDirectory)
  const clearWorkingDirectory = useCodexStore((s) => s.clearWorkingDirectory)
  const fileTreeVersion = useCodexStore((s) => s.fileTreeVersion)

  // The Code tab shows the picked folder; without one, and in an Agent chat,
  // the folder the run really works in (the same answer the @ list gets).
  const runRoot = useMentionRoot(isCode ? 'code' : 'agent')
  const folder = isCode ? picked || runRoot?.workingDirectory || '' : runRoot?.workingDirectory ?? ''
  const sandboxChat = folder ? undefined : runRoot?.chatId
  const root = folder || (sandboxChat ? SANDBOX_ROOT : '')
  const rootKey = `${folder}|${sandboxChat ?? ''}`

  // A8 (2.6.8): the folder of the Code tab is global, so it is held while a
  // coding turn or a loop runs, with the reason in words.
  const sendsInFlight = useCodexStore((s) => s.sendsInFlight)
  const threads = useCodexStore((s) => s.threads)
  const generating = useGenerationStore((s) => s.generating)
  const loop = useAnyAgentLoopActive()
  const lockReason = isCode ? codexBusyReason({ sendsInFlight, threads, generating, loop }) : null
  const lockTitle = lockReason ? CODEX_WORKDIR_LOCK_TITLE[lockReason] : null

  const perChatWorkspace = useAgentModeStore((s) => (conversationId ? s.workspaces[conversationId] : undefined))
  const sandboxSlug = useAgentModeStore((s) => (conversationId ? s.workspaceSlugs?.[conversationId] : undefined))
  const defaultWorkspace = useSettingsStore((s) => s.settings.defaultWorkspace)
  const fallbackLabel = codexFallbackLabel(resolveWorkspacePath({ perChat: perChatWorkspace, defaultWorkspace }), sandboxSlug)

  const [listings, setListings] = useState<Record<string, ExplorerListing>>({})
  const [expanded, setExpanded] = useState<string[]>([])
  const [busy, setBusy] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  // R2-43: a refused pick has its own place, so a later load of the root that
  // works does not wipe a sentence nobody has read yet.
  const [pickError, setPickError] = useState<string | null>(null)
  const [selected, setSelected] = useState<{ node: ExplorerNode; line?: number; seq: number } | null>(null)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState<{ key: string; entries: MentionEntry[] } | null>(null)

  // Every sandbox has the same root name, so a late answer of the chat before
  // must not land in this one.
  const current = useRef(rootKey)
  const load = async (dir: string) => {
    const asked = rootKey
    setBusy((b) => (b.includes(dir) ? b : [...b, dir]))
    try {
      const listing = sandboxChat
        ? parseListing(await backendCall('fs_list', { path: dir, recursive: false, pattern: null, chatId: sandboxChat }))
        : await loadChildren(dir, root, fsList)
      if (current.current !== asked) return
      setListings((prev) => ({ ...prev, [dir]: listing }))
      if (dir === root) setError(null)
    } catch (e) {
      if (current.current !== asked) return
      // A sandbox that no run has written to yet is not on disk. That is an
      // empty folder and not a failure.
      if (dir === root && !sandboxChat) setError(e instanceof Error ? e.message : 'Failed to read directory')
      setListings((prev) => ({ ...prev, [dir]: EMPTY_LISTING }))
    } finally {
      setBusy((b) => b.filter((p) => p !== dir))
    }
  }

  // A new root is a new tree. R2-20: a remembered folder is asked about before
  // the first listing, so the reason stands here and not "Failed to read".
  useEffect(() => {
    current.current = rootKey
    setListings({})
    setExpanded([])
    setSelected(null)
    setError(null)
    setPickError(null)
    setQuery('')
    if (!root) return
    void (async () => {
      if (folder) {
        const refusal = await rememberedFolderRefusal(folder)
        if (refusal) { setError(refusal); return }
      }
      void load(root)
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootKey])

  const refresh = () => {
    if (!root) return
    void load(root)
    for (const dir of expanded) void load(dir)
  }

  // After the agent wrote or ran something: the root and every open folder.
  const first = useRef(true)
  useEffect(() => {
    if (first.current) { first.current = false; return }
    refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileTreeVersion])

  // A click in the conversation asked for a file.
  const focus = useSidePanelStore((s) => (conversationId ? s.fileFocus[conversationId] : undefined))
  useEffect(() => {
    if (!focus) return
    setSelected({ node: { name: baseName(focus.path), path: absoluteIn(folder, focus.path), isDirectory: false }, line: focus.line, seq: focus.seq })
    // The folder is read at the moment of the click.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus])

  useEffect(() => {
    if (!query.trim() || !root) return
    let live = true
    mentionIndexFor(sandboxChat ? { chatId: sandboxChat } : { workingDirectory: folder }).then(
      (i) => { if (live) setIndex({ key: rootKey, entries: i.entries }) },
      () => { if (live) setIndex({ key: rootKey, entries: [] }) },
    )
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, rootKey])
  const hits = useMemo(
    () => (query.trim() && index?.key === rootKey ? rankMentions(index.entries.filter((e) => !e.isDir), query.trim()) : null),
    [query, index, rootKey],
  )

  const onToggleDir = (node: ExplorerNode) => {
    const next = toggleExpanded(expanded, node.path)
    setExpanded(next)
    if (next.includes(node.path) && !listings[node.path]) void load(node.path)
  }
  const openNode = (node: ExplorerNode) => setSelected({ node, seq: Date.now() })

  // The folder dialog of the packaged app. A folder Rust does not accept is
  // reported and never set; the typed path is only for the dev server, which
  // has neither a dialog nor an allow list (lib/dev-fs-jail.ts).
  const pickFolder = async () => {
    setPickError(null)
    if (!isTauri()) {
      const typed = window.prompt('Enter folder path:', folder || (isMacOS() ? '/Users/' : 'C:\\Users'))
      if (typed) setWorkingDirectory(typed)
      return
    }
    try {
      const next = await backendCall<string | null>('pick_folder', { defaultPath: folder || undefined, asWorkspace: true })
      if (next) setWorkingDirectory(next)
    } catch (e) {
      setPickError(workspacePickRefusedMessage(e))
    }
  }
  const removeFolder = () => { if (!lockReason) clearWorkingDirectory() }

  const split = width >= SPLIT_WIDTH && !!selected
  const showTree = !selected || split
  const rootListing = listings[root]
  const rows = flattenTree(root, listings, expanded)
  const shownFolder = isCode ? picked : folder

  const tree = (
    <div className={`flex min-h-0 flex-col ${split ? 'w-[220px] shrink-0 border-r border-gray-200 dark:border-white/[0.06]' : 'flex-1'}`}>
      <PanelBar>
        {isCode ? (
          <button
            type="button"
            onClick={() => void pickFolder()}
            disabled={!!lockReason}
            data-testid="explorer-pick-folder"
            title={lockTitle || picked || 'Pick the folder the agent works in'}
            className="t-micro flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 text-left text-gray-800 transition-colors hover:text-gray-900 disabled:opacity-50 dark:text-gray-300 dark:hover:text-gray-100"
          >
            <FolderOpen size={ICON_SM} className="shrink-0 text-gray-500" />
            {/* The end of a path says which folder it is, so the start gives way. */}
            <span className="min-w-0 flex-1 truncate" dir={picked ? 'rtl' : undefined}><bdi>{picked || 'Select folder...'}</bdi></span>
          </button>
        ) : (
          <span className="t-micro flex min-w-0 flex-1 items-center gap-1.5 px-1 text-gray-800 dark:text-gray-300" title={folder || fallbackLabel}>
            <FolderOpen size={ICON_SM} className="shrink-0 text-gray-500" />
            <span className="min-w-0 flex-1 truncate text-left" dir="rtl"><bdi>{folder || fallbackLabel}</bdi></span>
          </span>
        )}
        {isCode && picked && (
          <PanelIconButton
            icon={FolderX}
            label="Remove the working directory"
            title={lockTitle || `Remove this folder. The agent falls back to ${fallbackLabel} until you pick a new one.`}
            onClick={removeFolder}
            disabled={!!lockReason}
            data-testid="explorer-remove-folder"
          />
        )}
        <PanelIconButton icon={RefreshCw} label="Refresh" onClick={refresh} disabled={!root} spin={busy.includes(root)} />
      </PanelBar>

      {lockTitle && (
        <p data-testid="explorer-workdir-lock" className={`t-micro border-b border-gray-200 px-3 py-1.5 leading-relaxed dark:border-white/[0.06] ${HINWEIS_TEXT.ruhig}`}>
          {lockTitle}
        </p>
      )}

      {root && !error && !pickError && (
        <label className="flex h-8 shrink-0 items-center gap-1.5 border-b border-gray-200 px-3 dark:border-white/[0.06]">
          <Search size={ICON_SM} className="shrink-0 text-gray-400 dark:text-gray-500" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery('') } }}
            placeholder="Find a file"
            aria-label="Find a file"
            spellCheck={false}
            className="t-micro min-w-0 flex-1 bg-transparent text-gray-800 outline-none placeholder:text-gray-400 dark:text-gray-200 dark:placeholder:text-gray-500"
          />
          {query && <PanelIconButton icon={X} label="Clear" onClick={() => setQuery('')} />}
        </label>
      )}

      {pickError || error ? (
        // R2-15: the reason comes before the empty state, or a refused folder
        // looks like a click that did nothing.
        <p data-testid="explorer-error" className="t-micro break-words px-3 py-2 leading-relaxed text-red-600 dark:text-red-400">{pickError || error}</p>
      ) : !root || (isCode && !shownFolder && rootListing && rows.length === 0) ? (
        isCode ? (
          <PanelEmpty
            icon={FolderOpen}
            title="No folder picked"
            testid="explorer-no-folder"
            action={<button type="button" onClick={() => void pickFolder()} disabled={!!lockReason} className="lu-control lu-control--outline">Select folder...</button>}
          >
            The agent works in {fallbackLabel} until you pick a folder of your own.
          </PanelEmpty>
        ) : (
          <PanelEmpty icon={FolderOpen} title="No files yet" testid="files-empty">
            What the agent writes in this chat shows up here.
          </PanelEmpty>
        )
      ) : hits ? (
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin py-1" data-testid="files-hits">
          {hits.length === 0 && <p className="t-micro px-3 py-2 text-gray-500 dark:text-gray-400">No file matches.</p>}
          {hits.map((e) => (
            <button key={e.rel} type="button" onClick={() => openNode({ name: baseName(e.rel), path: e.abs, isDirectory: false, size: e.size })} title={e.rel} className={`${ROW} px-3`}>
              <FileText size={ICON_SM} className="shrink-0 text-gray-400 dark:text-gray-500" />
              <span className="shrink-0">{baseName(e.rel)}</span>
              <span className="min-w-0 truncate text-gray-400 dark:text-gray-500">{e.rel.includes('/') ? e.rel.slice(0, e.rel.lastIndexOf('/')) : ''}</span>
            </button>
          ))}
        </div>
      ) : !rootListing || (query.trim() && !hits) ? (
        <p className="t-micro px-3 py-2 text-gray-500 dark:text-gray-400">Loading...</p>
      ) : rows.length === 0 ? (
        <PanelEmpty icon={FolderOpen} title="This folder is empty" testid="files-empty">
          What the agent writes shows up here.
        </PanelEmpty>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin py-1" data-testid="files-tree">
          {rows.map((row) => {
            const childListing = listings[row.node.path]
            const isSelected = selected?.node.path === row.node.path
            return (
              <Fragment key={row.node.path}>
                <button
                  type="button"
                  onClick={() => (row.node.isDirectory ? onToggleDir(row.node) : openNode(row.node))}
                  title={row.node.path}
                  aria-expanded={row.node.isDirectory ? row.expanded : undefined}
                  style={{ paddingLeft: `${row.depth * 12 + 10}px` }}
                  className={`${ROW} pr-2 ${isSelected ? 'bg-gray-200/70 text-gray-900 dark:bg-white/[0.08] dark:text-gray-100' : ''}`}
                >
                  {!row.node.isDirectory ? (
                    <FileText size={ICON_SM} className="ml-4 shrink-0 text-gray-400 dark:text-gray-500" />
                  ) : (
                    <>
                      {busy.includes(row.node.path) ? (
                        <Loader2 size={ICON_SM} className="shrink-0 animate-spin text-gray-500" />
                      ) : row.expanded ? (
                        <ChevronDown size={ICON_SM} className="shrink-0 text-gray-500" />
                      ) : (
                        <ChevronRight size={ICON_SM} className="shrink-0 text-gray-500" />
                      )}
                      <Folder size={ICON_SM} className="-ml-0.5 shrink-0 text-gray-500" />
                    </>
                  )}
                  <span className="truncate">{row.node.name}</span>
                </button>
                {row.expanded && childListing && <ListingHints listing={childListing} depth={row.depth + 1} />}
              </Fragment>
            )
          })}
          <ListingHints listing={rootListing} depth={0} />
        </div>
      )}
    </div>
  )

  return (
    <div className="flex min-h-0 flex-1" data-testid="files-view">
      {showTree && tree}
      {selected && (
        // Keyed on the path: another file is another component, so the
        // per-file script opt-in cannot survive the switch.
        <FilePreview
          key={selected.node.path}
          node={selected.node}
          root={root}
          chatId={sandboxChat}
          line={selected.line}
          lineSeq={selected.seq}
          version={fileTreeVersion}
          beside={split}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  )
}

const ROW = 't-micro flex w-full items-center gap-1.5 py-1 text-left text-gray-800 transition-colors hover:bg-gray-200/50 dark:text-gray-300 dark:hover:bg-white/[0.05]'

/** A path from the conversation as the file tools take it: a relative one
 *  stands under the root of the run. */
export function absoluteIn(folder: string, path: string): string {
  if (!folder || /^([a-zA-Z]:[\\/]|[\\/])/.test(path)) return path
  const sep = folder.includes('\\') && !folder.includes('/') ? '\\' : '/'
  return `${folder.replace(/[\\/]+$/, '')}${sep}${path.replace(/^\.[\\/]/, '')}`
}

/** The two things a listing has to admit: the backend cut it off at 500, and
 *  the filter took entries out. */
function ListingHints({ listing, depth }: { listing: ExplorerListing; depth: number }) {
  if (!listing.truncated && listing.hidden === 0) return null
  return (
    <div style={{ paddingLeft: `${depth * 12 + 12}px` }} className="t-micro py-0.5 pr-2 text-gray-400 dark:text-gray-500">
      {listing.truncated && <p className={HINWEIS_TEXT.ruhig} data-testid="explorer-truncated">shortened, first {FS_LIST_CAP} entries only</p>}
      {listing.hidden > 0 && <p title={EXPLORER_IGNORED.join(', ')}>{listing.hidden} hidden ({EXPLORER_IGNORED.join(', ')})</p>}
    </div>
  )
}
