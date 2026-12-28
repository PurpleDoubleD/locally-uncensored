/**
 * Preview: a page the model wrote, or a server that runs on this computer.
 *
 * A written page runs under the rules of every preview in LU (B29): its own
 * sandbox, no network until the user allows it. A server is the user's own
 * project; its page needs its own origin to work, and that origin is never
 * the app's (localServerUrl refuses it), so it cannot reach LU either.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { AppWindow, Eraser, ExternalLink, Globe, RotateCw } from 'lucide-react'
import { useChatStore } from '../../stores/chatStore'
import { useSidePanelStore } from '../../stores/sidePanelStore'
import { fetchLocalhostBytes, isTauri, openExternal } from '../../api/backend'
import { VIEWPORTS, type Viewport } from '../../lib/html-preview'
import { localServerUrl } from '../../lib/local-server-url'
import { ViewportSwitcher } from '../chat/HtmlPreviewFrame'
import { HtmlPreviewPanel } from '../chat/HtmlPreviewPanel'
import { ICON_SM } from '../ui/icon-size'
import { NAME, NOTE, PanelEmpty, PanelIconButton, PanelRow, SheetHead, TITLE } from './parts'
import { shortAddress, useServers } from './shell-tasks'
import { useT } from '../../i18n'

export function PreviewView() {
  const tr = useT()
  const conversationId = useChatStore((s) => s.activeConversationId)
  const target = useSidePanelStore((s) => s.preview[conversationId ?? ''])
  const clear = <PanelIconButton icon={Eraser} label={tr('panel.clearPreview')} onClick={() => useSidePanelStore.getState().setPreview(conversationId, undefined)} data-testid="preview-clear" />
  const setTarget = (url: string) => useSidePanelStore.getState().setPreview(conversationId, { kind: 'server', url })

  if (target?.kind === 'page') {
    return (
      <div className="min-h-0 flex-1" data-testid="preview-page">
        <HtmlPreviewPanel key={target.code} code={target.code} language={target.language} variant="panel" title={<AddressField shown={target.title} onGo={setTarget} />} actions={clear} />
      </div>
    )
  }
  if (target?.kind === 'server') return <ServerPage key={target.url} url={target.url} onGo={setTarget} actions={clear} />
  return <PreviewStart conversationId={conversationId} onGo={setTarget} />
}

/** Nothing to show yet: an address, and the servers this chat has running. */
function PreviewStart({ conversationId, onGo }: { conversationId: string | null; onGo: (url: string) => void }) {
  const tr = useT()
  const servers = useServers(conversationId)
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="preview-start">
      <SheetHead title={<AddressField onGo={onGo} />} />
      {servers.length > 0 ? (
        <div className="py-1.5">
          {servers.map((url) => <PanelRow key={url} mono lead={<Globe size={ICON_SM} />} name={shortAddress(url)} title={url} onClick={() => onGo(url)} testid="preview-server" />)}
        </div>
      ) : (
        <PanelEmpty title={tr('panel.nothingToPreview')}>
          {tr('panel.previewHow')}
        </PanelEmpty>
      )}
    </div>
  )
}

/** What is shown, and the field to show something else: the name of a page or
 *  the address of a server, and an address while it is being typed. */
function AddressField({ shown = '', url = '', onGo }: { shown?: string; url?: string; onGo: (url: string) => void }) {
  const tr = useT()
  const [typed, setTyped] = useState<string | null>(null)
  const [bad, setBad] = useState(false)
  const page = !!shown && !url && typed === null
  const Icon = page ? AppWindow : Globe
  const go = () => {
    const next = localServerUrl(typed ?? '')
    // The app's own page in its own frame would be the app inside the app.
    if (!next || new URL(next).origin === window.location.origin) { setBad(!!typed?.trim()); return }
    setTyped(null)
    onGo(next)
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); go() }} className="flex h-6 min-w-0 flex-1 items-center gap-2 rounded-md border border-transparent px-1.5 transition-colors focus-within:border-gray-300 dark:focus-within:border-white/15">
      <Icon size={ICON_SM} className={`shrink-0 ${NOTE}`} />
      <input
        value={typed ?? shown}
        onFocus={(e) => {
          setTyped(url)
          // Once the address stands in it. WebKit focuses what it selects.
          const field = e.currentTarget
          requestAnimationFrame(() => { if (document.activeElement === field) field.select() })
        }}
        onBlur={() => { setTyped(null); setBad(false) }}
        onChange={(e) => { setTyped(e.target.value); setBad(false) }}
        placeholder="localhost:5173"
        aria-label={tr('panel.address')}
        aria-invalid={bad}
        title={page ? tr('panel.addressTitle') : undefined}
        spellCheck={false}
        className={`lu-fokus-am-kasten ${page ? 't-control py-1' : 't-mono'} min-w-0 flex-1 truncate bg-transparent placeholder:text-gray-400 dark:placeholder:text-gray-500 ${page ? TITLE : NAME}`}
      />
      {bad && <span className="t-micro shrink-0 text-red-600 dark:text-red-400" role="alert">{tr('panel.onlyLocal')}</span>}
    </form>
  )
}

function ServerPage({ url, onGo, actions }: { url: string; onGo: (url: string) => void; actions: ReactNode }) {
  const tr = useT()
  const [viewport, setViewport] = useState<Viewport>('desktop')
  const [reload, setReload] = useState(0)
  const [answer, setAnswer] = useState<{ reload: number; up: boolean } | null>(null)
  // A frame says nothing when nobody answers. Asked without reading the
  // answer, so a server that allows no other origin still counts as there.
  useEffect(() => {
    let live = true
    const say = (up: boolean) => { if (live) setAnswer({ reload, up }) }
    fetch(url, { mode: 'no-cors', cache: 'no-store' })
      // The window may be kept from asking where the frame is not.
      .catch(() => (isTauri() ? fetchLocalhostBytes(url) : Promise.reject(new Error('down'))))
      .then(() => say(true), () => say(false))
    return () => { live = false }
  }, [url, reload])
  const size = VIEWPORTS[viewport]
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="preview-server-page">
      <SheetHead title={<AddressField shown={shortAddress(url)} url={shortAddress(url)} onGo={(next) => (next === url ? setReload((n) => n + 1) : onGo(next))} />}>
        <ViewportSwitcher viewport={viewport} onChange={setViewport} compact />
        <PanelIconButton icon={RotateCw} label={tr('panel.reload')} onClick={() => setReload((n) => n + 1)} />
        <PanelIconButton icon={ExternalLink} label={tr('panel.openInBrowser')} onClick={() => void openExternal(url)} />
        {actions}
      </SheetHead>
      {answer?.reload === reload && !answer.up ? (
        <PanelEmpty
          title={tr('panel.nobodyAnswers')}
          testid="preview-down"
          action={<button type="button" onClick={() => setReload((n) => n + 1)} className="lu-control lu-control--outline">{tr('panel.tryAgain')}</button>}
        >
          {tr('panel.startServer')}
        </PanelEmpty>
      ) : (
        <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-gray-100 scrollbar-thin dark:bg-black/20">
          <iframe
            key={reload}
            src={url}
            title={tr('panel.preview')}
            referrerPolicy="no-referrer"
            sandbox="allow-scripts allow-same-origin allow-forms allow-modals"
            className="h-full bg-white"
            style={viewport === 'desktop' ? { width: '100%' } : { width: size.width, height: size.height }}
          />
        </div>
      )}
    </div>
  )
}
