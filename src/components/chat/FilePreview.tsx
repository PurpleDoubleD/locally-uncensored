/**
 * Preview of ONE file inside the Explorer panel (2.6.6 C3).
 *
 * Text and code go through `fs_read` and the existing CodeBlock highlighter,
 * images through the jailed byte read as a blob URL, HTML through the shared
 * sandboxed frame.
 *
 * SECURITY:
 *   - Every read carries `workingDirectory: root`, so the Rust jail
 *     (resolve_path / contain_within) is the same one the agent runs under, and
 *     a path outside the root is refused here before the backend is asked.
 *   - HTML renders WITHOUT allow-scripts. Clicking a file means "show me this",
 *     not "execute this repository's JavaScript". Scripts are a deliberate
 *     per-file opt-in and reset when another file is opened. With scripts on
 *     the page comes from the loopback preview server (B9), never same-origin.
 *   - Images do not use a static Tauri asset scope. That scope knows nothing
 *     about the jail, so a home-wide one would be a read surface right next to
 *     the jail instead of inside it.
 *   - There is no "open in browser": it would need a data URL, which the
 *     backend's openExternal refuses on purpose.
 */

import { useEffect, useState } from 'react'
import { AlertTriangle, Loader2, X, ShieldAlert, ShieldCheck } from 'lucide-react'
import { backendCall } from '../../api/backend'
import { CodeBlock } from './CodeBlock'
import { HtmlPreviewFrame, ViewportSwitcher } from './HtmlPreviewFrame'
import { buildDocument, type Viewport } from '../../lib/html-preview'
import { closePreviewDocument, putPreviewDocument, type PreviewSource } from '../../lib/html-preview-source'
import {
  capPreviewText,
  imageMimeFor,
  previewKindFor,
  previewLanguageFor,
} from '../../lib/file-preview'
import { isWithinRoot, type ExplorerNode } from '../../lib/explorer-tree'
import { formatCount } from '../../lib/formatters'
import { Hinweis } from '../ui/Hinweis'

interface Props {
  node: ExplorerNode
  root: string
  onClose: () => void
}

type PreviewState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'text'; text: string; truncated: boolean }
  | { status: 'html'; doc: string }
  | { status: 'image'; url: string }
  | { status: 'binary'; bytes: number }

export function base64ToBlobUrl(base64: string, mime: string): string {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return URL.createObjectURL(new Blob([bytes], { type: mime }))
}

type ScriptedPage =
  | { status: 'off' }
  | { status: 'loading' }
  | { status: 'ready'; source: PreviewSource }
  | { status: 'error'; message: string }

/**
 * The page with scripts on (B9, Linux check of 3.1.8, all systems). A srcdoc
 * frame takes the app's own policy, which runs no inline script, so "Enable
 * scripts" changed the sandbox and nothing ran. With scripts on, the page goes
 * up on the loopback preview server like a chat preview (B29, its own closed
 * policy, network off) and the frame loads it by address. Scripts off: no
 * page is put up. Turning them off or closing the file takes the page down.
 */
function useScriptedPage(doc: string | null, allowScripts: boolean): ScriptedPage {
  const [state, setState] = useState<{ doc: string; value: ScriptedPage } | null>(null)
  const on = allowScripts && doc !== null
  useEffect(() => {
    if (!on || doc === null) return
    let live = true
    let opened: PreviewSource | null = null
    putPreviewDocument(doc, false).then(
      (source) => {
        if (!live) { closePreviewDocument(source); return }
        opened = source
        setState({ doc, value: { status: 'ready', source } })
      },
      (err) => { if (live) setState({ doc, value: { status: 'error', message: String(err instanceof Error ? err.message : err) } }) },
    )
    return () => {
      live = false
      if (opened) closePreviewDocument(opened)
      setState(null)
    }
  }, [on, doc])
  if (!on) return { status: 'off' }
  return state && state.doc === doc ? state.value : { status: 'loading' }
}

