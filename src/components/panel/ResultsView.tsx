/**
 * Results: the pictures, clips, tracks and documents this chat made, in one
 * place. They stay where they were made in the conversation too; here they are
 * found again without scrolling. A page opens in Preview, a file on disk in
 * Files, everything else right here.
 */
import { useState } from 'react'
import { Check, ChevronLeft, Copy, Download, FileText, Film, Image as ImageIcon, Layers, Loader2, Music, Play } from 'lucide-react'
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
import { PanelBar, PanelEmpty, PanelIconButton, parentLabel } from './parts'
import { useChatResults, type ChatResult } from './results'

type MediaResult = Extract<ChatResult, { url: string }>

const ICON = { text: FileText, file: FileText, image: ImageIcon, video: Film, audio: Music } as const

export function ResultsView({ surface }: { surface: PanelSurface }) {
  const conversationId = useChatStore((s) => s.activeConversationId)
  const results = useChatResults(conversationId)
  // Which one is open is kept per chat in the store: a click in the
  // conversation opens one too.
  const openId = useSidePanelStore((s) => (conversationId ? s.resultFocus[conversationId] : undefined))

  const open = (r: ChatResult) => {
    if (!conversationId) return
    const panel = useSidePanelStore.getState()
    if (r.kind === 'file') panel.showFile(surface, conversationId, r.path)
    else if (r.kind === 'text' && isHtmlSnippet(r.artifact.content, previewLanguageFor(r.name))) {
      panel.showPreview(surface, conversationId, { kind: 'page', title: r.name, code: r.artifact.content, language: previewLanguageFor(r.name) })
    } else panel.showResult(surface, conversationId, r.id)
  }

  const current = results.find((r) => r.id === openId)
  if (current && current.kind !== 'file') return <ResultPage key={current.id} result={current} onClose={() => { if (conversationId) useSidePanelStore.getState().closeResult(conversationId) }} />
  if (results.length === 0) {
    return (
      <PanelEmpty icon={Layers} title="Nothing made in this chat yet" testid="results-empty">
        Pictures, videos and documents from this chat are collected here.
      </PanelEmpty>
    )
  }
  const media = results.filter((r): r is MediaResult => r.kind === 'image' || r.kind === 'video')
  const rest = results.filter((r) => r.kind !== 'image' && r.kind !== 'video')
  return (
    <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin" data-testid="results-view">
      {media.length > 0 && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(110px,1fr))] gap-1.5 p-3">
          {media.map((r) => (
            <button key={r.id} type="button" onClick={() => open(r)} title={r.name} className="relative aspect-square overflow-hidden rounded bg-gray-200/60 dark:bg-white/[0.05]" data-testid="result-media">
              <Media result={r} thumb />
            </button>
          ))}
        </div>
      )}
      {rest.map((r) => {
        const Icon = ICON[r.kind]
        return (
          <button key={r.id} type="button" onClick={() => open(r)} title={r.kind === 'file' ? r.path : r.name} data-testid="result-row" className="t-micro flex w-full items-center gap-2 px-3 py-1.5 text-left text-gray-800 transition-colors hover:bg-gray-200/50 dark:text-gray-300 dark:hover:bg-white/[0.05]">
            <Icon size={ICON_SM} className="shrink-0 text-gray-500" />
            <span className="min-w-0 flex-1 truncate">{r.name}</span>
            <span className="shrink-0 text-gray-400 dark:text-gray-500">
              {r.kind === 'text' ? formatBytes(r.artifact.content.length) : r.kind === 'file' ? parentLabel(r.path) : ''}
            </span>
          </button>
        )
      })}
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

function ResultPage({ result, onClose }: { result: Exclude<ChatResult, { kind: 'file' }>; onClose: () => void }) {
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
      <PanelBar>
        <PanelIconButton icon={ChevronLeft} label="Back to the results" onClick={onClose} />
        <span className="t-micro min-w-0 flex-1 truncate text-gray-800 dark:text-gray-200" title={result.name}>{result.name}</span>
        {saved === 'failed' && <span className="t-micro shrink-0 text-red-600 dark:text-red-400">Not saved</span>}
        {text && <PanelIconButton icon={copied ? Check : Copy} label={copied ? 'Copied' : result.kind === 'text' ? 'Copy' : 'Copy the prompt'} onClick={copy} />}
        {canSave && <PanelIconButton icon={saved === 'done' ? Check : Download} label={saved === 'done' ? 'Saved' : 'Download'} disabled={saved === 'saving'} onClick={() => void save()} />}
      </PanelBar>
      {result.kind === 'text' ? (
        <div className="min-h-0 flex-1 overflow-auto scrollbar-thin">
          {markdown ? <div className="t-body px-4 py-3"><MarkdownRenderer content={result.artifact.content} /></div> : <CodeText text={result.artifact.content} language={previewLanguageFor(result.name)} />}
        </div>
      ) : (
        <>
          <div className="flex min-h-0 flex-1 items-center justify-center p-3"><Media result={result} /></div>
          {result.prompt && <p className="t-micro max-h-28 shrink-0 select-text overflow-y-auto whitespace-pre-wrap break-words border-t border-gray-200 px-3 py-2 text-gray-500 scrollbar-thin dark:border-white/[0.06] dark:text-gray-400">{result.prompt}</p>}
        </>
      )}
    </div>
  )
}
