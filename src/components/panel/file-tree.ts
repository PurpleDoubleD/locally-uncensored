/**
 * The folder of a chat as a tree, outside React: folding the panel, opening a
 * file or a look at another chat leaves the open folders as they were.
 *
 * The rules of the Explorer of 2.6.6 hold (C2, C3): folders open in place and
 * never move the agent's root, node_modules, .git, target and dist are left
 * out and said so, the 500 entry limit is shown, and every listing goes to
 * `fs_list` directly with the root, never through the model's tools (security
 * review 2.5.7).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { create } from 'zustand'
import { backendCall, isMacOS, isTauri } from '../../api/backend'
import { rememberedFolderRefusal } from '../../api/agents/workspace-validate'
import { useCodexStore } from '../../stores/codexStore'
import { EMPTY_LISTING, flattenTree, loadChildren, parseListing, toggleExpanded, type ExplorerListing, type ExplorerNode, type FsList, type TreeRow } from '../../lib/explorer-tree'
import { mentionIndexFor, rankMentions, type MentionEntry } from '../../lib/file-mentions'
import { workspacePickRefusedMessage } from '../../lib/workspace-rejected'
import type { PanelFolder } from './folder'
import { t } from '../../i18n'

const fsList: FsList = (args) => backendCall('fs_list', args as unknown as Record<string, unknown>)

interface Tree { listings: Record<string, ExplorerListing>; expanded: string[] }
const EMPTY: Tree = { listings: {}, expanded: [] }
/** By folder, so a late answer of one never lands in another. */
const useTrees = create<{ byKey: Record<string, Tree> }>(() => ({ byKey: {} }))

function patch(key: string, change: (tree: Tree) => Tree): void {
  useTrees.setState((s) => ({ byKey: { ...s.byKey, [key]: change(s.byKey[key] ?? EMPTY) } }))
}

export interface FileTree {
  rows: TreeRow[]
  listings: Record<string, ExplorerListing>
  /** Null until the first answer. */
  root: ExplorerListing | null
  busy: readonly string[]
  error: string | null
  toggle: (node: ExplorerNode) => void
  refresh: () => void
}

export function useFileTree(folder: PanelFolder): FileTree {
  const { root, key, path, sandboxChat } = folder
  const tree = useTrees((s) => s.byKey[key]) ?? EMPTY
  const version = useCodexStore((s) => s.fileTreeVersion)
  const [busy, setBusy] = useState<string[]>([])
  const [error, setError] = useState<{ key: string; text: string } | null>(null)

  // `quiet`: looked at again by itself, so no spinner flickers in the rows.
  const load = async (dir: string, quiet = false) => {
    if (!quiet) setBusy((b) => (b.includes(dir) ? b : [...b, dir]))
    try {
      const listing = sandboxChat
        ? parseListing(await backendCall('fs_list', { path: dir, recursive: false, pattern: null, chatId: sandboxChat }))
        : await loadChildren(dir, root, fsList)
      if (JSON.stringify(listing) !== JSON.stringify(useTrees.getState().byKey[key]?.listings[dir])) patch(key, (tree) => ({ ...tree, listings: { ...tree.listings, [dir]: listing } }))
      if (dir === root) setError(null)
    } catch (e) {
      // A sandbox that no run has written to yet is not on disk. That is an
      // empty folder and not a failure.
      if (dir === root && !sandboxChat) setError({ key, text: e instanceof Error ? e.message : typeof e === 'string' && e ? e : t('panel.folderUnread') })
      patch(key, (tree) => ({ ...tree, listings: { ...tree.listings, [dir]: EMPTY_LISTING } }))
    } finally {
      setBusy((b) => b.filter((p) => p !== dir))
    }
  }
  const refresh = (quiet = false) => {
    if (!root) return
    void load(root, quiet)
    for (const dir of useTrees.getState().byKey[key]?.expanded ?? []) void load(dir, quiet)
  }

  // R2-20: a remembered folder is asked about before the first listing, so the
  // reason stands here and not "Failed to read".
  useEffect(() => {
    if (!root) return
    let live = true
    void (async () => {
      const refusal = path ? await rememberedFolderRefusal(path) : null
      if (!live) return
      if (refusal) setError({ key, text: refusal })
      else refresh()
    })()
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  // After the agent wrote or ran something: the root and every open folder.
  const seen = useRef(version)
  useEffect(() => {
    if (seen.current === version) return
    seen.current = version
    refresh(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version])

  const toggle = (node: ExplorerNode) => {
    const next = toggleExpanded(tree.expanded, node.path)
    patch(key, (tree) => ({ ...tree, expanded: next }))
    if (next.includes(node.path) && !tree.listings[node.path]) void load(node.path)
  }

  const rows = useMemo(() => flattenTree(root, tree.listings, tree.expanded), [root, tree])
  return { rows, listings: tree.listings, root: (root && tree.listings[root]) || null, busy, error: error?.key === key ? error.text : null, toggle, refresh: () => refresh() }
}

/** The files whose name or path fits, over the whole folder. Null while the
 *  folder is being read, undefined while nothing is asked. */
export function useFileSearch(folder: PanelFolder, query: string): MentionEntry[] | null | undefined {
  const { root, key, path, sandboxChat } = folder
  const [index, setIndex] = useState<{ key: string; entries: MentionEntry[] } | null>(null)
  const asked = query.trim()
  const on = !!asked && !!root
  useEffect(() => {
    if (!on) return
    let live = true
    mentionIndexFor(sandboxChat ? { chatId: sandboxChat } : { workingDirectory: path }).then(
      (i) => { if (live) setIndex({ key, entries: i.entries }) },
      () => { if (live) setIndex({ key, entries: [] }) },
    )
    return () => { live = false }
  }, [on, key, path, sandboxChat])
  return useMemo(
    () => (!on ? undefined : index?.key === key ? rankMentions(index.entries.filter((e) => !e.isDir), asked) : null),
    [on, index, key, asked],
  )
}

/** Picking the folder of the Code tab. R2-43: a refused pick has its own
 *  place, so a later listing that works does not wipe a sentence nobody read. */
export function useFolderPick(folder: PanelFolder): { pick: () => Promise<void>; remove: () => void; refused: string | null } {
  const setWorkingDirectory = useCodexStore((s) => s.setWorkingDirectory)
  const clearWorkingDirectory = useCodexStore((s) => s.clearWorkingDirectory)
  const [refused, setRefused] = useState<{ key: string; text: string } | null>(null)

  // The folder dialog of the packaged app. A folder Rust does not accept is
  // reported and never set; the typed path is only for the dev server, which
  // has neither a dialog nor an allow list (lib/dev-fs-jail.ts).
  const pick = async () => {
    setRefused(null)
    if (!isTauri()) {
      const typed = window.prompt('Enter folder path:', folder.path || (isMacOS() ? '/Users/' : 'C:\\Users'))
      if (typed) setWorkingDirectory(typed)
      return
    }
    try {
      const next = await backendCall<string | null>('pick_folder', { defaultPath: folder.path || undefined, asWorkspace: true })
      if (next) setWorkingDirectory(next)
    } catch (e) {
      setRefused({ key: folder.key, text: workspacePickRefusedMessage(e) })
    }
  }
  return { pick, remove: () => { if (!folder.lockTitle) clearWorkingDirectory() }, refused: refused?.key === folder.key ? refused.text : null }
}
