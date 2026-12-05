import { itemHasAlpha } from '../../../lib/transparent-image'
import { useI18n } from '../../../i18n'
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Images, Play, PanelRightClose, Trash2, Download, MonitorOff, AudioLines, FolderInput, Check, X, Eye, EyeOff, Tag } from 'lucide-react'
import { useCreateStore, type GalleryItem } from '../../../stores/createStore'
import { galleryLabel } from '../../../lib/render/gallery-label'
import { GALLERY_DRAG_TYPE, playsAsVideo } from './galleryUrl'
import { deleteTitle, unavailableTitle } from './galleryWording'
import { deleteFateOf, deleteFates } from '../../../lib/gallery-trash'
import { isMlxImageHost } from '../../../api/mlx-image'
import { downloadGalleryItem } from './galleryDownload'
import { useComfyMedia } from './useComfyMedia'
import { cn } from '../ui/cn'
import { ModelThumb } from '../../three/ModelThumb'
import { HINWEIS_TEXT, HINWEIS_ZEILE } from '../../../lib/hinweis'
import { hiddenCount, itemsInView } from '../../../lib/gallery-tags'
import { UNSORTED_VIEW } from '../../../lib/gallery-folders'
import { translateTextPrompt } from '../../../lib/translate-text'
import { TranslateTextModal } from './TranslateTextModal'
import { FolderFilter, MoveToFolderModal, OnBody } from './GalleryFolders'
import { TagFilter, TagsModal } from './GalleryTags'
import { RestoreFromOutputButton } from './GalleryRestore'
import { isTauri } from '../../../api/backend'
import { ContextMenu } from '../../ui/ContextMenu'
import { Modal } from '../../ui/Modal'
import { ModalActions, ModalButton } from '../../ui/ModalActions'
import {
  EMPTY_SELECTION, buildGalleryMenu, clickSelection, deleteConfirmLine, keepShown, menuSelection, selectAll,
  type GallerySelection,
} from './gallerySelection'

/** Tiles drawn at first, and added each time the end of the list scrolls into
 *  view (C27, 3.1.0: the gallery has no cap any more, thousands of entries). */
export const GALLERY_PAGE = 60

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  activeId: string | null
  onSelect: (id: string) => void
  /** W45 (3.1.4): a picture of the gallery into Create, Edit. Missing where
   *  Edit is not available here. W47 hands a prepared prompt along. */
  onEdit?: (item: GalleryItem, prompt?: string) => void
}

/**
 * The right-hand Gallery panel — matched 1:1 with the web companion: a floating
 * bubble that collapses to a slim icon rail (default) and expands into a
 * vertical thumbnail grid, replacing the old bottom strip. Keeps the desktop's
 * local-availability affordances (recover/mark, the "unavailable" overlay).
 */
