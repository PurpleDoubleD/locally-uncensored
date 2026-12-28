/**
 * Results: the pictures, clips, tracks and documents this chat made, as a part
 * of the overview and as a sheet with all of them. They stay where they were
 * made in the conversation too; here they are found again without scrolling. A
 * page opens in Preview, a file on disk as a file, everything else right here.
 */
import { useState } from 'react'
import { Check, Copy, Download, FileText, Film, Image as ImageIcon, Loader2, Music, Play } from 'lucide-react'
import { useChatStore } from '../../stores/chatStore'
import { useSidePanelStore, type PanelSurface } from '../../stores/sidePanelStore'
import { previewLanguageFor } from '../../lib/file-preview'
import { formatBytes } from '../../lib/formatters'
import { saveOrShare } from '../../lib/save-or-share'
import { downloadComfyFile } from '../../api/backend'
import { isHtmlSnippet } from '../chat/CodeBlock'
import { MarkdownRenderer } from '../chat/MarkdownRenderer'
import { saveStateAfter, type ArtifactSaveState } from '../chat/ChatArtifactCard'
import { comfyViewParams, useDisplayableMediaUrl } from '../chat/ToolCallBlock'
import { isRescuableComfyView, useComfyViewRescueState } from '../chat/comfyViewRescue'
import { ICON_SM } from '../ui/icon-size'
import { CodeText } from './CodeText'
import { dirName, type PanelFolder } from './folder'
import { LINE, NOTE, PanelEmpty, PanelIconButton, PanelRow, PanelSectionBox, SheetHead } from './parts'
import type { ChatResult } from './results'

type MediaResult = Extract<ChatResult, { url: string }>

const ICON = { text: FileText, file: FileText, image: ImageIcon, video: Film, audio: Music } as const

/** Pictures and documents in the overview before "all of them". */
const THUMBS = 10
const DOCS = 4

const isMedia = (r: ChatResult): r is MediaResult => r.kind === 'image' || r.kind === 'video'

/** Where a result opens. */
function openResult(surface: PanelSurface, conversationId: string | null, r: ChatResult): void {
  if (!conversationId) return
  const panel = useSidePanelStore.getState()
  if (r.kind === 'file') panel.showFile(surface, conversationId, r.path)
  else if (r.kind === 'text' && isHtmlSnippet(r.artifact.content, previewLanguageFor(r.name))) {
    panel.showPreview(surface, conversationId, { kind: 'page', title: r.name, code: r.artifact.content, language: previewLanguageFor(r.name) })
  } else panel.showResult(surface, conversationId, r.id)
}

interface ListProps { surface: PanelSurface; results: readonly ChatResult[]; folder: PanelFolder }

type PickProps = { onPick?: (id: string) => void }

function Thumbs({ surface, results, onPick }: Pick<ListProps, 'surface' | 'results'> & PickProps) {
  const conversationId = useChatStore((s) => s.activeConversationId)
  return results.filter(isMedia).map((r) => (
    <button key={r.id} type="button" onClick={() => { onPick?.(r.id); openResult(surface, conversationId, r) }} title={r.name} data-panel-row="" className="relative aspect-square overflow-hidden rounded-md bg-gray-200/60 dark:bg-white/[0.05]" data-testid="result-media">
      <Media result={r} thumb />
    </button>
  ))
}

function DocumentRows({ surface, results, folder, onPick }: ListProps & PickProps) {
  const conversationId = useChatStore((s) => s.activeConversationId)
  return results.filter((r) => !isMedia(r)).map((r) => {
    const Icon = ICON[r.kind]
    return (
      <PanelRow
        key={r.id}
        testid="result-row"
        lead={<Icon size={ICON_SM} />}
        name={r.name}
        note={r.kind === 'text' ? formatBytes(r.artifact.content.length) : r.kind === 'file' ? dirName(r.path, folder) : ''}
        title={r.kind === 'file' ? r.path : r.name}
        onClick={() => { onPick?.(r.id); openResult(surface, conversationId, r) }}
      />
    )
  })
}

/** What the chat made, as a part of the overview: the newest of it. */
export function ResultsSection({ surface, results, folder, onAll }: ListProps & { onAll: () => void }) {
  if (results.length === 0) return null
  const media = results.filter(isMedia)
  const rest = results.filter((r) => !isMedia(r))
  const more = media.length > THUMBS || rest.length > DOCS
  return (
    <PanelSectionBox section="results" title="Results" data-testid="overview-results">
      {media.length > 0 && (
        <div className="grid grid-cols-5 gap-1.5 px-3.5 pb-1.5 pt-0.5"><Thumbs surface={surface} results={media.slice(0, THUMBS)} /></div>
      )}
      <DocumentRows surface={surface} results={rest.slice(0, DOCS)} folder={folder} />
      {more && <PanelRow name={`All ${results.length} results`} quiet onClick={onAll} />}
    </PanelSectionBox>
  )
}

