import { useEffect, useState } from 'react'
import { v4 as uuid } from 'uuid'
import { Plus, Trash2, Power, PowerOff, Pencil, RotateCw } from 'lucide-react'
import { useMCPStore } from '../../stores/mcpStore'
import { isHttpServer, type MCPServerConfig, type MCPTransport } from '../../api/mcp/types'
import { deleteMcpAuth, hasMcpAuth, parseHeaderLines, saveMcpAuth } from '../../lib/mcp-secrets'
import { joinArgs, parseArgs } from '../../lib/mcp-args'
import { HINWEIS_TEXT } from '../../lib/hinweis'
import { forgetMcpSandboxExempt, mcpRoute, setMcpSandboxExempt, staleRouteNote, type McpRouteInfo } from '../../api/mcp/stdio-sandbox'
import {
  connectMcpServer, disconnectMcpServer, mcpConnectPending, mcpStartedRoute, reconnectMcpServer,
} from '../../lib/mcp-connections'
import { TextArea } from '../ui/TextArea'
// Connecting, disconnecting and the clients themselves live in
// lib/mcp-connections.ts since 3.1.9, shared with the MCP row of the Plugins
// menu and the connect at start. This panel shows the store and calls them.
export { rowErrorText } from '../../lib/mcp-connections'

/** How often a row asks Rust again, so a change of the agent sandbox in the
 *  section above (or anywhere else) shows here without reopening Settings. */
export const SANDBOX_LINE_REFRESH_MS = 3000

/**
 * Where a stdio server runs, shown only while the agent sandbox is on (314).
 * "Run outside the sandbox" asks in a window of the system and holds only for
 * the server as it is configured now; Rust keeps it (commands/mcp_stdio.rs).
 *
 * A running server is NOT restarted when the sandbox, its network switch or
 * this exception changes: a restart from here would cut off a tool call that
 * is under way, and REA and the panel's servers are reconnected by different
 * owners. The row says instead that the server still runs the way it started
 * until the row's own Reconnect button restarts it.
 */
