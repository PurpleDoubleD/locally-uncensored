// One file, one entry (Discord, 28.12.2026: a picture stood in the gallery
// twice, one file on disk, and both entries had to be deleted before the file
// went).
//
// The rule which entries are the same picture, for the store when a result
// comes in, for the list at launch, and for Delete. Only entries are joined
// here, no file is touched.

/** The fields read here. Local for the same reason as in gallery-trash.ts:
 *  the store loads this module. */
export interface FileEntry {
  id: string
  type?: string
  filename?: string
  subfolder?: string
  comfyType?: string
  jobId?: string
  remoteUrl?: string
  localPath?: string
  prompt?: string
  model?: string
  seed?: number
  steps?: number
  cfgScale?: number
  width?: number
  height?: number
  folderId?: string
  hidden?: boolean
  tags?: string[]
}

/** A subfolder of ComfyUI's output in one spelling. ComfyUI on Windows says
 *  `a\b`, the scan of the output folder says `a/b`. */
export function plainSubfolder(subfolder: string | undefined): string {
  return (subfolder ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

/** The file an entry shows, or null when it is no file of ComfyUI's. */
export function comfyFileKey(g: Omit<FileEntry, 'id'>): string | null {
  if (!g.filename || g.jobId || g.remoteUrl || g.localPath) return null
  return `${g.comfyType ?? 'output'}\u0000${plainSubfolder(g.subfolder)}\u0000${g.filename}`
}

/** Brought back by "Restore from the output folder" (gallery-restore.ts restoredId). */
const isRestored = (g: FileEntry) => g.id.startsWith('out-')

const SAME_RUN = ['type', 'prompt', 'model', 'seed', 'steps', 'cfgScale', 'width', 'height'] as const

/**
 * Two entries for one picture: the same file, and either the same run or one
 * of them read back from that file. Two different runs on one file name (an
 * own workflow that writes over its file) stay two entries, each has a prompt
 * of its own that would be lost.
 */
export function samePicture(a: FileEntry, b: FileEntry): boolean {
  const key = comfyFileKey(a)
  if (key === null || key !== comfyFileKey(b)) return false
  return isRestored(a) || isRestored(b) || SAME_RUN.every((k) => a[k] === b[k])
}

/** What the user did with either entry, on the one that stays. Hidden only
 *  when both were, so nothing disappears from view. */
function sortedLike<T extends FileEntry>(keep: T, other: FileEntry): T {
  const out: T = { ...keep }
  if (!out.folderId && other.folderId) out.folderId = other.folderId
  const tags = [...new Set([...(keep.tags ?? []), ...(other.tags ?? [])])]
  if (tags.length > 0) out.tags = tags
  if (out.hidden && !other.hidden) delete out.hidden
  return out
}

/** A new result into the list, newest first. One that is there already stays
 *  as it is; one read back from the file gives way to the run's own entry. */
export function withResult<T extends FileEntry>(gallery: readonly T[], item: T): T[] {
  const twin = comfyFileKey(item) === null ? undefined : gallery.find((g) => samePicture(g, item))
  if (!twin) return [item, ...gallery]
  if (!isRestored(twin)) return gallery as T[]
  return [sortedLike(item, twin), ...gallery.filter((g) => g !== twin)]
}

/** The list with every picture once. `gone` are the ids of the entries that
 *  were joined into another. Returns the same array when nothing is double. */
export function oneEntryPerPicture<T extends FileEntry>(items: readonly T[]): { items: T[]; gone: string[] } {
  const byFile = new Map<string, number[]>()
  const out: (T | null)[] = [...items]
  const gone: string[] = []
  items.forEach((g, i) => {
    const key = comfyFileKey(g)
    if (key === null) return
    const seen = byFile.get(key)
    if (!seen) { byFile.set(key, [i]); return }
    const at = seen.find((j) => samePicture(out[j]!, g))
    if (at === undefined) { seen.push(i); return }
    const first = out[at]!
    const keep = isRestored(first) && !isRestored(g) ? g : first
    const other = keep === g ? first : g
    // In the place of the first one, so the order on screen stays.
    out[at] = { ...sortedLike(keep, other) }
    out[i] = null
    gone.push(other.id)
  })
  return gone.length === 0 ? { items: items as T[], gone } : { items: out.filter((g): g is T => g !== null), gone }
}