export function ResultsView({ surface, results, folder }: ListProps) {
  const conversationId = useChatStore((s) => s.activeConversationId)
  // Which one is open is kept per chat in the store: a click in the
  // conversation opens one too.
  const openId = useSidePanelStore((s) => (conversationId ? s.resultFocus[conversationId] : undefined))
  // Back leads to where the click was: this list, or the overview.
  const [picked, setPicked] = useState<string | null>(null)
  const current = results.find((r) => r.id === openId)
  if (current && current.kind !== 'file') {
    return <ResultPage key={current.id} result={current} onBack={picked === current.id && conversationId ? () => useSidePanelStore.getState().closeResult(conversationId) : undefined} />
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="results-view">
      <SheetHead title="Results" note={results.length > 0 ? 'made in this chat' : undefined} />
      {results.length === 0 ? (
        <PanelEmpty title="Nothing made in this chat yet" testid="results-empty">
          Pictures, videos and documents from this chat are collected here.
        </PanelEmpty>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto py-1.5 scrollbar-thin">
          {results.some(isMedia) && (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(110px,1fr))] gap-1.5 px-3.5 pb-2 pt-1.5"><Thumbs surface={surface} results={results} onPick={setPicked} /></div>
          )}
          <DocumentRows surface={surface} results={results} folder={folder} onPick={setPicked} />
        </div>
      )}
    </div>
  )
}

/** A picture or clip of the chat: a ComfyUI address, a file the Mac engine
 *  wrote, or a cloud result. */
function Media({ result, thumb }: { result: MediaResult; thumb?: boolean }) {
  const local = useDisplayableMediaUrl(result.url)
  const [failed, setFailed] = useState(false)
  const rescue = useComfyViewRescueState(isRescuableComfyView(result.url) ? result.url : null, failed)
  const src = rescue.url ?? local.url
  const gone = local.missing || (failed && !rescue.url && !rescue.waiting)
  if (gone) return <span className="t-micro flex h-full items-center justify-center p-2 text-center text-gray-500 dark:text-gray-400">No longer on disk</span>
  if (!src || rescue.waiting) return <span className="flex h-full items-center justify-center"><Loader2 size={ICON_SM} className="animate-spin text-gray-500" /></span>
  const fit = thumb ? 'h-full w-full object-cover' : 'max-h-full max-w-full object-contain'
  if (result.kind === 'audio') return <audio src={src} controls className="w-full" onError={() => setFailed(true)} />
  if (result.kind === 'video') {
    return (
      <>
        <video src={src} muted={thumb} controls={!thumb} loop={!thumb} playsInline preload="metadata" className={fit} onError={() => setFailed(true)} />
        {thumb && <Play size={ICON_SM} className="lu-on-dark absolute bottom-1.5 left-1.5 text-white drop-shadow" />}
      </>
    )
  }
  return <img src={src} alt={thumb ? result.name : result.prompt || result.name} loading="lazy" className={fit} onError={() => setFailed(true)} />
}

function ResultPage({ result, onBack }: { result: Exclude<ChatResult, { kind: 'file' }>; onBack?: () => void }) {
  const [copied, setCopied] = useState(false)
  const [saved, setSaved] = useState<ArtifactSaveState>('idle')
  const text = result.kind === 'text' ? result.artifact.content : result.prompt ?? ''
  const comfy = result.kind === 'text' ? null : comfyViewParams(result.url)
  const markdown = result.kind === 'text' && previewLanguageFor(result.name) === 'markdown'

  const copy = () => {
    void navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }
  const save = async () => {
    if (result.kind === 'text') {
      setSaved('saving')
      const ext = result.name.split('.').pop() ?? 'txt'
      const outcome = await saveOrShare(
        { filename: result.name, mime: result.artifact.mime, text: result.artifact.content },
        { extension: ext, extLabel: ext.toUpperCase(), anchorOnDialogFailure: true },
      )
      setSaved(saveStateAfter(outcome))
      setTimeout(() => setSaved('idle'), 2000)
    } else if (comfy) await downloadComfyFile(comfy.filename, comfy.subfolder, comfy.type)
  }
  const canSave = result.kind === 'text' || !!comfy
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="result-page">
      <SheetHead title={result.name} hint={result.name} onBack={onBack} backLabel="Back to the results">
        {saved === 'failed' && <span className="t-micro shrink-0 text-red-600 dark:text-red-400">Not saved</span>}
        {text && <PanelIconButton icon={copied ? Check : Copy} label={copied ? 'Copied' : result.kind === 'text' ? 'Copy' : 'Copy the prompt'} onClick={copy} />}
        {canSave && <PanelIconButton icon={saved === 'done' ? Check : Download} label={saved === 'done' ? 'Saved' : 'Download'} disabled={saved === 'saving'} onClick={() => void save()} />}
      </SheetHead>
      {result.kind === 'text' ? (
        <div className="min-h-0 flex-1 overflow-auto scrollbar-thin">
          {markdown ? <div className="t-body px-4 py-3"><MarkdownRenderer content={result.artifact.content} /></div> : <CodeText text={result.artifact.content} language={previewLanguageFor(result.name)} />}
        </div>
      ) : (
        <>
          <div className="flex min-h-0 flex-1 items-center justify-center p-3"><Media result={result} /></div>
          {result.prompt && <p className={`t-micro max-h-28 shrink-0 select-text overflow-y-auto whitespace-pre-wrap break-words border-t px-3.5 py-2 scrollbar-thin ${LINE} ${NOTE}`}>{result.prompt}</p>}
        </>
      )}
    </div>
  )
}
