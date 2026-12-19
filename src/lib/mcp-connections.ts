/**
 * The connections to external MCP servers, one owner for every place that
 * starts or stops one: the MCP section in Settings, the MCP row of the
 * Plugins menu in the chat (GH #363) and the connect at start (GH #293).
 *
 * This lived inside the Settings panel (MCPServerSettings.tsx) until 3.1.9,
 * as module state of that file. A second surface that connected a server on
 * its own would have held a second client map: two processes for one row,
 * and a Disconnect in one place that never reached the client of the other.
 * So the clients, the attempts in flight and the connect itself sit here,
 * and the panel and the menu only show the store and call these functions.
 *
 * Both clients are loaded lazily, so the Tauri import does not come along in
 * the dev build. `ServerClient` is what this module needs of both; the
 * classes fulfil it structurally, tsc checks that at the two `new` sites.
 */
import { useMCPStore } from '../stores/mcpStore'
import { toolRegistry } from '../api/mcp'
import { isHttpServer, type MCPServerConfig, type MCPToolDefinition, type ToolArgs } from '../api/mcp/types'
import { loadMcpAuth } from './mcp-secrets'
import type { McpRouteInfo } from '../api/mcp/stdio-sandbox'
import { log } from './logger'

/**
 * What a client is to this module, whichever way it reaches its server:
 * the stdio one (external-client.ts) or the URL one (http-client.ts).
 */
export interface ServerClient {
  connect(): Promise<MCPToolDefinition[]>
  callTool(name: string, args: ToolArgs): Promise<string>
  disconnect(): Promise<void>
  /** The stdio client only: the way its running server was started. */
  startedRoute?(): McpRouteInfo | null
}

// One import each, shared by every connect: the servers connect at start side
// by side, and each asking for the module on its own is waste.
let httpModule: Promise<typeof import('../api/mcp/http-client')> | null = null
let stdioModule: Promise<typeof import('../api/mcp/external-client')> | null = null
// A failed load is not kept, so the next Connect tries again.
const loadHttpClient = () =>
  (httpModule ??= import('../api/mcp/http-client').catch((err) => { httpModule = null; throw err }))
const loadStdioClient = () =>
  (stdioModule ??= import('../api/mcp/external-client').catch((err) => { stdioModule = null; throw err }))

/** Connected clients, one per server. */
const clients = new Map<string, ServerClient>()

/**
 * Connects still in flight, one per server. A connect takes as long as the
 * server needs for its handshake (an npx server installs first), and during
 * that time the row can be removed, disconnected or connected again. Before
 * this map the only guard was one `connecting` value for the whole panel:
 * a second Connect on the same row spawned a second process whose client
 * overwrote the first in `clients`, and a Remove found no client yet, so the
 * handshake finished afterwards and registered the tools of a server that
 * no longer existed, with its process running and no row left to stop it.
 * The entry is the attempt itself: whoever ends it (Remove, Disconnect, an
 * edit) deletes it, and the connect, once its handshake returns, sees that
 * it is no longer current and takes its own client down instead of
 * registering anything.
 */
interface ConnectAttempt { client: ServerClient | null }
const inFlight = new Map<string, ConnectAttempt>()

/** The row's error without the "Failed to connect to MCP server "x": " the row already says. */
export function rowErrorText(message: string): string {
  return message.replace(/^Failed to connect to MCP server "[^"]*":\s*/, '')
}

/** The words in front of the reason when the connect at start failed. */
export const AT_START_PREFIX = 'Could not connect when LU started:'

/** Is a connect of this server under way. */
export function mcpConnectPending(id: string): boolean {
  return inFlight.has(id)
}

/** How the running stdio server of this row was started; null when it is not running. */
export function mcpStartedRoute(id: string): McpRouteInfo | null {
  return clients.get(id)?.startedRoute?.() ?? null
}

/**
 * Connect one server and register its tools. Never throws: a failure is the
 * row's sentence (`serverErrors`). True when the server is connected.
 * `atStart` marks the connect LU makes by itself when it starts, so the row
 * says that it was that one which failed.
 */
