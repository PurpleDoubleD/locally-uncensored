// The 3D view on the Stage, in the large view and on the phone (C3D-PLAN 1.3).
// A thin React shell around lib/three/mesh-viewer.ts. Loaded on demand
// (LazyModelViewer.tsx), so three never weighs on the start of the app.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Box, Download, Maximize2, Moon, RefreshCw, RotateCcw, Sun } from 'lucide-react'
import type { GalleryItem } from '../../stores/createStore'
import { createMeshViewer, webglAvailable, type MeshBackdrop, type MeshLook, type MeshViewer } from '../../lib/three/mesh-viewer'
import { factsLine, isHeavyFile } from '../../lib/three/mesh-facts'
import { exportMesh, MESH_FORMATS, type MeshFormat } from '../../lib/three/mesh-export'
import { readPoster, writePoster } from '../../lib/three/mesh-poster'
import { HEAVY_TRIANGLES } from '../../lib/three/mesh-facts'
import { MeshLoadError } from '../../lib/three/mesh-load'
import { markGalleryItemAvailable } from '../create/experimental/galleryUrl'
import { fetchModel, type ModelFetch } from '../../lib/three/model-fetch'
import { saveBytes } from '../create/experimental/galleryDownload'
import { cn } from '../create/ui/cn'
import {
  BLENDER_TEXT, blenderMenu, blenderMenuHint, blenderModelName, blenderPossible, getBlenderStatus, makeWithBlender, openInBlender, stopBlender,
  type BlenderAction, type BlenderStatus,
} from '../../api/blender'

export const VIEWER_TEXT = {
  hint: 'Drag to turn. Scroll to zoom.',
  hintTouch: 'Drag to turn. Pinch to zoom.',
  turn: 'Turn by itself',
  looks: { color: 'Color', clay: 'Clay', wireframe: 'Wireframe' } as Record<MeshLook, string>,
  backdrop: 'Light or dark background',
  reset: 'Reset view',
  fullscreen: 'Full screen',
  download: 'Download',
  loading: 'Opening your model…',
  heavy: 'This model is too heavy to show here. You can still download it.',
  showAnyway: 'Show it anyway',
  noWebgl: 'The 3D view needs graphics acceleration, and it is off on this device. You can still download the model.',
  saveFailed: 'This format could not be made from this model. The GLB download still works.',
  // Only a server that says the file is gone may say "expired" (C3D 3.1.4).
  gone: 'This model is no longer stored. It may have expired.',
  signedOut: 'Sign in to LU Cloud again to open this model.',
  unreachable: 'The model could not be fetched right now.',
  tryAgain: 'Try again',
  showFailed: 'This model could not be shown. You can still download it.',
}

/** What the view says when there are no bytes. */
export function fetchFailText(got: Exclude<ModelFetch, { ok: true }>): string {
  if (got.why === 'local') return got.message
  if (got.why === 'gone') return VIEWER_TEXT.gone
  if (got.why === 'signed-out') return VIEWER_TEXT.signedOut
  return VIEWER_TEXT.unreachable
}

const LOOKS: MeshLook[] = ['color', 'clay', 'wireframe']

type Phase = 'loading' | 'heavy' | 'ready' | 'error' | 'unreachable' | 'no-webgl'

export interface ModelViewerProps {
  item: GalleryItem
  className?: string
  /** Opens the large view. Left out where the viewer already is that view. */
  onFullscreen?: () => void
  /** Touch wording (the phone). */
  touch?: boolean
}

