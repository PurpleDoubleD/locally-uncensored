/**
 * One file, as a sheet of the right panel (2.6.6 C3, at the panel's full
 * height with line numbers since 4.0.0).
 *
 * Text and code go through `fs_read` and the CodeText viewer, Markdown is
 * drawn as a page with its source one click away, images through the jailed byte read as a blob URL, HTML through the shared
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

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, Code, Eye, Loader2, ShieldAlert, ShieldCheck } from 'lucide-react'
import { backendCall } from '../../api/backend'
import { CodeText } from '../panel/CodeText'
import { PanelIconButton, SheetHead } from '../panel/parts'
import { MarkdownRenderer } from './MarkdownRenderer'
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
import { beforeFromError } from '../../lib/agent-core/checkpoints'
import { formatCount } from '../../lib/formatters'
import { Hinweis } from '../ui/Hinweis'
import { useT, type MessageKey } from '../../i18n'
import { en } from '../../i18n/en'
import { inWords } from '../../lib/in-words'

interface Props {
  node: ExplorerNode
  root: string
  /** The folder it lies in, as the head shows it. */
  dir?: string
  /** What else can be done with this file. */
  actions?: ReactNode
  /** The chat whose own sandbox holds the file, when there is no real folder. */
  chatId?: string
  /** Jump to this line. `lineSeq` moves when the same line is asked for again. */
  line?: number
  lineSeq?: number
  /** Moves after the agent wrote something: the file is read again. */
  version?: number
}

type PreviewState =
  | { status: 'loading' }
  /** The key of a text, or what the system said. */
  | { status: 'error'; message: string }
  | { status: 'text'; text: string; truncated: boolean }
  | { status: 'html'; doc: string }
  | { status: 'image'; url: string }
  | { status: 'binary'; bytes: number }

/** Rust says why as a plain sentence, everything else as an Error. */
const errorText = (e: unknown): string => (e instanceof Error ? e.message : typeof e === 'string' ? e : '')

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