export async function connectMcpServer(server: MCPServerConfig, opts: { atStart?: boolean } = {}): Promise<boolean> {
  // One connect per server: a second click while the first is still in its
  // handshake would start a second process.
  if (inFlight.has(server.id)) return false
  if (clients.has(server.id)) return true
  const store = useMCPStore.getState()
  const attempt: ConnectAttempt = { client: null }
  inFlight.set(server.id, attempt)
  const current = () =>
    inFlight.get(server.id) === attempt && useMCPStore.getState().servers.some((s) => s.id === server.id)
  store.setConnecting(server.id, true)
  store.setServerError(server.id, null)
  try {
    // A server process can die on its own (crash, OOM kill, a bad config it
    // quits on). Before this the panel stayed green and its tools stayed in
    // the registry, so the model kept being offered a terminal that was not
    // there and every call failed with "Not connected" until the app closed.
    const onExit = (id: string) => {
      if (!attempt.client || clients.get(id) !== attempt.client) return
      toolRegistry.unregisterServer(id)
      const s = useMCPStore.getState()
      s.setConnected(id, false)
      s.clearServerTools(id)
      clients.delete(id)
      s.setServerError(id, 'The server stopped. Reconnect to start it again.')
    }
    const onProgress = (note: string | null) => useMCPStore.getState().setProgress(server.id, note)
    let client: ServerClient
    if (isHttpServer(server)) {
      // Read at connect time, so a token changed in the form applies on
      // the next Connect without a restart. Never logged, never in state.
      const auth = server.hasAuth ? await loadMcpAuth(server.id).catch(() => null) : null
      const { MCPHttpClient } = await loadHttpClient()
      if (!current()) return false
      client = new MCPHttpClient(server, { onExit, onProgress, auth })
    } else {
      const { MCPExternalClient } = await loadStdioClient()
            if (!current()) return false
      client = new MCPExternalClient(server, { onExit, onProgress })
    }
    attempt.client = client
    let tools: MCPToolDefinition[]
    try {
      tools = await client.connect()
    } catch (err) {
      // A connect that was called off fails on purpose; that is no error.
      if (current()) throw err
      return false
    }
    // Removed, disconnected or edited while the handshake ran: this client
    // is nobody's any more. Stop its process and register nothing.
    if (!current()) {
      await client.disconnect().catch(() => {})
      return false
    }
    clients.set(server.id, client)
    const s = useMCPStore.getState()
    s.setConnected(server.id, true)
    s.setServerTools(server.id, tools)
    // The two-arg executor contract lets the registry bind each tool's name
    // into its own closure.
    toolRegistry.registerExternal(
      server.id,
      tools,
      async (toolName, args) => client.callTool(toolName, args),
      server.name,
    )
    return true
  } catch (err) {
    const why = rowErrorText(err instanceof Error ? err.message : String(err))
    useMCPStore.getState().setServerError(server.id, opts.atStart ? `${AT_START_PREFIX} ${why}` : why)
    return false
  } finally {
    if (inFlight.get(server.id) === attempt) inFlight.delete(server.id)
    const s = useMCPStore.getState()
    s.setConnecting(server.id, false)
    s.setProgress(server.id, null)
  }
}

/** Disconnect one server, also one still in its handshake. */
export async function disconnectMcpServer(id: string): Promise<void> {
  // A connect still in its handshake is called off: its process is stopped
  // now, and the connect sees it is no longer current when it returns.
  const attempt = inFlight.get(id)
  if (attempt) {
    inFlight.delete(id)
    useMCPStore.getState().setConnecting(id, false)
    await attempt.client?.disconnect().catch(() => {})
  }
  const client = clients.get(id)
  if (client) {
    clients.delete(id)
    await client.disconnect().catch((err) => log.warn('[MCP] a server did not disconnect cleanly', { err: String(err) }))
  }
  toolRegistry.unregisterServer(id)
  const s = useMCPStore.getState()
  s.setConnected(id, false)
  s.clearServerTools(id)
}

export async function reconnectMcpServer(server: MCPServerConfig): Promise<boolean> {
  await disconnectMcpServer(server.id)
  return connectMcpServer(server)
}

/**
 * Every saved server on or off at once, for the switch of the MCP row in the
 * Plugins menu (GH #363). The servers connect side by side: one that takes a
 * minute to install does not hold back the others.
 */
export async function setAllMcpServers(on: boolean): Promise<void> {
  const { servers } = useMCPStore.getState()
  await Promise.all(servers.map((s) => (on ? connectMcpServer(s) : disconnectMcpServer(s.id))))
}

/** The servers LU connects when it starts. */
export function serversToConnectAtStart(servers: readonly MCPServerConfig[]): MCPServerConfig[] {
  return servers.filter((s) => s.autoConnect === true)
}

let startedOnce = false

/**
 * GH #293: connect the servers marked "Connect when LU starts". Called once
 * at boot and never awaited by it: a server that is slow or not there does
 * not hold up the app, it stays off and its row in Settings says why.
 */
export async function connectMcpServersAtStart(): Promise<void> {
  if (startedOnce) return
  startedOnce = true
  const wanted = serversToConnectAtStart(useMCPStore.getState().servers)
  if (wanted.length === 0) return
  const results = await Promise.all(wanted.map((s) => connectMcpServer(s, { atStart: true })))
  log.info('[MCP] connect at start', { asked: wanted.length, connected: results.filter(Boolean).length })
}

/** Test-only. */
export function __resetMcpConnectionsForTests(): void {
  clients.clear()
  inFlight.clear()
  startedOnce = false
}
