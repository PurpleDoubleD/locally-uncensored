// Several gallery items at once (D3, 3.0.9, Discord 01.11.2026): the rules of
// the selection and the menu that acts on it, as pure functions. The menu
// offers only what a single tile already does and runs the caller's
// functions (components/ui/menu-actions.ts has the rule); CreatePanel hands in
// the same code its tile buttons use.

import type { MenuAction } from '../../ui/menu-actions'
import type { DeleteFate } from '../../../lib/gallery-trash'

export interface GallerySelection {
  /** Selected ids, in gallery order. */
  readonly ids: readonly string[]
  /** The last clicked item, where a Shift range starts. */
  readonly anchor: string | null
}

export const EMPTY_SELECTION: GallerySelection = { ids: [], anchor: null }

export interface ClickMods {
  /** Cmd on a Mac, Ctrl elsewhere. */
  readonly toggle: boolean
  readonly range: boolean
}

const inOrder = (order: readonly string[], ids: ReadonlySet<string>) => order.filter((id) => ids.has(id))

/**
 * The selection after a click on `id`. A plain click selects nothing (it opens
 * the item, as it always did) and only moves the anchor.
 */
export function clickSelection(
  prev: GallerySelection,
  order: readonly string[],
  id: string,
  mods: ClickMods,
): GallerySelection {
  if (mods.range) {
    const from = prev.anchor ? order.indexOf(prev.anchor) : -1
    const to = order.indexOf(id)
    if (from < 0 || to < 0) return { ids: [id], anchor: id }
    const [lo, hi] = from < to ? [from, to] : [to, from]
    return { ids: order.slice(lo, hi + 1), anchor: prev.anchor }
  }
  if (mods.toggle) {
    const next = new Set(prev.ids)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return { ids: inOrder(order, next), anchor: id }
  }
  return { ids: [], anchor: id }
}

export function selectAll(order: readonly string[]): GallerySelection {
  return { ids: [...order], anchor: order[0] ?? null }
}

/** A right-click on a selected item acts on the selection, on any other on that item alone. */
export function menuSelection(prev: GallerySelection, id: string): GallerySelection {
  return prev.ids.includes(id) ? prev : { ids: [id], anchor: id }
}

/** Ids that are no longer shown (another folder, deleted) drop out. */
export function keepShown(prev: GallerySelection, order: readonly string[]): GallerySelection {
  const shown = new Set(order)
  const ids = prev.ids.filter((id) => shown.has(id))
  const anchor = prev.anchor && shown.has(prev.anchor) ? prev.anchor : null
  return ids.length === prev.ids.length && anchor === prev.anchor ? prev : { ids, anchor }
}

export interface GalleryMenuHandlers {
  readonly move: () => void
  readonly download: () => void
  /** Opens the question; nothing is deleted before it is answered. */
  readonly remove: () => void
  /** Opens the tag dialog (D27, 3.1.0). */
  readonly tags?: () => void
  /** Hides the entries, or shows them again in the Hidden view (D27). */
  readonly hide?: () => void
  /** True in the Hidden view: the entry is shown again instead. */
  readonly hidden?: boolean
  /** W45 (3.1.4): this picture into Create, Edit. Only for one picture. */
  readonly edit?: () => void
  /** W47 (3.1.4): the language dialog for "Translate text". One picture. */
  readonly translate?: () => void
}

export function buildGalleryMenu(h: GalleryMenuHandlers, count: number): MenuAction[] {
  const n = count > 1 ? ` ${count}` : ''
  return [
    ...(h.edit && count === 1 ? [{ id: 'edit', label: 'Edit', run: h.edit }] : []),
    ...(h.translate && count === 1 ? [{ id: 'translate', label: 'Translate text…', run: h.translate }] : []),
    { id: 'move', label: count > 1 ? `Move${n} to folder…` : 'Move to folder…', run: h.move },
    ...(h.tags ? [{ id: 'tags', label: count > 1 ? `Tag${n}…` : 'Tags…', run: h.tags }] : []),
    ...(h.hide ? [{ id: 'hide', label: h.hidden ? `Show${n} again` : `Hide${n} from gallery`, run: h.hide }] : []),
    { id: 'download', label: `Download${n}`, run: h.download },
    { id: 'delete', label: `Delete${n}…`, run: h.remove, destructive: true },
  ]
}

/** The question before deleting. What happens to each entry, as deleteTitle
 *  says it (lib/gallery-trash.ts, deleteFates): a local file goes to the bin
 *  of the host, a cloud result only leaves this gallery. */
export function deleteConfirmLine(fates: readonly DeleteFate[], mac: boolean): string {
  const n = fates.length
  const bin = mac ? 'the Trash' : 'the Recycle Bin'
  const head = n === 1 ? 'Delete 1 item?' : `Delete ${n} items?`
  const trash = fates.filter((f) => f === 'trash').length
  const cloud = fates.filter((f) => f === 'cloud').length
  if (trash === n) return n === 1 ? `${head} Its file moves to ${bin}.` : `${head} Their files move to ${bin}.`
  if (cloud === n) {
    return n === 1
      ? `${head} It leaves this gallery. The copy in your cloud account stays.`
      : `${head} They leave this gallery. The copies in your cloud account stay.`
  }
  if (trash === 0 && cloud === 0) return `${head} ${n === 1 ? 'It leaves' : 'They leave'} the gallery.`
  const parts = [head]
  if (trash > 0) parts.push(trash === 1 ? `The local file moves to ${bin}.` : `The local files move to ${bin}.`)
  if (cloud > 0) parts.push(cloud === 1 ? 'The cloud result only leaves this gallery.' : 'The cloud results only leave this gallery.')
  return parts.join(' ')
}