export default function ModelViewer({ item, className, onFullscreen, touch }: ModelViewerProps) {
  const holderRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<MeshViewer | null>(null)
  const bytesRef = useRef<Uint8Array | null>(null)
  // Asked once: a device does not gain or lose WebGL while the view is open.
  const [webgl] = useState(webglAvailable)
  const [phase, setPhase] = useState<Phase>(webgl ? 'loading' : 'no-webgl')
  const [message, setMessage] = useState('')
  const [facts, setFacts] = useState('')
  const [look, setLook] = useState<MeshLook>('color')
  const [backdrop, setBackdrop] = useState<MeshBackdrop>('dark')
  const [turning, setTurning] = useState(true)
  const [menu, setMenu] = useState(false)
  const [force, setForce] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // A new try builds a new view: it starts with what the bar shows.
  const shown = useRef({ look, backdrop })
  shown.current = { look, backdrop }
  const [blender, setBlender] = useState<BlenderStatus | null>(null)
  const [busy, setBusy] = useState<{ action: BlenderAction; job: string } | null>(null)
  const [note, setNote] = useState('')

  // The Blender entries of the menu: asked when the menu opens (desktop app only).
  useEffect(() => {
    if (!menu || !blenderPossible()) return
    let alive = true
    void getBlenderStatus().then((s) => { if (alive) setBlender(s) })
    return () => { alive = false }
  }, [menu])

  // The item as it is now: a fresh link written into the gallery changes the
  // object, and that must not fetch the model a second time.
  const itemRef = useRef(item)
  itemRef.current = item

  useEffect(() => {
    if (!webgl) return
    const holder = holderRef.current
    if (!holder) return
    let alive = true
    let viewer: MeshViewer | null = null
    // Every view draws on a canvas of its own: closing hands its context back
    // (mesh-viewer dispose), and a canvas whose context was handed back can
    // never draw again.
    const canvas = document.createElement('canvas')
    canvas.className = 'w-full h-full block touch-none'
    canvas.dataset.testid = 'model-viewer-canvas'
    holder.appendChild(canvas)
    void (async () => {
      const item = itemRef.current
      const got = await fetchModel(item)
      if (!alive) return
      if (!got.ok) {
        setMessage(fetchFailText(got))
        setPhase(got.why === 'unreachable' ? 'unreachable' : 'error')
        return
      }
      const bytes = got.bytes
      bytesRef.current = bytes
      if (isHeavyFile(bytes.byteLength) && !force) {
        setPhase('heavy')
        return
      }
      try {
        viewer = createMeshViewer(canvas, { onUserTouch: () => setTurning(false) })
        viewerRef.current = viewer
        viewer.setLook(shown.current.look)
        viewer.setBackdrop(shown.current.backdrop)
        const loaded = await viewer.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
        if (!alive) return
        if (loaded.triangles > HEAVY_TRIANGLES && !force) {
          setPhase('heavy')
          return
        }
        markGalleryItemAvailable(item)
        setFacts(factsLine(loaded.triangles, bytes.byteLength))
        setTurning(true)
        setPhase('ready')
        // The gallery tile gets its still from the first good view.
        if (!(await readPoster(item.id))) {
          requestAnimationFrame(() => {
            const still = viewer?.poster()
            if (still) void writePoster(item.id, still)
          })
        }
      } catch (err) {
        if (!alive) return
        // A file the loader refuses says why; anything else (no context, a
        // driver that gave up) is the view's fault, not the file's.
        setMessage(err instanceof MeshLoadError ? err.message : VIEWER_TEXT.showFailed)
        setPhase('error')
      }
    })()
    return () => {
      alive = false
      viewer?.dispose()
      viewerRef.current = null
      canvas.remove()
    }
  }, [item.id, force, webgl, attempt])

  useEffect(() => viewerRef.current?.setLook(look), [look])
  useEffect(() => viewerRef.current?.setBackdrop(backdrop), [backdrop])
  useEffect(() => viewerRef.current?.setAutoTurn(turning), [turning])

  const save = useCallback(async (format: MeshFormat) => {
    setMenu(false)
    let original = bytesRef.current
    const root = viewerRef.current?.model()
    if (!original) {
      // Nothing came yet (the fetch failed): the download asks once more.
      const got = await fetchModel(item)
      if (!got.ok) {
        setMessage(fetchFailText(got))
        return
      }
      original = got.bytes
      bytesRef.current = original
    }
    try {
      const bytes = format === 'glb' || !root ? original : await exportMesh(format, root, original)
      await saveBytes(bytes, `lu-${item.id}.${format}`, format)
    } catch {
      setMessage(VIEWER_TEXT.saveFailed)
    }
  }, [item])

  const toBlender = useCallback(async (action: BlenderAction) => {
    setMenu(false)
    const original = bytesRef.current
    if (!original || busy) return
    const job = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}`
    const name = blenderModelName(item)
    setMessage('')
    setBusy({ action, job })
    setNote(action === 'open' ? BLENDER_TEXT.opening : BLENDER_TEXT.making[action])
    try {
      if (action === 'open') {
        await openInBlender(original, name)
        // Blender takes a few seconds to show its window; the line stays that long.
        await new Promise((r) => setTimeout(r, 4000))
      } else {
        const bytes = await makeWithBlender(original, name, action, job)
        setNote('')
        await saveBytes(bytes, `lu-${item.id}.${action}`, action)
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      if (text !== 'Stopped.') setMessage(text || BLENDER_TEXT.failed)
    } finally {
      setBusy(null)
      setNote('')
    }
  }, [busy, item])

  const blenderEntries = blenderMenu(blender)
  const menuHint = blenderMenuHint(blender)

  const canExport = phase === 'ready'
  const ready = phase === 'ready'

  const turnBtn = <Btn touch={touch} title={VIEWER_TEXT.turn} pressed={turning} onClick={() => setTurning((t) => !t)} testid="mv-turn"><RefreshCw size={14} /></Btn>
  const looks = (
    <div className="flex gap-px rounded-lg bg-black/50 backdrop-blur overflow-hidden" role="group" aria-label="Look">
      {LOOKS.map((l) => (
        <button
          key={l}
          type="button"
          aria-pressed={look === l}
          data-testid={`mv-look-${l}`}
          onClick={() => setLook(l)}
          // Inline: the phone's button reset is not in a layer and wins over the utility classes.
          style={{ paddingInline: touch ? 12 : 8 }}
          className={cn('lu-on-dark t-control', touch ? 'h-11' : 'h-7', look === l ? 'text-white bg-white/10' : 'text-gray-300 hover:text-white')}
        >
          {VIEWER_TEXT.looks[l]}
        </button>
      ))}
    </div>
  )
  const backdropBtn = (
    <Btn touch={touch} title={VIEWER_TEXT.backdrop} onClick={() => setBackdrop((b) => (b === 'dark' ? 'light' : 'dark'))} testid="mv-backdrop">
      {backdrop === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
    </Btn>
  )
  const resetBtn = <Btn touch={touch} title={VIEWER_TEXT.reset} onClick={() => viewerRef.current?.reset()} testid="mv-reset"><RotateCcw size={14} /></Btn>
  const fullBtn = onFullscreen ? <Btn touch={touch} title={VIEWER_TEXT.fullscreen} onClick={onFullscreen} testid="mv-fullscreen"><Maximize2 size={14} /></Btn> : null
  const download = (
    <div className="relative">
      <Btn touch={touch} title={VIEWER_TEXT.download} onClick={() => (canExport ? setMenu((m) => !m) : void save('glb'))} testid="mv-download"><Download size={14} /></Btn>
      {menu && (
        <div className={cn('absolute right-0 z-10 min-w-[230px] rounded-lg bg-[var(--lu-surface,#1c1d22)] border border-white/10 shadow-xl py-1', touch ? 'top-12' : 'top-8')} role="menu">
          {MESH_FORMATS.map((f) => (
            <button
              key={f.id}
              type="button"
              role="menuitem"
              data-testid={`mv-save-${f.id}`}
              onClick={() => void save(f.id)}
              className="lu-on-dark w-full text-left px-3 py-1.5 t-control text-gray-200 hover:bg-white/5"
            >
              {f.label} <span className="text-gray-500">· {f.note}</span>
            </button>
          ))}
          {blenderEntries.length > 0 && <div className="my-1 border-t border-white/10" role="separator" />}
          {blenderEntries.map((b) => (
            <button
              key={b.id}
              type="button"
              role="menuitem"
              disabled={!!busy}
              data-testid={`mv-blender-${b.id}`}
              onClick={() => void toBlender(b.id)}
              className="lu-on-dark w-full text-left px-3 py-1.5 t-control text-gray-200 hover:bg-white/5 disabled:opacity-50"
            >
              {b.label}{b.note && <span className="text-gray-500"> · {b.note}</span>}
            </button>
          ))}
          {menuHint && <p className="px-3 pt-1 pb-1.5 t-mono text-gray-500 max-w-[260px]" data-testid="mv-blender-hint">{menuHint}</p>}
        </div>
      )}
    </div>
  )
  const facts$ = <span className="lu-on-dark t-mono text-gray-400" data-testid="model-viewer-facts">{facts}</span>

  return (
    <div
      className={cn('relative flex flex-col w-full h-full min-h-[280px] rounded-[var(--radius-panel)] overflow-hidden border border-white/[0.06]', className)}
      // On a phone the bars sit above and below the model, never on it: the
      // rows take the colour of the backdrop so it reads as one view.
      style={touch ? { background: backdrop === 'dark' ? '#15161a' : '#eceef2' } : undefined}
      data-testid="model-viewer"
      data-phase={phase}
      data-layout={touch ? 'rows' : 'over'}
    >
      {touch && (
        <div className="relative z-10 flex shrink-0 justify-between gap-1 p-1.5" data-testid="model-viewer-bar">
          <div className="flex gap-1">{ready && <>{turnBtn}{backdropBtn}{resetBtn}</>}</div>
          <div className="flex gap-1">{fullBtn}{download}</div>
        </div>
      )}
      <div className="relative flex flex-col flex-1 min-h-0">
        <div ref={holderRef} className={cn('w-full flex-1 min-h-0', !ready && 'opacity-0')} />
        {!ready && (
          <div className="lu-on-dark absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center bg-black/40">
            <Box size={28} className={cn('text-gray-400', phase === 'loading' && 'animate-pulse')} />
            <p className="t-body text-gray-300 max-w-[360px]" data-testid="model-viewer-state">
              {phase === 'loading' ? VIEWER_TEXT.loading
                : phase === 'heavy' ? VIEWER_TEXT.heavy
                : phase === 'no-webgl' ? VIEWER_TEXT.noWebgl
                : message}
            </p>
            {phase === 'unreachable' && (
              <div className="flex gap-4">
                <button type="button" data-testid="mv-try-again" className="t-control underline underline-offset-2 text-gray-200" onClick={() => { setPhase('loading'); setAttempt((n) => n + 1) }}>
                  {VIEWER_TEXT.tryAgain}
                </button>
                <button type="button" data-testid="mv-download-again" className="t-control underline underline-offset-2 text-gray-200" onClick={() => void save('glb')}>
                  {VIEWER_TEXT.download}
                </button>
              </div>
            )}
            {phase === 'heavy' && (
              <button type="button" className="t-control underline underline-offset-2 text-gray-200" onClick={() => { setPhase('loading'); setForce(true) }}>
                {VIEWER_TEXT.showAnyway}
              </button>
            )}
          </div>
        )}
        {!touch && (
          <div className="absolute top-2 right-2 left-2 flex flex-wrap justify-end gap-1 pointer-events-none [&>*]:pointer-events-auto" data-testid="model-viewer-bar">
            {ready && <>{turnBtn}{looks}{backdropBtn}{resetBtn}</>}
            {fullBtn}
            {download}
          </div>
        )}
        {ready && !touch && (
          <div className="absolute bottom-2 left-3 right-3 flex justify-between gap-3 t-mono text-gray-400 pointer-events-none">
            {facts$}
            <span className="hidden sm:inline">{VIEWER_TEXT.hint}</span>
          </div>
        )}
        {ready && touch && turning && (
          <div className="lu-on-dark absolute bottom-2 inset-x-3 text-center t-mono text-gray-400 pointer-events-none">{VIEWER_TEXT.hintTouch}</div>
        )}
        {note && (
          <div className="absolute bottom-8 left-3 flex items-center gap-2 t-mono text-gray-300" data-testid="model-viewer-blender">
            <span>{note}</span>
            {busy && busy.action !== 'open' && (
              <button type="button" className="underline underline-offset-2 text-gray-200" onClick={() => void stopBlender(busy.job)} data-testid="mv-blender-stop">
                {BLENDER_TEXT.stop}
              </button>
            )}
          </div>
        )}
        {ready && message && !note && (
          <div className="absolute bottom-8 left-3 t-mono text-red-300" data-testid="model-viewer-note">{message}</div>
        )}
      </div>
      {touch && ready && (
        <div className="flex shrink-0 items-center justify-between gap-2 p-1.5">
          {looks}
          {facts$}
        </div>
      )}
    </div>
  )
}

function Btn({ children, title, onClick, pressed, testid, touch }: { children: React.ReactNode; title: string; onClick: () => void; pressed?: boolean; testid: string; touch?: boolean }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={pressed}
      onClick={onClick}
      data-testid={testid}
      // The phone's button reset is not in a layer and takes the utility
      // background away: without it the icons vanished on the light backdrop.
      style={touch ? { background: pressed ? 'rgb(0 0 0 / 0.75)' : 'rgb(0 0 0 / 0.5)' } : undefined}
      className={cn(
        'lu-on-dark flex items-center justify-center rounded-lg bg-black/50 backdrop-blur transition-colors',
        // A finger needs 44 px (the phone's rule), a mouse 28.
        touch ? 'w-11 h-11' : 'w-7 h-7',
        pressed ? 'text-white bg-white/15' : 'text-gray-200 hover:text-white hover:bg-black/70',
      )}
    >
      {children}
    </button>
  )
}