export function FilePreview({ node, root, dir, actions, chatId, line, lineSeq, version = 0 }: Props) {
  const tr = useT()
  const [state, setState] = useState<PreviewState>({ status: 'loading' })
  const picture = useRef<{ base64: string; url: string } | null>(null)
  const [viewport, setViewport] = useState<Viewport>('desktop')
  // Off, per file. The panel mounts this component keyed on the path, so
  // opening another file starts a fresh component with scripts off again:
  // an opt-in can never leak from one file to the next.
  const [allowScripts, setAllowScripts] = useState(false)
  // A Markdown file opens as the page it describes; a jump to a line needs the text.
  const isMarkdown = previewLanguageFor(node.name) === 'markdown'
  const [source, setSource] = useState(!isMarkdown || !!line)
  const scripted = useScriptedPage(state.status === 'html' ? state.doc : null, allowScripts)

  useEffect(() => {
    let cancelled = false

    const run = async () => {
      const where = chatId ? { chatId } : { workingDirectory: root }
      // A sandbox root is only known to Rust, which checks every path itself.
      if (chatId ? /(^|[\\/])\.\.([\\/]|$)/.test(node.path) : !isWithinRoot(root, node.path)) {
        setState({ status: 'error', message: 'panel.outsideRoot' })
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
            ...where,
          })
          if (cancelled) return
          if (!data?.base64) {
            setState({ status: 'error', message: 'panel.imageUnread' })
            return
          }
          // Looked at again and the same: the picture on screen stays.
          if (picture.current?.base64 !== data.base64) {
            if (picture.current) URL.revokeObjectURL(picture.current.url)
            picture.current = { base64: data.base64, url: base64ToBlobUrl(data.base64, imageMimeFor(node.name)) }
          }
          setState({ status: 'image', url: picture.current.url })
          return
        }
        const data = await backendCall<{ content?: string; encoding?: string; bytes?: number }>(
          'fs_read',
          { path: node.path, ...where },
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
        setState({ status: 'error', message: beforeFromError(e).kind === 'missing' ? 'panel.fileGone' : errorText(e) || 'panel.fileFailed' })
      }
    }

    run()
    return () => {
      cancelled = true
    }
  }, [node.path, node.name, node.size, root, chatId, version])
  useEffect(() => () => {
    if (picture.current) URL.revokeObjectURL(picture.current.url)
    picture.current = null
  }, [])

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="file-preview">
      <SheetHead title={node.name} note={dir} hint={node.path}>
        {actions}
        {state.status === 'html' && (
          <>
            <ViewportSwitcher viewport={viewport} onChange={setViewport} compact />
            {/* On wears green like every switch of the app (lib/hinweis.ts). */}
            <button
              type="button"
              onClick={() => setAllowScripts((v) => !v)}
              aria-pressed={allowScripts}
              title={
                tr(allowScripts ? 'panel.scriptsRun' : 'panel.scriptsOff')
              }
              className={`t-micro flex shrink-0 items-center gap-1 rounded px-1.5 py-1 transition-colors ${
                allowScripts
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100'
              }`}
              data-testid="explorer-scripts-toggle"
            >
              {allowScripts ? <ShieldAlert size={12} /> : <ShieldCheck size={12} />}
              <span>{tr(allowScripts ? 'panel.scriptsOn' : 'panel.enableScripts')}</span>
            </button>
          </>
        )}
        {isMarkdown && state.status === 'text' && (
          <PanelIconButton icon={source ? Eye : Code} label={tr(source ? 'panel.asPage' : 'panel.asSource')} onClick={() => setSource((v) => !v)} />
        )}
      </SheetHead>

      <div className="min-h-0 flex-1 overflow-auto scrollbar-thin">
        {state.status === 'loading' && (
          <div className="t-micro flex items-center gap-1.5 px-3 py-2 text-gray-500 dark:text-gray-400">
            <Loader2 size={12} className="animate-spin" /> {tr('panel.readingNow')}
          </div>
        )}

        {state.status === 'error' && (
          <div className="t-micro flex items-start gap-1.5 px-3 py-2 text-red-600 dark:text-red-400">
            <AlertTriangle size={12} className="mt-0.5 shrink-0" />
            <span className="break-words">{state.message in en ? tr(state.message as MessageKey) : inWords(state.message, tr)}</span>
          </div>
        )}

        {state.status === 'binary' && (
          <p className="t-micro px-3 py-2 text-gray-500 dark:text-gray-400">
            {state.bytes ? tr('panel.binaryBytes', { n: formatCount(state.bytes) }) : tr('panel.binaryFile')}
          </p>
        )}

        {state.status === 'text' && (
          <>
            {source && line && state.truncated && line > state.text.split('\n').length && (
              // It opens at the top then, and would look like the wrong place.
              <Hinweis className="px-3 pt-2">{tr('panel.lineBeyond', { n: formatCount(line) })}</Hinweis>
            )}
            {source ? (
              <CodeText text={state.text} language={previewLanguageFor(node.name)} line={line} lineSeq={lineSeq} />
            ) : (
              <div className="t-body px-4 py-3"><MarkdownRenderer content={state.text} /></div>
            )}
            {state.truncated && (
              <Hinweis className="px-3 pb-2">{tr('panel.shortenedFile')}</Hinweis>
            )}
          </>
        )}

        {state.status === 'image' && (
          <div className="flex h-full items-center justify-center p-3">
            <img src={state.url} alt={node.name} className="max-h-full max-w-full object-contain" />
          </div>
        )}

        {state.status === 'html' && (
          <div className="flex h-full items-center justify-center">
            {scripted.status === 'loading' ? (
              <Loader2 size={12} className="animate-spin text-gray-400" />
            ) : scripted.status === 'error' ? (
              <span className="t-micro px-3 text-red-600 dark:text-red-400">{tr('panel.scriptsFailed', { reason: scripted.message })}</span>
            ) : (
              // A new frame for each state: a changed sandbox only counts
              // from the next load, so the old frame never got scripts.
              <HtmlPreviewFrame
                key={scripted.status === 'ready' ? 'scripts' : 'plain'}
                doc={scripted.status === 'ready' && scripted.source.kind === 'doc' ? scripted.source.doc : state.doc}
                src={scripted.status === 'ready' && scripted.source.kind === 'src' ? scripted.source.src : undefined}
                viewport={viewport}
                allowScripts={allowScripts}
                title={tr('panel.previewOf', { name: node.name })}
                className="h-full w-full bg-white"
              />
            )}
          </div>
        )}
      </div>

      {state.status === 'html' && (
        <p className="t-micro shrink-0 border-t border-gray-200 px-3 py-1 text-gray-500 dark:border-white/[0.06] dark:text-gray-400">
          {tr('panel.sandboxNote')}
        </p>
      )}
    </div>
  )
}
