/**
 * The folder of the chat: the tree, and the files a search finds in it. What
 * the agent changed in this chat carries its count right in the tree.
 */
import { Fragment, useMemo, type KeyboardEvent } from 'react'
import { ChevronRight, Loader2 } from 'lucide-react'
import { EXPLORER_IGNORED, FS_LIST_CAP, type ExplorerListing } from '../../lib/explorer-tree'
import type { MentionEntry } from '../../lib/file-mentions'
import { ICON_SM } from '../ui/icon-size'
import type { FileTree as Tree } from './file-tree'
import { baseName, dirName, sameFile, type PanelFolder } from './folder'
import { NOTE, PanelRow } from './parts'
import { ChangeCounts } from './ChangesView'
import type { SessionChange } from './session-changes'
import { useT } from '../../i18n'

/** Room per level of depth. */
const STEP = 12

export function FileRows({ tree, folder, changes, openPath, onOpen }: {
  tree: Tree
  folder: PanelFolder
  changes: readonly SessionChange[]
  openPath?: string
  onOpen: (path: string) => void
}) {
  const tr = useT()
  // By name, so a folder of hundreds is not compared with every change; and
  // the folders something changed in, for the ones that are closed.
  const { byName, dirs } = useMemo(() => {
    const byName = new Map<string, SessionChange[]>()
    const dirs = new Set<string>()
    for (const c of changes) {
      byName.set(baseName(c.path), [...(byName.get(baseName(c.path)) ?? []), c])
      const dir = dirName(c.path, { path: folder.path, sandboxChat: folder.sandboxChat }).split('/').filter(Boolean)
      dir.forEach((_, i) => dirs.add(dir.slice(0, i + 1).join('/')))
    }
    return { byName, dirs }
  }, [changes, folder.path, folder.sandboxChat])

  // Right opens a folder, left closes it, as in any tree.
  const fold = (e: KeyboardEvent<HTMLElement>) => {
    const row = e.target instanceof HTMLElement ? e.target.closest<HTMLElement>('[data-dir]') : null
    if (!row || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return
    const at = tree.rows.find((r) => r.node.path === row.dataset.dir)
    if (!at || at.expanded === (e.key === 'ArrowRight')) return
    e.preventDefault()
    tree.toggle(at.node)
  }

  return (
    <div data-testid="files-tree" onKeyDown={fold}>
      {tree.rows.map(({ node, depth, expanded }) => {
        const change = node.isDirectory ? undefined : byName.get(node.name)?.find((c) => sameFile(folder, c.path, node.path))
        const inside = node.isDirectory && !expanded && dirs.has([dirName(node.path, folder), node.name].filter(Boolean).join('/'))
        const listing = expanded ? tree.listings[node.path] : undefined
        return (
          <Fragment key={node.path}>
            <PanelRow
              inset={depth * STEP}
              lead={!node.isDirectory ? null : tree.busy.includes(node.path) ? <Loader2 size={ICON_SM} className="animate-spin" /> : <ChevronRight size={ICON_SM} className={`transition-transform ${expanded ? 'rotate-90' : ''}`} />}
              name={node.name}
              title={node.path}
              meta={change ? <ChangeCounts added={change.added} removed={change.removed} /> : inside ? <span className="h-1 w-1 rounded-full bg-emerald-600 dark:bg-emerald-400" title={tr('panel.changedInside')} /> : undefined}
              selected={!!openPath && !node.isDirectory && sameFile(folder, openPath, node.path)}
              expanded={node.isDirectory ? expanded : undefined}
              onClick={() => (node.isDirectory ? tree.toggle(node) : onOpen(node.path))}
              {...(node.isDirectory ? { 'data-dir': node.path } : {})}
            />
            {listing && <ListingHints listing={listing} depth={depth + 1} />}
          </Fragment>
        )
      })}
      {tree.root && <ListingHints listing={tree.root} depth={0} />}
    </div>
  )
}

export function FileHits({ hits, onOpen }: { hits: MentionEntry[] | null; onOpen: (path: string) => void }) {
  const tr = useT()
  if (!hits) return <p className={`t-micro px-3.5 py-2 ${NOTE}`}>{tr('panel.looking')}</p>
  return (
    <div className="py-1.5" data-testid="files-hits">
      {hits.length === 0 && <p className={`t-micro px-3.5 py-2 ${NOTE}`}>{tr('panel.noMatch')}</p>}
      {hits.map((e) => (
        <PanelRow key={e.rel} name={baseName(e.rel)} note={e.rel.includes('/') ? e.rel.slice(0, e.rel.lastIndexOf('/')) : ''} title={e.rel} onClick={() => onOpen(e.abs)} />
      ))}
    </div>
  )
}

/** The two things a listing has to admit: the backend cut it off at 500, and
 *  the filter took entries out. */
function ListingHints({ listing, depth }: { listing: ExplorerListing; depth: number }) {
  const tr = useT()
  if (!listing.truncated && listing.hidden === 0) return null
  return (
    <div style={{ paddingLeft: depth * STEP + 34 }} className={`t-micro py-1 pr-3 ${NOTE}`}>
      {listing.truncated && <p data-testid="explorer-truncated">{tr('panel.shortened', { n: FS_LIST_CAP })}</p>}
      {listing.hidden > 0 && <p title={EXPLORER_IGNORED.join(', ')}>{tr('panel.hidden', { n: listing.hidden, names: EXPLORER_IGNORED.join(', ') })}</p>}
    </div>
  )
}