export function CreatePanel({ open, onOpenChange, activeId, onSelect, onEdit }: Props) {
  const { t: tr } = useI18n()
  const all = useCreateStore((s) => s.gallery)
  // What Delete does to each tile: a local file to the bin, a cloud result
  // only out of this gallery (lib/gallery-trash.ts).
  const fateOf = useMemo(() => deleteFateOf(all), [all])
  const folderOpen = useCreateStore((s) => s.galleryFolderOpen)
  const removeFromGallery = useCreateStore((s) => s.removeFromGallery)
  // C27: the output folder of a local ComfyUI. The Mac has none, the cloud neither.
  const canRestore = useCreateStore((s) => s.backend === 'local') && isTauri() && !isMlxImageHost()
  // D3b: the cap took older unsorted entries; said once, until closed.
  const notice = useCreateStore((s) => s.galleryNotice)
  const dismissNotice = useCreateStore((s) => s.dismissGalleryNotice)
  // D3: the panel shows the open folder, "All" when none is open. 3.1.0
  // (D27): and the picked tag, and either the hidden entries or the others.
  const tagOpen = useCreateStore((s) => s.galleryTagOpen)
  const showHidden = useCreateStore((s) => s.galleryShowHidden)
  const setHidden = useCreateStore((s) => s.setGalleryHidden)
  const gallery = itemsInView(all, { folderId: folderOpen, tag: tagOpen, hidden: showHidden })
  const [moving, setMoving] = useState<string[]>([])
  const [tagging, setTagging] = useState<string[]>([])
  const count = gallery.length
  // C27: the tiles come in pages as the list scrolls, so a gallery of
  // thousands opens as fast as one of sixty. A new view starts at the top.
  const viewKey = `${folderOpen ?? ''}\n${tagOpen ?? ''}\n${showHidden}`
  const [page, setPage] = useState({ key: viewKey, n: GALLERY_PAGE })
  // Without IntersectionObserver nothing would load the next page, so all of
  // it is shown at once.
  const canPage = typeof IntersectionObserver !== 'undefined'
  const limit = !canPage ? count : page.key === viewKey ? page.n : GALLERY_PAGE
  const shown = limit >= count ? gallery : gallery.slice(0, limit)
  const scroller = useRef<HTMLDivElement | null>(null)
  const sentinel = useRef<HTMLDivElement | null>(null)
  const more = shown.length < count
  useEffect(() => {
    const end = sentinel.current
    if (!more || !end) return
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setPage((p) => ({ key: viewKey, n: (p.key === viewKey ? p.n : GALLERY_PAGE) + GALLERY_PAGE }))
    }, { root: scroller.current, rootMargin: '400px 0px' })
    io.observe(end)
    return () => io.disconnect()
  }, [more, viewKey, count, limit])
  // Several at once (D3, 3.0.9): Cmd/Ctrl-click, Shift range, Cmd/Ctrl+A,
  // Escape. The menu and the bar act on `sel.ids` with the tile's own code.
  const [stored, setSel] = useState<GallerySelection>(EMPTY_SELECTION)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [confirming, setConfirming] = useState<readonly string[]>([])
  // W47: the picture whose text is to be translated, while its dialog is open.
  const [translating, setTranslating] = useState<GalleryItem | null>(null)
  const order = gallery.map((g) => g.id)
  // Items no longer shown (another folder, deleted) are not selected.
  const sel = keepShown(stored, order)
  const picked = new Set(sel.ids)
  const selecting = sel.ids.length > 0

  const onTileClick = (e: ReactMouseEvent, id: string) => {
    const mods = { toggle: e.metaKey || e.ctrlKey, range: e.shiftKey }
    // From the state, not from this render: two clicks can land before the
    // next render (seen on the Mac), and the first must not be lost.
    setSel((prev) => clickSelection(keepShown(prev, order), order, id, mods))
    if (!mods.toggle && !mods.range) onSelect(id)
  }
  const onTileMenu = (e: ReactMouseEvent, id: string) => {
    e.preventDefault()
    // From the state too; the menu acts on whatever is selected when it shows.
    setSel((prev) => menuSelection(keepShown(prev, order), id))
    setMenu({ x: e.clientX, y: e.clientY })
  }
  const onGridKey = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && order.length > 0) {
      e.preventDefault()
      setSel(selectAll(order))
    } else if (e.key === 'Escape' && selecting) {
      e.stopPropagation()
      setSel(EMPTY_SELECTION)
    }
  }
  // The same ways a single tile goes: the move dialog, downloadGalleryItem
  // (one Save dialog after the other), removeFromGallery after the question.
  const downloadAll = async (ids: readonly string[]) => {
    for (const id of ids) {
      const g = useCreateStore.getState().gallery.find((x) => x.id === id)
      if (g) await downloadGalleryItem(g)
    }
  }
  const deleteAll = () => {
    for (const id of confirming) removeFromGallery(id)
    setConfirming([])
    setSel(EMPTY_SELECTION)
  }
  // One picture that is on this computer or in the cloud, not a lost one.
  const editable = (ids: readonly string[]) => {
    const g = ids.length === 1 ? all.find((x) => x.id === ids[0]) : undefined
    return g && g.type === 'image' && !g.unavailable ? g : null
  }
  const actionsFor = (ids: readonly string[]) => ({
    edit: onEdit && editable(ids) ? () => { const g = editable(ids); setSel(EMPTY_SELECTION); if (g) onEdit(g) } : undefined,
    translate: onEdit && editable(ids) ? () => { setTranslating(editable(ids)); setSel(EMPTY_SELECTION) } : undefined,
    move: () => setMoving([...ids]),
    download: () => { void downloadAll(ids) },
    remove: () => setConfirming(ids),
    tags: () => setTagging([...ids]),
    // In the Hidden view the same action shows them again.
    hide: () => { setHidden(ids, !showHidden); setSel(EMPTY_SELECTION) },
    hidden: showHidden,
  })
  const visibleTotal = all.length - hiddenCount(all)

  const bubble =
    'my-2 mr-2 rounded-xl bg-gray-50 dark:bg-[#1e1e1e] ring-1 ring-black/[0.04] dark:ring-white/[0.05] flex flex-col overflow-hidden shrink-0'

  return (
    <AnimatePresence mode="wait" initial={false}>
      {!open ? (
        /* Eingeklappt: EIN beschrifteter Knopf.
           Bis 2.6.7 standen hier zwei — PanelRightOpen („Expand gallery") und
           Images („Gallery"), getrennt durch einen Strich, der eine Gruppierung
           andeutete, die es nicht gab: beide riefen dasselbe
           `onOpenChange(true)` auf. Gemessen am 01.09.2026 (Chromium 149,
           1280x800): eine 59,8 x 273,9 px hohe Saeule, auf der zwei
           Piktogramme fuer denselben einen Befehl standen und der Name des
           Befehls nur im Hover-`title` stand.
           Der Strich und der zweite Knopf sind weg; der verbleibende traegt
           den Zaehler (dafuer war er da) und schreibt seinen Namen hin.
           „Gallery" misst in `t-label` 58,5 gerenderte px, deshalb 60 statt
           52 CSS-px Breite — die Buehne daneben gibt 9,2 px ab.
           Warum das ueberhaupt eine eigene Leiste bleibt: sie IST das Panel,
           nur zugeklappt. Beide Zustaende teilen `bubble` und liegen in
           derselben Layoutzeile wie die Buehne (siehe CreateExperimental), so
           dass Auf- und Zuklappen nur die Breite bewegt und nichts springt. */
        <motion.aside
          key="rail"
          className={cn(bubble, 'items-center py-2')}
          initial={{ width: 0, opacity: 0 }}
          animate={{ width: 60, opacity: 1 }}
          exit={{ width: 0, opacity: 0 }}
          transition={{ duration: 0.15 }}
          style={{ width: 60 }}
        >
          <button
            onClick={() => onOpenChange(true)}
            title={tr('create.openGallery')} aria-label={tr('create.openGallery')}
            aria-expanded={false}
            className="relative flex flex-col items-center justify-center gap-1 w-full px-1 py-1.5 rounded-md text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-white/5 transition-all"
          >
            <span className="relative">
              <Images size={16} />
              {visibleTotal > 0 && (
                <span className="absolute -top-1.5 -right-2 min-w-[14px] h-[14px] px-0.5 flex items-center justify-center rounded-full text-[0.5rem] font-bold bg-gray-300 dark:bg-white/20 text-gray-700 dark:text-gray-200">
                  {visibleTotal}
                </span>
              )}
            </span>
            <span className="t-label">{tr('create.gallery')}</span>
          </button>
        </motion.aside>
      ) : (
        /* Expanded: vertical thumbnail grid. */
        <motion.aside
          key="full"
          className={bubble}
          initial={{ width: 0, opacity: 0 }}
          animate={{ width: 260, opacity: 1 }}
          exit={{ width: 0, opacity: 0 }}
          transition={{ duration: 0.15 }}
          style={{ width: 260 }}
        >
          {/* Header */}
          <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-200 dark:border-white/[0.05] shrink-0">
            <button
              onClick={() => onOpenChange(false)}
              title={tr('create.collapseGallery')} aria-label={tr('create.collapseGallery')}
              className="flex items-center justify-center w-6 h-6 rounded text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-white/5 transition-all"
            >
              <PanelRightClose size={14} />
            </button>
            <Images size={13} className="text-gray-500" />
            <span className="t-label text-gray-400">{tr('create.gallery')}</span>
            {count > 0 && <span className="t-mono text-gray-600">{count}</span>}
            {canRestore && <RestoreFromOutputButton />}
          </div>

          <FolderFilter />
          <TagFilter />
          {notice && (
            <div role="status" className={cn(HINWEIS_ZEILE, 'items-center mx-3 mt-2 shrink-0')}>
              <p className={cn('flex-1', HINWEIS_TEXT.ruhig)}>{notice}</p>
              <BarBtn title="Dismiss" onClick={dismissNotice}><X size={13} /></BarBtn>
            </div>
          )}
          <OnBody><MoveToFolderModal ids={moving} onClose={() => setMoving([])} /></OnBody>
          <OnBody><TagsModal ids={tagging} onClose={() => setTagging([])} /></OnBody>
          <OnBody>
            <Modal open={confirming.length > 0} onClose={() => setConfirming([])} title={tr('create.deleteGallery')} maxWidth="max-w-md">
              <div data-testid="gallery-delete-confirm">
                <p className="t-body text-gray-700 dark:text-gray-200">{deleteConfirmLine(deleteFates(confirming, all), isMlxImageHost())}</p>
                <ModalActions>
                  <ModalButton onClick={() => setConfirming([])}>Cancel</ModalButton>
                  <ModalButton variant="danger" onClick={deleteAll}>
                    {confirming.length > 1 ? `Delete ${confirming.length}` : 'Delete'}
                  </ModalButton>
                </ModalActions>
              </div>
            </Modal>
          </OnBody>
          <OnBody>
            <TranslateTextModal
              open={!!translating}
              onClose={() => setTranslating(null)}
              onContinue={(language) => {
                const g = translating
                setTranslating(null)
                if (g && onEdit) onEdit(g, translateTextPrompt(language))
              }}
            />
          </OnBody>
          {menu && selecting && (
            <ContextMenu
              items={buildGalleryMenu(actionsFor(sel.ids), sel.ids.length)}
              x={menu.x}
              y={menu.y}
              label={sel.ids.length > 1 ? `Actions for ${sel.ids.length} items` : 'Actions for this item'}
              onClose={() => setMenu(null)}
            />
          )}
          {selecting && (
            <div
              role="toolbar"
              aria-label={tr('create.selectedItems')}
              className="flex items-center gap-1 px-3 py-1.5 border-b border-gray-200 dark:border-white/[0.05] shrink-0"
            >
              <span className="t-label text-gray-500 dark:text-gray-400 mr-auto" aria-live="polite">{sel.ids.length} selected</span>
              <BarBtn title={tr('create.moveFolder')} onClick={actionsFor(sel.ids).move}><FolderInput size={13} /></BarBtn>
              <BarBtn title={tr('create.tags')} onClick={actionsFor(sel.ids).tags}><Tag size={13} /></BarBtn>
              <BarBtn title={showHidden ? tr('create.showAgain') : tr('create.hideGallery')} onClick={actionsFor(sel.ids).hide}>
                {showHidden ? <Eye size={13} /> : <EyeOff size={13} />}
              </BarBtn>
              <BarBtn title={tr('create.download')} onClick={actionsFor(sel.ids).download}><Download size={13} /></BarBtn>
              <BarBtn title={tr('create.delete')} danger onClick={actionsFor(sel.ids).remove}><Trash2 size={13} /></BarBtn>
              <BarBtn title={tr('create.clearSelection')} onClick={() => setSel(EMPTY_SELECTION)}><X size={13} /></BarBtn>
            </div>
          )}

          <div ref={scroller} className="flex-1 min-h-0 overflow-y-auto scrollbar-thin p-3">
            {count === 0 ? (
              <p className="t-body text-gray-500 py-2">{emptyLine(all.length, { folder: folderOpen !== null, unsorted: folderOpen === UNSORTED_VIEW, tag: tagOpen !== null, hidden: showHidden })}</p>
            ) : (
              <div className="grid grid-cols-2 gap-2" role="group" aria-label={tr('create.galleryItems')} onKeyDown={onGridKey}>
                {shown.map((g) => (
                  <div key={g.id} className="relative group">
                    <button
                      onClick={(e) => onTileClick(e, g.id)}
                      onContextMenu={(e) => onTileMenu(e, g.id)}
                      data-gallery-id={g.id}
                      aria-pressed={selecting ? picked.has(g.id) : undefined}
                      title={g.sourceName ? `From ${g.sourceName}` : undefined}
                      draggable={g.type === 'image' && !g.unavailable}
                      onDragStart={(e) => {
                        e.dataTransfer.setData(GALLERY_DRAG_TYPE, g.id)
                        e.dataTransfer.effectAllowed = 'copy'
                      }}
                      className={cn(
                        'w-full aspect-square rounded-lg overflow-hidden border-2 transition-colors relative',
                        picked.has(g.id)
                          ? 'border-blue-500 dark:border-blue-400'
                          : (activeId ?? gallery[0]?.id) === g.id ? 'border-gray-900/60 dark:border-white/60' : 'border-transparent hover:border-white/20',
                        itemHasAlpha(g) && 'lu-checker',
                      )}
                    >
                      <GalleryThumb g={g} />
                      {g.unavailable && (
                        <span
                          className="lu-on-dark absolute inset-0 flex items-center justify-center bg-black/50 text-gray-500"
                          title={unavailableTitle(g.unavailableReason === 'gone', isMlxImageHost())}
                        >
                          <MonitorOff size={16} />
                        </span>
                      )}
                      {picked.has(g.id) && (
                        <span className="lu-on-dark absolute top-1 left-1 w-5 h-5 rounded-full bg-blue-500 text-white flex items-center justify-center shadow-sm" aria-hidden>
                          <Check size={12} />
                        </span>
                      )}
                    </button>
                    <button
                      onClick={() => removeFromGallery(g.id)}
                      className="lu-on-dark absolute -top-1.5 -right-1.5 w-6 h-6 rounded-full bg-red-600/90 hover:bg-red-600 text-gray-100 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center shadow-sm"
                      title={deleteTitle(isMlxImageHost(), fateOf(g))}
                    >
                      <Trash2 size={12} />
                    </button>
                    {!picked.has(g.id) && (
                      <button
                        onClick={() => setHidden([g.id], !showHidden)}
                        className="lu-on-dark absolute top-1 left-1 w-6 h-6 rounded-md bg-black/55 hover:bg-black/70 text-gray-100 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center shadow-sm"
                        title={showHidden ? tr('create.showAgain') : tr('create.hideGallery')}
                        aria-label={showHidden ? tr('create.showAgain') : tr('create.hideGallery')}
                      >
                        {showHidden ? <Eye size={12} /> : <EyeOff size={12} />}
                      </button>
                    )}
                    <button
                      onClick={() => setMoving([g.id])}
                      className="lu-on-dark absolute bottom-1 left-1 w-6 h-6 rounded-md bg-black/55 hover:bg-black/70 text-gray-100 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center shadow-sm"
                      title={tr('create.moveFolder')} aria-label={tr('create.moveFolder')}
                    >
                      <FolderInput size={12} />
                    </button>
                    <button
                      onClick={() => { void downloadGalleryItem(g) }}
                      className="lu-on-dark absolute bottom-1 right-1 w-6 h-6 rounded-md bg-black/55 hover:bg-black/70 text-gray-100 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center shadow-sm"
                      title={tr('create.download')}
                    >
                      <Download size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {more && (
              <div ref={sentinel} className="py-3 text-center t-label text-gray-500" data-testid="gallery-more">
                {shown.length} of {count}
              </div>
            )}
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  )
}

/** What an empty view says. */
export function emptyLine(total: number, filter: { folder: boolean; unsorted?: boolean; tag: boolean; hidden: boolean }): string {
  if (total === 0) return 'Nothing generated yet.'
  if (filter.hidden) return 'Nothing hidden here.'
  if (filter.tag) return 'No items with this tag here.'
  if (filter.unsorted) return 'Everything is in a folder.'
  return filter.folder ? 'Nothing in this folder yet.' : 'Everything here is hidden.'
}

function BarBtn({ children, title, onClick, danger }: { children: React.ReactNode; title: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      onClick={onClick}
      title={title}
      aria-label={title}
      className={cn(
        'flex items-center justify-center w-6 h-6 rounded text-gray-500 hover:bg-gray-100 dark:hover:bg-white/5 transition-colors',
        danger ? 'hover:text-red-600 dark:hover:text-red-400' : 'hover:text-gray-800 dark:hover:text-gray-200',
      )}
    >
      {children}
    </button>
  )
}

// One thumbnail. Its own component so it can use the useComfyMedia hook (which
// falls back to the Rust proxy when a user-managed ComfyUI 0.19+ 403s the
// direct /view load, #75) — hooks can't run inside the gallery .map().
function GalleryThumb({ g }: { g: GalleryItem }) {
  const { src, onError, onLoad } = useComfyMedia(g)
  if (g.type === '3d') return <ModelThumb item={g} />
  if (g.type === 'audio') {
    // No visual to thumbnail — a labeled tile; the Stage viewer holds the
    // actual <audio> player.
    return (
      <span className="w-full h-full flex flex-col items-center justify-center gap-1 bg-white/[0.03] text-gray-400 p-1">
        <AudioLines size={16} />
        <span className="t-label truncate max-w-full px-1">{galleryLabel(g)}</span>
      </span>
    )
  }
  return playsAsVideo(g) ? (
    <>
      <video src={src} muted playsInline preload="metadata" onError={onError} onLoadedData={onLoad} className="w-full h-full object-cover" />
      <span className="absolute inset-0 flex items-center justify-center bg-black/20"><Play size={16} className="text-white/90" /></span>
    </>
  ) : (
    <img src={src} alt="" loading="lazy" decoding="async" onError={onError} onLoad={onLoad} className="w-full h-full object-cover" />
  )
}
