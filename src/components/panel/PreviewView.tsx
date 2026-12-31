/**
 * Preview: a page the model wrote, or a server that runs on this computer.
 *
 * A written page runs under the rules of every preview in LU (B29): its own
 * sandbox, no network until the user allows it. A server is the user's own
 * project; its page needs its own origin to work, and that origin is never
 * the app's (localServerUrl refuses it), so it cannot reach LU either.
 */
import { useEffect, useState } from 'react'
import { ExternalLink, Globe, MonitorPlay, RotateCw, X } from 'lucide-react'
import { useChatStore } from '../../stores/chatStore'
import { useSidePanelStore } from '../../stores/sidePanelStore'
import { fetchLocalhostBytes, isTauri, openExternal } from '../../api/backend'
import { VIEWPORTS, type Viewport } from '../../lib/html-preview'
import { localServerUrl, serversIn } from '../../lib/local-server-url'
import { ViewportSwitcher } from '../chat/HtmlPreviewFrame'
import { HtmlPreviewPanel } from '../chat/HtmlPreviewPanel'
import { ICON_SM } from '../ui/icon-size'
import { PanelBar, PanelEmpty, PanelIconButton } from './parts'
import { useShellTasks } from './TasksView'
import { terminalOutputOf } from './terminal-session'

export function PreviewView() {
  const conversationId = useChatStore((s) => s.activeConversationId)
  const target = useSidePanelStore((s) => (conversationId ? s.preview[conversationId] : undefined))
  const setTarget = (url: string) => {
    if (conversationId) useSidePanelStore.setState((s) => ({ preview: { ...s.preview, [conversationId]: { kind: 'server', url } } }))
  }
  const close = () => { if (conversationId) useSidePanelStore.getState().clearPreview(conversationId) }

  if (target?.kind === 'page') {
    return (
      <div className="min-h-0 flex-1" data-testid="preview-page">
        <HtmlPreviewPanel key={target.code} code={target.code} language={target.language} variant="panel" title={target.title} onClose={close} />
      </div>
    )
  }
  if (target?.kind === 'server') return <ServerPage key={target.url} url={target.url} onGo={setTarget} onClose={close} />
  return <PreviewStart conversationId={conversationId} onGo={setTarget} />
}

/** Nothing to show yet: an address, and the servers this chat has running. */
function PreviewStart({ conversationId, onGo }: { conversationId: string | null; onGo: (url: string) => void }) {
  const tasks = useShellTasks(conversationId)
  const servers = [...new Set([...tasks.filter((t) => t.running).flatMap((t) => serversIn(t.output_tail || '')), ...serversIn(terminalOutputOf(conversationId))])].slice(-4)
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="preview-start">
      <PanelBar><AddressField url="" onGo={onGo} /></PanelBar>
      <PanelEmpty
        icon={MonitorPlay}
        title="Nothing to preview yet"
        action={servers.length > 0 ? (
          <div className="flex flex-col items-center gap-1">
            {servers.map((url) => (
              <button key={url} type="button" onClick={() => onGo(url)} className="lu-control lu-control--outline" data-testid="preview-server">{url.replace(/^http:\/\//, '').replace(/\/$/, '')}</button>
            ))}
          </div>
        ) : undefined}
      >
        {servers.length > 0
          ? 'These servers were started in this chat.'
          : 'Press Preview on a page the model wrote, or type the address of a server on this computer.'}
      </PanelEmpty>
    </div>
  )
}

function AddressField({ url, onGo }: { url: string; onGo: (url: string) => void }) {
  const [text, setText] = useState(url)
  const [bad, setBad] = useState(false)
  const go = () => {
    const next = localServerUrl(text)
    // The app's own page in its own frame would be the app inside the app.
    if (!next || new URL(next).origin === window.location.origin) { setBad(!!text.trim()); return }
    setBad(false)
    onGo(next)
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); go() }} className="flex min-w-0 flex-1 items-center gap-1.5">
      <Globe size={ICON_SM} className="shrink-0 text-gray-400 dark:text-gray-500" />
      <input
        value={text}
        onChange={(e) => { setText(e.target.value); setBad(false) }}
        placeholder="localhost:5173"
        aria-label="Address on this computer"
        aria-invalid={bad}
        spellCheck={false}
        className="t-micro min-w-0 flex-1 bg-transparent text-gray-800 outline-none placeholder:text-gray-400 dark:text-gray-200 dark:placeholder:text-gray-500"
      />
      {bad && <span className="t-micro shrink-0 text-red-600 dark:text-red-400" role="alert">Only addresses on this computer</span>}
    </form>
  )
}

function ServerPage({ url, onGo, onClose }: { url: string; onGo: (url: string) => void; onClose: () => void }) {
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
      <PanelBar>
        <AddressField url={url} onGo={onGo} />
        <ViewportSwitcher viewport={viewport} onChange={setViewport} compact />
        <PanelIconButton icon={RotateCw} label="Reload" onClick={() => setReload((n) => n + 1)} />
        <PanelIconButton icon={ExternalLink} label="Open in the browser" onClick={() => void openExternal(url)} />
        <PanelIconButton icon={X} label="Close the preview" onClick={onClose} />
      </PanelBar>
      {answer?.reload === reload && !answer.up ? (
        <PanelEmpty
          icon={Globe}
          title="Nobody answers there"
          testid="preview-down"
          action={<button type="button" onClick={() => setReload((n) => n + 1)} className="lu-control lu-control--outline">Try again</button>}
        >
          Start the server, for example in the Terminal, then try again.
        </PanelEmpty>
      ) : (
        <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-gray-100 scrollbar-thin dark:bg-black/20">
          <iframe
            key={reload}
            src={url}
            title="Preview"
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