export function FilePreview({ node, root, onClose }: Props) {
  const [state, setState] = useState<PreviewState>({ status: 'loading' })
  const [viewport, setViewport] = useState<Viewport>('desktop')
  // Off, per file. The panel mounts this component keyed on the path, so
  // opening another file starts a fresh component with scripts off again:
  // an opt-in can never leak from one file to the next.
  const [allowScripts, setAllowScripts] = useState(false)
  const scripted = useScriptedPage(state.status === 'html' ? state.doc : null, allowScripts)

  useEffect(() => {
    let cancelled = false
    let objectUrl: string | null = null

    const run = async () => {
      if (!isWithinRoot(root, node.path)) {
        setState({ status: 'error', message: 'This file sits outside the workspace root.' })
        return
      }
      const kind = previewKindFor(node.name)
      try {
        if (kind === 'binary') {
          setState({ status: 'binary', bytes: node.size ?? 0 })
          return
        }
        if (kind === 'image') {
          const data = await backendCall<{ base64?: string; bytes?: number }>('fs_read_bytes', {
            path: node.path,
            workingDirectory: root,
          })
          if (cancelled) return
          if (!data?.base64) {
            setState({ status: 'error', message: 'The image could not be read.' })
            return
          }
          objectUrl = base64ToBlobUrl(data.base64, imageMimeFor(node.name))
          setState({ status: 'image', url: objectUrl })
          return
        }
        const data = await backendCall<{ content?: string; encoding?: string; bytes?: number }>(
          'fs_read',
          { path: node.path, workingDirectory: root },
        )
        if (cancelled) return
        if (data?.encoding === 'binary' || typeof data?.content !== 'string') {
          setState({ status: 'binary', bytes: data?.bytes ?? node.size ?? 0 })
          return
        }
        if (kind === 'html') {
          setState({ status: 'html', doc: buildDocument(data.content) })
          return
        }
        const capped = capPreviewText(data.content)
        setState({ status: 'text', text: capped.text, truncated: capped.truncated })
      } catch (e) {
        if (cancelled) return
        setState({ status: 'error', message: e instanceof Error ? e.message : 'Preview failed' })
      }
    }

    run()
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [node.path, node.name, node.size, root])

  return (
    <div className="flex flex-col min-h-0 flex-1 border-t border-gray-200 dark:border-white/[0.06]">
      <div className="flex items-center gap-1 px-1.5 py-1 border-b border-gray-200 dark:border-white/[0.04] bg-gray-100/60 dark:bg-white/[0.02]">
        <span
          className="text-[0.55rem] font-mono text-gray-700 dark:text-gray-300 truncate flex-1"
          title={node.path}
        >
          {node.name}
        </span>
        {state.status === 'html' && (
          <>
            <ViewportSwitcher viewport={viewport} onChange={setViewport} compact />
            {/* Der Ein-Zustand traegt Gruen, wie jeder Ein-Zustand in der App
                (`lib/hinweis.ts`). Vorher war er gelb und behauptete damit
                einen Zwischenfall: eingeschaltete Skripte sind aber genau
                das, was der Nutzer hier eben angeklickt hat, und das Symbol
                daneben sagt schon, dass die Seite jetzt ausgefuehrt wird. */}
            <button
              onClick={() => setAllowScripts((v) => !v)}
              title={
                allowScripts
                  ? 'Scripts are running for this file. Click to turn them off.'
                  : 'Scripts are off. This page is only rendered, not executed. Click to allow scripts for this file.'
              }
              className={`flex items-center gap-0.5 px-1 py-0.5 rounded text-[0.5rem] border transition-colors ${
                allowScripts
                  ? 'border-emerald-500/40 text-emerald-500 bg-emerald-500/[0.08]'
                  : 'border-gray-200 dark:border-white/10 text-gray-500 hover:text-gray-700 dark:hover:text-gray-300'
              }`}
              data-testid="explorer-scripts-toggle"
            >
              {allowScripts ? <ShieldAlert size={9} /> : <ShieldCheck size={9} />}
              <span>{allowScripts ? 'Scripts on' : 'Enable scripts'}</span>
            </button>
          </>
        )}
        <button
          onClick={onClose}
          title="Close the preview"
          className="flex items-center justify-center w-4 h-4 rounded text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-200 dark:hover:bg-white/5 transition-colors shrink-0"
        >
          <X size={10} />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-auto scrollbar-thin">
        {state.status === 'loading' && (
          <div className="flex items-center gap-1 px-2 py-2 text-[0.55rem] text-gray-400 dark:text-gray-600">
            <Loader2 size={10} className="animate-spin" /> Reading...
          </div>
        )}

        {state.status === 'error' && (
          <div className="flex items-start gap-1 px-2 py-2 text-[0.55rem] text-red-500/90">
            <AlertTriangle size={10} className="mt-[1px] shrink-0" />
            <span className="break-words">{state.message}</span>
          </div>
        )}

        {state.status === 'binary' && (
          <p className="px-2 py-2 text-[0.55rem] text-gray-400 dark:text-gray-600">
            Binary file{state.bytes ? `, ${formatCount(state.bytes)} bytes` : ''}. Not previewed.
          </p>
        )}

        {state.status === 'text' && (
          <div className="p-1">
            <CodeBlock code={state.text} language={previewLanguageFor(node.name)} />
            {state.truncated && (
              <Hinweis className="px-1 pb-1">Shortened for the preview. Open the file to see the rest.</Hinweis>
            )}
          </div>
        )}

        {state.status === 'image' && (
          <div className="flex items-center justify-center p-2 h-full">
            <img
              src={state.url}
              alt={node.name}
              className="max-w-full max-h-full object-contain rounded border border-gray-200 dark:border-white/10"
            />
          </div>
        )}

        {state.status === 'html' && (
          <div className="flex items-center justify-center h-full p-1">
            {scripted.status === 'loading' ? (
              <Loader2 size={10} className="animate-spin text-gray-400" />
            ) : scripted.status === 'error' ? (
              <span className="px-2 text-[0.55rem] text-red-500/90">The page could not start with scripts: {scripted.message}</span>
            ) : (
              // A new frame for each state: a changed sandbox only counts
              // from the next load, so the old frame never got scripts.
              <HtmlPreviewFrame
                key={scripted.status === 'ready' ? 'scripts' : 'plain'}
                doc={scripted.status === 'ready' && scripted.source.kind === 'doc' ? scripted.source.doc : state.doc}
                src={scripted.status === 'ready' && scripted.source.kind === 'src' ? scripted.source.src : undefined}
                viewport={viewport}
                allowScripts={allowScripts}
                title={`Preview of ${node.name}`}
                className="w-full h-full bg-white border border-gray-200 dark:border-white/10 rounded"
              />
            )}
          </div>
        )}
      </div>

      {state.status === 'html' && (
        <p className="px-1.5 py-0.5 text-[0.45rem] text-gray-400 dark:text-gray-600 border-t border-gray-200 dark:border-white/[0.04]">
          Rendered in a sandbox: sibling css and js files do not load.
        </p>
      )}
    </div>
  )
}
