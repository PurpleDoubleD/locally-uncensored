import { useEffect, useMemo, useState } from 'react'
import { useCheckpointStore, readBefore, type Before, type Checkpoint, type FsTarget } from '../../lib/agent-core/checkpoints'
import { useCodexStore } from '../../stores/codexStore'
import { buildHunks, type Hunk } from '../../lib/hunks'

/** One file the agent wrote in this chat, as it was before the first write
 *  and as it is now. */
export interface SessionChange {
  key: string
  path: string
  state: 'new' | 'changed' | 'deleted' | 'unkept'
  hunks: Hunk[]
  added: number
  removed: number
  /** Why there is no comparison. */
  why?: string
}

export interface ChangedFile {
  key: string
  target: FsTarget
  before: Before
  /** When it was written last. */
  at: number
}

/** The files of all turns, each with the state before its first write. The
 *  one written last stands first. */
export function changedFiles(list: readonly Checkpoint[] | undefined): ChangedFile[] {
  const files = new Map<string, ChangedFile>()
  for (const cp of list ?? []) {
    for (const [key, e] of Object.entries(cp.files)) {
      const seen = files.get(key)
      files.set(key, seen ? { ...seen, at: cp.at } : { key, target: e.target, before: e.before, at: cp.at })
    }
  }
  return [...files.values()].sort((a, b) => b.at - a.at)
}

const WHY: Record<'binary' | 'too-big' | 'unreadable', string> = {
  binary: 'Not a text file, so there is nothing to compare.',
  'too-big': 'Too large to compare.',
  unreadable: 'It could not be read before the change.',
}

/** The comparison of one file. Null when it is back to what it was. */
export function compareFile(file: ChangedFile, now: Before): SessionChange | null {
  const base = { key: file.key, path: file.target.path }
  const unkept = file.before.kind === 'unkept' ? file.before : now.kind === 'unkept' ? now : null
  if (unkept) return { ...base, state: 'unkept', hunks: [], added: 0, removed: 0, why: WHY[unkept.why] }
  const old = file.before.kind === 'text' ? file.before.content : ''
  const next = now.kind === 'text' ? now.content : ''
  if (file.before.kind === now.kind && old === next) return null
  const { hunks } = buildHunks(old, next)
  return {
    ...base,
    state: file.before.kind === 'missing' ? 'new' : now.kind === 'missing' ? 'deleted' : 'changed',
    hunks,
    added: hunks.reduce((n, h) => n + h.added, 0),
    removed: hunks.reduce((n, h) => n + h.removed, 0),
  }
}

/** What the agent changed in this chat, read again after every write. */
export function useSessionChanges(conversationId: string | null): { changes: SessionChange[]; loading: boolean } {
  const list = useCheckpointStore((s) => (conversationId ? s.byConv[conversationId] : undefined))
  const version = useCodexStore((s) => s.fileTreeVersion)
  const files = useMemo(() => changedFiles(list), [list])
  const [state, setState] = useState<{ files: ChangedFile[]; changes: SessionChange[] } | null>(null)
  useEffect(() => {
    if (files.length === 0) return
    let live = true
    void Promise.all(files.map(async (f) => compareFile(f, await readBefore(f.target)))).then((all) => {
      if (live) setState({ files, changes: all.filter((c): c is SessionChange => c !== null) })
    })
    return () => { live = false }
  }, [files, version])
  if (files.length === 0) return { changes: [], loading: false }
  // While a write is read again the last picture stays; another chat's never does.
  const same = state && state.files[0]?.key !== undefined && files.some((f) => f.key === state.files[0].key)
  return same ? { changes: state.changes, loading: false } : { changes: [], loading: true }
}