export function SandboxLine({ server, startedWith }: {
  server: MCPServerConfig
  /** How the running server was started; null when it is not running. */
  startedWith: McpRouteInfo | null
}) {
  const [info, setInfo] = useState<McpRouteInfo | null>(null)
  const [busy, setBusy] = useState(false)
  /** Why the switch could not be changed (Linux without zenity: no system window). */
  const [refused, setRefused] = useState<string | null>(null)
  const entry = JSON.stringify([server.command, server.args, server.cwd ?? ''])
  useEffect(() => {
    let live = true
    const ask = () => {
      mcpRoute(server).then((i) => { if (live) setInfo(i) }, () => { if (live) setInfo(null) })
    }
    ask()
    const timer = setInterval(ask, SANDBOX_LINE_REFRESH_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
    // The entry, not the object: an edit of the command asks again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.id, entry])
  const stale = staleRouteNote(startedWith, info)
  if (!info?.sandboxOn && !stale) return null
  const toggle = async () => {
    if (!info) return
    setBusy(true)
    setRefused(null)
    try {
      setInfo(await setMcpSandboxExempt(server, !info.exempt))
    } catch (e) {
      // The row keeps what it showed; nothing changed. Rust says why.
      setRefused(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div data-testid="mcp-sandbox-line" className="mt-1 space-y-0.5">
      {info?.sandboxOn && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5">
          <span className={`t-micro leading-snug ${HINWEIS_TEXT.ruhig}`}>
            {info.exempt ? 'Runs outside the sandbox' : 'Runs in the sandbox'}
          </span>
          <label className="flex items-center gap-1.5 t-micro text-gray-500">
            <input type="checkbox" checked={info.exempt} disabled={busy} onChange={() => { void toggle() }} />
            Run outside the sandbox
          </label>
        </div>
      )}
      {refused && (
        <p data-testid="mcp-sandbox-refused" className={`t-micro leading-snug ${HINWEIS_TEXT.ruhig}`}>{refused}</p>
      )}
      {stale && (
        <p data-testid="mcp-sandbox-stale" className={`t-micro leading-snug ${HINWEIS_TEXT.ruhig}`}>{stale}</p>
      )}
    </div>
  )
}

const inputClass = 'w-full px-2 py-1 rounded bg-white/5 border border-white/10 text-[0.65rem] text-gray-300 placeholder-gray-600 focus:border-white/20 outline-none'
export function MCPServerSettings() {
  const { servers, connectedServers, serverTools, serverErrors, connecting, progress, addServer, updateServer, removeServer, setServerError } = useMCPStore()
  const [showAddForm, setShowAddForm] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Add form state. `editingId` entscheidet, ob Speichern anlegt oder aendert.
  const [formName, setFormName] = useState('')
  const [formCommand, setFormCommand] = useState('')
  const [formArgs, setFormArgs] = useState('')
  const [formTransport, setFormTransport] = useState<MCPTransport>('stdio')
  const [formUrl, setFormUrl] = useState('')
  // Token and headers are only ever typed, never shown back: an edit keeps
  // what the vault holds unless something new is typed or it is forgotten.
  const [formToken, setFormToken] = useState('')
  const [formHeaders, setFormHeaders] = useState('')
  const [forgetAuth, setForgetAuth] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)

  const closeForm = () => {
    setFormName('')
    setFormCommand('')
    setFormArgs('')
    setFormTransport('stdio')
    setFormUrl('')
    setFormToken('')
    setFormHeaders('')
    setForgetAuth(false)
    setEditingId(null)
    setShowAddForm(false)
  }

  /**
   * Einen bestehenden Eintrag zum Bearbeiten oeffnen.
   *
   * Bis 2.6.8 gab es das nicht, und die Meldung fuer einen nicht startbaren
   * Befehl riet trotzdem dazu, den Befehl zu aendern. Ein Tester ist am
   * 05.09.2026 darueber gestolpert: die Zeile trug nur Verbinden und
   * Entfernen, wer sich vertippt hatte, musste loeschen und alles neu
   * eintippen. `updateServer` lag im Store bereits fertig und getestet und
   * wurde von nirgends gerufen.
   */
  const handleEdit = (server: MCPServerConfig) => {
    setEditingId(server.id)
    setFormName(server.name)
    setFormTransport(isHttpServer(server) ? 'http' : 'stdio')
    setFormCommand(server.command)
    setFormArgs(joinArgs(server.args))
    setFormUrl(server.url ?? '')
    setFormToken('')
    setFormHeaders('')
    setForgetAuth(false)
    setError(null)
    setShowAddForm(true)
  }

  const isUrlForm = formTransport === 'http'
  const formUrlOk = /^https?:\/\/\S+$/i.test(formUrl.trim())
  const canSave = !!formName.trim() && (isUrlForm ? formUrlOk : !!formCommand.trim())
  const editingServer = editingId ? servers.find((s) => s.id === editingId) : undefined
  const editingHasAuth = !!editingServer?.hasAuth

  const handleSave = async () => {
    if (!canSave) return
    const id = editingId ?? uuid()
    let felder: Partial<MCPServerConfig> & Pick<MCPServerConfig, 'name' | 'command' | 'args'>
    if (isUrlForm) {
      const typed = { token: formToken.trim() || undefined, headers: parseHeaderLines(formHeaders) }
      let hasAuth = editingHasAuth && !forgetAuth
      try {
        if (hasMcpAuth(typed)) { await saveMcpAuth(id, typed); hasAuth = true }
        else if (forgetAuth) await deleteMcpAuth(id)
      } catch {
        setError('LU could not save the token. Try again.')
        return
      }
      felder = { name: formName.trim(), transport: 'http', url: formUrl.trim(), hasAuth, command: '', args: [] }
    } else {
      felder = {
        name: formName.trim(),
        command: formCommand.trim(),
        args: parseArgs(formArgs),
      }
      // An entry that turns from a URL into a command keeps no sign in.
      if (editingServer && isHttpServer(editingServer)) {
        if (editingHasAuth) await deleteMcpAuth(id).catch(() => {})
        felder = { ...felder, transport: 'stdio', url: undefined, hasAuth: false }
      }
    }
    if (editingId) {
      // Ein laufender Server traegt noch den alten Befehl. Ihn stehen zu
      // lassen waere die schlimmere Haelfte des Fehlers: die Zeile zeigte
      // dann den neuen Befehl, waehrend der alte Prozess weiterlaeuft.
      if (connectedServers.includes(editingId) || mcpConnectPending(editingId)) await handleDisconnect(editingId)
      updateServer(editingId, felder)
      setServerError(editingId, null)
    } else {
      addServer({ id, ...felder, enabled: true })
    }
    closeForm()
  }

  const handleConnect = async (server: MCPServerConfig) => {
    setError(null)
    await connectMcpServer(server)
  }

  const handleDisconnect = (id: string) => disconnectMcpServer(id)

  const handleReconnect = (server: MCPServerConfig) => reconnectMcpServer(server)

  const handleRemove = async (id: string) => {
    const removed = servers.find((s) => s.id === id)
    const hadAuth = !!removed?.hasAuth
    await handleDisconnect(id)
    removeServer(id)
    if (hadAuth) await deleteMcpAuth(id).catch(() => {})
    if (removed && !isHttpServer(removed)) await forgetMcpSandboxExempt(removed)
  }

  return (
    <div className="space-y-3">
      <p className="text-[0.6rem] text-gray-500">
        Connect external MCP servers to extend Agent capabilities with community tools.
      </p>

      {/* Server List */}
      {servers.map((server) => {
        const isConnected = connectedServers.includes(server.id)
        const tools = serverTools[server.id] || []
        const isLoading = connecting.includes(server.id)
        const rowError = !isConnected && !isLoading ? serverErrors[server.id] : undefined
        const viaUrl = isHttpServer(server)

        return (
          <div
            key={server.id}
            className={`px-3 py-2 rounded-lg border transition-colors ${
              isConnected
                ? 'bg-green-500/[0.03] border-green-500/20'
                : 'bg-white/[0.02] border-white/[0.06]'
            }`}
          >
            <div className="flex items-center gap-2">
              {/* Status dot */}
              <div
                data-testid="mcp-status-dot"
                title={isConnected ? 'Connected' : rowError ? 'Not connected' : isLoading ? 'Connecting' : 'Off'}
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  isConnected ? 'bg-green-500' : rowError ? 'bg-red-500' : 'bg-gray-600'
                }`}
              />

              {/* Name + command */}
              <div className="flex-1 min-w-0">
                <p className="text-[0.7rem] text-gray-300 font-medium">{server.name}</p>
                <p className="text-[0.55rem] text-gray-600 font-mono truncate">
                  {viaUrl ? server.url : `${server.command} ${joinArgs(server.args)}`}
                </p>
              </div>

              {/* Tools count */}
              {isConnected && tools.length > 0 && (
                <span className="text-[0.55rem] text-green-400 font-medium">
                  {tools.length} tools
                </span>
              )}

              {/* Connect/Disconnect */}
              <button
                onClick={() => isConnected ? handleDisconnect(server.id) : handleConnect(server)}
                disabled={isLoading}
                className={`p-1 rounded transition-colors ${
                  isConnected
                    ? 'text-green-400 hover:text-red-400 hover:bg-red-500/10'
                    : 'text-gray-500 hover:text-green-400 hover:bg-green-500/10'
                }`}
                title={isConnected ? 'Disconnect' : 'Connect'}
              >
                {isLoading ? (
                  <div className="w-3 h-3 border border-gray-400 border-t-transparent rounded-full animate-spin" />
                ) : isConnected ? (
                  <PowerOff size={12} />
                ) : (
                  <Power size={12} />
                )}
              </button>

              {/* Reconnect: after an error, or to pick up a changed server */}
              {(isConnected || rowError) && !isLoading && (
                <button
                  onClick={() => handleReconnect(server)}
                  className="p-1 rounded text-gray-600 hover:text-gray-300 hover:bg-white/5 transition-colors"
                  title="Reconnect"
                >
                  <RotateCw size={11} />
                </button>
              )}

              {/* Edit */}
              <button
                onClick={() => handleEdit(server)}
                className="p-1 rounded text-gray-600 hover:text-gray-300 hover:bg-white/5 transition-colors"
                title="Edit server"
              >
                <Pencil size={11} />
              </button>

              {/* Remove */}
              <button
                onClick={() => handleRemove(server.id)}
                className="p-1 rounded text-gray-600 hover:text-red-400 hover:bg-red-500/10 transition-colors"
                title="Remove server"
              >
                <Trash2 size={11} />
              </button>
            </div>

            {isLoading && !progress[server.id] && viaUrl && (
              <p className={`mt-1 t-micro leading-snug ${HINWEIS_TEXT.ruhig}`}>Connecting …</p>
            )}

            {!viaUrl && (
              <SandboxLine
                server={server}
                startedWith={isConnected ? mcpStartedRoute(server.id) : null}
              />
            )}

            <label className="mt-1 flex items-center gap-1.5 t-micro text-gray-500" data-testid="mcp-auto-connect">
              <input
                type="checkbox"
                checked={server.autoConnect === true}
                onChange={(e) => updateServer(server.id, { autoConnect: e.target.checked })}
              />
              Connect when LU starts
            </label>

            {rowError && (
              <p data-testid="mcp-row-error" className="mt-1 t-micro leading-snug text-red-400">{rowError}</p>
            )}

            {isLoading && progress[server.id] && (
              <p data-testid="mcp-installing-note" className={`mt-1 t-micro leading-snug ${HINWEIS_TEXT.ruhig}`}>
                {progress[server.id]}
              </p>
            )}

            {/* Expanded tool list */}
            {isConnected && tools.length > 0 && (
              <div className="mt-1.5 pt-1.5 border-t border-white/5 space-y-0.5">
                {tools.map((t) => (
                  <div key={t.name} className="flex items-center gap-1.5">
                    <span className="text-[0.55rem] text-gray-500 font-mono">{t.name}</span>
                    <span className="text-[0.5rem] text-gray-600 truncate">{t.description}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      })}

      {/* Error */}
      {error && (
        <p className="text-[0.6rem] text-red-400 px-2">{error}</p>
      )}

      {/* Add Server Form */}
      {showAddForm ? (
        <div className="space-y-2 p-3 rounded-lg border border-white/10 bg-white/[0.02]">
          <div className="flex gap-1" role="radiogroup" aria-label="How LU reaches the server">
            {([['stdio', 'Local command'], ['http', 'URL']] as const).map(([value, label]) => (
              <button
                key={value}
                role="radio"
                aria-checked={formTransport === value}
                onClick={() => setFormTransport(value)}
                className={`px-2 py-0.5 rounded t-micro border transition-colors ${
                  formTransport === value
                    ? 'bg-white/10 border-white/20 text-gray-200'
                    : 'border-white/10 text-gray-500 hover:text-gray-300'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <input
            value={formName}
            onChange={(e) => setFormName(e.target.value)}
            placeholder="Server name"
            className={inputClass}
          />
          {isUrlForm ? (
            <>
              <input
                value={formUrl}
                onChange={(e) => setFormUrl(e.target.value)}
                placeholder="Server URL (e.g. http://localhost:8000/mcp)"
                className={`${inputClass} font-mono`}
              />
              <input
                type="password"
                autoComplete="off"
                value={formToken}
                onChange={(e) => setFormToken(e.target.value)}
                placeholder={editingHasAuth && !forgetAuth ? 'Token saved. Type a new one to replace it.' : 'Token (optional)'}
                className={`${inputClass} font-mono`}
              />
              <TextArea
                value={formHeaders}
                onChange={(e) => setFormHeaders(e.target.value)}
                rows={2}
                placeholder="Extra headers (optional), one per line, e.g. X-Api-Key: abc"
                className={`${inputClass} font-mono resize-none`}
              />
              {editingHasAuth && (
                <label className="flex items-center gap-1.5 t-micro text-gray-500">
                  <input type="checkbox" checked={forgetAuth} onChange={(e) => setForgetAuth(e.target.checked)} />
                  Forget the saved token and headers
                </label>
              )}
              <p className="t-micro text-gray-600">Token and headers are kept in your system keychain.</p>
            </>
          ) : (
            <>
              <input
                value={formCommand}
                onChange={(e) => setFormCommand(e.target.value)}
                placeholder="Command (only npx or uvx)"
                className={`${inputClass} font-mono`}
              />
              <input
                value={formArgs}
                onChange={(e) => setFormArgs(e.target.value)}
                placeholder='Args (e.g. -y @modelcontextprotocol/server-filesystem "/My Folder")'
                className={`${inputClass} font-mono`}
              />
            </>
          )}
          <div className="flex gap-1.5">
            <button
              onClick={handleSave}
              disabled={!canSave}
              className="px-3 py-1 rounded text-[0.6rem] font-medium bg-green-500/15 border border-green-500/30 text-green-300 hover:bg-green-500/25 disabled:opacity-40 transition-colors"
            >
              {editingId ? 'Save Changes' : 'Add Server'}
            </button>
            <button
              onClick={closeForm}
              className="px-3 py-1 rounded text-[0.6rem] text-gray-500 hover:text-gray-300 transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button
          onClick={() => setShowAddForm(true)}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[0.65rem] text-gray-500 hover:text-gray-300 bg-white/[0.03] hover:bg-white/5 border border-white/10 hover:border-white/20 transition-colors w-full justify-center"
        >
          <Plus size={12} />
          Add MCP Server
        </button>
      )}
    </div>
  )
}
